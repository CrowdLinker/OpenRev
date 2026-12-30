import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { queriesLeft } from "../db/query-budget";
import type { AdPostback } from "../lib/apple-postbacks";
import { decryptString, encryptString } from "../lib/crypto";
import { isValidClientId } from "../lib/ids";
import { askApple, isAppleToken, isMetaKey, NO_SOURCE, openMeta, playSource, type InstallSource, type SealedMeta } from "../lib/install-source";
import { RateLimiter } from "../lib/rate-limit";
import { getSecret } from "./instance";
import { VISIT_EXISTS } from "./payments";
import type { Site } from "./sites";
import type { StatsQuery } from "./stats";

const MINUTE = 60_000;
const DAY = 86_400_000;
/** An app is an update, not an install, when its last update is this much later than its install. */
const UPDATE_GAP = 10 * MINUTE;
/** How long an app may say that its visitor turned out to be someone the website knows. */
const MOVE_WINDOW = 2 * DAY;
const APPLE_TOKEN_LIFE = DAY;
/** How long Meta's encrypted part waits for a key. */
const SEALED_LIFE = 90 * DAY;

/** What the app SDKs send with an `install` event. Times in milliseconds. */
export interface IncomingInstall {
  /** Made once per install, and sent again when the app's visitor changes. */
  id?: unknown;
  installedAt?: unknown;
  updatedAt?: unknown;
  /** This person had the app before, on this device or another one. */
  reinstall?: unknown;
  /** Google Play's install referrer, as it is. */
  referrer?: unknown;
  clickedAt?: unknown;
  /** From Apple's AdServices, when the app turned Apple Ads on. */
  appleToken?: unknown;
}

const time = (v: unknown, now: number): number | null => (typeof v === "number" && v > Date.UTC(2008, 0, 1) && v < now + DAY ? Math.round(v) : null);

interface InstallInput {
  visitorId: string;
  isNewVisitor: boolean;
  appId: string;
  os: string | null;
  now: number;
}

export type ReadInstall =
  | { reason: string }
  /** Recorded before. `move` writes that the visitor changed since. */
  | { known: true; move: Statement[] }
  | { known: false; insert: (sessionId: string) => Statement; appleToken: string | null; id: string };

const SOURCE_COLUMNS = ["basis", "source", "ad_platform", "campaign_id", "campaign", "ad_group_id", "ad_group", "ad_id", "ad", "interaction"] as const;
const sourceValues = (s: InstallSource) => SOURCE_COLUMNS.map((c) => s[c]);

/** The visit whose link carried this visitor into the app: the last one with a source, as for payments. */
async function websiteSource(db: Database, site: Site, visitorId: string): Promise<InstallSource | null> {
  const visit = await db.first<{ source: string | null; utm_campaign: string | null }>(
    `SELECT source, utm_campaign FROM sessions WHERE site_id = ? AND visitor_id = ? AND COALESCE(browser, '') <> 'App'
     ORDER BY CASE WHEN channel = 'Direct' THEN 1 ELSE 0 END, started_at DESC LIMIT 1`,
    [site.id, visitorId],
  );
  return visit ? { ...NO_SOURCE, basis: "website", source: visit.source ?? "Direct", campaign: visit.utm_campaign } : null;
}

/** What Google Play's referrer says, with Meta's part of it opened if the website has the key. */
async function referrerSource(rt: Runtime, site: Site, referrer: unknown): Promise<{ source: InstallSource; sealed: SealedMeta | null }> {
  if (typeof referrer !== "string" || !referrer) return { source: NO_SOURCE, sealed: null };
  const { source, sealed } = playSource(referrer);
  const opened = sealed ? await openMeta(sealed, await metaKeys(rt, site.id)) : null;
  return opened ? { source: opened, sealed: null } : { source, sealed };
}

/** Checks an app's `install` event and finds its source, without writing anything yet. */
export async function readInstall(rt: Runtime, site: Site, body: IncomingInstall | undefined, input: InstallInput): Promise<ReadInstall> {
  if (!body || typeof body !== "object" || !isValidClientId(body.id)) return { reason: "invalid_install" };
  const { db } = rt;
  const { now, visitorId } = input;
  const id = body.id;

  const before = await db.first<{ visitor_id: string; ts: number; basis: string }>("SELECT visitor_id, ts, basis FROM installs WHERE site_id = ? AND id = ?", [site.id, id]);
  if (before) {
    const move: Statement[] = [];
    if (now - Number(before.ts) > MOVE_WINDOW) return { known: true, move };
    // A link from the website opened the app after the install was sent, and says who the visitor is. Without cookies the
    // visitor's id changes every day by itself.
    const moved = before.visitor_id !== visitorId && !site.settings.cookieless;
    if (moved) {
      move.push({
        sql: "UPDATE installs SET app_visitor_id = COALESCE(app_visitor_id, visitor_id), visitor_id = ? WHERE site_id = ? AND id = ?",
        params: [visitorId, site.id, id],
      });
    }
    if (before.basis === "none") {
      // Google Play can be too busy to answer when the app is first opened.
      const { source, sealed } = await referrerSource(rt, site, body.referrer);
      const found = source.basis === "none" && moved ? await websiteSource(db, site, visitorId) : source;
      if (found && found.basis !== "none") {
        // Unless Apple named an ad meanwhile.
        move.push({
          sql: `UPDATE installs SET ${SOURCE_COLUMNS.map((c) => `${c} = ?`).join(", ")}, clicked_at = ?, sealed = ? WHERE site_id = ? AND id = ? AND basis = 'none'`,
          params: [...sourceValues(found), found.interaction ? time(body.clickedAt, now) : null, sealed ? JSON.stringify(sealed) : null, site.id, id],
        });
      }
    }
    return { known: true, move };
  }

  const installedAt = time(body.installedAt, now);
  const updatedAt = time(body.updatedAt, now);
  // The app was there already, and an update brought the SDK.
  if (installedAt && updatedAt && updatedAt - installedAt > UPDATE_GAP) return { reason: "not_an_install" };
  const kind = body.reinstall === true ? "reinstall" : "install";

  const { source: named, sealed } = await referrerSource(rt, site, body.referrer);
  const source = (named.basis === "none" && !input.isNewVisitor && (await websiteSource(db, site, visitorId))) || named;
  const appleToken = isAppleToken(body.appleToken) ? body.appleToken : null;

  return {
    known: false,
    id,
    appleToken,
    insert: (sessionId) => ({
      sql: `INSERT INTO installs (site_id, id, visitor_id, session_id, ts, app_id, os, kind, ${SOURCE_COLUMNS.join(", ")}, clicked_at, apple_token, sealed, try_at)
            SELECT ?, ?, ?, ?, CAST(? AS BIGINT), ?, ?, ?, ${SOURCE_COLUMNS.map(() => "?").join(", ")}, CAST(? AS BIGINT), ?, ?, CAST(? AS BIGINT) WHERE ${VISIT_EXISTS}`,
      params: [
        site.id, id, visitorId, sessionId, now, input.appId, input.os, kind, ...sourceValues(source),
        source.interaction ? time(body.clickedAt, now) : null, appleToken, sealed ? JSON.stringify(sealed) : null, appleToken ? now + 2 * MINUTE : null, sessionId, site.id,
      ],
    }),
  };
}

/** Whether an install is there: the same one sent twice at once meets the first one's row. */
export const isRecorded = async (db: Database, siteId: string, id: string) =>
  !!(await db.first("SELECT 1 AS found FROM installs WHERE site_id = ? AND id = ?", [siteId, id]));

// ---- Apple Ads -----------------------------------------------------------------------------------

/** Apple asks for 5 seconds between tries, and three of them. Shorter only in tests. */
export const appleRetry = { waitMs: 5000 };
/** Our server calls Apple for whoever sends a token, so not without end. What's over waits for the scheduled job. */
const asks = new RateLimiter(60 * MINUTE);
const ASKS_PER_ADDRESS = 60;
const ASKS_PER_WEBSITE = 1000;

interface Waiting {
  site_id: string;
  id: string;
  ts: number;
  apple_token: string | null;
  sealed: string | null;
}

/** One try. True when it's settled: Apple answered, or never will. */
async function settleApple(db: Database, row: Pick<Waiting, "site_id" | "id" | "ts">, token: string, now: number): Promise<boolean> {
  const result = await askApple(token);
  // Only while the token is still there: two tries at once count one answer.
  const where = " WHERE site_id = ? AND id = ? AND apple_token = ?";
  const params = [row.site_id, row.id, token];
  if ("retry" in result) {
    const over = now - Number(row.ts) > APPLE_TOKEN_LIFE;
    await db.run(`UPDATE installs SET ${over ? "apple_token = NULL, try_at = NULL" : "try_at = ?"}${where}`, over ? params : [now + 30 * MINUTE, ...params]);
    return over;
  }
  const a = result.answer;
  if (!a) await db.run(`UPDATE installs SET apple_token = NULL, try_at = NULL${where}`, params);
  else {
    await db.run(
      `UPDATE installs SET apple_token = NULL, try_at = NULL, ${SOURCE_COLUMNS.map((c) => `${c} = ?`).join(", ")}, clicked_at = ?${a.redownload ? ", kind = 'reinstall'" : ""}${where}`,
      [...sourceValues(a), a.at, ...params],
    );
  }
  return true;
}

/** Asks Apple about a new install, after the app got its answer. */
export async function askAboutInstall(rt: Runtime, site: Site, install: { id: string; appleToken: string; ts: number }, address: string | null): Promise<void> {
  const keys: [string, number][] = [[`site ${site.id}`, ASKS_PER_WEBSITE], [`address ${address ?? ""}`, ASKS_PER_ADDRESS]];
  for (let tries = 0; tries < 4; tries++) {
    if (tries) await new Promise<void>((resolve) => setTimeout(resolve, appleRetry.waitMs));
    if (keys.some(([key, max]) => asks.limited(key, max))) return;
    for (const [key] of keys) asks.record(key);
    if (await settleApple(rt.db, { site_id: site.id, id: install.id, ts: install.ts }, install.appleToken, Date.now())) return;
  }
}

/** The scheduled job: tokens Apple had no answer for yet, and Meta's encrypted parts after a key was added. Returns how many it wrote. */
export async function settleInstalls(rt: Runtime, now = Date.now(), limit = 100): Promise<number> {
  // Apart, because Apple's tokens end after a day: a new key can queue thousands of Meta's parts.
  const waiting = (what: string) =>
    rt.db.all<Waiting>(`SELECT site_id, id, ts, apple_token, sealed FROM installs WHERE try_at IS NOT NULL AND try_at <= ? AND apple_token ${what} ORDER BY try_at LIMIT ?`, [now, limit]);
  const rows = [...(await waiting("IS NOT NULL")), ...(await waiting("IS NULL"))];
  const keys = new Map<string, Promise<string[]>>();
  const settle = async (row: Waiting) => {
    if (row.apple_token) return void (await settleApple(rt.db, row, row.apple_token, now));
    if (!keys.has(row.site_id)) keys.set(row.site_id, metaKeys(rt, row.site_id));
    const opened = row.sealed ? await openMeta(JSON.parse(row.sealed) as SealedMeta, await keys.get(row.site_id)!) : null;
    await rt.db.run(
      opened
        ? `UPDATE installs SET try_at = NULL, sealed = NULL, ${SOURCE_COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE site_id = ? AND id = ?`
        : "UPDATE installs SET try_at = NULL WHERE site_id = ? AND id = ?",
      [...(opened ? sourceValues(opened) : []), row.site_id, row.id],
    );
  };
  // A few at a time: each may wait for Apple.
  let done = 0;
  // Each may read its website's keys first. The next run goes on with the others.
  for (; done < rows.length && queriesLeft(rt) >= 15; done += 5) await Promise.all(rows.slice(done, done + 5).map(settle));
  return Math.min(done, rows.length);
}

/** Daily: what can't be used any more doesn't stay. */
export const forgetSealed = (db: Database, now: number) => db.run("UPDATE installs SET sealed = NULL WHERE sealed IS NOT NULL AND ts < ?", [now - SEALED_LIFE]);

// ---- Settings ------------------------------------------------------------------------------------

interface SettingsRow {
  config: string | null;
  hints: string;
  app_store_ids: string;
}

const settingsRow = (db: Database, siteId: string) =>
  db.first<SettingsRow>("SELECT config, hints, app_store_ids FROM install_settings WHERE site_id = ?", [siteId]);

async function openKeys(rt: Runtime, config: string | null): Promise<string[] | null> {
  if (!config) return [];
  try {
    return (JSON.parse(await decryptString(await getSecret(rt), config)) as { metaKeys: string[] }).metaKeys;
  } catch {
    return null;
  }
}

async function metaKeys(rt: Runtime, siteId: string): Promise<string[]> {
  return (await openKeys(rt, (await settingsRow(rt.db, siteId))?.config ?? null)) ?? [];
}

export class InstallSettingsError extends Error {}

/** For the settings page: of the keys, only their last characters. */
export async function installSettings(rt: Runtime, siteId: string) {
  const row = await settingsRow(rt.db, siteId);
  const waiting = await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM installs WHERE site_id = ? AND basis = 'meta_sealed'", [siteId]);
  return {
    meta_keys: (JSON.parse(row?.hints ?? "[]") as string[]).map((h) => `••••${h}`),
    /** OPENREV_SECRET changed since the keys were saved: they have to be entered again. */
    meta_keys_unreadable: (await openKeys(rt, row?.config ?? null)) === null,
    /** Installs from a Meta ad whose name no key opened. */
    sealed: Number(waiting?.n ?? 0),
    app_store_ids: JSON.parse(row?.app_store_ids ?? "[]") as string[],
  };
}

const lines = (v: unknown, what: string): string[] => {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : null;
  if (!list || list.some((x) => typeof x !== "string")) throw new InstallSettingsError(`${what} must be text, one per line`);
  const out = [...new Set((list as string[]).map((x) => x.trim()).filter(Boolean))];
  if (out.length > 20) throw new InstallSettingsError(`At most 20 ${what}`);
  return out;
};

/** `metaKeys` replaces all keys, and leaving it out keeps them. */
export async function saveInstallSettings(rt: Runtime, siteId: string, input: { metaKeys?: unknown; appStoreIds?: unknown }): Promise<void> {
  const now = Date.now();
  const set: Record<string, string | null> = {};
  let keys: string[] | null = null;
  if (input.metaKeys !== undefined) {
    keys = lines(input.metaKeys, "decryption keys");
    if (!keys.every(isMetaKey)) throw new InstallSettingsError("Meta's Install Referrer Decryption Key has 64 characters, from 0 to 9 and a to f");
    set.config = keys.length ? await encryptString(await getSecret(rt), JSON.stringify({ metaKeys: keys })) : null;
    set.hints = JSON.stringify(keys.map((k) => k.slice(-4)));
  }
  if (input.appStoreIds !== undefined) {
    const ids = lines(input.appStoreIds, "App Store ids").map((id) => id.replace(/^id(?=\d)/i, ""));
    if (!ids.every((id) => /^\d{5,15}$/.test(id))) throw new InstallSettingsError("An App Store id is the number after “id” in the app's App Store link");
    set.app_store_ids = JSON.stringify(ids);
  }
  const columns = Object.keys(set);
  if (!columns.length) return;
  await rt.db.run(
    `INSERT INTO install_settings (site_id, updated_at, ${columns.join(", ")}) VALUES (?, ?, ${columns.map(() => "?").join(", ")})
     ON CONFLICT (site_id) DO UPDATE SET updated_at = excluded.updated_at, ${columns.map((c) => `${c} = excluded.${c}`).join(", ")}`,
    [siteId, now, ...columns.map((c) => set[c])],
  );
  if (keys?.length) {
    // Installs from before the key: this opens the first ones now, and the scheduled job the rest.
    await rt.db.run("UPDATE installs SET try_at = ? WHERE site_id = ? AND sealed IS NOT NULL AND apple_token IS NULL", [now, siteId]);
    rt.waitUntil(settleInstalls(rt, now));
  }
}

// ---- Postbacks -----------------------------------------------------------------------------------

export async function isListedApp(db: Database, siteId: string, appStoreId: string): Promise<boolean> {
  const row = await settingsRow(db, siteId);
  return !!row && (JSON.parse(row.app_store_ids) as string[]).includes(appStoreId);
}

/** Stores a postback whose signature was checked. The same one again changes nothing. */
export const recordPostback = (db: Database, siteId: string, p: AdPostback, now = Date.now()) =>
  db.run(
    `INSERT INTO ad_postbacks (site_id, id, sequence, ts, kind, app_store_id, network, source_identifier, conversion, interaction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (site_id, id, sequence) DO NOTHING`,
    [siteId, p.id, p.sequence, now, p.kind, p.app_store_id, p.network, p.source_identifier, p.conversion, p.interaction],
  );

/** Ad networks that publish their ids. Others are shown by their id. */
export const NETWORKS: Record<string, string> = {
  "cstr6suwn9.skadnetwork": "Google Ads",
  "v9wttpbfk9.skadnetwork": "Meta Ads",
  "n38lu8286q.skadnetwork": "Meta Ads",
};

// ---- Report --------------------------------------------------------------------------------------

export const INSTALL_GROUPS = ["campaign", "ad_group", "ad"] as const;
export type InstallGroup = (typeof INSTALL_GROUPS)[number];
export const installGroup = (v: unknown): InstallGroup => (INSTALL_GROUPS.includes(v as InstallGroup) ? (v as InstallGroup) : "campaign");

export interface InstallRow extends Omit<InstallSource, "interaction"> {
  installs: number;
  clicks: number;
  views: number;
  reinstalls: number;
  /** What the people behind these installs paid since, to date, in minor units of the website's currency. */
  revenue: number;
  /** How many of them paid. */
  customers: number;
}

interface Money {
  revenue: number;
  customers: number;
}

/** What the people behind installs have paid since, up to today, and how many of them paid. Goes with PAID_SINCE_FROM. */
export const PAID_SINCE = "COALESCE(SUM(p.revenue), 0) AS revenue, COUNT(DISTINCT CASE WHEN p.type <> 'refund' THEN i.id END) AS customers";

// A plus sign before a time keeps SQLite from looking rows up by time, which reads all of them for every install, instead
// of by visitor or payment. It changes nothing else.
// Whether the payment a refund is for was made after the install. Looked up here, as it can arrive after its refund.
const sale = (id: string) => `EXISTS (SELECT 1 FROM payments s WHERE s.site_id = p.site_id AND s.provider = p.provider AND s.${id} = p.refund_of
              AND s.type <> 'refund' AND +s.ts >= i.ts)`;
// Stripe's refunds of a subscription name another id than its payments have (payment_refs).
const SALE_BY_REF = `EXISTS (SELECT 1 FROM payment_refs o JOIN payments s ON s.site_id = o.site_id AND s.provider = o.provider AND s.transaction_id = o.transaction_id
            WHERE o.site_id = p.site_id AND o.provider = p.provider AND o.ref = p.refund_of AND s.type <> 'refund' AND +s.ts >= i.ts)`;
/**
 * Installs `i` with their payments `p`, for a website and a range (3 parameters). Someone with the app on two devices
 * counts once, for the first. A refund counts if its sale does.
 */
export const PAID_SINCE_FROM = `FROM installs i JOIN payments p ON p.site_id = i.site_id AND p.visitor_id IN (i.visitor_id, i.app_visitor_id)
             AND +p.ts >= i.ts AND (p.type <> 'refund' OR ${sale("transaction_id")} OR ${sale("ref")} OR ${SALE_BY_REF})
            WHERE i.site_id = ? AND i.ts >= ? AND i.ts < ? AND i.kind = 'install' AND NOT EXISTS (
              SELECT 1 FROM installs e WHERE e.site_id = i.site_id AND e.visitor_id = i.visitor_id AND e.kind = 'install'
                AND (+e.ts < i.ts OR (+e.ts = i.ts AND e.id < i.id)))`;

/**
 * Installs of the range by where they came from, and the revenue from those people since. An install counts when the
 * app is first opened. Reinstalls are counted apart. Filters don't apply: they pick visits.
 */
export async function installReport(db: Database, q: StatsQuery, group: InstallGroup) {
  const levels = INSTALL_GROUPS.slice(0, INSTALL_GROUPS.indexOf(group) + 1);
  // By id where there is one, since a campaign can be renamed. Otherwise by name.
  const keys = ["i.basis", "i.source", "i.ad_platform", ...levels.flatMap((l) => [`i.${l}_id`, `CASE WHEN i.${l}_id IS NULL THEN i.${l} END`])];
  const select = keys.map((k, n) => `${k} AS k${n}`).join(", ");
  const by = keys.join(", ");
  const range = "i.site_id = ? AND i.ts >= ? AND i.ts < ?";
  const params = [q.site.id, q.range.from, q.range.to];
  type Keys = Record<`k${number}`, string | null>;
  const kinds = `SUM(CASE WHEN i.kind = 'install' THEN 1 ELSE 0 END) AS installs, SUM(CASE WHEN i.kind = 'reinstall' THEN 1 ELSE 0 END) AS reinstalls`;
  // Links can have any campaign in them, so the rows have a limit, and the totals are counted apart.
  const [counts, paid, totals, money, apple] = await Promise.all([
    db.all<Keys & Record<"installs" | "clicks" | "views" | "reinstalls", number> & Record<InstallGroup, string | null>>(
      `SELECT ${select}, ${levels.map((l) => `MAX(i.${l}) AS ${l}`).join(", ")}, ${kinds},
              SUM(CASE WHEN i.kind = 'install' AND i.interaction = 'click' THEN 1 ELSE 0 END) AS clicks,
              SUM(CASE WHEN i.kind = 'install' AND i.interaction = 'view' THEN 1 ELSE 0 END) AS views
         FROM installs i WHERE ${range} GROUP BY ${by} ORDER BY installs DESC, reinstalls DESC LIMIT 1000`,
      params,
    ),
    q.revenue ? db.all<Keys & Money>(`SELECT ${select}, ${PAID_SINCE} ${PAID_SINCE_FROM} GROUP BY ${by} ORDER BY revenue DESC LIMIT 1000`, params) : [],
    db.first<Record<"installs" | "reinstalls" | "unknown", number | null>>(
      `SELECT ${kinds}, SUM(CASE WHEN i.kind = 'install' AND i.basis = 'none' THEN 1 ELSE 0 END) AS unknown FROM installs i WHERE ${range}`,
      params,
    ),
    q.revenue ? db.first<Money>(`SELECT ${PAID_SINCE} ${PAID_SINCE_FROM}`, params) : null,
    db.all<{ network: string; source_identifier: string | null } & Record<"installs" | "redownloads" | "reengagements" | "views", number>>(
      `SELECT network, source_identifier,
              SUM(CASE WHEN conversion = 'download' THEN 1 ELSE 0 END) AS installs,
              SUM(CASE WHEN conversion = 'redownload' THEN 1 ELSE 0 END) AS redownloads,
              SUM(CASE WHEN conversion = 're-engagement' THEN 1 ELSE 0 END) AS reengagements,
              SUM(CASE WHEN conversion = 'download' AND interaction = 'view' THEN 1 ELSE 0 END) AS views
         FROM ad_postbacks i WHERE ${range} AND sequence = 0
        GROUP BY network, source_identifier ORDER BY installs DESC, redownloads DESC, network, source_identifier LIMIT 200`,
      params,
    ),
  ]);
  const keyOf = (r: Keys) => JSON.stringify(keys.map((_, n) => r[`k${n}`] ?? null));
  const paidBy = new Map(paid.map((r) => [keyOf(r), r]));
  const rows = counts.map((r): InstallRow => {
    const m = paidBy.get(keyOf(r));
    return {
      basis: r.k0 as InstallRow["basis"],
      source: r.k1,
      ad_platform: r.k2,
      campaign_id: r.k3,
      campaign: r.campaign,
      ad_group_id: r.k5 ?? null,
      ad_group: r.ad_group ?? null,
      ad_id: r.k7 ?? null,
      ad: r.ad ?? null,
      installs: Number(r.installs),
      clicks: Number(r.clicks),
      views: Number(r.views),
      reinstalls: Number(r.reinstalls),
      revenue: Number(m?.revenue ?? 0),
      customers: Number(m?.customers ?? 0),
    };
  });
  rows.sort((a, b) => b.installs - a.installs || b.revenue - a.revenue || b.reinstalls - a.reinstalls || keyless(a).localeCompare(keyless(b)));
  return {
    group,
    installs: Number(totals?.installs ?? 0),
    /** Of the installs, those nothing is known about. */
    unknown: Number(totals?.unknown ?? 0),
    reinstalls: Number(totals?.reinstalls ?? 0),
    revenue: Number(money?.revenue ?? 0),
    customers: Number(money?.customers ?? 0),
    rows: rows.slice(0, 200),
    /** Apple's own totals. They can't be told apart from the installs above, so never add them up. */
    apple_totals: apple.map((r) => ({
      network: NETWORKS[r.network] ?? r.network,
      network_id: r.network,
      source_identifier: r.source_identifier,
      installs: Number(r.installs),
      views: Number(r.views),
      redownloads: Number(r.redownloads),
      reengagements: Number(r.reengagements),
    })),
  };
}

const keyless = (r: InstallRow) => [r.source, r.campaign_id, r.campaign, r.ad_group_id, r.ad_id].join(" ");

/** Whether any app of the website has reported an install, or Apple anything about its ads. */
export async function hasInstalls(db: Database, siteId: string): Promise<boolean> {
  return !!(await db.first(
    "SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM installs WHERE site_id = ?) OR EXISTS (SELECT 1 FROM ad_postbacks WHERE site_id = ?)",
    [siteId, siteId],
  ));
}
