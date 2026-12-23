import type { Database, SqlValue } from "../db/types";
import { SPEED_BINS, SPEED_COLUMNS, SPEED_INFO, SPEED_METRICS, type SpeedMetric } from "../lib/speed";
import { localParts, planBuckets, startOfLocalDay, zonedTime } from "../lib/time";
import { rangeNotes, rawWindow } from "./rollup-reports";
import { breakdown, includesRevenue, type StatsQuery } from "./stats";

export type Rating = "good" | "needs_work" | "poor";

/** One metric of a page, a country, a day...: null where nothing was measured. */
export interface MetricStats {
  /** The 75th percentile: three out of four loads were this fast or faster. In ms, and CLS as a plain number. */
  p75: number;
  rating: Rating;
  /** Measured loads. */
  samples: number;
  /** Too few to rely on. */
  few: boolean;
  /** The shares of good, needs work and poor loads. */
  good: number;
  needs_work: number;
  poor: number;
}
export type SpeedStats = Record<SpeedMetric, MetricStats | null>;

/** Below this many loads, a percentile says little: one slow visitor moves it. */
export const FEW_SAMPLES = 50;
/**
 * To compare fast and slow visits: visits of each kind, and the conversions each kind would have if speed made no
 * difference. With fewer, one conversion more or less decides, and the test below would name a winner by chance.
 */
export const MIN_VISITS = 100;
export const MIN_EXPECTED = 5;
/** A purchase belongs to a visit when it came during it or this soon after: checkouts are often on another website. */
const CHECKOUT_MS = 3_600_000;
/** Pages the report looks at: those with the most measured loads, and those that earn the most, whatever their traffic. */
const MAX_PAGES = 1000;
const MAX_EARNERS = 60;

const DEVICES = ["desktop", "mobile", "tablet"];
/** The slowest LCP Google calls good: a visit is fast up to here, and slow above. */
const FAST_LCP = SPEED_INFO.lcp.good;

const n = (v: unknown) => Number(v ?? 0) || 0;
type Row = Record<string, unknown>;

function metricStats(metric: SpeedMetric, row: Row): MetricStats | null {
  const { column, limits, good, poor } = SPEED_INFO[metric];
  const bins = Array.from({ length: SPEED_BINS }, (_, i) => n(row[`${column}${i}`]));
  const samples = bins.reduce((a, b) => a + b, 0);
  if (!samples) return null;
  let before = 0;
  let i = 0;
  while (before + bins[i] < samples * 0.75) before += bins[i++];
  // Somewhere between the counter's limits: as far in as the loads still needed. The last one has no upper limit.
  const from = i ? limits[i - 1] : 0;
  const to = limits[i] ?? from * 2;
  // Rounded up, so it stays on its own side of Google's limits.
  const p75 = Math.ceil(from + (to - from) * ((samples * 0.75 - before) / bins[i]));
  const upTo = (limit: number) => bins.slice(0, limits.indexOf(limit) + 1).reduce((a, b) => a + b, 0) / samples;
  return {
    p75: metric === "cls" ? p75 / 1000 : p75,
    rating: p75 <= good ? "good" : p75 <= poor ? "needs_work" : "poor",
    samples,
    few: samples < FEW_SAMPLES,
    good: upTo(good),
    needs_work: upTo(poor) - upTo(good),
    poor: 1 - upTo(poor),
  };
}

function speedStats(row: Row): SpeedStats {
  return Object.fromEntries(SPEED_METRICS.map((m) => [m, metricStats(m, row)])) as SpeedStats;
}

// ---------------------------------------------------------------------------
// Fast and slow visits
// ---------------------------------------------------------------------------

export interface VisitGroup {
  visits: number;
  conversions: number;
  conversion_rate: number;
  /** New purchases, before refunds. Only for viewers who see revenue, and when conversions are purchases. */
  revenue?: number;
}

export interface FastSlow {
  fast: VisitGroup;
  slow: VisitGroup;
  /**
   * Which visits converted more often. "too_little": not enough visits or conversions to tell. "none": the difference
   * is small enough to be chance.
   */
  verdict: "fast" | "slow" | "none" | "too_little";
}

/** Compares two conversion rates; only a difference that chance gives less than once in a hundred times counts. */
export function verdict(fast: VisitGroup, slow: VisitGroup): FastSlow["verdict"] {
  const total = fast.conversions + slow.conversions;
  const share = total / (fast.visits + slow.visits || 1);
  if (Math.min(fast.visits, slow.visits) < MIN_VISITS || Math.min(fast.visits, slow.visits) * share < MIN_EXPECTED) return "too_little";
  const error = Math.sqrt(share * (1 - share) * (1 / fast.visits + 1 / slow.visits));
  const z = error ? (fast.conversion_rate - slow.conversion_rate) / error : 0;
  return z > 2.58 ? "fast" : z < -2.58 ? "slow" : "none";
}

const SLOW = `CASE WHEN AVG(e.lcp) > ${FAST_LCP} THEN 1 ELSE 0 END AS slow`;

/**
 * Visits by how fast their pages were, and how many converted: per page (key: its path) and for whole visits (key: null).
 * A visit is slow at a page when the page's LCP was above Google's "good" (their average, if it loaded more than once).
 * It converted when the visitor bought something new in that visit after seeing the page, or completed the #1 KPI goal.
 * `pages` narrows the rows per page: a condition on e.path, with its parameters.
 */
async function fastAndSlow(db: Database, q: StatsQuery, device: string | null, convertedBy: "purchase" | "goal" | null, pages: { sql: string; params: SqlValue[] }): Promise<Map<string | null, FastSlow>> {
  const { from, to } = q.range;
  const onDevice = device ? " AND s.device = ?" : "";
  const deviceParam: SqlValue[] = device ? [device] : [];
  const read = (perPage: boolean) => {
    const page = perPage ? "e.path" : "''";
    // PostgreSQL doesn't group by a constant.
    const only = perPage ? ` AND ${pages.sql}` : "";
    const onlyParams = perPage ? pages.params : [];
    const by = perPage ? "e.path, e.session_id" : "e.session_id";
    const visits = db.all<Row>(
      `SELECT x.page, x.slow, COUNT(*) AS visits FROM (
         SELECT ${page} AS page, e.session_id, ${SLOW}
         FROM events e ${device ? "JOIN sessions s ON s.id = e.session_id" : ""}
         WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ? AND e.lcp IS NOT NULL${onDevice}${only}
         GROUP BY ${by}
       ) x GROUP BY x.page, x.slow`,
      [q.site.id, from, to, ...deviceParam, ...onlyParams],
    );
    // From the few payments (or goals) to the pages of their visits. COALESCE hides the event type, to keep SQLite on
    // the events_session index: on (site_id, type, ts) it would read every pageview for each of them.
    const views = "COALESCE(e.type, '') = 'pageview' AND e.ts >= ? AND e.ts < ? AND e.lcp IS NOT NULL";
    const converted =
      convertedBy === "purchase"
        ? db.all<Row>(
            `SELECT x.page, x.slow, COUNT(DISTINCT x.session_id) AS conversions, SUM(x.revenue) AS revenue FROM (
               SELECT ${page} AS page, e.session_id, p.id, p.revenue, ${SLOW}
               FROM payments p JOIN sessions s ON s.id = p.last_session_id JOIN events e ON e.session_id = s.id
               WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND p.type = 'new' AND p.ts <= s.last_seen_at + ${CHECKOUT_MS} AND ${views}${onDevice}${only}
               GROUP BY ${by}, p.id, p.revenue, p.ts HAVING MIN(e.ts) <= p.ts
             ) x GROUP BY x.page, x.slow`,
            // A visit in the range can last a day, and be paid for just after it.
            [q.site.id, from, to + 86_400_000 + CHECKOUT_MS, from, to, ...deviceParam, ...onlyParams],
          )
        : convertedBy === "goal"
          ? db.all<Row>(
              `SELECT x.page, x.slow, COUNT(*) AS conversions FROM (
                 SELECT ${page} AS page, e.session_id, ${SLOW}
                 FROM (SELECT session_id, MAX(ts) AS ts FROM events WHERE site_id = ? AND type = 'goal' AND name = ? AND ts >= ? GROUP BY session_id) g
                 JOIN events e ON e.session_id = g.session_id ${device ? "JOIN sessions s ON s.id = e.session_id" : ""}
                 WHERE ${views}${onDevice}${only}
                 GROUP BY ${by}, g.ts HAVING MIN(e.ts) <= g.ts
               ) x GROUP BY x.page, x.slow`,
              [q.site.id, q.site.settings.kpiGoal, from, from, to, ...deviceParam, ...onlyParams],
            )
          : Promise.resolve([]);
    return Promise.all([visits, converted]);
  };
  const out = new Map<string | null, FastSlow>();
  const group = (): VisitGroup => ({ visits: 0, conversions: 0, conversion_rate: 0, ...(convertedBy === "purchase" ? { revenue: 0 } : {}) });
  const at = (key: string | null, slow: unknown) => {
    const entry = out.get(key) ?? { fast: group(), slow: group(), verdict: "too_little" as const };
    out.set(key, entry);
    return n(slow) ? entry.slow : entry.fast;
  };
  for (const [perPage, [visits, converted]] of [[true, await read(true)], [false, await read(false)]] as const) {
    const key = (r: Row) => (perPage ? String(r.page ?? "") : null);
    for (const r of visits) at(key(r), r.slow).visits = n(r.visits);
    for (const r of converted) {
      const g = at(key(r), r.slow);
      g.conversions = n(r.conversions);
      if (convertedBy === "purchase") g.revenue = n(r.revenue);
    }
  }
  for (const entry of out.values()) {
    for (const g of [entry.fast, entry.slow]) g.conversion_rate = g.visits ? Math.min(1, g.conversions / g.visits) : 0;
    entry.verdict = verdict(entry.fast, entry.slow);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface SpeedPageRow extends SpeedStats {
  page: string;
  /** Everyone who viewed the page in the range, measured or not. */
  visitors: number;
  /** Payments in the range from visitors who saw the page before they paid, as in the Pages report. */
  revenue?: number;
  visits: FastSlow | null;
}

export interface FixFirst {
  page: string;
  /** The Core Web Vital with the largest share of loads that aren't good. */
  metric: SpeedMetric;
  p75: number;
  rating: Rating;
  /** That share. */
  share: number;
  visitors: number;
  revenue?: number;
}

/**
 * Pages to fix first: those with a Core Web Vital that isn't good, by the revenue that passes through them times the
 * share of loads that aren't good. Pages without revenue come after, by visitors, and then those without visitors in
 * the range (a range can start halfway a day, and pageviews can be deleted sooner than counters).
 */
export function fixFirst(pages: SpeedPageRow[], limit = 5): FixFirst[] {
  const out: FixFirst[] = [];
  for (const p of pages) {
    const worst = (["lcp", "inp", "cls"] as const)
      .map((metric) => ({ metric, s: p[metric] }))
      .filter((x): x is { metric: "lcp" | "inp" | "cls"; s: MetricStats } => !!x.s && !x.s.few && x.s.rating !== "good")
      .sort((a, b) => b.s.needs_work + b.s.poor - (a.s.needs_work + a.s.poor))[0];
    if (!worst) continue;
    const { metric, s } = worst;
    out.push({ page: p.page, metric, p75: s.p75, rating: s.rating, share: s.needs_work + s.poor, visitors: p.visitors, ...(p.revenue === undefined ? {} : { revenue: p.revenue }) });
  }
  const revenue = (f: FixFirst) => Math.max(0, f.revenue ?? 0) * f.share;
  const samples = new Map(pages.map((p) => [p.page, Math.max(...SPEED_METRICS.map((m) => p[m]?.samples ?? 0))]));
  return out
    .sort((a, b) => revenue(b) - revenue(a) || b.visitors * b.share - a.visitors * a.share || samples.get(b.page)! * b.share - samples.get(a.page)! * a.share)
    .slice(0, limit);
}

/**
 * How fast the website's pages were for visitors in the range. Counters are kept per day at midnight in the website's
 * timezone (`opts.timezone`, which the query may override), so they cover every website day the range touches; visits and
 * revenue use the exact range. Filters don't apply, except the device: the counters aren't kept per source or goal.
 */
export async function speedReport(db: Database, q: StatsQuery, opts: { timezone: string; device?: string | null; limit?: number }) {
  const tz = opts.timezone;
  const device = opts.device && DEVICES.includes(opts.device) ? opts.device : null;
  const limit = Math.min(Math.max(Math.trunc(opts.limit || 100), 1), 500);
  const from = startOfLocalDay(tz, q.range.from);
  const last = localParts(tz, q.range.to - 1);
  const to = zonedTime(tz, last.year, last.month, last.day + 1);
  const interval = q.range.interval === "hour" ? "day" : q.range.interval;
  const plan = planBuckets(tz, from, to, interval);
  const sums = SPEED_COLUMNS.map((c) => `SUM(${c}) AS ${c}`).join(", ");
  const read = (select: string, dim: string, group: string, opts: { anyDevice?: boolean; only?: { sql: string; params: SqlValue[] } } = {}) =>
    db.all<Row>(
      `SELECT ${select}, ${sums} FROM speed_stats WHERE site_id = ? AND dim = ? AND ts >= ? AND ts < ?${device && !opts.anyDevice ? " AND device = ?" : ""}${opts.only ? ` AND ${opts.only.sql}` : ""} GROUP BY ${group}`,
      [q.site.id, dim, from, to, ...(device && !opts.anyDevice ? [device] : []), ...(opts.only?.params ?? [])],
    );
  const withRevenue = includesRevenue(q);
  const bought = withRevenue ? await db.first("SELECT 1 AS found FROM payments WHERE site_id = ? AND type = 'new' LIMIT 1", [q.site.id]) : null;
  const convertedBy = bought ? ("purchase" as const) : q.site.settings.kpiGoal ? ("goal" as const) : null;

  // The pages to look at, chosen in the database: a website can have a page per order or per product.
  const filters: StatsQuery["filters"] = device ? [{ dim: "device", op: "is", values: [device] }] : [];
  const viewed = await breakdown(db, { ...q, filters, imported: false }, "page", { limit: 1000, sort: withRevenue ? "revenue" : "visitors" });
  const earners = viewed.filter((v) => v.revenue > 0).slice(0, MAX_EARNERS).map((v) => v.value);
  const LOADS = SPEED_COLUMNS.filter((c) => c.startsWith(SPEED_INFO.ttfb.column) || c.startsWith(SPEED_INFO.cls.column)).join(" + ");
  const among = (column: string) => ({
    sql: `(${column} IN (SELECT m.value FROM (
             SELECT value, SUM(${LOADS}) AS loads FROM speed_stats WHERE site_id = ? AND dim = 'page' AND ts >= ? AND ts < ?${device ? " AND device = ?" : ""}
             GROUP BY value ORDER BY loads DESC, value LIMIT ${MAX_PAGES}) m)${earners.length ? ` OR ${column} IN (${earners.map(() => "?").join(", ")})` : ""})`,
    params: [q.site.id, from, to, ...(device ? [device] : []), ...earners] as SqlValue[],
  });

  const [series, devices, pageRows, countries, browsers, visitors, visits] = await Promise.all([
    // Each load is counted under exactly one browser, so the browsers add up to the website.
    read(`${plan.sql("ts")} AS b`, "browser", "b"),
    read("device AS value", "browser", "device", { anyDevice: true }),
    read("value", "page", "value", { only: among("value") }),
    read("value", "country", "value"),
    read("value", "browser", "value"),
    // The breakdown counts the visitors of the 1,000 most visited pages; a slow page that earns can be outside them.
    viewed.length < 1000
      ? viewed
      : db.all<{ value: string; visitors: number }>(
          `SELECT e.path AS value, COUNT(DISTINCT e.visitor_id) AS visitors FROM events e ${device ? "JOIN sessions s ON s.id = e.session_id" : ""}
           WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ?${device ? " AND s.device = ?" : ""} AND ${among("e.path").sql} GROUP BY e.path`,
          [q.site.id, q.range.from, q.range.to, ...(device ? [device] : []), ...among("e.path").params],
        ),
    // Where old visits were deleted, those of buyers are still there: compared with them, everyone would seem to buy.
    fastAndSlow(db, rawWindow(q), device, convertedBy, among("e.path")),
  ]);

  const visitsFrom = rangeNotes(q, "visits").limitedFrom ?? null;
  const total: Row = {};
  for (const row of series) for (const c of SPEED_COLUMNS) total[c] = n(total[c]) + n(row[c]);
  const byBucket = new Map(series.map((r) => [n(r.b), r]));
  const loads = (r: Row) => SPEED_COLUMNS.reduce((sum, c) => (c.startsWith(SPEED_INFO.ttfb.column) || c.startsWith(SPEED_INFO.cls.column) ? sum + n(r[c]) : sum), 0);
  const list = (rows: Row[]) =>
    rows
      .sort((a, b) => loads(b) - loads(a))
      .slice(0, limit)
      .map((r) => ({ value: String(r.value ?? ""), ...speedStats(r) }));
  const people = new Map<string, number>([...visitors, ...(visitsFrom ? viewed : [])].map((v) => [v.value, n(v.visitors)]));
  const earned = new Map(viewed.map((v) => [v.value, v.revenue]));
  const pages: SpeedPageRow[] = pageRows.map((r) => {
    const page = String(r.value ?? "");
    return { page, ...speedStats(r), visitors: people.get(page) ?? 0, ...(withRevenue ? { revenue: earned.get(page) ?? 0 } : {}), visits: visits.get(page) ?? null };
  });
  pages.sort((a, b) => b.visitors - a.visitors || (a.page < b.page ? -1 : 1));

  return {
    /** Whether the website measures speed now, and the share of visits it measures. */
    enabled: !!q.site.settings.speed,
    sample_rate: q.site.speed_rate ?? 1,
    device,
    interval,
    summary: speedStats(total),
    timeseries: plan.buckets.map((b) => ({ date: b.label, start: b.start, ...speedStats(byBucket.get(b.key) ?? {}) })),
    fix_first: fixFirst(pages),
    /** What counts as a conversion: a purchase, the #1 KPI goal, or null when there's neither to count. */
    converted_by: convertedBy,
    goal: convertedBy === "goal" ? q.site.settings.kpiGoal : null,
    visits: visits.get(null) ?? null,
    /** The date from which `visits` counts (and visitors, for one device), when only daily totals are left of the days before. */
    visits_from: visitsFrom,
    pages: pages.slice(0, limit),
    devices: list(devices),
    countries: list(countries),
    browsers: list(browsers),
  };
}
