import type { Database, SqlValue } from "../db/types";
import { SPEED_BINS, SPEED_COLUMNS, SPEED_INFO, SPEED_METRICS, type SpeedMetric } from "../lib/speed";
import { localParts, planBuckets, startOfLocalDay, zonedTime } from "../lib/time";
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
/** To compare fast and slow visits: visits of each kind, and conversions of both together. */
export const MIN_VISITS = 100;
export const MIN_CONVERSIONS = 10;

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
  /** Only for viewers who see revenue, and when conversions are purchases. */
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
  if (fast.visits < MIN_VISITS || slow.visits < MIN_VISITS || total < MIN_CONVERSIONS) return "too_little";
  const share = total / (fast.visits + slow.visits);
  const error = Math.sqrt(share * (1 - share) * (1 / fast.visits + 1 / slow.visits));
  const z = error ? (fast.conversion_rate - slow.conversion_rate) / error : 0;
  return z > 2.58 ? "fast" : z < -2.58 ? "slow" : "none";
}

const SLOW = `CASE WHEN AVG(e.lcp) > ${FAST_LCP} THEN 1 ELSE 0 END AS slow`;

/**
 * Visits by how fast their pages were, and how many converted: per page (key: its path) and for whole visits (key: null).
 * A visit is slow at a page when the page's LCP was above Google's "good" (their average, if it loaded more than once).
 * It converted when the visitor bought in that visit after seeing the page, or completed the #1 KPI goal.
 */
async function fastAndSlow(db: Database, q: StatsQuery, device: string | null, convertedBy: "purchase" | "goal" | null): Promise<Map<string | null, FastSlow>> {
  const { from, to } = q.range;
  const onDevice = device ? " AND s.device = ?" : "";
  const deviceParam: SqlValue[] = device ? [device] : [];
  const read = (perPage: boolean) => {
    const page = perPage ? "e.path" : "''";
    // PostgreSQL doesn't group by a constant.
    const by = perPage ? "e.path, e.session_id" : "e.session_id";
    const visits = db.all<Row>(
      `SELECT x.page, x.slow, COUNT(*) AS visits FROM (
         SELECT ${page} AS page, e.session_id, ${SLOW}
         FROM events e ${device ? "JOIN sessions s ON s.id = e.session_id" : ""}
         WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ? AND e.lcp IS NOT NULL${onDevice}
         GROUP BY ${by}
       ) x GROUP BY x.page, x.slow`,
      [q.site.id, from, to, ...deviceParam],
    );
    // From the few payments (or goals) to the pages of their visits. COALESCE hides the event type, to keep SQLite on
    // the events_session index: on (site_id, type, ts) it would read every pageview for each of them.
    const views = "COALESCE(e.type, '') = 'pageview' AND e.ts >= ? AND e.ts < ? AND e.lcp IS NOT NULL";
    const converted =
      convertedBy === "purchase"
        ? db.all<Row>(
            `SELECT x.page, x.slow, COUNT(DISTINCT CASE WHEN x.type = 'new' THEN x.session_id END) AS conversions, SUM(x.revenue) AS revenue FROM (
               SELECT ${page} AS page, e.session_id, p.id, p.type, p.revenue, ${SLOW}
               FROM payments p JOIN events e ON e.session_id = p.last_session_id ${device ? "JOIN sessions s ON s.id = e.session_id" : ""}
               WHERE p.site_id = ? AND p.ts >= ? AND p.type <> 'renewal' AND ${views}${onDevice}
               GROUP BY ${by}, p.id, p.type, p.revenue, p.ts HAVING MIN(e.ts) <= p.ts
             ) x GROUP BY x.page, x.slow`,
            [q.site.id, from, from, to, ...deviceParam],
          )
        : convertedBy === "goal"
          ? db.all<Row>(
              `SELECT x.page, x.slow, COUNT(*) AS conversions FROM (
                 SELECT ${page} AS page, e.session_id, ${SLOW}
                 FROM (SELECT session_id, MAX(ts) AS ts FROM events WHERE site_id = ? AND type = 'goal' AND name = ? AND ts >= ? GROUP BY session_id) g
                 JOIN events e ON e.session_id = g.session_id ${device ? "JOIN sessions s ON s.id = e.session_id" : ""}
                 WHERE ${views}${onDevice}
                 GROUP BY ${by}, g.ts HAVING MIN(e.ts) <= g.ts
               ) x GROUP BY x.page, x.slow`,
              [q.site.id, q.site.settings.kpiGoal, from, from, to, ...deviceParam],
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
 * share of loads that aren't good. Pages without revenue come after, by visitors.
 */
export function fixFirst(pages: SpeedPageRow[], limit = 5): FixFirst[] {
  const out: FixFirst[] = [];
  for (const p of pages) {
    const worst = (["lcp", "inp", "cls"] as const)
      .map((metric) => ({ metric, s: p[metric] }))
      .filter((x): x is { metric: "lcp" | "inp" | "cls"; s: MetricStats } => !!x.s && !x.s.few && x.s.rating !== "good")
      .sort((a, b) => b.s.needs_work + b.s.poor - (a.s.needs_work + a.s.poor))[0];
    if (!worst || !p.visitors) continue;
    const { metric, s } = worst;
    out.push({ page: p.page, metric, p75: s.p75, rating: s.rating, share: s.needs_work + s.poor, visitors: p.visitors, ...(p.revenue === undefined ? {} : { revenue: p.revenue }) });
  }
  const revenue = (f: FixFirst) => Math.max(0, f.revenue ?? 0) * f.share;
  return out.sort((a, b) => revenue(b) - revenue(a) || b.visitors * b.share - a.visitors * a.share).slice(0, limit);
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
  const read = (select: string, dim: string, group: string, anyDevice = false) =>
    db.all<Row>(
      `SELECT ${select}, ${sums} FROM speed_stats WHERE site_id = ? AND dim = ? AND ts >= ? AND ts < ?${device && !anyDevice ? " AND device = ?" : ""} GROUP BY ${group}`,
      [q.site.id, dim, from, to, ...(device && !anyDevice ? [device] : [])],
    );
  const withRevenue = includesRevenue(q);
  const bought = withRevenue ? await db.first("SELECT 1 AS found FROM payments WHERE site_id = ? AND type = 'new' LIMIT 1", [q.site.id]) : null;
  const convertedBy = bought ? ("purchase" as const) : q.site.settings.kpiGoal ? ("goal" as const) : null;

  const [series, devices, pageRows, countries, browsers, viewed, visits] = await Promise.all([
    // Each load is counted under exactly one browser, so the browsers add up to the website.
    read(`${plan.sql("ts")} AS b`, "browser", "b"),
    read("device AS value", "browser", "device", true),
    read("value", "page", "value"),
    read("value", "country", "value"),
    read("value", "browser", "value"),
    breakdown(db, { ...q, filters: device ? [{ dim: "device", op: "is", values: [device] }] : [], imported: false }, "page", { limit: 1000 }),
    fastAndSlow(db, q, device, convertedBy),
  ]);

  const total: Row = {};
  for (const row of series) for (const c of SPEED_COLUMNS) total[c] = n(total[c]) + n(row[c]);
  const byBucket = new Map(series.map((r) => [n(r.b), r]));
  const loads = (r: Row) => SPEED_COLUMNS.reduce((sum, c) => (c.startsWith(SPEED_INFO.ttfb.column) || c.startsWith(SPEED_INFO.cls.column) ? sum + n(r[c]) : sum), 0);
  const list = (rows: Row[]) =>
    rows
      .sort((a, b) => loads(b) - loads(a))
      .slice(0, limit)
      .map((r) => ({ value: String(r.value ?? ""), ...speedStats(r) }));
  const views = new Map(viewed.map((v) => [v.value, v]));
  const pages: SpeedPageRow[] = pageRows.map((r) => {
    const page = String(r.value ?? "");
    const v = views.get(page);
    return { page, ...speedStats(r), visitors: v?.visitors ?? 0, ...(withRevenue ? { revenue: v?.revenue ?? 0 } : {}), visits: visits.get(page) ?? null };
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
    pages: pages.slice(0, limit),
    devices: list(devices),
    countries: list(countries),
    browsers: list(browsers),
  };
}
