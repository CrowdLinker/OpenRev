import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { queriesLeft } from "../db/query-budget";
import { isBot } from "../lib/bots";
import { isValidClientId, uuid } from "../lib/ids";
import { s3ConfigFromEnv, s3Store, type ObjectStore } from "../lib/object-store";
import { normalizeGeo } from "../lib/geo";
import { matchPath } from "../lib/validate";
import { askForPicture, deleteAllPictures, deletePictures } from "./heat-pictures";
import { isExcluded, normalizePath, SESSION_TIMEOUT, type IncomingEvent, type RequestMeta } from "./ingest";
import { getInstanceValue, setInstanceValue } from "./instance";
import { getSite, getSiteCached, hostAllowed, parseSettings, type Role, type Site, type SiteSettings } from "./sites";

/**
 * Session replay: where recordings are kept, which visits are recorded, and when recordings go.
 *
 * A recording's data never enters the database. It arrives in parts, each one a gzipped file in object storage under
 * `replay/<website>/<recording>/<number>.gz`, and the database has one row per recording. Everything in a part comes
 * from a visitor's browser: treat it as hostile wherever it's shown.
 */

// ---- storage ------------------------------------------------------------------

export interface ReplayStorage {
  store?: ObjectStore;
  kind?: "r2" | "s3" | "folder";
  /** Comes before every key (REPLAY_PREFIX), so that several instances can share a bucket. */
  prefix?: string;
  /** Recordings a month (UTC) of all websites together (REPLAY_MONTHLY_MAX). Not set: no limit. */
  monthlyMax?: number;
  /** Storage is set up, but can't work: what's wrong with it. */
  problem?: string;
}

/** Where recordings go: `own`, an R2 binding, else REPLAY_S3_*, else `fallback`, a folder. */
export function replayStorage(env: Record<string, unknown>, own?: ReplayStorage | null, fallback?: () => ReplayStorage): ReplayStorage {
  const prefix = typeof env.REPLAY_PREFIX === "string" ? env.REPLAY_PREFIX.trim().replace(/^\/+|\/+$/g, "") : "";
  if (prefix && !/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(prefix)) return { problem: "REPLAY_PREFIX can have letters, digits, - _ and / only" };
  const max = String(env.REPLAY_MONTHLY_MAX ?? "").trim();
  if (max && !/^\d{1,9}$/.test(max)) return { problem: "REPLAY_MONTHLY_MAX must be a whole number, 0 or more" };
  const monthlyMax = max ? Number(max) : undefined;
  if (own) return { ...own, prefix, monthlyMax };
  const s3 = s3ConfigFromEnv(env);
  if (s3) return "problem" in s3 ? s3 : { store: s3Store(s3.config), kind: "s3", prefix, monthlyMax };
  return fallback ? { ...fallback(), prefix, monthlyMax } : {};
}

/**
 * Whether browsers may send in recordings and pictures of pages. Not on a demo instance: its share links show them to
 * everyone, and anyone can send one, so a stranger could publish any page there under the demo's name.
 */
export const takesUploads = (rt: Runtime): boolean => !!rt.replay?.store && !rt.config.demoMode;

const partKey = (rt: Runtime, siteId: string, id: string, part: number) => `${rt.replay?.prefix ? `${rt.replay.prefix}/` : ""}replay/${siteId}/${id}/${part}.gz`;

// ---- settings -----------------------------------------------------------------

export interface ReplaySettings {
  enabled: boolean;
  /** Percent of visits recorded. Visits that reach a goal or a checkout are recorded from then on whatever this says. */
  sample: number;
  /** Recordings kept per calendar month (UTC). */
  monthlyLimit: number;
  /** Days until a recording is deleted. */
  keepDays: number;
  /** "personal" masks emails and digits in the page's text, "all" masks all of it. Typed text is always masked. */
  maskText: "personal" | "all";
  /** CSS selectors: masked, left out altogether, and shown as they are. */
  mask: string[];
  block: string[];
  unmask: string[];
  excludedPaths: string[];
  /** Pages that count as a checkout. */
  checkoutPaths: string[];
  /** Also record visitors who are tracked without cookies. */
  cookieless: boolean;
  /** Whether viewers can watch, not only owners and admins. */
  viewers: boolean;
  /** Heatmaps (services/heatmap.ts), with or without recordings. What's hidden and left out counts for them too. */
  heatmaps: boolean;
}

export const REPLAY_DEFAULTS: ReplaySettings = {
  enabled: false,
  sample: 100,
  monthlyLimit: 1000,
  keepDays: 30,
  maskText: "personal",
  mask: [],
  block: [],
  unmask: [],
  excludedPaths: [],
  checkoutPaths: ["/checkout*"],
  cookieless: false,
  viewers: false,
  heatmaps: false,
};

export const REPLAY_MAX = { monthlyLimit: 100_000, keepDays: 365 };

/** A website's replay settings, with the default for whatever isn't stored. */
export function replaySettings(settings: SiteSettings): ReplaySettings {
  return { ...REPLAY_DEFAULTS, ...settings.replay };
}

/** Whether a member may see recordings and heatmaps: owners and admins, and viewers when the owner lets them. */
export const mayWatch = (role: Role, site: Site) => role !== "viewer" || replaySettings(site.settings).viewers;

/** The settings after a change, or what's wrong with it. Keys it doesn't know are ignored. */
export function changeReplaySettings(current: ReplaySettings, input: Record<string, unknown>): ReplaySettings | { error: string } {
  const next = { ...current };
  for (const key of ["enabled", "cookieless", "viewers", "heatmaps"] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") return { error: `${key} must be true or false` };
    next[key] = input[key];
  }
  for (const [key, min, max, label] of [
    ["sample", 0, 100, "The share of visits to record"],
    ["monthlyLimit", 10, REPLAY_MAX.monthlyLimit, "The monthly limit"],
    ["keepDays", 1, REPLAY_MAX.keepDays, "The number of days to keep recordings"],
  ] as const) {
    if (input[key] === undefined) continue;
    const n = input[key];
    if (typeof n !== "number" || !(n >= min && n <= max) || (key !== "sample" && !Number.isInteger(n))) {
      return { error: `${label} must be ${key === "sample" ? "a" : "a whole"} number from ${min} to ${max}` };
    }
    next[key] = n;
  }
  if (input.maskText !== undefined) {
    if (input.maskText !== "personal" && input.maskText !== "all") return { error: "maskText must be personal or all" };
    next.maskText = input.maskText;
  }
  for (const key of ["mask", "block", "unmask", "excludedPaths", "checkoutPaths"] as const) {
    if (input[key] === undefined) continue;
    const list = input[key];
    if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) return { error: `${key} must be a list of text` };
    const clean = [...new Set((list as string[]).map((x) => x.trim()).filter(Boolean))];
    // Refused, not cut short: a mask that silently isn't there would show what it should hide.
    if (clean.length > 50) return { error: `${key} can have at most 50 entries` };
    if (clean.some((x) => x.length > 200)) return { error: `Entries in ${key} can have at most 200 characters` };
    // D1 takes LIKE patterns of at most 50 bytes.
    const long = key === "checkoutPaths" && clean.find((x) => new TextEncoder().encode(like(x)).length > 50);
    if (long) return { error: `The checkout page "${long}" is too long: use a shorter pattern with *` };
    next[key] = clean;
  }
  return next;
}

// ---- which visits are recorded --------------------------------------------------

/** One recording stops growing at these. */
export const MAX_PARTS = 400;
export const MAX_BYTES = 15 * 1024 * 1024;
export const MAX_DURATION = 60 * 60_000;
/** Largest part, compressed. */
export const MAX_PART_BYTES = 1536 * 1024;
/** Largest part sent as text. Browsers take at most 64 KB from a page that closes. */
export const MAX_TEXT_BYTES = 128 * 1024;

/** Whether a visit is in the sample. It follows from the session id, so the answer stays the same on every page. */
export function inSample(sessionId: string, percent: number): boolean {
  let h = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i++) h = Math.imul(h ^ sessionId.charCodeAt(i), 0x01000193) >>> 0;
  // FNV-1a's low bits follow the last characters closely; mix them.
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  return ((h ^ (h >>> 13)) >>> 0) % 10_000 < percent * 100;
}

/** Ordinary visits recorded per day at most, so that one busy day can't use up the month. */
export const dailyMax = (monthlyLimit: number) => Math.max(5, Math.ceil(monthlyLimit / 10));

/**
 * Visits with a goal or a checkout recorded per day at most. Goals come from the public tracker, so without this anyone
 * could use up the month, and push out what was recorded, by sending them.
 */
export const dailyMaxMatters = (monthlyLimit: number) => Math.max(10, Math.ceil(monthlyLimit / 4));

/** What a website's visitors may upload per day, together: about five times what the biggest pages need. */
export const dailyBytes = (monthlyLimit: number) => Math.max(50, monthlyLimit / 2) * 1024 * 1024;

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

/** The checkouts of payment providers, as the destination of an outbound click. */
const CHECKOUT_LINKS = [
  "https://buy.stripe.com/%",
  "https://checkout.stripe.com/%",
  "https://%.lemonsqueezy.com/checkout%",
  "https://%.gumroad.com/%",
  "https://gum.co/%",
  "https://buy.polar.sh/%",
  "https://checkout.dodopayments.com/%",
  "https://www.creem.io/payment/%",
  "https://paystack.com/%",
  "https://rzp.io/%",
];

/** In replay's own path lists `*` stands for anything, also a "/": /account* leaves out /account/me too. */
const wide = (pattern: string) => pattern.replace(/\*+/g, "**");
/** A path pattern (`*`) for LIKE. */
const like = (pattern: string) => pattern.replace(/[\\%_]/g, "\\$&").replace(/\*+/g, "%");

/** SQL for whether a session reached a checkout. `session` and `site` are columns or placeholders. */
function checkoutSql(settings: ReplaySettings, site: string, session: string): { sql: string; params: string[] } {
  const paths = settings.checkoutPaths.map(like);
  const either = [
    `(e.type = 'outbound' AND (${CHECKOUT_LINKS.map(() => "e.name LIKE ?").join(" OR ")}))`,
    ...(paths.length ? [`(e.type = 'pageview' AND (${paths.map(() => "e.path LIKE ? ESCAPE '\\'").join(" OR ")}))`] : []),
  ];
  return {
    sql: `EXISTS (SELECT 1 FROM events e WHERE e.session_id = ${session} AND e.site_id = ${site} AND (${either.join(" OR ")}))`,
    params: [...CHECKOUT_LINKS, ...paths],
  };
}

interface RecorderRules {
  maskText: "personal" | "all";
  mask: string[];
  block: string[];
  unmask: string[];
  excludedPaths: string[];
}

export type StartResult =
  | ({ ok: true; id: string; picture?: string } & RecorderRules)
  | ({ ok: false; reason: string; picture: string } & RecorderRules)
  | { ok: false; reason: string; picture?: undefined };

export interface StartInput {
  sessionId?: unknown;
  href?: unknown;
  hash?: unknown;
}

export interface EligibleVisit {
  site: Site;
  settings: ReplaySettings;
  session: { id: string; visitor_id: string; goals: number; device: string | null };
  path: string;
  excludedPaths: string[];
}

/**
 * The visit a browser says it's on, if it may be recorded or measured there. Its session must exist, and the page
 * mustn't be excluded from counting either.
 */
export async function eligibleVisit(rt: Runtime, input: StartInput, meta: RequestMeta & { optedOut: boolean }, now = Date.now()): Promise<EligibleVisit | { reason: string }> {
  const no = (reason: string) => ({ reason });
  if (!takesUploads(rt)) return no("off");
  if (!isValidClientId(input.sessionId)) return no("invalid");
  const session = await rt.db.first<EligibleVisit["session"] & { site_id: string }>("SELECT id, site_id, visitor_id, goals, device FROM sessions WHERE id = ? AND last_seen_at > ?", [
    input.sessionId,
    now - SESSION_TIMEOUT,
  ]);
  // Read anew: these are the rules for what the browser hides, and it must not go back to older ones.
  const site = session && (await getSite(rt.db, session.site_id));
  if (!site) return no("no_visit");
  const settings = replaySettings(site.settings);
  if (!settings.enabled && !settings.heatmaps) return no("off");
  // Do Not Track or Global Privacy Control.
  if (meta.optedOut) return no("opted_out");
  if (isBot(meta.userAgent)) return no("bot");
  let url: URL;
  try {
    url = new URL(String(input.href));
  } catch {
    return no("invalid");
  }
  if (!/^https?:$/.test(url.protocol) || !hostAllowed(site, url.hostname)) return no("invalid");
  const path = normalizePath(url, !!input.hash);
  // The website's own exclusions too: a visit can begin elsewhere and then open an excluded page.
  if (isExcluded(site, url.hostname.toLowerCase().replace(/^www\./, ""), path, meta, normalizeGeo(meta.geo).country)) return no("excluded");
  const excludedPaths = [...new Set([...(site.settings.excludedPaths ?? []).map((p) => p.trim()).filter(Boolean), ...settings.excludedPaths.map(wide)])];
  if (excludedPaths.some((p) => matchPath(p, path))) return no("excluded");

  // Tracked without cookies: the setting, the cookieless script, or a visitor who hasn't consented yet.
  const withoutCookies = !!site.settings.cookieless || /^h[0-9a-f]{31}$/.test(session.visitor_id);
  if (withoutCookies && !settings.cookieless) return no("no_consent");
  return { site, settings, session, path, excludedPaths };
}

/**
 * Starts the recording of a visit, or goes on with it: every page load of a visit adds to the same one. The answer can
 * also ask for a picture of the page, for its heatmap.
 */
export async function startRecording(rt: Runtime, input: StartInput, meta: RequestMeta & { optedOut: boolean }, now = Date.now()): Promise<StartResult> {
  const visit = await eligibleVisit(rt, input, meta, now);
  if ("reason" in visit) return { ok: false, reason: visit.reason };
  const { site, settings, session, path, excludedPaths } = visit;
  const id = settings.enabled ? await pickVisit(rt, visit, now) : { reason: "off" };
  const picture = settings.heatmaps ? ((await askForPicture(rt.db, site, session, path, now)) ?? undefined) : undefined;
  const rules = { maskText: settings.maskText, mask: settings.mask, block: settings.block, unmask: settings.unmask, excludedPaths };
  if (typeof id === "string") return { ok: true, id, ...(picture ? { picture } : {}), ...rules };
  return picture ? { ok: false, reason: id.reason, picture, ...rules } : { ok: false, reason: id.reason };
}

/** The id of the visit's recording, a new one or the one it has. Or why it isn't recorded. */
async function pickVisit(rt: Runtime, { site, settings, session, path }: EligibleVisit, now: number): Promise<string | { reason: string }> {
  const { db } = rt;
  const sessionId = session.id;
  const no = (reason: string) => ({ reason });
  /** A limit for ordinary visits is reached: nothing to ask for the next minutes. */
  const full = (siteId: string, reason: string) => {
    if (reached.size > 1000) reached.clear();
    reached.set(siteId, now + 5 * 60_000);
    return no(reason);
  };
  type Existing = { id: string; started_at: number; parts: number; bytes: number; deleted_at: number | null };
  const existing = () => db.first<Existing>("SELECT id, started_at, parts, bytes, deleted_at FROM replay_recordings WHERE site_id = ? AND session_id = ?", [site.id, sessionId]);
  const resume = (row: Existing) => {
    if (row.deleted_at !== null) return no("deleted");
    return Number(row.parts) < MAX_PARTS && Number(row.bytes) < MAX_BYTES && now - Number(row.started_at) < MAX_DURATION ? row.id : no("too_long");
  };
  const before = await existing();
  if (before) return resume(before);

  const sampled = inSample(sessionId, settings.sample);
  let matters = Number(session.goals) > 0;
  if (!matters) {
    const checkout = checkoutSql(settings, "?", "?");
    matters = !!(await db.first(`SELECT 1 AS yes WHERE ${checkout.sql}`, [sessionId, site.id, ...checkout.params]));
  }
  if (!sampled && !matters) return no("not_sampled");

  const today = dayOf(now);
  const [column, max] = matters ? (["matters", dailyMaxMatters(settings.monthlyLimit)] as const) : (["ordinary", dailyMax(settings.monthlyLimit)] as const);
  const day = await db.first<{ n: number }>(`SELECT ${column} AS n FROM replay_days WHERE site_id = ? AND day = ?`, [site.id, today]);
  if (Number(day?.n ?? 0) >= max) return matters ? no("daily_limit") : full(site.id, "daily_limit");
  // A full month, for this website or for all together: a visit that matters takes the place of an ordinary one here.
  const together = rt.replay!.monthlyMax;
  if (together === 0) return full(site.id, "limit");
  const over = (await recordedThisMonth(db, site.id, now)) >= settings.monthlyLimit;
  if (over || (together !== undefined && (await recordedByAll(db, now)) >= together)) {
    if (!matters) return full(site.id, "limit");
    if (!(await makeRoom(rt, site, settings, now))) return no("limit");
  }
  // Both limits are checked again in the statement that counts, so that visits starting at once can't pass them. (The one
  // for all websites isn't: visits that start on several in the same moment may pass it by a few.) Today's
  // row is the one that changes, and it's locked by then. After making room the month may still be over a lowered limit.
  const counted = await db.run(
    `INSERT INTO replay_days (site_id, day, ${column}) VALUES (?, ?, 1)
     ON CONFLICT (site_id, day) DO UPDATE SET ${column} = replay_days.${column} + 1 WHERE replay_days.${column} < ?
       AND replay_days.ordinary + replay_days.matters - replay_days.removed
         + (SELECT COALESCE(SUM(o.ordinary + o.matters - o.removed), 0) FROM replay_days o WHERE o.site_id = ? AND o.day >= ? AND o.day < ?) < ?`,
    [site.id, today, max, site.id, `${today.slice(0, 7)}-01`, today, over ? Number.MAX_SAFE_INTEGER : settings.monthlyLimit],
  );
  if (!counted.changes) return no("limit");
  const uncount = () => db.run(`UPDATE replay_days SET ${column} = ${column} - 1 WHERE site_id = ? AND day = ?`, [site.id, today]);
  const id = uuid();
  // Only while the visit and the website are still there: one deleted meanwhile must not get a recording after all.
  const adding = db.run(
    `INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at, entry_page)
     SELECT ?, s.site_id, s.id, s.visitor_id, CAST(? AS BIGINT), CAST(? AS BIGINT), ? FROM sessions s
      WHERE s.id = ? AND s.site_id = ? AND s.visitor_id = ? AND EXISTS (SELECT 1 FROM sites w WHERE w.id = s.site_id)
     ON CONFLICT (site_id, session_id) DO NOTHING`,
    [id, now, now, path, sessionId, site.id, session.visitor_id],
  );
  const added = await adding.catch(async (err) => {
    await uncount();
    throw err;
  });
  if (added.changes) return id;
  // Another tab of the same visit was first, or the visit is gone.
  await uncount();
  const other = await existing();
  return other ? resume(other) : no("no_visit");
}

/** The limits a website reached, for this server: until then, its ordinary visits don't load the recorder for nothing. */
const reached = new Map<string, number>();

/** Visits that aren't recorded, for a minute: most of a website's page views don't ask the database again. */
const unwanted = new Map<string, number>();

/** The page's path when this event's page may be recorded or measured, as far as the event tells. Else null. */
export function openPath(rt: Runtime, site: Site, body: IncomingEvent): string | null {
  if (!takesUploads(rt) || !isValidClientId(body.sessionId)) return null;
  const settings = replaySettings(site.settings);
  if (!settings.cookieless && (site.settings.cookieless || !body.visitorId)) return null;
  try {
    const path = normalizePath(new URL(String(body.href)), !!body.hash);
    return settings.excludedPaths.some((p) => matchPath(wide(p), path)) ? null : path;
  } catch {
    return null;
  }
}

/**
 * Whether the tracker should load the recorder, asked for each event it sends. startRecording decides for good: this
 * only keeps visits that won't be recorded from loading it, so it asks the database as little as it can.
 */
export async function replayWanted(rt: Runtime, site: Site, body: IncomingEvent, now = Date.now()): Promise<boolean> {
  const type = body.type ?? "pageview";
  // Nothing reads the answer when a visitor leaves by a link. It may lead to a checkout: ask again when they're back.
  if (type === "outbound") unwanted.delete(`${site.id} ${body.sessionId}`);
  const settings = replaySettings(site.settings);
  if (!settings.enabled || !["pageview", "goal", "consent"].includes(type) || !isValidClientId(body.sessionId)) return false;
  const path = openPath(rt, site, body);
  if (path === null) return false;
  const key = `${site.id} ${body.sessionId}`;
  if (type === "goal" || settings.checkoutPaths.some((p) => matchPath(wide(p), path))) {
    unwanted.delete(key);
    return true;
  }
  if (inSample(body.sessionId, settings.sample) && !(Number(reached.get(site.id)) > now)) return true;
  if (Number(unwanted.get(key)) > now) return false;
  // A visit that's being recorded goes on, and one with a goal, or back from a checkout, starts.
  const checkout = checkoutSql(settings, "?", "?");
  const wanted = await rt.db.first(
    `SELECT 1 AS yes WHERE EXISTS (SELECT 1 FROM replay_recordings WHERE site_id = ? AND session_id = ?)
     OR EXISTS (SELECT 1 FROM sessions WHERE id = ? AND site_id = ? AND goals > 0) OR ${checkout.sql}`,
    [site.id, body.sessionId, body.sessionId, site.id, body.sessionId, site.id, ...checkout.params],
  );
  if (!wanted) {
    if (unwanted.size >= 5000) unwanted.clear();
    unwanted.set(key, now + 60_000);
  }
  return !!wanted;
}

/** What the browser counted since the last part. */
export interface PartCounts {
  pages: number;
  clicks: number;
  errors: number;
  rage: number;
  dead: number;
}

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("gzip") as never)).arrayBuffer());
}

/** Stores the next part of a recording. When it answers `stop`, the browser has nothing more to send. */
export async function addPart(rt: Runtime, id: string, body: Uint8Array, counts: PartCounts, now = Date.now()): Promise<"ok" | "stop" | "invalid"> {
  const store = rt.replay?.store;
  if (!store || !takesUploads(rt)) return "stop";
  if (!isValidClientId(id) || body.length < 2 || body.length > MAX_PART_BYTES) return "invalid";
  // The last part of a page is sent as text, because a page that closes can't wait for compression.
  const compressed = body[0] === 0x1f && body[1] === 0x8b;
  if (!compressed && body[0] !== 0x7b) return "invalid";
  if (!compressed && body.length > MAX_TEXT_BYTES) return "invalid";
  // Looked up before anything costly: anyone can send to this address.
  const today = dayOf(now);
  const found = await rt.db.first<{ site_id: string; day_bytes: number | null }>(
    `SELECT r.site_id, d.bytes AS day_bytes FROM replay_recordings r LEFT JOIN replay_days d ON d.site_id = r.site_id AND d.day = ?
     WHERE r.id = ? AND r.deleted_at IS NULL AND r.parts < ? AND r.bytes < ? AND r.started_at > ? AND r.last_at > ?`,
    [today, id, MAX_PARTS, MAX_BYTES, now - MAX_DURATION, now - SESSION_TIMEOUT],
  );
  const site = found && (await getSiteCached(rt.db, found.site_id));
  const settings = site && replaySettings(site.settings);
  if (!settings?.enabled) return "stop";
  const max = dailyBytes(settings.monthlyLimit);
  if (Number(found!.day_bytes ?? 0) >= max) return "stop";
  const together = rt.replay!.monthlyMax;
  if (together === 0 || (together !== undefined && (await bytesOfAll(rt.db, today)) >= dailyBytes(together))) return "stop";
  const data = compressed ? body : await gzip(body);
  const room = await rt.db.run(
    `INSERT INTO replay_days (site_id, day, bytes) VALUES (?, ?, ?)
     ON CONFLICT (site_id, day) DO UPDATE SET bytes = replay_days.bytes + excluded.bytes WHERE replay_days.bytes < ?`,
    [site!.id, today, data.length, max],
  );
  if (!room.changes) return "stop";
  // Checked again in the same statement that counts the part, so that parts sent together can't pass a limit.
  const row = await rt.db.first<{ parts: number }>(
    `UPDATE replay_recordings SET parts = parts + 1, bytes = bytes + ?, last_at = ?, pages = pages + ?, clicks = clicks + ?, errors = errors + ?, rage = rage + ?, dead = dead + ?
     WHERE id = ? AND deleted_at IS NULL AND parts < ? AND bytes < ? RETURNING parts`,
    [data.length, now, counts.pages, counts.clicks, counts.errors, counts.rage, counts.dead, id, MAX_PARTS, MAX_BYTES],
  );
  if (!row) return "stop";
  await store.put(partKey(rt, site!.id, id, Number(row.parts)), data);
  return "ok";
}

/** A part's bytes, or null when it's missing. They came from a browser: gzip and JSON are only what they should be. */
export async function readPart(rt: Runtime, siteId: string, id: string, part: number): Promise<Uint8Array | null> {
  return (await rt.replay?.store?.get(partKey(rt, siteId, id, part))) ?? null;
}

// ---- the month's limit ------------------------------------------------------------

export async function recordedThisMonth(db: Database, siteId: string, now: number): Promise<number> {
  const row = await db.first<{ n: number }>("SELECT COALESCE(SUM(ordinary + matters - removed), 0) AS n FROM replay_days WHERE site_id = ? AND day >= ? AND day <= ?", [
    siteId,
    `${dayOf(now).slice(0, 7)}-01`,
    dayOf(now),
  ]);
  return Number(row?.n ?? 0);
}

/**
 * What all websites together recorded this month, for REPLAY_MONTHLY_MAX. The list of websites lets the database use the
 * table's key, website by website, instead of reading every row.
 */
async function recordedByAll(db: Database, now: number): Promise<number> {
  const row = await db.first<{ n: number }>("SELECT COALESCE(SUM(ordinary + matters - removed), 0) AS n FROM replay_days WHERE site_id IN (SELECT id FROM sites) AND day >= ? AND day <= ?", [
    `${dayOf(now).slice(0, 7)}-01`,
    dayOf(now),
  ]);
  return Number(row?.n ?? 0);
}
/** What all websites together uploaded on a day. */
async function bytesOfAll(db: Database, day: string): Promise<number> {
  const row = await db.first<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM replay_days WHERE site_id IN (SELECT id FROM sites) AND day = ?", [day]);
  return Number(row?.n ?? 0);
}

/** A recording nobody would miss: no payment, checkout, goal, error or rage click. */
const ORDINARY = "paid = 0 AND checkout = 0 AND goals = 0 AND errors = 0 AND rage = 0";

/** Marks which visits paid, reached a checkout or a goal. A payment can arrive days after the visit. */
export async function markVisits(db: Database, siteId: string, settings: ReplaySettings, from: number, to: number): Promise<void> {
  const checkout = checkoutSql(settings, "replay_recordings.site_id", "replay_recordings.session_id");
  const scope = "site_id = ? AND started_at >= ? AND started_at <= ? AND deleted_at IS NULL";
  // Each only writes the rows that change.
  await db.run(
    `UPDATE replay_recordings SET paid = 1 WHERE ${scope} AND paid = 0
       AND EXISTS (SELECT 1 FROM payments p WHERE p.site_id = replay_recordings.site_id AND p.visitor_id = replay_recordings.visitor_id
                     AND p.last_session_id = replay_recordings.session_id AND p.type = 'new')`,
    [siteId, from, to],
  );
  await db.run(`UPDATE replay_recordings SET checkout = 1 WHERE ${scope} AND checkout = 0 AND ${checkout.sql}`, [siteId, from, to, ...checkout.params]);
  await db.run(
    `UPDATE replay_recordings SET goals = (SELECT s.goals FROM sessions s WHERE s.id = replay_recordings.session_id)
      WHERE ${scope} AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = replay_recordings.session_id AND s.goals > replay_recordings.goals)`,
    [siteId, from, to],
  );
}

/** Looked at per attempt to make room. */
const CANDIDATES = 200;
const FULL_MS = 10 * 60_000;
const fullJob = (siteId: string) => `replay-full:${siteId}`;

/** Deletes some of the month's oldest ordinary recordings, about 1% of the limit. False when it found none. */
async function makeRoom(rt: Runtime, site: Site, settings: ReplaySettings, now: number, tries = 3): Promise<boolean> {
  // Looking for them reads a lot. When there were none, they aren't looked for again for a while.
  const failed = await rt.db.first<{ last_run_at: number }>("SELECT last_run_at FROM jobs WHERE name = ?", [fullJob(site.id)]);
  if (failed && now - Number(failed.last_run_at) < FULL_MS) return false;
  const month = Date.parse(`${dayOf(now).slice(0, 7)}-01T00:00:00Z`);
  const ordinary = (from: number, to: number, limit: number) =>
    rt.db.all<{ id: string; started_at: number }>(
      `SELECT id, started_at FROM replay_recordings WHERE site_id = ? AND deleted_at IS NULL AND started_at >= ? AND started_at <= ? AND last_at < ? AND ${ORDINARY}
       ORDER BY started_at LIMIT ?`,
      [site.id, from, to, now - SESSION_TIMEOUT, limit],
    );
  let rows = await ordinary(month, now, CANDIDATES);
  if (rows.length) {
    // One of them may have paid since the scheduled job last looked.
    const [from, to] = [Number(rows[0].started_at), Number(rows[rows.length - 1].started_at)];
    await markVisits(rt.db, site.id, settings, from, to);
    rows = await ordinary(from, to, Math.min(40, Math.ceil(Math.min(settings.monthlyLimit, rt.replay?.monthlyMax ?? Infinity) / 100)));
  }
  if (!rows.length) {
    await rt.db.run("INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at", [fullJob(site.id), now]);
    return false;
  }
  const freed = await markWhere(rt.db, `site_id = ? AND id IN (${rows.map(() => "?").join(", ")})`, [site.id, ...rows.map((r) => r.id)], now);
  // None: another visit took the same ones at this moment, and their room with them.
  return freed.length > 0 || (tries > 1 && makeRoom(rt, site, settings, now, tries - 1));
}

/**
 * Marks recordings as deleted and takes them off the month. What the UPDATE returns is counted, so that a recording
 * deleted twice at the same moment gives its room back once.
 */
async function markWhere(db: Database, where: string, params: (string | number)[], now = Date.now()): Promise<Marked[]> {
  const rows = await db.all<Marked & { started_at: number }>(`UPDATE replay_recordings SET ${DELETED} WHERE deleted_at IS NULL AND ${where} RETURNING id, site_id, parts, started_at`, [now, ...params]);
  const days = new Map<string, { siteId: string; day: string; n: number }>();
  for (const r of rows) {
    const day = dayOf(Number(r.started_at));
    const key = `${r.site_id} ${day}`;
    days.set(key, { siteId: r.site_id, day, n: (days.get(key)?.n ?? 0) + 1 });
  }
  const back: Statement[] = [...days.values()].map((d) => ({ sql: "UPDATE replay_days SET removed = removed + ? WHERE site_id = ? AND day = ?", params: [d.n, d.siteId, d.day] }));
  for (let i = 0; i < back.length; i += 50) await db.batch(back.slice(i, i + 50));
  return rows;
}

export interface ReplayUsage {
  recordings: number;
  bytes: number;
  /** Counted towards the limit this month. */
  month: number;
  monthlyLimit: number;
  /** The month's limit is reached: only visits that matter are recorded, in place of ordinary ones, until none are left. */
  full: boolean;
  replacing: boolean;
  /** Today's share for ordinary visits is used up. */
  fullToday: boolean;
  /** Today's uploads reached their limit: nothing more is stored until tomorrow (UTC). */
  stoppedToday: boolean;
  /** The same for all websites together, when REPLAY_MONTHLY_MAX is set. */
  together: { month: number; monthlyLimit: number; full: boolean; stoppedToday: boolean } | null;
}

export async function replayUsage(db: Database, site: Site, now = Date.now(), monthlyMax?: number): Promise<ReplayUsage> {
  const { monthlyLimit } = replaySettings(site.settings);
  const [all, month, today, spare, monthOfAll, todayOfAll] = await Promise.all([
    db.first<{ n: number; bytes: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM replay_recordings WHERE site_id = ? AND deleted_at IS NULL", [site.id]),
    recordedThisMonth(db, site.id, now),
    db.first<{ ordinary: number; bytes: number }>("SELECT ordinary, bytes FROM replay_days WHERE site_id = ? AND day = ?", [site.id, dayOf(now)]),
    db.first(`SELECT 1 AS yes FROM replay_recordings WHERE site_id = ? AND deleted_at IS NULL AND started_at >= ? AND ${ORDINARY} LIMIT 1`, [
      site.id,
      Date.parse(`${dayOf(now).slice(0, 7)}-01T00:00:00Z`),
    ]),
    monthlyMax === undefined ? 0 : recordedByAll(db, now),
    monthlyMax === undefined ? 0 : bytesOfAll(db, dayOf(now)),
  ]);
  const full = month >= monthlyLimit;
  const together = monthlyMax === undefined ? null : { month: monthOfAll, monthlyLimit: monthlyMax, full: monthOfAll >= monthlyMax, stoppedToday: todayOfAll >= dailyBytes(monthlyMax) };
  return {
    recordings: Number(all?.n ?? 0),
    bytes: Number(all?.bytes ?? 0),
    month,
    monthlyLimit,
    full,
    replacing: (full || !!together?.full) && !!spare && monthlyMax !== 0,
    fullToday: Number(today?.ordinary ?? 0) >= dailyMax(monthlyLimit),
    stoppedToday: Number(today?.bytes ?? 0) >= dailyBytes(monthlyLimit),
    together,
  };
}

// ---- deleting -----------------------------------------------------------------------

/**
 * Deleting takes steps. First the row is marked, which hides the recording, stops its upload and forgets whose it was.
 * Then the scheduled job deletes the files: if storage is down for a while, the row still says what to delete. The row
 * goes a day later, so that a visit still going on doesn't start a new recording. The parameter is the time.
 */
const DELETED = "deleted_at = ?, visitor_id = '', entry_page = NULL";

/** Recordings and heatmap pictures of a website: their files are deleted by the scheduled job. */
export const deleteSiteRecordings = (siteId: string, now = Date.now()): Statement[] => [
  { sql: `UPDATE replay_recordings SET ${DELETED} WHERE site_id = ? AND deleted_at IS NULL`, params: [now, siteId] },
  { sql: "UPDATE heat_pictures SET deleted_at = ?, session_id = '', visitor_id = '' WHERE site_id = ? AND deleted_at IS NULL", params: [now, siteId] },
];

type Marked = { id: string; site_id: string; parts: number };

/** Files deleted per run. S3 takes one request per file, and a Worker may make 50 requests per run on the free plan. */
const deleteBudget = (rt: Runtime) => (rt.replay?.kind === "r2" ? 20_000 : rt.platform === "cloudflare" ? 40 : 500);

/** The last `count` files of a recording. */
const lastParts = (rt: Runtime, r: Marked, count: number) => Array.from({ length: count }, (_, i) => partKey(rt, r.site_id, r.id, Number(r.parts) - i));

/** Deletes files right away. What this doesn't reach, or an upload under way still adds, the scheduled job gets. */
function deleteSoon(rt: Runtime, rows: Marked[]) {
  const keys = rows.slice(0, 50).flatMap((r) => lastParts(rt, r, Number(r.parts)));
  if (keys.length && rt.replay?.store) rt.waitUntil(rt.replay.store.delete(keys.slice(0, deleteBudget(rt))).catch((err) => console.error("[openrev] deleting recordings:", err)));
}

async function deleteWhere(rt: Runtime, where: string, params: (string | number)[]): Promise<number> {
  const rows = await markWhere(rt.db, where, params);
  deleteSoon(rt, rows);
  return rows.length;
}

/** With the pictures of pages, for heatmaps, that the same visit made. */
export async function deleteRecording(rt: Runtime, siteId: string, id: string): Promise<boolean> {
  await deletePictures(rt.db, "site_id = ? AND session_id IN (SELECT session_id FROM replay_recordings WHERE id = ? AND site_id = ? AND deleted_at IS NULL)", [siteId, id, siteId]);
  return (await deleteWhere(rt, "id = ? AND site_id = ?", [id, siteId])) > 0;
}

/** With all pictures of pages and the page views that are still kept with their visitor. Heatmaps' totals stay. */
export async function deleteAllRecordings(rt: Runtime, siteId: string): Promise<number> {
  await deleteAllPictures(rt.db, siteId);
  await rt.db.run("DELETE FROM heat_views WHERE site_id = ?", [siteId]);
  return deleteWhere(rt, "site_id = ?", [siteId]);
}

/** Deletes every recording of these visitors (up to 40). Call it before their sessions are deleted. */
export async function deleteVisitorRecordings(rt: Runtime, siteId: string, visitorIds: string | string[]): Promise<number> {
  const ids = [visitorIds].flat();
  const own = `visitor_id IN (${ids.map(() => "?").join(", ")})`;
  const theirs = `site_id = ? AND (${own} OR session_id IN (SELECT id FROM sessions WHERE site_id = ? AND ${own}))`;
  const params = [siteId, ...ids, siteId, ...ids];
  // What heatmaps have of them. The totals name nobody.
  await rt.db.run(`DELETE FROM heat_views WHERE ${theirs}`, params);
  await deletePictures(rt.db, theirs, params);
  return deleteWhere(rt, theirs, params);
}

/** An upload that began before the row was marked has ended by then. */
export const UPLOAD_MS = 2 * 60_000;

/** Deletes the files of marked recordings. Returns how many recordings lost their last file. */
export async function purgeRecordings(rt: Runtime, now = Date.now()): Promise<number> {
  const { db } = rt;
  const store = rt.replay?.store;
  if (!store) return 0;
  const rows = await db.all<Marked>("SELECT id, site_id, parts FROM replay_recordings WHERE deleted_at IS NOT NULL AND deleted_at < ? AND parts > 0 ORDER BY deleted_at LIMIT 500", [now - UPLOAD_MS]);
  let left = deleteBudget(rt);
  const whole: Marked[] = [];
  for (const r of rows) {
    if (Number(r.parts) > left) break;
    left -= Number(r.parts);
    whole.push(r);
  }
  if (!whole.length && rows.length) {
    // One with more files than a run deletes: from the last one down, and the row keeps how far it got. Unless another
    // run that overlaps got there first: both deleted the same files, which count once.
    await store.delete(lastParts(rt, rows[0], left));
    await db.run("UPDATE replay_recordings SET parts = ? WHERE id = ? AND parts = ?", [Number(rows[0].parts) - left, rows[0].id, Number(rows[0].parts)]);
    return 0;
  }
  await store.delete(whole.flatMap((r) => lastParts(rt, r, Number(r.parts))));
  for (let i = 0; i < whole.length; i += 90) {
    const ids = whole.slice(i, i + 90).map((r) => r.id);
    await db.run(`UPDATE replay_recordings SET parts = 0 WHERE id IN (${ids.map(() => "?").join(", ")})`, ids);
  }
  return whole.length;
}

/** The website the next run begins with: its place in the list. */
const TURN = "replay-turn";
/** A Worker on Cloudflare's free plan has 50 queries for all jobs of a run. This takes 6, and 4 per website. */
const SITES_PER_RUN = 4;

/**
 * Marks recent visits, and recordings older than their website keeps them (or than RETENTION_DAYS), and deletes the
 * rows of those without files. Also runs without storage, when it was set up once.
 */
export async function maintainRecordings(rt: Runtime, now = Date.now()): Promise<void> {
  await rt.db.run("DELETE FROM replay_recordings WHERE deleted_at IS NOT NULL AND deleted_at < ? AND parts = 0", [now - 86_400_000]);
  await rt.db.run("DELETE FROM jobs WHERE name LIKE 'replay-full:%' AND last_run_at < ?", [now - FULL_MS]);
  await rt.db.run("DELETE FROM replay_days WHERE day < ?", [dayOf(now - 62 * 86_400_000)]);
  // Only websites that ever saved replay settings can have recordings. On Cloudflare some per run, and elsewhere all,
  // beginning with another one each time, so that all get their turn when a run is cut short.
  const all = await rt.db.all<{ id: string; settings: string }>(`SELECT id, settings FROM sites WHERE settings LIKE '%"replay"%' ORDER BY id`);
  let sites = all;
  if (all.length > 1) {
    const start = (Number(await getInstanceValue(rt.db, TURN)) || 0) % all.length;
    const room = rt.platform === "cloudflare" ? Math.max(1, Math.min(SITES_PER_RUN, Math.floor((queriesLeft(rt) - 1) / 4))) : all.length;
    const some = room < all.length;
    await setInstanceValue(rt.db, TURN, String((start + (some ? room : 1)) % all.length));
    sites = [...all.slice(start), ...all.slice(0, start)].slice(0, room);
  }
  for (const row of sites) {
    const settings = replaySettings(parseSettings(row.settings));
    const days = Math.min(settings.keepDays, rt.config.retentionDays && rt.config.retentionDays > 0 ? rt.config.retentionDays : Infinity);
    await rt.db.run(`UPDATE replay_recordings SET ${DELETED} WHERE site_id = ? AND deleted_at IS NULL AND started_at < ?`, [now, row.id, now - days * 86_400_000]);
    if (settings.enabled) await markVisits(rt.db, row.id, settings, now - 3 * 86_400_000, now);
  }
}

/** Another server may have gone on recording for a moment after a website was deleted. Reads every row: once a day. */
export async function deleteLeftoverRecordings(db: Database, now = Date.now()): Promise<void> {
  await db.run(`UPDATE replay_recordings SET ${DELETED} WHERE deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM sites w WHERE w.id = replay_recordings.site_id)`, [now]);
  await deletePictures(db, "NOT EXISTS (SELECT 1 FROM sites w WHERE w.id = heat_pictures.site_id)", [], now);
}
