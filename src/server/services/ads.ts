import type { Runtime } from "../context";
import type { Database, SqlValue, Statement } from "../db/types";
import { queriesLeft, SYNC_QUERIES } from "../db/query-budget";
import { AD_PLATFORM_NAMES, isAdId, type AdPlatform } from "../lib/ad-ids";
import { costBetween, dayNumber, dayOf, isDay } from "../lib/cost-days";
import { convertMinor, currencyDigits } from "../lib/currency";
import { ratesOn } from "../lib/fx-history";
import { GoogleError } from "../lib/google";
import type { Channel } from "../lib/referrers";
import { formatLocalDate, offsetAt, zonedTime } from "../lib/time";
import { AdError, type AdAccount, type AdAccountRow, type AdNumbers, type AdReader, type AdReport, type FetchFn } from "./ad-types";
import type { CostRow } from "./costs";
import { googleAdsReader } from "./google-ads";
import { metaAdsReader, UNLISTED } from "./meta-ads";
import type { SyncBudget } from "./search-console";
import { getSite, type Site } from "./sites";

/**
 * Costs read from ad platforms: what each campaign and ad group (or ad) cost per day, with its clicks and impressions.
 *
 * Platforms correct their numbers for a while, so a sync always replaces whole days: the last 3 every 6 hours and the
 * last 30 once a day. Days are the website's. An ad account in another timezone is read by the hour, and each hour is
 * put on the website's day it belongs to.
 *
 * On the days an account covers, its numbers count instead of costs added by hand for the same thing. Those stay
 * stored, and count again when the account is disconnected.
 */

const READERS: Partial<Record<AdPlatform, AdReader>> = { google_ads: googleAdsReader, meta_ads: metaAdsReader };
/** How many days back a platform still has numbers by the hour. */
const HOURS_KEPT: Partial<Record<AdPlatform, number>> = { meta_ads: 390 };

/** How visits from each platform's ads show up, so that costs stand in the same row. */
export const VISITS: Record<AdPlatform, { channel: Channel; source: string; names: string[] }> = {
  google_ads: { channel: "Paid Search", source: "Google", names: ["google", "google ads", "google_ads", "googleads", "adwords"] },
  meta_ads: { channel: "Paid Social", source: "Facebook", names: ["facebook", "instagram", "meta", "meta ads", "meta_ads", "fb", "ig"] },
  apple_ads: { channel: "Paid Search", source: "Apple", names: ["apple", "apple ads", "apple search ads"] },
  tiktok_ads: { channel: "Paid Social", source: "TikTok", names: ["tiktok", "tiktok ads"] },
};

const HOUR = 3_600_000;
const MAX_REQUESTS = 25;
/** No account but the first sends more once a run has sent this many: Cloudflare's free plan allows 50 for all jobs. */
const LAST_REQUEST = 45;
const DAY = 86_400_000;
const RECENT_DAYS = 3;
const SETTLE_DAYS = 30;
const RECENT_EVERY = 6 * HOUR;
/** Refused requests count towards the platform's daily limit too, so what needs a person is tried less often. */
const RETRY_SOON = HOUR;
const RETRY_LATER = 6 * HOUR;
/** The oldest days read. Google keeps hours for 37 months. */
const HISTORY_DAYS = 1095;
const addDays = (day: string, n: number) => dayOf(dayNumber(day) + n);
const latest = (a: string, b: string) => (a > b ? a : b);
const earliest = (a: string, b: string) => (a < b ? a : b);

const plain = (r: AdAccountRow): AdAccountRow => ({
  ...r,
  auto_tagging: r.auto_tagging === null ? null : Number(r.auto_tagging),
  recent_synced_at: r.recent_synced_at === null ? null : Number(r.recent_synced_at),
  settled_at: r.settled_at === null ? null : Number(r.settled_at),
  retry_at: r.retry_at === null ? null : Number(r.retry_at),
  created_at: Number(r.created_at),
});

export async function adAccounts(db: Database, siteId: string): Promise<AdAccountRow[]> {
  return (await db.all<AdAccountRow>("SELECT * FROM ad_accounts WHERE site_id = ? ORDER BY ad_platform", [siteId])).map(plain);
}
export const adAccount = async (db: Database, siteId: string, platform: AdPlatform) => (await adAccounts(db, siteId)).find((r) => r.ad_platform === platform) ?? null;

export function publicAdAccount(r: AdAccountRow) {
  return {
    ad_platform: r.ad_platform,
    account_id: r.account_id,
    account_name: r.account_name,
    currency: r.currency,
    timezone: r.timezone,
    auto_tagging: r.auto_tagging === null ? null : !!r.auto_tagging,
    oldest: r.oldest,
    newest: r.newest,
    synced_at: r.recent_synced_at,
    last_error: r.last_error,
  };
}

/** Saves the account a website reads. Another account than before starts with nothing stored. */
export async function saveAdAccount(rt: Runtime, site: Site, platform: AdPlatform, account: AdAccount, config: string, now = Date.now()): Promise<AdAccountRow> {
  // With the website's row locked first, two people connecting at once come one after the other, and with the account's
  // a sync under way is over: what's stored is compared in the statements themselves, the account last, so one account
  // never gets the other's access.
  const other = "EXISTS (SELECT 1 FROM ad_accounts a WHERE a.site_id = ? AND a.ad_platform = ? AND (a.account_id <> ? OR a.currency <> ? OR a.timezone <> ?))";
  const same = [site.id, platform, account.id, account.currency, account.timezone];
  await rt.db.batch([
    { sql: "UPDATE sites SET timezone = timezone WHERE id = ?", params: [site.id] },
    lockAdAccounts(site.id),
    ...disconnectAdStatements(site.id, platform).reverse().map((s) => ({ sql: `${s.sql} AND ${other}`, params: [...(s.params ?? []), ...same] })),
    {
      sql: `INSERT INTO ad_accounts (site_id, ad_platform, account_id, account_name, login_id, currency, timezone, config, auto_tagging, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (site_id, ad_platform) DO UPDATE SET account_name = excluded.account_name, login_id = excluded.login_id, config = excluded.config,
              auto_tagging = excluded.auto_tagging, last_error = NULL, retry_at = NULL, version = excluded.version`,
      params: [site.id, platform, account.id, account.name.slice(0, 200), account.login_id, account.currency, account.timezone, config, account.auto_tagging === null ? null : Number(account.auto_tagging), crypto.randomUUID(), now],
    },
  ]);
  return (await adAccount(rt.db, site.id, platform))!;
}

export function disconnectAdStatements(siteId: string, platform: AdPlatform): Statement[] {
  return ["ad_accounts", "ad_costs", "ad_names", "ad_tags"].map((t) => ({ sql: `DELETE FROM ${t} WHERE site_id = ? AND ad_platform = ?`, params: [siteId, platform] }));
}

/**
 * Goes before anything that deletes a website's ad costs: a sync takes the account first and then writes costs, so on
 * PostgreSQL this waits until one under way is over. Otherwise costs it's still writing would stay.
 */
export const lockAdAccounts = (siteId: string): Statement => ({ sql: "UPDATE ad_accounts SET version = version WHERE site_id = ?", params: [siteId] });

/** After the website's timezone or currency changed: days and amounts are stored in those, so they're read again. */
export function resyncAdStatements(siteId: string, when?: Statement): Statement[] {
  const and = when ? ` AND ${when.sql}` : "";
  const params = [siteId, ...(when?.params ?? [])];
  return [
    lockAdAccounts(siteId),
    { sql: `DELETE FROM ad_costs WHERE site_id = ?${and}`, params },
    {
      sql: `UPDATE ad_accounts SET oldest = NULL, newest = NULL, recent_synced_at = NULL, settled_at = NULL, version = ? WHERE site_id = ?${and}`,
      params: [crypto.randomUUID(), ...params],
    },
  ];
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

/** Whether two timezones show the same time on all of these days. */
function sameClock(a: string, b: string, from: string, to: string): boolean {
  if (a === b) return true;
  for (let t = Date.parse(from) - DAY; t <= Date.parse(to) + 2 * DAY; t += 6 * HOUR) if (offsetAt(a, t) !== offsetAt(b, t)) return false;
  return true;
}

interface Cell {
  day: string;
  campaign_id: string;
  ad_group_id: string;
  ad_id: string;
  amount: number;
  clicks: number;
  impressions: number;
}

const siteDayOf = (accountTz: string, siteTz: string) => (day: string, hour: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return formatLocalDate(siteTz, zonedTime(accountTz, y, m, d, hour));
};

/** Puts an account's numbers on the website's days, `from` to `to`. */
export function onSiteDays(rows: AdNumbers[], accountTz: string, siteTz: string, from: string, to: string): Cell[] {
  const cells = new Map<string, Cell>();
  for (const r of rows) {
    // The day ends up in a statement as text too (storeStatements).
    if (!isAdId(r.campaign_id) || !isDay(r.day)) continue;
    const day = r.hour === null ? r.day : siteDayOf(accountTz, siteTz)(r.day, r.hour);
    if (day < from || day > to) continue;
    const group = isAdId(r.ad_group_id) ? r.ad_group_id : "";
    const ad = isAdId(r.ad_id) ? r.ad_id : "";
    const key = `${day}|${r.campaign_id}|${group}|${ad}`;
    const c = cells.get(key) ?? { day, campaign_id: r.campaign_id, ad_group_id: group, ad_id: ad, amount: 0, clicks: 0, impressions: 0 };
    c.amount += r.amount;
    c.clicks += r.clicks;
    c.impressions += r.impressions;
    cells.set(key, c);
  }
  return [...cells.values()];
}

const ROWS_PER_INSERT = 200;
const NAMES_PER_INSERT = 45;
interface Progress {
  oldest: string;
  newest: string;
  recent: number | null;
  settled: number | null;
  tagging: number | null;
}
const whole = (v: number) => (Number.isFinite(v) ? Math.round(v) : 0);

/**
 * Replaces the days `from` to `to`. Days and ids are checked digits, so they're written into the statement: D1 allows
 * 100 parameters. The first statement takes the account from the version it was read at to a new one, along with how far
 * it is read now, and the others only write to that new one. So nothing is written if, while the numbers were on their
 * way, the account was disconnected or connected again, the website changed or was reset, or another sync was faster.
 */
async function storeStatements(rt: Runtime, site: Site, row: AdAccountRow, report: AdReport, from: string, to: string, progress: Progress, version: string, now: number): Promise<Statement[]> {
  const order = (c: Cell) => `${c.day}|${c.campaign_id}|${c.ad_group_id}|${c.ad_id}`;
  const cells = onSiteDays(report.rows, row.timezone, site.timezone, from, to).sort((a, b) => (order(a) < order(b) ? -1 : 1));
  const still = "EXISTS (SELECT 1 FROM ad_accounts a WHERE a.site_id = ? AND a.ad_platform = ? AND a.version = ?)";
  const guard: SqlValue[] = [site.id, row.ad_platform, version];
  const out: Statement[] = [
    {
      sql: `UPDATE ad_accounts SET oldest = ?, newest = ?, recent_synced_at = ?, settled_at = ?, auto_tagging = ?, last_error = NULL, retry_at = NULL, version = ?
            WHERE site_id = ? AND ad_platform = ? AND version = ? AND EXISTS (SELECT 1 FROM sites s WHERE s.id = ad_accounts.site_id AND s.timezone = ? AND s.currency = ?)`,
      params: [progress.oldest, progress.newest, progress.recent, progress.settled, progress.tagging, version, site.id, row.ad_platform, row.version, site.timezone, site.currency],
    },
    { sql: `DELETE FROM ad_costs WHERE site_id = ? AND ad_platform = ? AND day >= ? AND day <= ? AND ${still}`, params: [site.id, row.ad_platform, from, to, ...guard] },
  ];
  const rates = row.currency === site.currency ? null : await ratesOn(rt.db, [...new Set(cells.map((c) => c.day))], fetch, now);
  // The last days are read again anyway. Older ones would keep today's rate for good.
  const rereadFrom = addDays(formatLocalDate(site.timezone, now), 1 - RECENT_DAYS);
  if (rates && cells.some((c) => c.day < rereadFrom && !rates.exact(c.day))) throw new AdError("The exchange rates of past days can't be read right now. OpenRev tries again later.", true);
  const minor = 10 ** currencyDigits(row.currency);
  // Rounded so that a day adds up: many ad groups can each cost less than a cent.
  let sum = { day: "", exact: 0, amount: 0, cost: 0 };
  for (let i = 0; i < cells.length; i += ROWS_PER_INSERT) {
    const values = cells.slice(i, i + ROWS_PER_INSERT).map((c) => {
      const before = c.day === sum.day ? sum : { day: c.day, exact: 0, amount: 0, cost: 0 };
      const exact = before.exact + c.amount * minor;
      sum = { day: c.day, exact, amount: whole(exact), cost: whole(rates ? convertMinor(exact, row.currency, site.currency, rates(c.day)) : exact) };
      const amount = sum.amount - before.amount;
      const cost = sum.cost - before.cost;
      return `('${c.day}', '${c.campaign_id}', '${c.ad_group_id}', '${c.ad_id}', ${amount}, ${whole(cost)}, ${whole(c.clicks)}, ${whole(c.impressions)})`;
    });
    out.push({
      sql: `INSERT INTO ad_costs (site_id, ad_platform, currency, day, campaign_id, ad_group_id, ad_id, amount, cost, clicks, impressions)
            SELECT CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), v.column1, v.column2, v.column3, v.column4, v.column5, v.column6, v.column7, v.column8
            FROM (VALUES ${values.join(", ")}) AS v WHERE ${still}
            ON CONFLICT (site_id, ad_platform, day, campaign_id, ad_group_id, ad_id) DO UPDATE SET amount = excluded.amount, cost = excluded.cost, clicks = excluded.clicks, impressions = excluded.impressions`,
      params: [site.id, row.ad_platform, row.currency, ...guard],
    });
  }
  const names = [...new Map(report.names.filter((n) => isAdId(n.id) && n.name).map((n) => [`${n.level}|${n.id}`, n])).values()];
  for (let i = 0; i < names.length; i += NAMES_PER_INSERT) {
    const part = names.slice(i, i + NAMES_PER_INSERT);
    out.push({
      sql: `INSERT INTO ad_names (site_id, ad_platform, level, id, name)
            SELECT CAST(? AS TEXT), CAST(? AS TEXT), v.column1, v.column2, v.column3 FROM (VALUES ${part.map((n) => `('${n.level}', '${n.id}', CAST(? AS TEXT))`).join(", ")}) AS v WHERE ${still}
            ON CONFLICT (site_id, ad_platform, level, id) DO UPDATE SET name = excluded.name`,
      params: [site.id, row.ad_platform, ...part.map((n) => n.name.slice(0, 300)), ...guard],
    });
  }
  // Which campaigns had visits, and what those were tagged with: costs added by hand and filters go by that. It's kept
  // apart from the visits, as old ones may be deleted.
  const at = (day: string) => {
    const [y, m, d] = day.split("-").map(Number);
    return zonedTime(site.timezone, y, m, d);
  };
  out.push({
    sql: `INSERT INTO ad_tags (site_id, ad_platform, campaign_id, tag)
          SELECT DISTINCT site_id, ad_platform, campaign_id, COALESCE(utm_campaign, '') FROM sessions
          WHERE site_id = ? AND started_at >= ? AND started_at < ? AND ad_platform = ? AND campaign_id IN (SELECT id FROM ad_names WHERE site_id = ? AND ad_platform = ? AND level = 'campaign') AND ${still}
            AND NOT EXISTS (SELECT 1 FROM ad_tags t WHERE t.site_id = sessions.site_id AND t.ad_platform = sessions.ad_platform AND t.campaign_id = sessions.campaign_id AND t.tag = COALESCE(sessions.utm_campaign, ''))
          LIMIT 1000 ON CONFLICT DO NOTHING`,
    params: [site.id, at(from), at(addDays(to, 1)), row.ad_platform, site.id, row.ad_platform, ...guard],
  });
  return out;
}

/** The first day costs are of use: when the website, its visits or its payments start. */
async function historyStart(db: Database, site: Site, today: string): Promise<string> {
  const r = await db.first<{ v: number | null; p: number | null }>("SELECT (SELECT MIN(started_at) FROM sessions WHERE site_id = ?) AS v, (SELECT MIN(ts) FROM payments WHERE site_id = ?) AS p", [site.id, site.id]);
  const first = Math.min(Number(site.created_at), ...[r?.v, r?.p].filter((x) => x !== null && x !== undefined).map(Number));
  return latest(formatLocalDate(site.timezone, first), addDays(today, -HISTORY_DAYS));
}

export interface AdSyncResult {
  days: number;
  done: boolean;
  /** The run's statements or requests were used up. */
  stopped: boolean;
}

/** One round: recent days that are due (or asked for), else the next 30 older ones. One round is one or two requests to the platform. */
export async function syncAds(
  rt: Runtime,
  site: Site,
  row: AdAccountRow,
  opts: { now?: number; fetchFn?: FetchFn; budget?: SyncBudget; reader?: AdReader; recent?: boolean; outOfRequests?: () => boolean } = {},
): Promise<AdSyncResult> {
  const now = opts.now ?? Date.now();
  const budget = opts.budget ?? { left: 600, wrote: false };
  const today = formatLocalDate(site.timezone, now);
  const { oldest, newest, recent_synced_at: recent, settled_at: settled } = row;
  try {
    const start = await historyStart(rt.db, site, today);
    const settle = !settled || now - settled >= DAY;
    let from: string;
    let to: string;
    let isRecent = true;
    if (opts.recent || settle || !recent || now - recent >= RECENT_EVERY || newest === null) {
      from = addDays(today, 1 - (settle ? SETTLE_DAYS : RECENT_DAYS));
      // After a break, the days in between come first, so that no gap is left.
      if (newest && newest < today) from = earliest(from, addDays(newest, 1 - RECENT_DAYS));
      from = oldest ? from : latest(from, earliest(start, today));
      to = earliest(today, addDays(from, SETTLE_DAYS + RECENT_DAYS));
    } else {
      if (!oldest || oldest <= start) return { days: 0, done: true, stopped: false };
      isRecent = false;
      to = addDays(oldest, -1);
      from = latest(start, addDays(oldest, -SETTLE_DAYS));
    }
    // Where the hours are gone, the account's days are the closest there is.
    const kept = addDays(from, -1) >= addDays(today, -(HOURS_KEPT[row.ad_platform] ?? HISTORY_DAYS + 31));
    const hourly = kept && !sameClock(row.timezone, site.timezone, from, to);
    const reader = opts.reader ?? READERS[row.ad_platform];
    if (!reader) throw new AdError(`${AD_PLATFORM_NAMES[row.ad_platform]} can't be read yet`);
    // A day of the website can lie on two days of the account. None of them is asked for before it has begun there.
    const accountDays = { from: addDays(from, -1), to: earliest(addDays(to, 1), formatLocalDate(row.timezone, now)), hourly };
    const report = await reader(rt, row, { ...(hourly ? accountDays : { from, to, hourly }), siteDay: siteDayOf(row.timezone, site.timezone) }, opts.fetchFn ?? fetch);
    const upToNow = isRecent && to === today;
    const progress: Progress = {
      oldest: oldest === null ? from : earliest(oldest, from),
      newest: newest === null ? to : latest(newest, to),
      recent: upToNow ? now : recent,
      settled: upToNow && settle ? now : settled,
      tagging: typeof report.auto_tagging === "boolean" ? Number(report.auto_tagging) : row.auto_tagging,
    };
    const version = crypto.randomUUID();
    const statements = await storeStatements(rt, site, row, report, from, to, progress, version, now);
    if (budget.wrote && statements.length > budget.left) return { days: 0, done: false, stopped: true };
    await rt.db.batch(statements);
    budget.left -= statements.length;
    budget.wrote = true;
    // Something else changed the account meanwhile, so nothing was stored: this has to be read again.
    if ((await adAccount(rt.db, site.id, row.ad_platform))?.version !== version) return { days: 0, done: false, stopped: false };
    return { days: dayNumber(to) - dayNumber(from) + 1, done: to === today ? progress.oldest <= start : !isRecent && from <= start, stopped: false };
  } catch (err) {
    // The account did nothing wrong: the run had no requests left for it.
    if (opts.outOfRequests?.()) return { days: 0, done: false, stopped: true };
    const passing = err instanceof AdError ? err.passing : !(err instanceof GoogleError) || err.status === 429 || err.status >= 500;
    await rt.db.run("UPDATE ad_accounts SET last_error = ?, retry_at = ? WHERE site_id = ? AND ad_platform = ? AND version = ?", [
      (err instanceof Error ? err.message : String(err)).slice(0, 500), now + (passing ? RETRY_SOON : RETRY_LATER), site.id, row.ad_platform, row.version,
    ]);
    throw err;
  }
}

/**
 * Called by the scheduler: a round for each account, starting from another one each time. Accounts a run doesn't get to
 * are marked as waiting (`retry_at`, in the past) and come first from then on, the longest waiting before the others.
 * Whichever sync goes first in a run may write as much as it needs, so each of them gets its turn.
 */
export async function syncAllAds(rt: Runtime, now = Date.now(), budget: SyncBudget = { left: 600, wrote: false }): Promise<void> {
  const rows = (await rt.db.all<AdAccountRow>("SELECT * FROM ad_accounts WHERE retry_at IS NULL OR retry_at <= ? ORDER BY retry_at, site_id, ad_platform", [now])).map(plain);
  const waiting = rows.filter((r) => r.retry_at !== null);
  const others = rows.filter((r) => r.retry_at === null);
  const start = others.length ? Math.floor(now / 600_000) % others.length : 0;
  const queue = [...waiting, ...others.slice(start), ...others.slice(0, start)];
  // Cloudflare limits how many requests one run may send, and a big account can need nearly all of them.
  let sent = 0;
  let i = 0;
  for (; i < queue.length && budget.left > 0 && queriesLeft(rt) >= SYNC_QUERIES && sent < MAX_REQUESTS; i++) {
    const row = queue[i];
    // Reading the website and where its history starts, and saving how far it got
    budget.left -= 5;
    const site = await getSite(rt.db, row.site_id);
    if (!site) continue;
    const first = sent === 0;
    let out = false;
    const fetchFn: FetchFn = async (input, init) => {
      if (!first && sent >= LAST_REQUEST) {
        out = true;
        throw new Error("No requests left in this run");
      }
      sent++;
      return fetch(input, init);
    };
    try {
      const { stopped, days, done } = await syncAds(rt, site, row, { now, budget, fetchFn, outOfRequests: () => out });
      if (stopped) break;
      // It had nothing to read, so it doesn't stay in front.
      if (row.retry_at !== null && done && !days) await rt.db.run("UPDATE ad_accounts SET retry_at = NULL WHERE site_id = ? AND ad_platform = ? AND version = ?", [site.id, row.ad_platform, row.version]);
    } catch (err) {
      if (!(err instanceof GoogleError || err instanceof AdError)) console.error(`[openrev] reading ${row.ad_platform} for ${site.id} failed:`, err);
    }
  }
  const missed = queue.slice(i).filter((r) => r.retry_at === null).slice(0, 40);
  if (missed.length) {
    await rt.db.run(`UPDATE ad_accounts SET retry_at = ? WHERE retry_at IS NULL AND (${missed.map(() => "(site_id = ? AND ad_platform = ?)").join(" OR ")})`, [now, ...missed.flatMap((r) => [r.site_id, r.ad_platform])]);
  }
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export type AdLevel = "campaign" | "ad_group" | "ad";
/** What a campaign, ad group or ad cost in a range, in the website's currency, and how its visits are named. */
export interface AdCost {
  ad_platform: AdPlatform;
  campaign_id: string;
  ad_group_id: string;
  ad_id: string;
  /** Names, or the ids while they aren't known. */
  campaign: string;
  ad_group: string;
  ad: string;
  channel: string;
  source: string;
  cost: number;
  clicks: number;
  impressions: number;
}

const COLUMNS: Record<AdLevel, string[]> = { campaign: ["campaign_id"], ad_group: ["campaign_id", "ad_group_id"], ad: ["campaign_id", "ad_group_id", "ad_id"] };

/** Costs between two positions (lib/cost-days.ts). Today's are what was spent so far, so they count whole up to now. */
export async function adCostsBetween(db: Database, siteId: string, level: AdLevel, from: number, to: number, nowPosition: number): Promise<AdCost[]> {
  if (to <= from) return [];
  const cols = COLUMNS[level];
  const today = Math.floor(nowPosition);
  const part = (day: number) => {
    const end = day === today ? Math.max(nowPosition, day + 1e-6) : day + 1;
    return Math.max(0, Math.min(1, (Math.min(to, end) - Math.max(from, day)) / (end - day)));
  };
  // Whole days are added up by the database; the first and last may only count in part.
  const first = Math.floor(from);
  const last = Math.ceil(to) - 1;
  const edges = new Map([first, last].map((d) => [dayOf(d), part(d)] as const).filter(([, share]) => share < 1));
  const read = (where: string, params: SqlValue[]) =>
    db.all<Record<string, SqlValue>>(
      `SELECT ad_platform, ${cols.join(", ")}, SUM(cost) AS cost, SUM(clicks) AS clicks, SUM(impressions) AS impressions
       FROM ad_costs WHERE site_id = ? AND ${where} GROUP BY ad_platform, ${cols.join(", ")}`,
      [siteId, ...params],
    );
  const skip = [...edges.keys()];
  const parts: [Record<string, SqlValue>[], number][] = [
    [await read(`day >= ? AND day <= ?${skip.map(() => " AND day <> ?").join("")}`, [dayOf(first), dayOf(last), ...skip]), 1],
    ...(await Promise.all([...edges].map(async ([day, share]): Promise<[Record<string, SqlValue>[], number]> => [await read("day = ?", [day]), share]))),
  ];
  const names = await adNames(db, siteId);
  const out = new Map<string, AdCost>();
  for (const [rows, share] of parts) {
    for (const r of rows) {
      const platform = r.ad_platform as AdPlatform;
      const [campaign_id, ad_group_id, ad_id] = [String(r.campaign_id), String(r.ad_group_id ?? ""), String(r.ad_id ?? "")];
      const key = [platform, campaign_id, ad_group_id, ad_id].join("|");
      const name = (l: AdLevel, id: string) => names.get(`${platform}|${l}|${id}`) ?? id;
      const a = out.get(key) ?? {
        ad_platform: platform, campaign_id, ad_group_id, ad_id,
        campaign: name("campaign", campaign_id), ad_group: name("ad_group", ad_group_id), ad: name("ad", ad_id),
        channel: VISITS[platform].channel, source: VISITS[platform].source, cost: 0, clicks: 0, impressions: 0,
      };
      a.cost += whole(Number(r.cost) * share);
      a.clicks += whole(Number(r.clicks) * share);
      a.impressions += whole(Number(r.impressions) * share);
      out.set(key, a);
    }
  }
  return [...out.values()];
}

/** Every stored name, by `platform|level|id`. */
export async function adNames(db: Database, siteId: string): Promise<Map<string, string>> {
  const rows = await db.all<{ ad_platform: string; level: string; id: string; name: string }>("SELECT ad_platform, level, id, name FROM ad_names WHERE site_id = ?", [siteId]);
  return new Map(rows.map((r) => [`${r.ad_platform}|${r.level}|${r.id}`, r.name]));
}

/** What the visits of each campaign were tagged with, by `platform|id`. An empty set: it had visits, without a tag. */
export async function adTags(db: Database, siteId: string): Promise<Map<string, Set<string>>> {
  const rows = await db.all<{ ad_platform: string; campaign_id: string; tag: string }>("SELECT ad_platform, campaign_id, tag FROM ad_tags WHERE site_id = ? LIMIT 10000", [siteId]);
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const key = `${r.ad_platform}|${r.campaign_id}`;
    const set = out.get(key) ?? new Set();
    if (r.tag) set.add(r.tag.toLowerCase());
    out.set(key, set);
  }
  return out;
}

/**
 * The account whose numbers count instead of a cost added by hand, on the days it covers. A cost with a name of its own
 * ("Agency fee") is something else than the ads, and one for a campaign the account doesn't have is another account's.
 * A campaign goes by its name, its id or the tag of its links.
 */
export function coveringAccount(c: CostRow, accounts: AdAccountRow[], names: Map<string, string>, tags: Map<string, Set<string>>): AdAccountRow | null {
  if (c.name !== null) return null;
  for (const a of accounts) {
    if (!a.oldest || !a.newest) continue;
    const visits = VISITS[a.ad_platform];
    if (c.channel !== null && !c.channel_auto && c.channel !== visits.channel) continue;
    if (c.source !== null && !visits.names.includes(c.source.toLowerCase())) continue;
    if (c.campaign !== null) {
      const wanted = c.campaign.toLowerCase();
      const known =
        [...names].some(([k, name]) => k.startsWith(`${a.ad_platform}|campaign|`) && !k.endsWith(`|${UNLISTED}`) && (name.toLowerCase() === wanted || k.endsWith(`|${wanted}`))) ||
        [...tags].some(([k, set]) => k.startsWith(`${a.ad_platform}|`) && set.has(wanted));
      if (!known) continue;
    } else if (c.source === null) continue; // A whole channel can hold other platforms' ads too.
    return a;
  }
  return null;
}

/** The part of a hand-added cost in a range that an account's numbers don't stand in for. */
export function uncoveredCost(c: CostRow, from: number, to: number, account: AdAccountRow | null): number {
  if (!account) return costBetween(c, c.cost, from, to);
  return costBetween(c, c.cost, from, Math.min(to, dayNumber(account.oldest!))) + costBetween(c, c.cost, Math.max(from, dayNumber(account.newest!) + 1), to);
}

// ---------------------------------------------------------------------------
// Campaigns that can't be matched
// ---------------------------------------------------------------------------

export interface UnmatchedCampaign {
  ad_platform: AdPlatform;
  campaign_id: string;
  campaign: string;
  cost: number;
  clicks: number;
  /** `auto_tagging_off`: the account doesn't tag its links. `no_visits`: it does, but no visit carried the campaign. */
  reason: "auto_tagging_off" | "no_visits";
}

/** Campaigns that got clicks in the last 30 days, of which OpenRev has no visit, and whether ad groups are told apart. */
export async function adMatching(db: Database, site: Site, now = Date.now()): Promise<{ since: string | null; unmatched: UnmatchedCampaign[]; ad_groups: Partial<Record<AdPlatform, boolean>> }> {
  const accounts = await adAccounts(db, site.id);
  const first = await db.first<{ t: number | null }>("SELECT MIN(started_at) AS t FROM sessions WHERE site_id = ?", [site.id]);
  if (!accounts.length || !first?.t) return { since: null, unmatched: [], ad_groups: {} };
  // Clicks from before the script was there can't have visits. The day it came counts in part, so it's left out.
  const since = latest(addDays(formatLocalDate(site.timezone, Number(first.t)), 1), formatLocalDate(site.timezone, now - 30 * DAY));
  const [y, m, d] = since.split("-").map(Number);
  const [costs, visits, names] = await Promise.all([
    db.all<{ ad_platform: AdPlatform; campaign_id: string; cost: number; clicks: number }>(
      "SELECT ad_platform, campaign_id, SUM(cost) AS cost, SUM(clicks) AS clicks FROM ad_costs WHERE site_id = ? AND day >= ? GROUP BY ad_platform, campaign_id HAVING SUM(clicks) > 0 ORDER BY SUM(cost) DESC",
      [site.id, since],
    ),
    db.all<{ ad_platform: AdPlatform | null; campaign_id: string | null; campaign: string | null; grouped: number }>(
      `SELECT ad_platform, campaign_id, LOWER(utm_campaign) AS campaign, MAX(CASE WHEN ad_group_id IS NULL THEN 0 ELSE 1 END) AS grouped FROM sessions
       WHERE site_id = ? AND started_at >= ? AND (campaign_id IS NOT NULL OR utm_campaign IS NOT NULL) GROUP BY ad_platform, campaign_id, LOWER(utm_campaign)`,
      [site.id, zonedTime(site.timezone, y, m, d)],
    ),
    adNames(db, site.id),
  ]);
  const seen = new Set<string>();
  const ad_groups: Partial<Record<AdPlatform, boolean>> = Object.fromEntries(accounts.map((a) => [a.ad_platform, false]));
  for (const v of visits) {
    if (v.campaign_id) seen.add(`${v.ad_platform}|${v.campaign_id}`);
    if (v.campaign) seen.add(v.campaign);
    if (v.ad_platform && Number(v.grouped)) ad_groups[v.ad_platform] = true;
  }
  const unmatched = costs.flatMap((c): UnmatchedCampaign[] => {
    const campaign = names.get(`${c.ad_platform}|campaign|${c.campaign_id}`) ?? c.campaign_id;
    if (c.campaign_id === UNLISTED || seen.has(`${c.ad_platform}|${c.campaign_id}`) || seen.has(campaign.toLowerCase()) || seen.has(c.campaign_id)) return [];
    const off = accounts.find((a) => a.ad_platform === c.ad_platform)?.auto_tagging === 0;
    return [{ ad_platform: c.ad_platform, campaign_id: c.campaign_id, campaign, cost: Number(c.cost), clicks: Number(c.clicks), reason: off ? "auto_tagging_off" : "no_visits" }];
  });
  return { since, unmatched: unmatched.slice(0, 50), ad_groups };
}
