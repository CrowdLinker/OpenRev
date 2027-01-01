import type { Runtime } from "../context";
import { queriesLeft } from "../db/query-budget";
import type { Database, Statement } from "../db/types";
import { fromBase64, hmac, toBase64 } from "../lib/crypto";
import { reachedTenths } from "../lib/reached";
import { startOfLocalDay } from "../lib/time";
import { countedPath, deletePictures, deviceOf, pictureRules, pictureWanted, type Device } from "./heat-pictures";
import type { IncomingEvent, RequestMeta } from "./ingest";
import { getSecret } from "./instance";
import { eligibleVisit, inSample, openPath, replaySettings, type StartInput } from "./replay";
import type { Site } from "./sites";

/**
 * Heatmaps: where people click on a page, how far they scroll, and where they click in vain, split by visitors who
 * bought and those who didn't. They need no recordings.
 *
 * A page view sends one small summary, which is kept as a row for a week (`heat_views`): by then most of those who buy
 * have. Then it's added to the page's totals for the day (`heat_totals`), which name nobody, and deleted.
 * They're drawn over a picture of the page: its HTML with everything hidden as in recordings, in object storage.
 */

const DAY = 86_400_000;
/** Page views per website and day. On busy websites a share of the visits is enough for that, spread over the day. */
export const DAILY_VIEWS = 1000;
/** A visitor who buys within these days after a page view counts as a buyer. Fewer with a shorter RETENTION_DAYS. */
export const WAIT_DAYS = 7;
/** Different places per page view. Anyone can send one, so it's also kept small: these characters at most. */
const MAX_TARGETS = { click: 30, rage: 10, dead: 10 };
const MAX_DATA = 4000;
/** Rows of totals per website and day. Places that come after that count as "elsewhere". */
export const MAX_ROWS = 5000;
const MAX_VIEWS_PER_VISIT = 30;
/** A page view that couldn't be added to the totals for this long is deleted: nobody is kept with what they did for longer. */
export const GIVE_UP_DAYS = 14;
/** RETENTION_DAYS is a promise to delete: page views are kept with their visitor for no longer than that. */
const atMost = (days: number, retentionDays?: number) => (retentionDays && retentionDays > 0 ? Math.min(days, retentionDays) : days);
/** Totals are deleted after a year. */
export const KEEP_DAYS = 365;

export const KINDS = ["click", "rage", "dead"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * A place on a page: the way to an element from the nearest one with an id, or from the body, then `@` and the cell of
 * it that was clicked: "#plans>div:nth-of-type(2)>a@1.0/4.2" is column 1, row 0 of 4 by 2.
 */
const TARGET = /^(?:#[A-Za-z][\w-]{0,60}|body)(?:>[a-z][a-z0-9-]{0,40}:nth-of-type\([1-9]\d{0,3}\)){0,25}@[0-7]\.[0-7]\/[1-8]\.[1-8]$/;
export const isTarget = (x: unknown): x is string => typeof x === "string" && x.length <= 500 && TARGET.test(x);

// ---- which visits ---------------------------------------------------------------

interface DayRow {
  day: number;
  views: number;
  rate: number;
  full_at: number | null;
}

/** On the busiest days, still one visit in a thousand. */
const MIN_RATE = 0.1;

/**
 * The share of visits (percent) that gives about DAILY_VIEWS page views, from how the last day went. After days on which
 * nobody was measured it goes up: one crowded day mustn't switch heatmaps off for the quiet ones after it.
 */
export function nextRate(last: DayRow, today = Number(last.day) + DAY): number {
  const part = last.full_at ? Math.max(60_000, Number(last.full_at) - Number(last.day)) / DAY : 1;
  const all = Number(last.views) / (Number(last.rate) / 100) / Math.min(1, part);
  const quiet = Math.max(0, Math.round((today - Number(last.day)) / DAY) - 1);
  const rate = all > DAILY_VIEWS ? Math.max(MIN_RATE, Math.round((DAILY_VIEWS / all) * 10_000) / 100) : 100;
  return Math.min(100, rate * 10 ** quiet);
}

/** Per website, for some minutes: this server asks the database once, not for every page view. */
const rates = new Map<string, { until: number; rate: number }>();

async function rateToday(db: Database, site: Site, now: number): Promise<number> {
  const known = rates.get(site.id);
  if (known && known.until > now) return known.rate;
  const today = startOfLocalDay(site.timezone, now);
  const last = await db.first<DayRow>("SELECT day, views, rate, full_at FROM heat_days WHERE site_id = ? ORDER BY day DESC LIMIT 1", [site.id]);
  const rate = !last ? 100 : Number(last.day) < today ? nextRate(last, today) : Number(last.views) >= DAILY_VIEWS ? 0 : Number(last.rate);
  if (rates.size > 1000) rates.clear();
  rates.set(site.id, { until: Math.min(now + 5 * 60_000, today + DAY), rate });
  return rate;
}
export const forgetRates = () => rates.clear();

/**
 * Whether a page view should load the heatmap file, and the recorder for a picture of the page. addView and
 * startRecording decide for good.
 */
export async function heatWanted(rt: Runtime, site: Site, body: IncomingEvent, device: () => string | null, now = Date.now()): Promise<{ heat: boolean; picture: boolean }> {
  const no = { heat: false, picture: false };
  if ((body.type ?? "pageview") !== "pageview" || !replaySettings(site.settings).heatmaps) return no;
  const path = openPath(rt, site, body);
  if (path === null || !inSample(`${body.sessionId} heat`, await rateToday(rt.db, site, now))) return no;
  return { heat: true, picture: await pictureWanted(rt.db, site, path, deviceOf(device()), now, body.sessionId) };
}

// ---- taking them in ---------------------------------------------------------------

export interface ViewInput extends StartInput {
  /** Made up by the page: a page that's hidden and shown again sends its summary again. */
  view?: unknown;
  /** How far down the page was seen, in tenths of its height: 1 to 10. */
  depth?: unknown;
  click?: unknown;
  rage?: unknown;
  dead?: unknown;
}

/** [place, how often] pairs that are what they should be. */
function places(list: unknown, max: number): [string, number][] {
  if (!Array.isArray(list)) return [];
  const out = new Map<string, number>();
  for (const item of list.slice(0, max)) {
    if (Array.isArray(item) && isTarget(item[0]) && Number.isInteger(item[1]) && item[1] > 0) out.set(item[0], Math.min(50, (out.get(item[0]) ?? 0) + item[1]));
  }
  return [...out];
}

type ViewData = { depth: number } & Partial<Record<Kind, [string, number][]>>;

/**
 * What the heatmap file has to know before it measures anyone: whether it may, which parts of the page to say nothing
 * about, and on which pages to stop.
 */
export async function heatRules(rt: Runtime, input: StartInput, meta: RequestMeta & { optedOut: boolean }): Promise<{ ok: boolean; reason?: string; hide?: string[]; excludedPaths?: string[] }> {
  const visit = await eligibleVisit(rt, input, meta);
  if ("reason" in visit) return { ok: false, reason: visit.reason };
  if (!visit.settings.heatmaps) return { ok: false, reason: "off" };
  return { ok: true, hide: [...visit.settings.block, ...visit.settings.mask], excludedPaths: visit.excludedPaths };
}

/** Stores what one page view did, or the newer version of it. */
export async function addView(rt: Runtime, input: ViewInput, meta: RequestMeta & { optedOut: boolean }, now = Date.now()): Promise<{ ok: boolean; reason?: string }> {
  if (typeof input.view !== "string" || !/^[a-z0-9]{6,16}$/.test(input.view)) return { ok: false, reason: "invalid" };
  const visit = await eligibleVisit(rt, input, meta, now);
  if ("reason" in visit) return { ok: false, reason: visit.reason };
  const { site, session, settings } = visit;
  if (!settings.heatmaps) return { ok: false, reason: "off" };
  const { db } = rt;
  const path = await countedPath(db, site, session.id, visit.path);
  if (path === null) return { ok: false, reason: "no_page" };
  const data: ViewData = { depth: Math.max(1, Math.min(10, Math.round(Number(input.depth)) || 1)) };
  let size = 0;
  for (const kind of KINDS) {
    const list = places(input[kind], MAX_TARGETS[kind]).filter(([place]) => (size += place.length + 8) <= MAX_DATA);
    if (list.length) data[kind] = list;
  }
  const json = JSON.stringify(data);
  const known = await db.run("UPDATE heat_views SET data = ? WHERE session_id = ? AND view_id = ? AND site_id = ? AND path = ?", [json, session.id, input.view, site.id, path]);
  if (known.changes) return { ok: true };
  if (!inSample(`${session.id} heat`, await rateToday(db, site, now))) return { ok: false, reason: "not_sampled" };
  // The same id again for another page is made up: it must not take a place in the day each time.
  const mine = await db.first<{ n: number; same: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN view_id = ? THEN 1 ELSE 0 END), 0) AS same FROM heat_views WHERE session_id = ?", [input.view, session.id]);
  if (Number(mine?.same)) return { ok: false, reason: "invalid" };
  if (Number(mine?.n ?? 0) >= MAX_VIEWS_PER_VISIT) return { ok: false, reason: "limit" };
  const today = startOfLocalDay(site.timezone, now);
  const rate = rates.get(site.id)?.rate ?? 100;
  const room = await db.first<{ views: number }>(
    `INSERT INTO heat_days (site_id, day, views, rate) VALUES (?, ?, 1, ?)
     ON CONFLICT (site_id, day) DO UPDATE SET views = heat_days.views + 1 WHERE heat_days.views < ? RETURNING views`,
    [site.id, today, rate, DAILY_VIEWS],
  );
  if (!room) return { ok: false, reason: "limit" };
  // Only while the visit is still there: an erased visitor must not come back.
  const added = await db.run(
    `INSERT INTO heat_views (session_id, view_id, site_id, visitor_id, ts, day, path, device, data)
     SELECT s.id, ?, s.site_id, s.visitor_id, CAST(? AS BIGINT), CAST(? AS BIGINT), ?, ?, ? FROM sessions s WHERE s.id = ? AND s.site_id = ?
     ON CONFLICT (session_id, view_id) DO NOTHING`,
    [input.view, now, today, path, deviceOf(session.device), json, session.id, site.id],
  );
  if (!added.changes) {
    // Sent twice at the same moment, or the visit is gone.
    await db.run("UPDATE heat_days SET views = views - 1 WHERE site_id = ? AND day = ? AND views > 0", [site.id, today]);
    return { ok: false, reason: "no_visit" };
  }
  if (Number(room.views) >= DAILY_VIEWS) {
    await db.run("UPDATE heat_days SET full_at = ? WHERE site_id = ? AND day = ? AND full_at IS NULL", [now, site.id, today]);
    rates.delete(site.id);
  }
  return { ok: true };
}

// ---- the daily totals ---------------------------------------------------------------

interface ViewRow {
  session_id: string;
  view_id: string;
  path: string;
  device: Device;
  data: string;
  bought: number;
}

/**
 * Whether a page view's visitor paid, before it or up to `days` after. In the same query: D1 allows only so many.
 * Asked by visitor, not by visit: payments stay when old visits are deleted.
 */
const bought = (days: number) => `CASE WHEN EXISTS (SELECT 1 FROM payments p WHERE p.site_id = v.site_id AND p.visitor_id = v.visitor_id AND p.type <> 'refund' AND p.ts <= v.ts + ${Math.round(days * DAY)}) THEN 1 ELSE 0 END AS bought`;

interface Total {
  kind: string;
  target: string;
  buyers: number;
  others: number;
}

/** `view` counts page views, `depth` how many ended at each tenth of the page, the other kinds clicks per place. */
function* countsOf(data: string): Generator<[string, string, number]> {
  let view: Partial<ViewData> = {};
  try {
    view = JSON.parse(data) as ViewData;
  } catch {
    /* counts as a view */
  }
  yield ["view", "", 1];
  yield ["depth", String(view.depth ?? 1), 1];
  for (const kind of KINDS) for (const [target, n] of view[kind] ?? []) yield [kind, target, n];
}

/** The oldest page view that waited long enough. */
export const foldDue = (rt: Runtime, now: number): Statement => ({ sql: "SELECT 1 FROM heat_views WHERE ts < ? ORDER BY ts", params: [now - atMost(WAIT_DAYS, rt.config.retentionDays) * DAY] });

/** Page views and rows of totals in one go. On D1's Free plan all scheduled jobs together have 50 queries: this takes 7. */
const FOLD_VIEWS = 90;
const FOLD_ROWS = 96;
/** With more queries it goes on for this long. */
const FOLD_MS = 5000;
/** And leaves these to the other jobs. */
const LEAVE_QUERIES = 50;

/**
 * Adds page views that waited long enough to their day's totals: for FOLD_MS, or until there are none or too few queries
 * left. On D1's Free plan that's one go per run, and a run comes every 10 minutes.
 */
export async function foldAll(rt: Runtime, now = Date.now()): Promise<void> {
  const until = Date.now() + FOLD_MS;
  while ((await foldViews(rt, now)) && queriesLeft(rt) > LEAVE_QUERIES && Date.now() < until);
}

/**
 * One go of it. True when there may be more. Two at once would count the same views twice: the jobs table keeps another
 * run away for five minutes, longer than any run takes with the jobs before it.
 */
export async function foldViews(rt: Runtime, now = Date.now()): Promise<boolean> {
  const { db } = rt;
  const wait = atMost(WAIT_DAYS, rt.config.retentionDays);
  const before = now - wait * DAY;
  const first = await db.first<{ site_id: string; day: number }>("SELECT site_id, day FROM heat_views WHERE ts < ? ORDER BY ts LIMIT 1", [before]);
  if (!first) return false;
  const [siteId, day] = [first.site_id, Number(first.day)];
  const rows = await db.all<ViewRow>(`SELECT v.session_id, v.view_id, v.path, v.device, v.data, ${bought(wait)} FROM heat_views v WHERE v.site_id = ? AND v.day = ? AND v.ts < ? ORDER BY v.ts LIMIT ?`, [siteId, day, before, FOLD_VIEWS]);
  const totals = new Map<string, (string | number)[]>();
  const done: ViewRow[] = [];
  for (const row of rows) {
    const counts = [...countsOf(row.data)].map(([kind, target, n]) => ({ key: JSON.stringify([row.path, row.device, kind, target]), kind, target, n }));
    if (done.length && totals.size + counts.filter((c) => !totals.has(c.key)).length > FOLD_ROWS) break;
    done.push(row);
    for (const { key, kind, target, n } of counts) {
      const total = totals.get(key) ?? [siteId, day, row.path, row.device, kind, target, 0, 0];
      const at = Number(row.bought) ? 6 : 7;
      total[at] = Number(total[at]) + n;
      totals.set(key, total);
    }
  }
  const list = await withinLimit(db, siteId, day, totals);
  const statements: Statement[] = [];
  for (let i = 0; i < list.length; i += 12) {
    const part = list.slice(i, i + 12);
    statements.push({
      sql: `INSERT INTO heat_totals (site_id, day, path, device, kind, target, buyers, others) VALUES ${part.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
            ON CONFLICT (site_id, day, path, device, kind, target) DO UPDATE SET buyers = heat_totals.buyers + excluded.buyers, others = heat_totals.others + excluded.others`,
      params: part.flat(),
    });
  }
  for (let i = 0; i < done.length; i += 45) {
    const part = done.slice(i, i + 45);
    statements.push({ sql: `DELETE FROM heat_views WHERE ${part.map(() => "(session_id = ? AND view_id = ?)").join(" OR ")}`, params: part.flatMap((r) => [r.session_id, r.view_id]) });
  }
  // Together or not at all: a view is never counted twice.
  await db.batch(statements);
  return true;
}

/** A flood of made-up places can't fill the database: past the day's limit, only places it has already go on counting. */
async function withinLimit(db: Database, siteId: string, day: number, totals: Map<string, (string | number)[]>): Promise<(string | number)[][]> {
  const list = [...totals.values()];
  const stored = Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM heat_totals WHERE site_id = ? AND day = ?", [siteId, day]))?.n ?? 0);
  if (stored + list.length <= MAX_ROWS) return list;
  const known = new Set<string>();
  const targets = [...new Set(list.map((t) => String(t[5])).filter(isTarget))];
  for (let i = 0; i < targets.length; i += 90) {
    const part = targets.slice(i, i + 90);
    const rows = await db.all<{ path: string; device: string; kind: string; target: string }>(
      `SELECT path, device, kind, target FROM heat_totals WHERE site_id = ? AND day = ? AND target IN (${part.map(() => "?").join(", ")})`,
      [siteId, day, ...part],
    );
    for (const r of rows) known.add(JSON.stringify([r.path, r.device, r.kind, r.target]));
  }
  const kept = new Map<string, (string | number)[]>();
  let room = MAX_ROWS - stored;
  for (const [key, total] of totals) {
    const fits = !isTarget(total[5]) || known.has(key) || room-- > 0;
    const to = fits ? total : [...total.slice(0, 5), "", 0, 0];
    const id = fits ? key : JSON.stringify([total[2], total[3], total[4], ""]);
    const sum = kept.get(id);
    if (!sum) kept.set(id, [...to.slice(0, 6), total[6], total[7]]);
    else for (const at of [6, 7]) sum[at] = Number(sum[at]) + Number(total[at]);
  }
  return [...kept.values()];
}

/** Once a day: what's too old. */
export async function deleteOldHeat(rt: Runtime, now = Date.now()): Promise<void> {
  const kept = atMost(KEEP_DAYS, rt.config.retentionDays);
  await rt.db.run("DELETE FROM heat_totals WHERE day < ?", [now - kept * DAY]);
  await rt.db.run("DELETE FROM heat_views WHERE ts < ?", [now - atMost(GIVE_UP_DAYS, rt.config.retentionDays) * DAY]);
  await rt.db.run("DELETE FROM heat_days WHERE day < ?", [now - 30 * DAY]);
  // Asked for and never came, and pages nobody visits any more.
  await rt.db.run("DELETE FROM heat_pictures WHERE taken_at = 0 AND asked_at < ?", [now - 2 * DAY]);
  await deletePictures(rt.db, "taken_at > 0 AND taken_at < ?", [now - Math.min(kept, 90) * DAY], now);
}

// ---- reading ------------------------------------------------------------------------

export interface HeatRange {
  from: number;
  to: number;
}

export interface Heatmap {
  path: string;
  device: Device;
  views: { buyers: number; others: number };
  depth: Total[];
  places: Total[];
  picture: { id: string; taken_at: number } | null;
  devices: Record<Device, number>;
}

/** Recent page views read at once, to add to the totals: all that one page can have. And how many characters of them. */
const MAX_RECENT = DAILY_VIEWS * (WAIT_DAYS + 1);
const MAX_READ = 6_000_000;
/** Places in an answer, per kind. The rest is one more row, without a place. */
export const MAX_PLACES = 500;

export async function heatmap(db: Database, site: Site, path: string, device: Device, range: HeatRange, retentionDays?: number): Promise<Heatmap> {
  const scope = "site_id = ? AND path = ? AND day >= ? AND day < ?";
  const params = [site.id, path, startOfLocalDay(site.timezone, range.from), range.to];
  const [stored, recent, devices, recentDevices, picture] = await Promise.all([
    db.all<Total>(`SELECT kind, target, SUM(buyers) AS buyers, SUM(others) AS others FROM heat_totals WHERE ${scope} AND device = ? GROUP BY kind, target ORDER BY SUM(buyers) + SUM(others) DESC LIMIT 3000`, [...params, device]),
    db.all<Pick<ViewRow, "data" | "bought">>(
      `SELECT v.data, ${bought(atMost(WAIT_DAYS, retentionDays))} FROM
         (SELECT site_id, visitor_id, ts, data, SUM(LENGTH(data)) OVER (ORDER BY ts DESC, session_id, view_id) AS so_far FROM heat_views WHERE ${scope} AND device = ?) v
        WHERE v.so_far <= ${MAX_READ} ORDER BY v.ts DESC LIMIT ${MAX_RECENT}`,
      [...params, device],
    ),
    db.all<{ device: Device; n: number }>(`SELECT device, SUM(buyers + others) AS n FROM heat_totals WHERE ${scope} AND kind = 'view' GROUP BY device`, params),
    db.all<{ device: Device; n: number }>(`SELECT device, COUNT(*) AS n FROM heat_views WHERE ${scope} GROUP BY device`, params),
    db.first<{ id: string; taken_at: number }>("SELECT id, taken_at FROM heat_pictures WHERE site_id = ? AND path = ? AND device = ? AND rules = ? AND taken_at > 0 AND deleted_at IS NULL ORDER BY taken_at DESC LIMIT 1", [site.id, path, device, await pictureRules(site)]),
  ]);
  const totals = new Map<string, Total>();
  const add = (kind: string, target: string, buyers: number, others: number) => {
    const total = totals.get(`${kind} ${target}`) ?? { kind, target, buyers: 0, others: 0 };
    total.buyers += buyers;
    total.others += others;
    totals.set(`${kind} ${target}`, total);
  };
  for (const row of stored) add(row.kind, row.target, Number(row.buyers), Number(row.others));
  for (const row of recent) {
    const buyer = !!Number(row.bought);
    for (const [kind, target, n] of countsOf(row.data)) add(kind, target, buyer ? n : 0, buyer ? 0 : n);
  }
  const all = [...totals.values()];
  const views = totals.get("view ");
  const perDevice: Record<Device, number> = { desktop: 0, mobile: 0, tablet: 0 };
  for (const row of [...devices, ...recentDevices]) perDevice[deviceOf(row.device)] += Number(row.n);
  return {
    path,
    device,
    views: { buyers: views?.buyers ?? 0, others: views?.others ?? 0 },
    depth: all.filter((t) => t.kind === "depth"),
    places: KINDS.flatMap((kind) => mostUsed(all.filter((t) => t.kind === kind))),
    picture: picture ? { id: picture.id, taken_at: Number(picture.taken_at) } : null,
    devices: perDevice,
  };
}

/** The places with the most clicks first, and the others as one. */
function mostUsed(places: Total[]): Total[] {
  places.sort((a, b) => b.buyers + b.others - a.buyers - a.others);
  const rest = places.slice(MAX_PLACES);
  const sum = (of: "buyers" | "others") => rest.reduce((n, t) => n + t[of], 0);
  return rest.length ? [...places.slice(0, MAX_PLACES), { kind: rest[0].kind, target: "", buyers: sum("buyers"), others: sum("others") }] : places;
}

/** The pages with the most page views measured. */
export async function heatPages(db: Database, site: Site, range: HeatRange): Promise<{ path: string; views: number }[]> {
  const params = [site.id, startOfLocalDay(site.timezone, range.from), range.to];
  const rows = await db.all<{ path: string; views: number }>(
    `SELECT path, SUM(n) AS views FROM (
       SELECT path, buyers + others AS n FROM heat_totals WHERE site_id = ? AND day >= ? AND day < ? AND kind = 'view'
       UNION ALL SELECT path, 1 AS n FROM heat_views WHERE site_id = ? AND day >= ? AND day < ?) t
     GROUP BY path ORDER BY SUM(n) DESC, path LIMIT 100`,
    [...params, ...params],
  );
  return rows.map((r) => ({ path: r.path, views: Number(r.views) }));
}

/**
 * What a phone asks for a page by, as a page's address can have someone's email address in it. It's the path, encrypted so that
 * only this OpenRev can read it. The same path always gets the same one, so a list that's loaded again has the same rows.
 */
export async function pageId(rt: Runtime, site: Site, path: string): Promise<string> {
  const { raw, key } = await pageKey(rt, site);
  const iv = (await hmac("SHA-256", raw, path)).slice(0, 12);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, new TextEncoder().encode(path)));
  return toBase64(new Uint8Array([...iv, ...data])).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The path behind it, or null for anything that isn't from here. */
export async function pageOfId(rt: Runtime, site: Site, id: string): Promise<string | null> {
  try {
    const bytes = fromBase64(id);
    const { key } = await pageKey(rt, site);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) as BufferSource }, key, bytes.slice(12) as BufferSource));
  } catch {
    return null;
  }
}

async function pageKey(rt: Runtime, site: Site) {
  const raw = await hmac("SHA-256", await getSecret(rt), `heatmap-page:${site.id}`);
  return { raw, key: await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]) };
}

// ---- answering ------------------------------------------------------------------------

/** What to show of a heatmap. `revenue`: whoever asks can see revenue. */
export interface HeatQuestion {
  range: HeatRange;
  path: string;
  device: Device;
  revenue: boolean;
}

/** Without `buyers` for someone who can't see revenue: who bought is revenue data. Then `all` is all there is. */
type Counted<T> = Omit<T, "buyers" | "others"> & { all: number; buyers?: number };
const counted =
  (revenue: boolean) =>
  <T extends { buyers: number; others: number }>({ buyers, others, ...rest }: T): Counted<T> => ({ ...rest, all: buyers + others, ...(revenue ? { buyers } : {}) });

const isOn = (site: Site) => replaySettings(site.settings).heatmaps;

/** One page's heatmap for the dashboard, and what the totals below are made of. */
export async function heatAnswer(rt: Runtime, site: Site, ask: HeatQuestion) {
  const map = await heatmap(rt.db, site, ask.path.slice(0, 2048), ask.device, ask.range, rt.config.retentionDays);
  const count = counted(ask.revenue);
  return { on: isOn(site), ...map, views: count(map.views), depth: map.depth.map(count), places: map.places.map(count) };
}

export async function heatPagesAnswer(rt: Runtime, site: Site, range: HeatRange) {
  return { on: isOn(site), pages: await heatPages(rt.db, site, range) };
}

/** With fewer page views, one visitor changes the picture. As for page speed (FEW_SAMPLES). */
export const FEW_VIEWS = 50;
/** Places per kind in the totals. */
export const TOP_PLACES = 20;

export const OFF = "Heatmaps are off for this website, so nothing is measured now. Any numbers here are from before. An owner or admin can turn them on in OpenRev under Settings → Session replay.";

/**
 * The numbers behind the heatmaps without the pictures, for the API and assistants: the pages that were measured, or with
 * `path` one page on one device. The same counts as in the dashboard, with fewer places.
 */
export async function heatTotals(rt: Runtime, site: Site, ask: Omit<HeatQuestion, "path"> & { path?: string | null }) {
  const off = isOn(site) ? {} : { message: OFF };
  if (!ask.path) {
    const { on, pages } = await heatPagesAnswer(rt, site, ask.range);
    return { on, ...off, pages: pages.map(({ path, views }) => ({ path, page_views: views, few: views < FEW_VIEWS })) };
  }
  const { on, path, device, devices, views, depth, places } = await heatAnswer(rt, site, { ...ask, path: ask.path });
  const saw = reachedTenths(depth, (d) => d.all);
  const buyersSaw = reachedTenths(depth, (d) => d.buyers ?? 0);
  const total = (list: { all: number; buyers?: number }[]) => ({
    all: list.reduce((sum, p) => sum + p.all, 0),
    ...(ask.revenue ? { buyers: list.reduce((sum, p) => sum + (p.buyers ?? 0), 0) } : {}),
  });
  const clicks = (kind: Kind) => {
    const all = places.filter((p) => p.kind === kind);
    // A row without a place has the clicks on places that weren't kept apart.
    const top = all.filter((p) => p.target).slice(0, TOP_PLACES);
    return { ...total(all), places: top.map(({ kind: _kind, target, ...n }) => ({ place: target, ...n })), elsewhere: total(all.filter((p) => !top.includes(p))) };
  };
  return {
    on,
    ...off,
    path,
    device,
    page_views: views,
    few: views.all < FEW_VIEWS,
    ...(ask.revenue ? { few_buyers: (views.buyers ?? 0) < FEW_VIEWS } : {}),
    devices,
    scroll: views.all ? saw.map((share, i) => ({ down: i * 10, share, ...(ask.revenue ? { share_of_buyers: views.buyers ? buyersSaw[i] : null } : {}) })) : [],
    clicks: clicks("click"),
    rage_clicks: clicks("rage"),
    dead_clicks: clicks("dead"),
  };
}
