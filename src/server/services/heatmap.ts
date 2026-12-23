import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { startOfLocalDay } from "../lib/time";
import { countedPath, deletePictures, deviceOf, pictureWanted, type Device } from "./heat-pictures";
import type { IncomingEvent, RequestMeta } from "./ingest";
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
/** A visitor who buys within these days after a page view counts as a buyer. */
export const WAIT_DAYS = 7;
/** Different places per page view, and rows of totals per website and day. What's beyond counts as "elsewhere". */
const MAX_TARGETS = 60;
export const MAX_ROWS = 5000;
const MAX_VIEWS_PER_VISIT = 100;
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

/** The share of visits (percent) that gives about DAILY_VIEWS page views, from how the last day went. */
export function nextRate(last: DayRow): number {
  const part = last.full_at ? Math.max(60_000, Number(last.full_at) - Number(last.day)) / DAY : 1;
  const all = Number(last.views) / (Number(last.rate) / 100) / Math.min(1, part);
  return all > DAILY_VIEWS ? Math.max(0.01, Math.round((DAILY_VIEWS / all) * 10_000) / 100) : 100;
}

/** Per website, for some minutes: this server asks the database once, not for every page view. */
const rates = new Map<string, { until: number; rate: number }>();

async function rateToday(db: Database, site: Site, now: number): Promise<number> {
  const known = rates.get(site.id);
  if (known && known.until > now) return known.rate;
  const today = startOfLocalDay(site.timezone, now);
  const last = await db.first<DayRow>("SELECT day, views, rate, full_at FROM heat_days WHERE site_id = ? ORDER BY day DESC LIMIT 1", [site.id]);
  const rate = !last ? 100 : Number(last.day) < today ? nextRate(last) : Number(last.views) >= DAILY_VIEWS ? 0 : Number(last.rate);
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
  return { heat: true, picture: await pictureWanted(rt.db, site.id, path, deviceOf(device()), now) };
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
function places(list: unknown): [string, number][] {
  if (!Array.isArray(list)) return [];
  const out = new Map<string, number>();
  for (const item of list.slice(0, MAX_TARGETS)) {
    if (Array.isArray(item) && isTarget(item[0]) && Number.isInteger(item[1]) && item[1] > 0) out.set(item[0], Math.min(50, (out.get(item[0]) ?? 0) + item[1]));
  }
  return [...out];
}

type ViewData = { depth: number } & Partial<Record<Kind, [string, number][]>>;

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
  for (const kind of KINDS) {
    const list = places(input[kind]);
    if (list.length) data[kind] = list;
  }
  const json = JSON.stringify(data);
  const known = await db.run("UPDATE heat_views SET data = ? WHERE session_id = ? AND view_id = ? AND site_id = ? AND path = ?", [json, session.id, input.view, site.id, path]);
  if (known.changes) return { ok: true };
  if (!inSample(`${session.id} heat`, await rateToday(db, site, now))) return { ok: false, reason: "not_sampled" };
  const mine = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM heat_views WHERE session_id = ?", [session.id]);
  if (Number(mine?.n ?? 0) >= MAX_VIEWS_PER_VISIT) return { ok: false, reason: "limit" };
  const today = startOfLocalDay(site.timezone, now);
  const rate = rates.get(site.id)?.rate ?? 100;
  const room = await db.first<{ views: number }>(
    `INSERT INTO heat_days (site_id, day, views, rate) VALUES (?, ?, 1, ?)
     ON CONFLICT (site_id, day) DO UPDATE SET views = heat_days.views + 1 WHERE heat_days.views < ? RETURNING views`,
    [site.id, today, rate, DAILY_VIEWS],
  );
  if (!room) return { ok: false, reason: "limit" };
  if (Number(room.views) >= DAILY_VIEWS) {
    await db.run("UPDATE heat_days SET full_at = ? WHERE site_id = ? AND day = ? AND full_at IS NULL", [now, site.id, today]);
    rates.delete(site.id);
  }
  // Only while the visit is still there: an erased visitor must not come back.
  await db.run(
    `INSERT INTO heat_views (session_id, view_id, site_id, visitor_id, ts, day, path, device, data)
     SELECT s.id, ?, s.site_id, s.visitor_id, CAST(? AS BIGINT), CAST(? AS BIGINT), ?, ?, ? FROM sessions s WHERE s.id = ? AND s.site_id = ?
     ON CONFLICT (session_id, view_id) DO NOTHING`,
    [input.view, now, today, path, deviceOf(session.device), json, session.id, site.id],
  );
  return { ok: true };
}

// ---- the daily totals ---------------------------------------------------------------

interface ViewRow {
  session_id: string;
  view_id: string;
  site_id: string;
  visitor_id: string;
  day: number;
  path: string;
  device: Device;
  data: string;
}

/** Which of these visitors paid, at any time. */
async function buyersOf(db: Database, siteId: string, visitors: string[]): Promise<Set<string>> {
  const buyers = new Set<string>();
  const all = [...new Set(visitors)];
  for (let i = 0; i < all.length; i += 90) {
    const part = all.slice(i, i + 90);
    const rows = await db.all<{ visitor_id: string }>(`SELECT DISTINCT visitor_id FROM payments WHERE site_id = ? AND type <> 'refund' AND visitor_id IN (${part.map(() => "?").join(", ")})`, [siteId, ...part]);
    for (const row of rows) buyers.add(row.visitor_id);
  }
  return buyers;
}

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

/** Views per run, and rows written per run: D1's free plan allows 50 queries. */
const FOLD_VIEWS = 150;
const FOLD_ROWS = 100;

/** Adds page views that waited long enough to their day's totals. True when there may be more. */
export async function foldViews(rt: Runtime, now = Date.now()): Promise<boolean> {
  const { db } = rt;
  const first = await db.first<{ site_id: string; day: number }>("SELECT site_id, day FROM heat_views WHERE ts < ? ORDER BY ts LIMIT 1", [now - WAIT_DAYS * DAY]);
  if (!first) return false;
  const [siteId, day] = [first.site_id, Number(first.day)];
  const rows = await db.all<ViewRow>("SELECT session_id, view_id, site_id, visitor_id, day, path, device, data FROM heat_views WHERE site_id = ? AND day = ? AND ts < ? ORDER BY ts LIMIT ?", [
    siteId,
    day,
    now - WAIT_DAYS * DAY,
    FOLD_VIEWS,
  ]);
  const buyers = await buyersOf(
    db,
    siteId,
    rows.map((r) => r.visitor_id),
  );
  const stored = Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM heat_totals WHERE site_id = ? AND day = ?", [siteId, day]))?.n ?? 0);
  const totals = new Map<string, (string | number)[]>();
  const done: ViewRow[] = [];
  for (const row of rows) {
    if (totals.size > FOLD_ROWS) break;
    done.push(row);
    const bought = buyers.has(row.visitor_id);
    for (const [kind, place, n] of countsOf(row.data)) {
      // A flood of made-up places can't fill the database.
      const target = isTarget(place) && stored + totals.size >= MAX_ROWS ? "" : place;
      const key = `${row.device} ${kind} ${target} ${row.path}`;
      const total = totals.get(key) ?? [siteId, day, row.path, row.device, kind, target, 0, 0];
      total[bought ? 6 : 7] = Number(total[bought ? 6 : 7]) + n;
      totals.set(key, total);
    }
  }
  const statements: Statement[] = [];
  const list = [...totals.values()];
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

/** Once a day: what's too old. */
export async function deleteOldHeat(rt: Runtime, now = Date.now()): Promise<void> {
  const kept = rt.config.retentionDays && rt.config.retentionDays > 0 ? Math.min(KEEP_DAYS, rt.config.retentionDays) : KEEP_DAYS;
  await rt.db.run("DELETE FROM heat_totals WHERE day < ?", [now - kept * DAY]);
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
  views: { buyers: number; others: number };
  depth: Total[];
  places: Total[];
  picture: { id: string; taken_at: number } | null;
  devices: Record<Device, number>;
}

/** Recent page views read at once, to add to the totals. */
const MAX_RECENT = 5000;

export async function heatmap(db: Database, site: Site, path: string, device: Device, range: HeatRange): Promise<Heatmap> {
  const scope = "site_id = ? AND path = ? AND day >= ? AND day < ?";
  const params = [site.id, path, startOfLocalDay(site.timezone, range.from), range.to];
  const [stored, recent, devices, recentDevices, picture] = await Promise.all([
    db.all<Total>(`SELECT kind, target, SUM(buyers) AS buyers, SUM(others) AS others FROM heat_totals WHERE ${scope} AND device = ? GROUP BY kind, target ORDER BY SUM(buyers) + SUM(others) DESC LIMIT 3000`, [...params, device]),
    db.all<ViewRow>(`SELECT visitor_id, data FROM heat_views WHERE ${scope} AND device = ? ORDER BY ts DESC LIMIT ${MAX_RECENT}`, [...params, device]),
    db.all<{ device: Device; n: number }>(`SELECT device, SUM(buyers + others) AS n FROM heat_totals WHERE ${scope} AND kind = 'view' GROUP BY device`, params),
    db.all<{ device: Device; n: number }>(`SELECT device, COUNT(*) AS n FROM heat_views WHERE ${scope} GROUP BY device`, params),
    db.first<{ id: string; taken_at: number }>("SELECT id, taken_at FROM heat_pictures WHERE site_id = ? AND path = ? AND device = ? AND taken_at > 0 AND deleted_at IS NULL ORDER BY taken_at DESC LIMIT 1", [site.id, path, device]),
  ]);
  const buyers = await buyersOf(
    db,
    site.id,
    recent.map((r) => r.visitor_id),
  );
  const totals = new Map<string, Total>();
  const add = (kind: string, target: string, bought: number, others: number) => {
    const total = totals.get(`${kind} ${target}`) ?? { kind, target, buyers: 0, others: 0 };
    total.buyers += bought;
    total.others += others;
    totals.set(`${kind} ${target}`, total);
  };
  for (const row of stored) add(row.kind, row.target, Number(row.buyers), Number(row.others));
  for (const row of recent) {
    const bought = buyers.has(row.visitor_id);
    for (const [kind, target, n] of countsOf(row.data)) add(kind, target, bought ? n : 0, bought ? 0 : n);
  }
  const all = [...totals.values()];
  const views = totals.get("view ");
  const perDevice: Record<Device, number> = { desktop: 0, mobile: 0, tablet: 0 };
  for (const row of [...devices, ...recentDevices]) perDevice[deviceOf(row.device)] += Number(row.n);
  return {
    views: { buyers: views?.buyers ?? 0, others: views?.others ?? 0 },
    depth: all.filter((t) => t.kind === "depth"),
    places: all.filter((t) => (KINDS as readonly string[]).includes(t.kind)).sort((a, b) => b.buyers + b.others - a.buyers - a.others),
    picture: picture ? { id: picture.id, taken_at: Number(picture.taken_at) } : null,
    devices: perDevice,
  };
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
