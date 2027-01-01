import type { Database, SqlValue } from "../db/types";
import { SESSION_DIMENSIONS, type SessionDimension } from "../lib/dimensions";
import { hiddenFilter } from "../lib/link-privacy";
import { withoutEmails } from "../lib/plain";
import { formatLocalDate, planBuckets, type Interval, type ResolvedRange } from "../lib/time";
import { bucketChannels, bucketGoals, bucketTotals, goalPropertyTotals, periodTotals, rawWindow, splitRange, valueTotals } from "./rollup-reports";
import { OTHER } from "./rollups";
import type { AttributionModel, Site } from "./sites";
import { withoutBefore } from "./payments";

/** Integer in [min, max]; anything missing or non-numeric (NaN from a bad query string) gets the default. */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value as number), min), max) : fallback;
}

// ---------------------------------------------------------------------------
// Dimensions & filters
// ---------------------------------------------------------------------------

export { SESSION_DIMENSIONS, type SessionDimension };
export const EVENT_DIMENSIONS = ["page", "goal", "outbound"] as const;
export type EventDimension = (typeof EVENT_DIMENSIONS)[number];
export type Dimension = SessionDimension | EventDimension;

export const ALL_DIMENSIONS: Dimension[] = [...(Object.keys(SESSION_DIMENSIONS) as SessionDimension[]), ...EVENT_DIMENSIONS];

export type FilterOp = "is" | "is_not" | "contains" | "not_contains";

export interface Filter {
  dim: Dimension;
  op: FilterOp;
  values: string[];
  /** On share links: it's about texts with their email addresses taken out (lib/link-privacy.ts), and so are its values. */
  hideEmails?: boolean;
}

export function isDimension(d: string): d is Dimension {
  return (ALL_DIMENSIONS as string[]).includes(d);
}

/**
 * Filters per query, values per filter and characters per value. Each page or goal filter is a subquery over the
 * events of every session in range, and share links and API keys can send filters, so their number is bounded.
 */
export const MAX_FILTERS = 10;
export const MAX_FILTER_VALUES = 20;
export const MAX_FILTER_VALUE_LENGTH = 300;

const filterValues = (values: string[]) => values.slice(0, MAX_FILTER_VALUES).map((v) => v.slice(0, MAX_FILTER_VALUE_LENGTH));

/** Parses filters from `filters=[{"dim":"country","op":"is","values":["US"]}]` or `filter_country=US` params. */
export function parseFilters(query: Record<string, string | undefined>): Filter[] {
  const out: Filter[] = [];
  if (query.filters) {
    try {
      const arr = JSON.parse(query.filters);
      if (Array.isArray(arr)) {
        for (const f of arr) {
          if (!f || typeof f.dim !== "string" || !isDimension(f.dim)) continue;
          const op: FilterOp = ["is", "is_not", "contains", "not_contains"].includes(f.op) ? f.op : "is";
          const values = (Array.isArray(f.values) ? f.values : [f.value]).filter((v: unknown) => v !== undefined && v !== null).map(String);
          if (values.length) out.push({ dim: f.dim, op, values: filterValues(values) });
        }
      }
    } catch {
      /* ignore malformed */
    }
  }
  for (const [key, value] of Object.entries(query)) {
    if (!key.startsWith("filter_") || value === undefined) continue;
    let dim = key.slice(7);
    if (dim === "goal" || dim === "page") {
      /* event dims */
    }
    if (!isDimension(dim)) continue;
    let op: FilterOp = "is";
    let v = value;
    const m = value.match(/^(is|is_not|contains|not_contains|does_not_contain):(.*)$/);
    if (m) {
      op = m[1] === "does_not_contain" ? "not_contains" : (m[1] as FilterOp);
      v = m[2];
    }
    out.push({ dim, op, values: filterValues(v.split("|")) });
  }
  if (out.length > MAX_FILTERS) throw new FilterError(`Up to ${MAX_FILTERS} filters at a time`);
  return out;
}

export class FilterError extends Error {}

interface SqlPart {
  sql: string;
  params: SqlValue[];
}

export function valueCondition(column: string, f: Filter): SqlPart {
  const col = `COALESCE(${column}, '')`;
  if (f.hideEmails) {
    const { sql, params } = hiddenFilter(col, f.op === "is" || f.op === "is_not" ? "is" : "contains", f.values);
    return { sql: f.op === "is" || f.op === "contains" ? sql : `NOT ${sql}`, params };
  }
  if (f.op === "contains" || f.op === "not_contains") {
    // `%` and `_` in the text are matched as themselves, not as LIKE wildcards.
    const parts = f.values.map(() => `LOWER(${col}) LIKE ? ESCAPE '\\'`);
    const params = f.values.map((v) => `%${v.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`);
    const sql = `(${parts.join(" OR ")})`;
    return { sql: f.op === "contains" ? sql : `NOT ${sql}`, params };
  }
  const placeholders = f.values.map(() => "?").join(", ");
  return { sql: `${col} ${f.op === "is" ? "IN" : "NOT IN"} (${placeholders})`, params: f.values };
}

/** WHERE fragment applying filters to a sessions alias. */
export function sessionFilterSql(db: Database, filters: Filter[], alias = "s"): SqlPart {
  const parts: string[] = [];
  const params: SqlValue[] = [];
  for (const f of filters) {
    if (f.dim in SESSION_DIMENSIONS) {
      const c = valueCondition(`${alias}.${SESSION_DIMENSIONS[f.dim as SessionDimension]}`, f);
      parts.push(c.sql);
      params.push(...c.params);
    } else {
      const type = f.dim === "page" ? "pageview" : f.dim === "goal" ? "goal" : "outbound";
      const column = f.dim === "page" ? "fe.path" : "fe.name";
      const positive: Filter = { ...f, op: f.op === "is_not" ? "is" : f.op === "not_contains" ? "contains" : f.op };
      const c = valueCondition(column, positive);
      const negate = f.op === "is_not" || f.op === "not_contains";
      // Most visits reach no goal, and say so themselves: then SQLite needn't look at their events. PostgreSQL joins the
      // two tables instead, and this would mislead its planner: on a big website, the funnel took four times as long.
      const some = f.dim === "goal" && db.dialect === "sqlite" ? `${alias}.goals > 0 AND ` : "";
      // A visit knows its last page, and with one page view that's its only page: most visits need no look at their events
      // here either. Not its first page: a visit can begin with a goal, on a page that it never viewed.
      const from =
        f.dim === "page" && db.dialect === "sqlite"
          ? `(SELECT ${alias}.exit_page AS path WHERE ${alias}.exit_page IS NOT NULL
              UNION ALL SELECT path FROM events WHERE (${alias}.pageviews > 1 OR ${alias}.exit_page IS NULL) AND session_id = ${alias}.id AND type = 'pageview') fe WHERE `
          : `events fe WHERE ${some}fe.session_id = ${alias}.id AND fe.type = '${type}' AND `;
      parts.push(`${negate ? "NOT " : ""}EXISTS (SELECT 1 FROM ${from}${c.sql})`);
      params.push(...c.params);
    }
  }
  return { sql: parts.length ? " AND " + parts.join(" AND ") : "", params };
}

export function attributionColumn(site: Site, override?: string | null): string {
  const model = (override ?? site.settings.attribution ?? "last_non_direct") as AttributionModel;
  if (model === "first_touch") return "first_session_id";
  if (model === "last_touch") return "last_session_id";
  return "touch_session_id";
}

const BOUNCE = "CASE WHEN s.pageviews <= 1 AND s.goals = 0 THEN 1 ELSE 0 END";
/** Visitors who became customers (first purchases only — renewals of older customers don't inflate conversion rates). */
const PAYING = "CASE WHEN p.type = 'new' AND p.visitor_id IS NOT NULL THEN p.visitor_id END";

/** New sales: without renewals, and refunds don't come off. */
const NEW_SALES = "SUM(CASE WHEN p.type = 'new' THEN 1 ELSE 0 END) AS new_payments, SUM(CASE WHEN p.type = 'new' THEN p.revenue ELSE 0 END) AS new_revenue";

export interface StatsQuery {
  site: Site;
  range: ResolvedRange;
  filters: Filter[];
  attribution?: string | null;
  /** Add imported history (Plausible, Google Analytics) where it covers the range. Default true. */
  imported?: boolean;
  /**
   * Include revenue (payments, customers). False for viewers who can't see revenue: reports skip payments and never
   * sort by revenue, and the routes leave the revenue fields out (lib/revenue.ts). Default true.
   */
  revenue?: boolean;
}

function n(v: unknown): number {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
}

/**
 * Imported history is daily totals per dimension, so it can't be filtered or combined: it's added only when no filters
 * are set, and left out with `imported: false`.
 */
export function includesImported(q: StatsQuery): boolean {
  return q.imported !== false && q.filters.length === 0;
}

export function includesRevenue(q: StatsQuery): boolean {
  return q.revenue !== false;
}

/** Dimensions imported history has values for. */
export const IMPORTED_DIMENSIONS = new Set<Dimension>([
  "channel",
  "source",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "entry_page",
  "exit_page",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "page",
  "goal",
  "outbound",
]);

const IMPORTED_SUMS = "SUM(i.visitors) AS visitors, SUM(i.visits) AS visits, SUM(i.pageviews) AS pageviews, SUM(i.bounces) AS bounces, SUM(i.duration) AS duration, SUM(i.events) AS events";
/** Imported rows count once their import is complete: the partial days of a running import stay out of reports. */
const DONE_IMPORT = "i.import_id IN (SELECT id FROM imports WHERE site_id = i.site_id AND status = 'done')";

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

export interface OverviewMetrics {
  visitors: number;
  new_visitors: number;
  returning_visitors: number;
  sessions: number;
  pageviews: number;
  bounce_rate: number;
  avg_session_duration: number;
  revenue: number;
  refunds: number;
  new_revenue: number;
  renewal_revenue: number;
  /** Renewals too. */
  payments: number;
  new_payments: number;
  /** Whoever paid, for a renewal too, known visitor or not. In the reports over time and by group it's only visitors with a first purchase. */
  customers: number;
  conversion_rate: number;
  revenue_per_visitor: number;
  kpi?: { goal: string; conversions: number; visitors: number; conversion_rate: number } | null;
}

async function overviewFor(db: Database, q: StatsQuery, from: number, to: number): Promise<OverviewMetrics> {
  const f = sessionFilterSql(db, q.filters);
  const hasFilters = q.filters.length > 0;
  const attr = attributionColumn(q.site, q.attribution);
  // Days whose raw rows are gone, or too many to read, come from the daily totals.
  const split = hasFilters ? null : splitRange(q.site, from, to);
  const [s, p, imp] = await Promise.all([
    split ? periodTotals(db, q.site, split) : db.first<Record<string, number>>(
      `SELECT COUNT(DISTINCT s.visitor_id) AS visitors,
              COUNT(DISTINCT CASE WHEN s.is_new = 1 THEN s.visitor_id END) AS new_visitors,
              COUNT(*) AS sessions,
              SUM(s.pageviews) AS pageviews,
              SUM(${BOUNCE}) AS bounces,
              SUM(s.duration) AS duration
       FROM sessions s
       WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}`,
      [q.site.id, from, to, ...f.params],
    ),
    includesRevenue(q)
      ? db.first<Record<string, number>>(
          `SELECT SUM(p.revenue) AS revenue,
                  SUM(CASE WHEN p.type = 'refund' THEN -p.revenue ELSE 0 END) AS refunds,
                  ${NEW_SALES},
                  SUM(CASE WHEN p.type = 'renewal' THEN p.revenue ELSE 0 END) AS renewal_revenue,
                  SUM(CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END) AS payments,
                  COUNT(DISTINCT ${PAYING}) AS paying_visitors,
                  COUNT(DISTINCT CASE WHEN p.type <> 'refund' THEN COALESCE(p.visitor_id, p.customer_id, p.email, p.id) END) AS customers
           FROM payments p ${hasFilters ? `JOIN sessions s ON s.id = p.${attr}` : ""}
           WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}`,
          [q.site.id, from, to, ...f.params],
        )
      : Promise.resolve(null),
    includesImported(q)
      ? db.first<Record<string, number>>(`SELECT ${IMPORTED_SUMS} FROM imported_stats i WHERE i.site_id = ? AND i.dim = '' AND i.ts >= ? AND i.ts < ? AND ${DONE_IMPORT}`, [
          q.site.id,
          from,
          to,
        ])
      : Promise.resolve(null),
  ]);

  // Imported visitors count as new: the tools they come from don't say who returned.
  const visitors = n(s?.visitors) + n(imp?.visitors);
  const sessions = n(s?.sessions) + n(imp?.visits);
  const revenue = n(p?.revenue);
  let kpi: OverviewMetrics["kpi"] = null;
  if (q.site.settings.kpiGoal) {
    const [k, ki] = await Promise.all([
      split ? valueTotals(db, q.site, split, "goal", q.site.settings.kpiGoal).then((rows) => ({ conversions: n(rows[0]?.completions), visitors: n(rows[0]?.visitors) })) : db.first<{ conversions: number; visitors: number }>(
        `SELECT COUNT(*) AS conversions, COUNT(DISTINCT e.visitor_id) AS visitors
         FROM events e ${hasFilters ? "JOIN sessions s ON s.id = e.session_id" : ""}
         WHERE e.site_id = ? AND e.type = 'goal' AND e.name = ? AND e.ts >= ? AND e.ts < ?${f.sql}`,
        [q.site.id, q.site.settings.kpiGoal, from, to, ...f.params],
      ),
      imp
        ? db.first<Record<string, number>>(
            `SELECT ${IMPORTED_SUMS} FROM imported_stats i WHERE i.site_id = ? AND i.dim = 'goal' AND i.value = ? AND i.ts >= ? AND i.ts < ? AND ${DONE_IMPORT}`,
            [q.site.id, q.site.settings.kpiGoal, from, to],
          )
        : Promise.resolve(null),
    ]);
    const converted = n(k?.visitors) + n(ki?.visitors);
    kpi = {
      goal: q.site.settings.kpiGoal,
      conversions: n(k?.conversions) + n(ki?.events),
      visitors: converted,
      conversion_rate: visitors ? converted / visitors : 0,
    };
  }
  const newVisitors = n(s?.new_visitors) + n(imp?.visitors);
  return {
    visitors,
    new_visitors: newVisitors,
    returning_visitors: Math.max(0, visitors - newVisitors),
    sessions,
    pageviews: n(s?.pageviews) + n(imp?.pageviews),
    bounce_rate: sessions ? (n(s?.bounces) + n(imp?.bounces)) / sessions : 0,
    // Native durations are in milliseconds, imported ones in seconds.
    avg_session_duration: sessions ? (n(s?.duration) / 1000 + n(imp?.duration)) / sessions : 0,
    revenue,
    refunds: n(p?.refunds),
    new_revenue: n(p?.new_revenue),
    renewal_revenue: n(p?.renewal_revenue),
    payments: n(p?.payments),
    new_payments: n(p?.new_payments),
    customers: n(p?.customers),
    conversion_rate: visitors ? Math.min(1, n(p?.paying_visitors) / visitors) : 0,
    revenue_per_visitor: visitors ? revenue / visitors : 0,
    kpi,
  };
}

export async function overview(db: Database, q: StatsQuery, compare = true) {
  // With filters, only the days with raw rows count. A period before those has nothing to compare with.
  if (q.filters.length) {
    if (q.range.previous.from < (q.site.raw_from ?? 0)) compare = false;
    q = rawWindow(q);
  }
  const [current, previous] = await Promise.all([
    overviewFor(db, q, q.range.from, q.range.to),
    compare ? overviewFor(db, q, q.range.previous.from, q.range.previous.to) : Promise.resolve(null),
  ]);
  return { current, previous };
}

// ---------------------------------------------------------------------------
// Time series
// ---------------------------------------------------------------------------

export interface TimeseriesPoint {
  date: string;
  start: number;
  visitors: number;
  sessions: number;
  pageviews: number;
  bounce_rate: number;
  avg_session_duration: number;
  revenue: number;
  new_revenue: number;
  payments: number;
  new_payments: number;
  customers: number;
  conversions?: number;
}

export async function timeseries(db: Database, q: StatsQuery, interval?: Interval): Promise<TimeseriesPoint[]> {
  interval ??= q.range.interval;
  // With filters the chart starts where the raw rows do: zeros before that would read as days without visits.
  if (q.filters.length) q = rawWindow(q);
  const plan = planBuckets(q.site.timezone, q.range.from, q.range.to, interval);
  const f = sessionFilterSql(db, q.filters);
  const attr = attributionColumn(q.site, q.attribution);
  const hasFilters = q.filters.length > 0;

  const split = hasFilters ? null : splitRange(q.site, q.range.from, q.range.to);
  const withImported = includesImported(q);
  const [sessions, payments, goals, imported, importedGoals] = await Promise.all([
    split ? bucketTotals(db, q.site, split, plan, interval) : db.all<Record<string, number>>(
      `SELECT ${plan.sql("s.started_at")} AS b,
              COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews,
              SUM(${BOUNCE}) AS bounces, SUM(s.duration) AS duration
       FROM sessions s
       WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}
       GROUP BY b`,
      [q.site.id, q.range.from, q.range.to, ...f.params],
    ),
    includesRevenue(q)
      ? db.all<Record<string, number>>(
          `SELECT ${plan.sql("p.ts")} AS b, SUM(p.revenue) AS revenue,
                  SUM(CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END) AS payments, ${NEW_SALES},
                  COUNT(DISTINCT ${PAYING}) AS customers
           FROM payments p ${hasFilters ? `JOIN sessions s ON s.id = p.${attr}` : ""}
           WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}
           GROUP BY b`,
          [q.site.id, q.range.from, q.range.to, ...f.params],
        )
      : Promise.resolve([]),
    q.site.settings.kpiGoal
      ? split ? bucketGoals(db, q.site, split, plan, interval, q.site.settings.kpiGoal) : db.all<Record<string, number>>(
          `SELECT ${plan.sql("e.ts")} AS b, COUNT(DISTINCT e.visitor_id) AS conversions
           FROM events e ${hasFilters ? "JOIN sessions s ON s.id = e.session_id" : ""}
           WHERE e.site_id = ? AND e.type = 'goal' AND e.name = ? AND e.ts >= ? AND e.ts < ?${f.sql}
           GROUP BY b`,
          [q.site.id, q.site.settings.kpiGoal, q.range.from, q.range.to, ...f.params],
        )
      : Promise.resolve([]),
    withImported
      ? db.all<Record<string, number>>(
          `SELECT ${plan.sql("i.ts")} AS b, ${IMPORTED_SUMS} FROM imported_stats i WHERE i.site_id = ? AND i.dim = '' AND i.ts >= ? AND i.ts < ? AND ${DONE_IMPORT} GROUP BY b`,
          [q.site.id, q.range.from, q.range.to],
        )
      : Promise.resolve([]),
    withImported && q.site.settings.kpiGoal
      ? db.all<Record<string, number>>(
          `SELECT ${plan.sql("i.ts")} AS b, SUM(i.visitors) AS visitors FROM imported_stats i
           WHERE i.site_id = ? AND i.dim = 'goal' AND i.value = ? AND i.ts >= ? AND i.ts < ? AND ${DONE_IMPORT} GROUP BY b`,
          [q.site.id, q.site.settings.kpiGoal, q.range.from, q.range.to],
        )
      : Promise.resolve([]),
  ]);

  const sMap = new Map(sessions.map((r) => [n(r.b), r]));
  const pMap = new Map(payments.map((r) => [n(r.b), r]));
  const gMap = new Map(goals.map((r) => [n(r.b), r]));
  const iMap = new Map(imported.map((r) => [n(r.b), r]));
  const igMap = new Map(importedGoals.map((r) => [n(r.b), r]));
  return plan.buckets.map((bucket) => {
    const s = sMap.get(bucket.key);
    const p = pMap.get(bucket.key);
    const g = gMap.get(bucket.key);
    const i = iMap.get(bucket.key);
    const sess = n(s?.sessions) + n(i?.visits);
    return {
      date: bucket.label,
      start: bucket.start,
      visitors: n(s?.visitors) + n(i?.visitors),
      sessions: sess,
      pageviews: n(s?.pageviews) + n(i?.pageviews),
      bounce_rate: sess ? (n(s?.bounces) + n(i?.bounces)) / sess : 0,
      avg_session_duration: sess ? (n(s?.duration) / 1000 + n(i?.duration)) / sess : 0,
      revenue: n(p?.revenue),
      new_revenue: n(p?.new_revenue),
      payments: n(p?.payments),
      new_payments: n(p?.new_payments),
      customers: n(p?.customers),
      ...(q.site.settings.kpiGoal ? { conversions: n(g?.conversions) + n(igMap.get(bucket.key)?.visitors) } : {}),
    };
  });
}

export interface ChannelPoint {
  date: string;
  start: number;
  /** As in breakdown(): UNATTRIBUTED for payments without a visit. */
  channel: string;
  sessions: number;
  pageviews: number;
  revenue: number;
  payments: number;
}

/**
 * Visits and revenue by channel for each day, week or month of any range: the same numbers as breakdown() by channel,
 * over time. It reads daily totals where the visits are gone, so use it instead of reading the tables. Only channels
 * with something in a bucket have a row there. Visitors aren't in it, since they can't be added up.
 */
export async function channelTimeseries(db: Database, q: StatsQuery, interval: Exclude<Interval, "hour"> = "day"): Promise<ChannelPoint[]> {
  if (q.filters.length) q = rawWindow(q);
  const plan = planBuckets(q.site.timezone, q.range.from, q.range.to, interval);
  const f = sessionFilterSql(db, q.filters);
  const split = q.filters.length ? null : splitRange(q.site, q.range.from, q.range.to);
  const range = [q.site.id, q.range.from, q.range.to];
  const lists = await Promise.all([
    split ? bucketChannels(db, q.site, split, plan) : db.all<Record<string, unknown>>(
      `SELECT ${plan.sql("s.started_at")} AS b, COALESCE(s.channel, '') AS value, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews
       FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql} GROUP BY b, COALESCE(s.channel, '')`,
      [...range, ...f.params],
    ),
    includesRevenue(q)
      ? db.all<Record<string, unknown>>(
          `SELECT x.b AS b, x.value AS value, SUM(x.revenue) AS revenue, SUM(x.payments) AS payments FROM (
             SELECT ${plan.sql("p.ts")} AS b, CASE WHEN s.id IS NULL THEN '${UNATTRIBUTED}' ELSE COALESCE(s.channel, '') END AS value,
                    p.revenue AS revenue, CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END AS payments
             FROM payments p ${q.filters.length ? "JOIN" : "LEFT JOIN"} sessions s ON s.id = p.${attributionColumn(q.site, q.attribution)}
             WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}
           ) x GROUP BY x.b, x.value`,
          [...range, ...f.params],
        )
      : [],
    includesImported(q)
      ? db.all<Record<string, unknown>>(
          `SELECT ${plan.sql("i.ts")} AS b, i.value AS value, SUM(i.visits) AS sessions, SUM(i.pageviews) AS pageviews
           FROM imported_stats i WHERE i.site_id = ? AND i.dim = 'channel' AND i.ts >= ? AND i.ts < ? AND ${DONE_IMPORT} GROUP BY b, i.value`,
          range,
        )
      : [],
  ]);
  const perBucket = new Map<number, Map<string, ChannelPoint>>(plan.buckets.map((b) => [b.key, new Map()]));
  const labels = new Map(plan.buckets.map((b) => [b.key, b]));
  for (const row of lists.flat()) {
    const bucket = labels.get(n(row.b));
    if (!bucket) continue;
    const rows = perBucket.get(bucket.key)!;
    const channel = String(row.value ?? "");
    const point = rows.get(channel) ?? { date: bucket.label, start: bucket.start, channel, sessions: 0, pageviews: 0, revenue: 0, payments: 0 };
    rows.set(channel, point);
    for (const key of ["sessions", "pageviews", "revenue", "payments"] as const) point[key] += n(row[key]);
  }
  return [...perBucket.values()].flatMap((rows) => [...rows.values()].sort((a, b) => (a.channel < b.channel ? -1 : 1)));
}

// ---------------------------------------------------------------------------
// Breakdowns
// ---------------------------------------------------------------------------

export interface BreakdownRow {
  value: string;
  /** Secondary information: favicon domain for sources, country code for regions/cities. */
  meta?: string | null;
  visitors: number;
  sessions?: number;
  pageviews?: number;
  bounce_rate?: number;
  avg_session_duration?: number;
  completions?: number;
  /** People who reached the goal that the report is filtered by, and had seen this page before (peopleBeforeGoal). */
  goal_visitors?: number;
  revenue: number;
  new_revenue: number;
  payments: number;
  new_payments: number;
  customers: number;
  conversion_rate: number;
  revenue_per_visitor: number;
}

export const UNATTRIBUTED = "__unattributed__";

/** Rows with the email addresses taken out, and those that read the same then as one. Who visited two of them counts twice. */
function withoutEmailRows(rows: BreakdownRow[]): BreakdownRow[] {
  const merged = new Map<string, BreakdownRow>();
  for (const row of rows) {
    const value = withoutEmails(row.value);
    const key = `${row.meta ?? ""}\u0000${value}`;
    const r = merged.get(key);
    if (!r) {
      merged.set(key, { ...row, value });
      continue;
    }
    const visits = (r.sessions ?? 0) + (row.sessions ?? 0);
    for (const k of ["bounce_rate", "avg_session_duration"] as const) if (r[k] !== undefined) r[k] = visits ? (r[k] * (r.sessions ?? 0) + (row[k] ?? 0) * (row.sessions ?? 0)) / visits : 0;
    for (const k of ["sessions", "pageviews", "completions"] as const) if (row[k] !== undefined) r[k] = (r[k] ?? 0) + row[k];
    for (const k of ["visitors", "revenue", "new_revenue", "payments", "new_payments", "customers"] as const) r[k] += row[k];
  }
  return [...merged.values()];
}

/** A visit can begin a little after its first page, or end a little before its last: when the database was busy, pages can be stored out of order. */
const LATE = 60 * 60 * 1000;

/**
 * Whether the page report takes the visits that fit the filters first, and then their pages. That reads far less than
 * looking up the visit of every page. Two cases are better off the other way round: a filter that picks pages, which
 * leaves few to look up, and a short range long ago, as this goes through all visits since the range began. PostgreSQL
 * finds the best order by itself.
 */
const visitsFirst = (db: Database, { filters, range }: StatsQuery, now = Date.now()) =>
  db.dialect === "sqlite" && filters.length > 0 && !filters.some((f) => f.dim === "page" && (f.op === "is" || f.op === "contains")) && now - range.from <= 10 * (range.to - range.from);

/** How long before the goal a page may have been seen. */
const BEFORE_GOAL = 30 * 24 * 60 * 60 * 1000;
/** More pages than any list shows. A website can have an address of its own for each visitor. */
const GOAL_PAGES = 5000;

/**
 * The goal that `goal_visitors` is about, or null when the report has none: only pages have it, with exactly one goal
 * that visitors reached. With several goals, or one that they didn't reach, nobody could say what the number means. The
 * same goes for leaving out pages, and for exit links.
 */
export function goalOfPages(q: StatsQuery, dim: Dimension): string | null {
  const goals = q.filters.filter((f) => f.dim === "goal");
  if (dim !== "page" || goals.length !== 1 || goals[0].op !== "is" || goals[0].values.length !== 1) return null;
  if (q.filters.some((f) => f.dim === "outbound" || (f.dim === "page" && f.op !== "is" && f.op !== "contains"))) return null;
  return goals[0].values[0];
}

/**
 * For each page, how many of the people who reached the goal in the range had seen it in the 30 days before, in the same
 * visit or an earlier one. Each person counts once, with their first time in the range. Other filters are about the visit
 * in which they reached it, and `pages` only picks the rows.
 */
function peopleBeforeGoal(db: Database, q: StatsQuery, goal: string, pages: SqlPart) {
  const f = sessionFilterSql(db, q.filters.filter((x) => x.dim in SESSION_DIMENSIONS));
  // CROSS JOIN and COALESCE make SQLite take the people first, and then each one's pages by their own index. Without
  // them it reads every event of the website, which is too much for D1.
  return db.all<{ value: string; people: number }>(
    `SELECT e.path AS value, COUNT(DISTINCT e.visitor_id) AS people
     FROM (
       SELECT g.visitor_id, MIN(g.ts) AS reached FROM events g ${f.sql ? "JOIN sessions s ON s.id = g.session_id" : ""}
       WHERE g.site_id = ? AND g.type = 'goal' AND g.ts >= ? AND g.ts < ? AND g.name = ?${f.sql}
       GROUP BY g.visitor_id
     ) r
     CROSS JOIN events e
     WHERE e.site_id = ? AND e.visitor_id = r.visitor_id AND e.ts >= r.reached - ${BEFORE_GOAL} AND e.ts <= r.reached
       AND COALESCE(e.type, '') = 'pageview'${pages.sql}
     GROUP BY e.path
     ORDER BY people DESC
     LIMIT ${GOAL_PAGES}`,
    [q.site.id, q.range.from, q.range.to, goal, ...f.params, q.site.id, ...pages.params],
  );
}

export async function breakdown(
  db: Database,
  q: StatsQuery,
  dim: Dimension,
  opts: { limit?: number; sort?: "visitors" | "revenue" | "conversion_rate" | "completions"; /** On share links: rows that only differ in an email address are one. */ hideEmails?: boolean; /** Adds `goal_visitors` to pages, where goalOfPages() says so. */ goalVisitors?: boolean } = {},
): Promise<BreakdownRow[]> {
  const limit = clampInt(opts.limit, 10, 1, 1000);
  if (q.filters.length) q = rawWindow(q);
  const split = q.filters.length ? null : splitRange(q.site, q.range.from, q.range.to);
  const f = sessionFilterSql(db, q.filters);
  const attr = attributionColumn(q.site, q.attribution);
  const base = [q.site.id, q.range.from, q.range.to];
  // Without revenue, payments aren't read at all: no rows that only payments brought in, no ordering by revenue.
  const withRevenue = includesRevenue(q);
  const rows = new Map<string, BreakdownRow>();
  const key = (value: string, meta?: string | null) => `${meta ?? ""}\u0000${value}`;
  const get = (value: string, meta?: string | null) => {
    const k = key(value, meta);
    let r = rows.get(k);
    if (!r) {
      r = { value, meta: meta ?? null, visitors: 0, revenue: 0, new_revenue: 0, payments: 0, new_payments: 0, customers: 0, conversion_rate: 0, revenue_per_visitor: 0 };
      rows.set(k, r);
    }
    return r;
  };
  const imported =
    includesImported(q) && IMPORTED_DIMENSIONS.has(dim)
      ? await db.all<Record<string, unknown>>(
          `SELECT i.value AS value, i.meta AS meta, ${IMPORTED_SUMS} FROM imported_stats i
           WHERE i.site_id = ? AND i.dim = ? AND i.ts >= ? AND i.ts < ? AND ${DONE_IMPORT}
           GROUP BY i.value, i.meta
           ORDER BY SUM(i.visitors) DESC
           LIMIT 1000`,
          [q.site.id, dim, q.range.from, q.range.to],
        )
      : [];

  if (dim in SESSION_DIMENSIONS) {
    const col = `s.${SESSION_DIMENSIONS[dim as SessionDimension]}`;
    const withCountry = dim === "region" || dim === "city";
    const metaSel = dim === "source" ? ", MAX(s.referrer_domain) AS meta" : withCountry ? ", COALESCE(s.country, '') AS meta" : "";
    const groupExtra = withCountry ? ", COALESCE(s.country, '')" : "";
    const visitors = split ? await valueTotals(db, q.site, split, dim) : await db.all<Record<string, unknown>>(
      `SELECT COALESCE(${col}, '') AS value${metaSel},
              COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews,
              SUM(${BOUNCE}) AS bounces, SUM(s.duration) AS duration
       FROM sessions s
       WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}
       GROUP BY COALESCE(${col}, '')${groupExtra}
       ORDER BY visitors DESC
       LIMIT 1000`,
      [...base, ...f.params],
    );
    // Bounces and duration (seconds) per row, to compute rates once imported history is added.
    const sums = new Map<BreakdownRow, { bounces: number; duration: number }>();
    for (const v of visitors) {
      const r = get(String(v.value ?? ""), withCountry || dim === "source" ? (v.meta as string | null) : null);
      r.visitors = n(v.visitors);
      r.sessions = n(v.sessions);
      r.pageviews = n(v.pageviews);
      sums.set(r, { bounces: n(v.bounces), duration: n(v.duration) / 1000 });
    }
    for (const v of imported) {
      const value = String(v.value ?? "");
      const meta = String(v.meta ?? "");
      const r = dim === "source" ? ([...rows.values()].find((x) => x.value === value) ?? get(value, meta || null)) : get(value, withCountry ? meta : null);
      r.visitors += n(v.visitors);
      r.sessions = (r.sessions ?? 0) + n(v.visits);
      r.pageviews = (r.pageviews ?? 0) + n(v.pageviews);
      const t = sums.get(r) ?? { bounces: 0, duration: 0 };
      t.bounces += n(v.bounces);
      t.duration += n(v.duration);
      sums.set(r, t);
    }
    for (const [r, t] of sums) {
      r.bounce_rate = r.sessions ? t.bounces / r.sessions : 0;
      r.avg_session_duration = r.sessions ? t.duration / r.sessions : 0;
    }
    const join = q.filters.length ? "JOIN" : "LEFT JOIN";
    const revenue = !withRevenue ? [] : await db.all<Record<string, unknown>>(
      `SELECT CASE WHEN s.id IS NULL THEN '${UNATTRIBUTED}' ELSE COALESCE(${col}, '') END AS value
              ${withCountry ? ", COALESCE(s.country, '') AS meta" : dim === "source" ? ", MAX(s.referrer_domain) AS meta" : ""},
              SUM(p.revenue) AS revenue, SUM(CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END) AS payments, ${NEW_SALES},
              COUNT(DISTINCT ${PAYING}) AS customers
       FROM payments p ${join} sessions s ON s.id = p.${attr}
       WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}
       GROUP BY CASE WHEN s.id IS NULL THEN '${UNATTRIBUTED}' ELSE COALESCE(${col}, '') END${groupExtra}`,
      [...base, ...f.params],
    );
    for (const v of revenue) {
      const value = String(v.value ?? "");
      let r: BreakdownRow | undefined;
      if (dim === "source") {
        // the favicon domain may differ between queries; match on value only
        r = [...rows.values()].find((x) => x.value === value) ?? get(value, v.meta as string | null);
      } else {
        r = get(value, withCountry ? (v.meta as string | null) : null);
      }
      r.revenue = n(v.revenue);
      r.new_revenue = n(v.new_revenue);
      r.payments = n(v.payments);
      r.new_payments = n(v.new_payments);
      r.customers = n(v.customers);
    }
  } else if (dim === "page") {
    const pageFilter = q.filters.filter((x) => x.dim === "page");
    const pf = pageFilter.length
      ? pageFilter.map((x) => valueCondition("e.path", x)).reduce((acc, c) => ({ sql: acc.sql + " AND " + c.sql, params: [...acc.params, ...c.params] }), { sql: "", params: [] as SqlValue[] })
      : { sql: "", params: [] as SqlValue[] };
    const needsJoin = q.filters.length > 0;
    // CROSS JOIN, `+ 0`, `|| ''` and COALESCE keep SQLite on the order and the indexes that are meant here.
    const seen = visitsFirst(db, q)
      ? {
          from: `sessions s CROSS JOIN events e
       WHERE s.site_id = ? AND s.last_seen_at >= ? AND s.started_at + 0 < ?${f.sql}
         AND e.session_id = s.id AND e.site_id || '' = ? AND COALESCE(e.type, '') = 'pageview' AND e.ts + 0 >= ? AND e.ts + 0 < ?`,
          params: [q.site.id, q.range.from - LATE, q.range.to + LATE, ...f.params, ...base],
        }
      : {
          from: `events e ${needsJoin ? "JOIN sessions s ON s.id = e.session_id" : ""}
       WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ?${needsJoin ? f.sql : ""}`,
          params: [...base, ...(needsJoin ? f.params : [])],
        };
    const visitors = split ? await valueTotals(db, q.site, split, dim) : await db.all<Record<string, unknown>>(
      `SELECT e.path AS value, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews
       FROM ${seen.from}${pf.sql}
       GROUP BY e.path
       ORDER BY visitors DESC
       LIMIT 1000`,
      [...seen.params, ...pf.params],
    );
    for (const v of visitors) {
      const r = get(String(v.value ?? ""));
      r.visitors = n(v.visitors);
      r.pageviews = n(v.pageviews);
    }
    for (const v of imported) {
      const r = get(String(v.value ?? ""));
      r.visitors += n(v.visitors);
      r.pageviews = (r.pageviews ?? 0) + n(v.pageviews);
    }
    // Revenue influenced by a page: payments whose visitor viewed the page before paying.
    const revenue = !withRevenue ? [] : await db.all<Record<string, unknown>>(
      `SELECT x.path AS value, SUM(x.revenue) AS revenue, SUM(x.is_payment) AS payments, SUM(x.is_new) AS new_payments, SUM(x.is_new * x.revenue) AS new_revenue, COUNT(DISTINCT x.paying) AS customers
       FROM (
         SELECT DISTINCT p.id, p.revenue, e.path,
                CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END AS is_payment, CASE WHEN p.type = 'new' THEN 1 ELSE 0 END AS is_new,
                ${PAYING} AS paying
         FROM payments p
         JOIN events e ON e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND e.type = 'pageview' AND e.ts <= p.ts
         ${needsJoin ? `JOIN sessions s ON s.id = p.${attr}` : ""}
         WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND p.visitor_id IS NOT NULL${needsJoin ? f.sql : ""}${pf.sql}
       ) x
       GROUP BY x.path`,
      [...base, ...(needsJoin ? f.params : []), ...pf.params],
    );
    for (const v of revenue) {
      const r = get(String(v.value ?? ""));
      r.revenue = n(v.revenue);
      r.new_revenue = n(v.new_revenue);
      r.payments = n(v.payments);
      r.new_payments = n(v.new_payments);
      r.customers = n(v.customers);
    }
    const goal = opts.goalVisitors ? goalOfPages(q, dim) : null;
    if (goal !== null) {
      // A page that they only saw in an earlier visit has no row yet.
      const before = await peopleBeforeGoal(db, q, goal, pf);
      for (const v of before) get(String(v.value ?? "")).goal_visitors = n(v.people);
      // Past the limit, nobody knows whether it's none or a few.
      if (before.length < GOAL_PAGES) for (const r of rows.values()) r.goal_visitors ??= 0;
    }
  } else {
    // goal / outbound: events by name
    const type = dim === "goal" ? "goal" : "outbound";
    const needsJoin = q.filters.length > 0;
    const visitors = split ? await valueTotals(db, q.site, split, dim) : await db.all<Record<string, unknown>>(
      `SELECT e.name AS value, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS completions
       FROM events e ${needsJoin ? "JOIN sessions s ON s.id = e.session_id" : ""}
       WHERE e.site_id = ? AND e.type = '${type}' AND e.ts >= ? AND e.ts < ?${needsJoin ? f.sql : ""}
       GROUP BY e.name
       ORDER BY visitors DESC
       LIMIT 1000`,
      [...base, ...(needsJoin ? f.params : [])],
    );
    for (const v of visitors) {
      const r = get(String(v.value ?? ""));
      r.visitors = n(v.visitors);
      r.completions = n(v.completions);
    }
    for (const v of imported) {
      const r = get(String(v.value ?? ""));
      r.visitors += n(v.visitors);
      r.completions = (r.completions ?? 0) + n(v.events);
    }
    if (dim === "goal" && withRevenue) {
      // Payments by visitors who completed each goal in the range, each payment once per goal. Starting from the
      // range's payments and looking up each payer's goals (events_visitor) keeps this cheap: joining a subquery of
      // distinct (goal, visitor) pairs instead made SQLite read every payment in the range once per pair, which on
      // D1 is enough to overload the database. CROSS JOIN and COALESCE keep it that way with filters too.
      // PostgreSQL finds that order by itself, and COALESCE would only hide the type from its indexes.
      const type = db.dialect === "sqlite" ? "COALESCE(e.type, '')" : "e.type";
      const revenue = await db.all<Record<string, unknown>>(
        `SELECT x.name AS value, SUM(x.revenue) AS revenue, SUM(x.is_payment) AS payments, SUM(x.is_new) AS new_payments, SUM(x.is_new * x.revenue) AS new_revenue, COUNT(DISTINCT x.paying) AS customers
         FROM (
           SELECT DISTINCT p.id, e.name, p.revenue,
                  CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END AS is_payment, CASE WHEN p.type = 'new' THEN 1 ELSE 0 END AS is_new,
                  ${PAYING} AS paying
           FROM payments p
           CROSS JOIN events e
           ${needsJoin ? "JOIN sessions s ON s.id = e.session_id" : ""}
           WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND p.visitor_id IS NOT NULL
             AND e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND ${type} = 'goal' AND e.ts >= ? AND e.ts < ?${needsJoin ? f.sql : ""}
         ) x
         GROUP BY x.name`,
        [...base, q.range.from, q.range.to, ...(needsJoin ? f.params : [])],
      );
      for (const v of revenue) {
        const r = get(String(v.value ?? ""));
        r.revenue = n(v.revenue);
        r.new_revenue = n(v.new_revenue);
        r.payments = n(v.payments);
        r.new_payments = n(v.new_payments);
        r.customers = n(v.customers);
      }
    }
  }

  // total visitors for goal conversion rates
  let totalVisitors = 0;
  if (dim === "goal") {
    const t = split ? await periodTotals(db, q.site, split) : await db.first<{ visitors: number }>(
      `SELECT COUNT(DISTINCT s.visitor_id) AS visitors FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}`,
      [...base, ...f.params],
    );
    totalVisitors = n(t?.visitors);
    if (includesImported(q)) {
      const ti = await db.first<{ visitors: number }>(`SELECT SUM(i.visitors) AS visitors FROM imported_stats i WHERE i.site_id = ? AND i.dim = '' AND i.ts >= ? AND i.ts < ? AND ${DONE_IMPORT}`, base);
      totalVisitors += n(ti?.visitors);
    }
  }

  const out = (opts.hideEmails ? withoutEmailRows([...rows.values()]) : [...rows.values()]).map((r) => {
    r.conversion_rate = dim === "goal" ? (totalVisitors ? r.visitors / totalVisitors : 0) : r.visitors ? Math.min(1, r.customers / r.visitors) : 0;
    r.revenue_per_visitor = r.visitors ? r.revenue / r.visitors : 0;
    return r;
  });
  const byRevenue = opts.sort === "revenue" || (opts.sort === "conversion_rate" && dim !== "goal");
  const sort = byRevenue && !withRevenue ? "visitors" : (opts.sort ?? "visitors");
  out.sort((a, b) => {
    const d =
      sort === "revenue"
        ? b.revenue - a.revenue
        : sort === "conversion_rate"
          ? b.conversion_rate - a.conversion_rate
          : sort === "completions"
            ? (b.completions ?? 0) - (a.completions ?? 0)
            : b.visitors - a.visitors;
    return d !== 0 ? d : b.revenue - a.revenue || b.visitors - a.visitors || (b.goal_visitors ?? 0) - (a.goal_visitors ?? 0);
  });
  return out.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Notes on the chart
// ---------------------------------------------------------------------------

/** The notes in the range, oldest first. They belong to the website, so filters don't change them. */
export function notesInRange(db: Database, q: StatsQuery) {
  return db.all<{ id: string; ts: number; text: string; url: string | null }>(
    "SELECT id, ts, text, url FROM notes WHERE site_id = ? AND ts >= ? AND ts < ? ORDER BY ts ASC",
    [q.site.id, q.range.from, q.range.to],
  );
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

/** The goals completed in the last year, in alphabetical order. */
export async function goalNames(db: Database, site: Site, now = Date.now()): Promise<string[]> {
  const since = now - 365 * 24 * 60 * 60 * 1000;
  const recent = "SELECT DISTINCT name FROM events WHERE site_id = ? AND type = 'goal' AND ts > ?";
  const rows = site.raw_from
    ? await db.all<{ name: string }>(`${recent} UNION SELECT value AS name FROM rollup_stats WHERE site_id = ? AND dim = 'goal' AND ts > ? AND value <> '${OTHER}' ORDER BY name LIMIT 200`, [site.id, since, site.id, since])
    : await db.all<{ name: string }>(`${recent} ORDER BY name LIMIT 200`, [site.id, since]);
  return rows.map((r) => r.name);
}

export async function goalProperties(db: Database, q: StatsQuery, goal: string) {
  if (q.filters.length) q = rawWindow(q);
  else {
    const split = splitRange(q.site, q.range.from, q.range.to);
    if (split) return goalPropertyTotals(db, q.site, split, goal);
  }
  const f = sessionFilterSql(db, q.filters);
  const rows = await db.all<{ props: string | null; visitor_id: string }>(
    `SELECT e.props, e.visitor_id FROM events e JOIN sessions s ON s.id = e.session_id
     WHERE e.site_id = ? AND e.type = 'goal' AND e.name = ? AND e.ts >= ? AND e.ts < ?${f.sql}
     ORDER BY e.ts DESC LIMIT 20000`,
    [q.site.id, goal, q.range.from, q.range.to, ...f.params],
  );
  const props = new Map<string, Map<string, { count: number; visitors: Set<string> }>>();
  for (const r of rows) {
    if (!r.props) continue;
    let obj: Record<string, string>;
    try {
      obj = JSON.parse(r.props);
    } catch {
      continue;
    }
    for (const [k, v] of Object.entries(obj)) {
      let values = props.get(k);
      if (!values) props.set(k, (values = new Map()));
      let entry = values.get(v);
      if (!entry) values.set(v, (entry = { count: 0, visitors: new Set() }));
      entry.count++;
      entry.visitors.add(r.visitor_id);
    }
  }
  return [...props.entries()].map(([key, values]) => ({
    key,
    values: [...values.entries()]
      .map(([value, e]) => ({ value, completions: e.count, visitors: e.visitors.size }))
      .sort((a, b) => b.visitors - a.visitors)
      .slice(0, 100),
  }));
}

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------

export const REALTIME_WINDOW = 5 * 60 * 1000;

/** What share of a website's visitors became customers: overall, and for each channel with enough visitors. */
interface BuyRates {
  base: number;
  byChannel: Map<string, number>;
}

/** `until`: when a request may read them again. */
const buyRates = new Map<string, { until: number; rates: BuyRates | null }>();
const BUY_RATES_TTL = 60 * 60 * 1000;
/**
 * How long the other requests leave a read to the one that started it. Longer than any read should take, but not
 * forever: on Workers, a request whose visitor leaves can stop halfway, and its read then never ends.
 */
const BUY_RATES_READING = 5 * 60 * 1000;
/** How long nobody tries again after a read that failed. */
const BUY_RATES_RETRY = 60 * 1000;

/**
 * The rates behind the buyer-intent score. They read 90 days of sessions, and the realtime feed asks every few seconds,
 * so each process keeps them for an hour. While one request reads them, the others use the last ones, or null if there
 * are none yet, instead of starting the same read. A read that fails only leaves the score less exact.
 */
async function buyRatesOf(db: Database, site: Site, now: number): Promise<BuyRates | null> {
  const siteId = site.id;
  const hit = buyRates.get(siteId);
  if (hit && now < hit.until) return hit.rates;
  if (buyRates.size > 5000) buyRates.clear();
  const last = hit?.rates ?? null;
  buyRates.set(siteId, { until: now + BUY_RATES_READING, rates: last });
  const started = Date.now();
  try {
    const rates = await readBuyRates(db, siteId, Math.max(now - 90 * 24 * 60 * 60 * 1000, site.raw_from ?? 0));
    buyRates.set(siteId, { until: now + BUY_RATES_TTL, rates });
    return rates;
  } catch (e) {
    console.error("Couldn't read the conversion rates for the realtime feed:", e);
    // Counted from the failure, not from the start: a busy database can take a long time to refuse.
    buyRates.set(siteId, { until: now + (Date.now() - started) + BUY_RATES_RETRY, rates: last });
    return last;
  }
}

async function readBuyRates(db: Database, siteId: string, since: number): Promise<BuyRates> {
  // Of days whose visits were deleted, those of buyers are still there: with them, everyone would seem to buy.
  const kept = await db.first<{ raw_from: number | null }>("SELECT raw_from FROM sites WHERE id = ?", [siteId]);
  since = Math.max(since, n(kept?.raw_from) - 1);
  // From the customers to their sessions: few rows, and none on a website without payments, which skips the big read.
  const customers = await db.all<{ channel: string; customers: number }>(
    `SELECT s.channel, COUNT(DISTINCT s.visitor_id) AS customers
     FROM (SELECT DISTINCT visitor_id FROM payments WHERE site_id = ? AND type <> 'refund' AND visitor_id IS NOT NULL) p
     JOIN sessions s ON s.site_id = ? AND s.visitor_id = p.visitor_id AND s.started_at > ?
     GROUP BY s.channel`,
    [siteId, siteId, since],
  );
  if (!customers.length) return { base: 0, byChannel: new Map() };
  const visitors = await db.all<{ channel: string; visitors: number }>(
    "SELECT channel, COUNT(DISTINCT visitor_id) AS visitors FROM sessions WHERE site_id = ? AND started_at > ? GROUP BY channel",
    [siteId, since],
  );
  const bought = new Map(customers.map((r) => [r.channel, n(r.customers)]));
  const total = visitors.reduce((acc, r) => acc + n(r.visitors), 0);
  const base = total ? [...bought.values()].reduce((acc, c) => acc + c, 0) / total : 0;
  return {
    base,
    byChannel: new Map(visitors.filter((r) => n(r.visitors) >= 20).map((r) => [r.channel, (bought.get(r.channel) ?? 0) / n(r.visitors)])),
  };
}

/** `revenue: false` leaves payments out, and scores buyer intent without what each channel's visitors bought. */
export async function realtime(db: Database, site: Site, now = Date.now(), opts: { revenue?: boolean } = {}) {
  const withRevenue = opts.revenue !== false;
  const since = now - REALTIME_WINDOW;
  const [count, sessions, events, payments, perMinute] = await Promise.all([
    db.first<{ visitors: number }>("SELECT COUNT(DISTINCT visitor_id) AS visitors FROM sessions WHERE site_id = ? AND last_seen_at > ?", [
      site.id,
      since,
    ]),
    db.all<Record<string, unknown>>(
      `SELECT s.id, s.visitor_id, s.started_at, s.last_seen_at, s.pageviews, s.goals, s.exit_page AS page, s.entry_page,
              s.source, s.referrer_domain, s.channel, s.country, s.region, s.city, s.latitude, s.longitude,
              s.device, s.browser, s.os, s.is_new, s.utm_campaign,
              v.name, v.email, v.image, v.user_id, v.sessions AS visits
       FROM sessions s LEFT JOIN visitors v ON v.site_id = s.site_id AND v.id = s.visitor_id
       WHERE s.site_id = ? AND s.last_seen_at > ?
       ORDER BY s.last_seen_at DESC LIMIT 300`,
      [site.id, since],
    ),
    db.all<Record<string, unknown>>(
      `SELECT e.id, e.ts, e.type, e.name, e.path, e.visitor_id, e.session_id, s.country, s.city, s.source, s.channel, s.referrer_domain, s.device, s.browser
       FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE e.site_id = ? AND e.ts > ? ORDER BY e.ts DESC LIMIT 50`,
      [site.id, now - 30 * 60 * 1000],
    ),
    withRevenue
      ? db.all<Record<string, unknown>>(
          `SELECT p.id, p.ts, p.type, p.revenue, p.revenue_currency, p.amount, p.currency, p.visitor_id, p.email, p.name, p.provider,
                  s.country, s.city, s.source, s.channel, s.referrer_domain
           FROM payments p LEFT JOIN sessions s ON s.id = p.touch_session_id
           WHERE p.site_id = ? AND p.ts > ? ORDER BY p.ts DESC LIMIT 20`,
          [site.id, now - 24 * 60 * 60 * 1000],
        )
      : Promise.resolve([]),
    db.all<{ m: number; pageviews: number; visitors: number }>(
      `SELECT (${Math.floor(now)} - ts) / 60000 AS m, COUNT(*) AS pageviews, COUNT(DISTINCT visitor_id) AS visitors
       FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? GROUP BY m`,
      [site.id, now - 30 * 60 * 1000],
    ),
  ]);

  // Pages seen by live sessions, used for the buyer-intent score.
  const liveIds = sessions.map((s) => String(s.id));
  const pagesBySession = new Map<string, string[]>();
  if (liveIds.length) {
    for (let i = 0; i < liveIds.length; i += 80) {
      const chunk = liveIds.slice(i, i + 80);
      const rows = await db.all<{ session_id: string; path: string }>(
        `SELECT session_id, path FROM events WHERE type = 'pageview' AND session_id IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      );
      for (const r of rows) {
        const list = pagesBySession.get(r.session_id) ?? [];
        list.push(r.path);
        pagesBySession.set(r.session_id, list);
      }
    }
  }
  // Without revenue, or without the rates yet, everyone starts from the same rate.
  const rates = withRevenue && sessions.length ? await buyRatesOf(db, site, now) : null;
  const baseRate = rates?.base ?? 0.01;

  const visitors = sessions.map((s) => {
    const pages = pagesBySession.get(String(s.id)) ?? [];
    let score = rates?.byChannel.get(String(s.channel)) ?? baseRate;
    if (!score) score = 0.005;
    if (n(s.visits) > 1) score *= 1.6;
    if (n(s.pageviews) >= 3) score *= 1.3;
    if (n(s.goals) > 0) score *= 1.5;
    if (pages.some((p) => /pric|plan|checkout|buy|upgrade|billing|cart|subscribe|signup|register/i.test(p))) score *= 2.2;
    if (s.email || s.user_id) score *= 1.5;
    return { ...s, pages: pages.slice(-20), buyer_score: Math.min(0.99, score) };
  });

  const minutes = Array.from({ length: 30 }, (_, i) => {
    const row = perMinute.find((r) => n(r.m) === 29 - i);
    return { minute: 29 - i, pageviews: n(row?.pageviews), visitors: n(row?.visitors) };
  });

  return { visitors: n(count?.visitors), sessions: visitors, events, payments, minutes };
}

// ---------------------------------------------------------------------------
// Visitors & journeys
// ---------------------------------------------------------------------------

export async function listVisitors(
  db: Database,
  q: StatsQuery,
  opts: { search?: string; customersOnly?: boolean; limit?: number; offset?: number; goal?: string | null },
) {
  const limit = clampInt(opts.limit, 50, 1, 200);
  const offset = clampInt(opts.offset, 0, 0, 1_000_000);
  // Customers keep all their visits. Of other visitors, only some old visits are left.
  if (!(opts.customersOnly && includesRevenue(q))) q = rawWindow(q);
  const f = sessionFilterSql(db, q.filters);
  const extraParams: SqlValue[] = [];
  let extra = "";
  if (opts.search) {
    extra += " AND (LOWER(COALESCE(v.name, '')) LIKE ? OR LOWER(COALESCE(v.email, '')) LIKE ? OR LOWER(COALESCE(v.user_id, '')) LIKE ? OR v.id = ?)";
    const like = `%${opts.search.toLowerCase()}%`;
    extraParams.push(like, like, like, opts.search);
  }
  const withRevenue = includesRevenue(q);
  if (opts.customersOnly && withRevenue) extra += " AND EXISTS (SELECT 1 FROM payments p WHERE p.site_id = v.site_id AND p.visitor_id = v.id AND p.type <> 'refund')";
  if (opts.goal) {
    extra += " AND EXISTS (SELECT 1 FROM events ge WHERE ge.site_id = v.site_id AND ge.visitor_id = v.id AND ge.type = 'goal' AND ge.name = ?)";
    extraParams.push(opts.goal);
  }
  // MAX(last_seen_at + 0), not MAX(last_seen_at): the bare column makes SQLite pick sessions_site_last_seen and walk the
  // whole site's sessions to find this visitor's; "+ 0" keeps it on sessions_visitor.
  const rows = await db.all<Record<string, unknown>>(
    `SELECT v.id, v.first_seen, v.last_seen, v.sessions, v.user_id, v.name, v.email, v.image,
            (SELECT MAX(ls.last_seen_at + 0) FROM sessions ls WHERE ls.site_id = v.site_id AND ls.visitor_id = v.id) AS last_active,
            ${
              withRevenue
                ? `(SELECT SUM(p.revenue) FROM payments p WHERE p.site_id = v.site_id AND p.visitor_id = v.id) AS revenue,
            (SELECT COUNT(*) FROM payments p WHERE p.site_id = v.site_id AND p.visitor_id = v.id AND p.type <> 'refund') AS payments,`
                : ""
            }
            fs.source, fs.channel, fs.referrer_domain, fs.country, fs.city, fs.device, fs.browser, fs.os, fs.entry_page
     FROM visitors v
     JOIN (SELECT s.visitor_id FROM sessions s
           WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}
           GROUP BY s.visitor_id) r ON r.visitor_id = v.id
     LEFT JOIN sessions fs ON fs.id = (SELECT s2.id FROM sessions s2 WHERE s2.site_id = v.site_id AND s2.visitor_id = v.id ORDER BY s2.started_at ASC LIMIT 1)
     WHERE v.site_id = ?${extra}
     ORDER BY v.last_seen DESC
     LIMIT ${limit} OFFSET ${offset}`,
    [q.site.id, q.range.from, q.range.to, ...f.params, q.site.id, ...extraParams],
  );
  return rows.map(({ last_active, ...r }) => ({
    ...r,
    // The visitor row's last_seen moves once per session; the session itself knows the latest activity.
    last_seen: Math.max(n(r.last_seen), n(last_active)),
    ...(withRevenue ? { revenue: n(r.revenue), payments: n(r.payments) } : {}),
  }));
}

/** `revenue: false` leaves the visitor's payments out of the journey. */
export async function visitorProfile(db: Database, site: Site, visitorId: string, opts: { revenue?: boolean } = {}) {
  const visitor = await db.first<Record<string, unknown>>("SELECT * FROM visitors WHERE site_id = ? AND id = ?", [site.id, visitorId]);
  if (!visitor) return null;
  // Visitors identified with the same user id are merged into one profile (cross-device).
  let ids = [visitorId];
  if (visitor.user_id) {
    const linked = await db.all<{ id: string }>("SELECT id FROM visitors WHERE site_id = ? AND user_id = ? LIMIT 20", [site.id, visitor.user_id as string]);
    ids = [...new Set([visitorId, ...linked.map((l) => l.id)])];
  }
  const ph = ids.map(() => "?").join(",");
  const [sessions, events, payments, activity] = await Promise.all([
    db.all<Record<string, unknown>>(
      `SELECT * FROM sessions WHERE site_id = ? AND visitor_id IN (${ph}) ORDER BY started_at DESC LIMIT 200`,
      [site.id, ...ids],
    ),
    db.all<Record<string, unknown>>(
      `SELECT id, session_id, ts, type, name, path, hostname, props FROM events WHERE site_id = ? AND visitor_id IN (${ph}) ORDER BY ts DESC LIMIT 2000`,
      [site.id, ...ids],
    ),
    opts.revenue === false
      ? Promise.resolve([] as Record<string, unknown>[])
      : db.all<Record<string, unknown>>(`SELECT * FROM payments WHERE site_id = ? AND visitor_id IN (${ph}) ORDER BY ts DESC`, [site.id, ...ids]),
    // Over every linked visitor's row and every session, not just the 200 listed: an older session can still have the
    // latest activity, and retention may have moved it onto a row. One statement, so a retention run in between can't
    // hide it ("+ 0" as in listVisitors).
    db.first<{ last: number | null }>(
      `SELECT MAX(t) AS last FROM (
         SELECT last_seen AS t FROM visitors WHERE site_id = ? AND id IN (${ph})
         UNION ALL
         SELECT last_seen_at + 0 FROM sessions WHERE site_id = ? AND visitor_id IN (${ph})
       ) activity`,
      [site.id, ...ids, site.id, ...ids],
    ),
  ]);
  const revenue = payments.reduce((acc, p) => acc + n(p.revenue), 0);
  // Customers keep all their visits; of other visitors, some old ones are gone (services/rollups.ts).
  const incomplete = !!site.raw_from && n(visitor.first_seen) < site.raw_from && !(await db.first(`SELECT 1 AS paid FROM payments WHERE site_id = ? AND visitor_id IN (${ph}) LIMIT 1`, [site.id, ...ids]));
  // The visitor row's last_seen moves once per session; the sessions and linked rows know the last activity.
  const lastSeen = Math.max(n(visitor.last_seen), n(activity?.last));
  return {
    visitor: { ...visitor, last_seen: lastSeen, props: visitor.props ? JSON.parse(String(visitor.props)) : null, linked_ids: ids },
    sessions,
    events: events.map((e) => ({ ...e, props: e.props ? JSON.parse(String(e.props)) : null })),
    payments: payments.map(withoutBefore),
    revenue,
    ...(incomplete ? { limitedFrom: formatLocalDate(site.timezone, site.raw_from as number) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Funnels
// ---------------------------------------------------------------------------

export interface FunnelStep {
  type: "page" | "goal" | "payment";
  value?: string;
  match?: "equals" | "contains" | "starts_with";
  label?: string;
}

function stepCondition(step: FunnelStep, alias: string): SqlPart {
  if (step.type === "payment") return { sql: "", params: [] };
  const col = step.type === "page" ? `${alias}.path` : `${alias}.name`;
  const type = step.type === "page" ? "pageview" : "goal";
  const v = step.value ?? "";
  if (step.match === "contains") return { sql: `${alias}.type = '${type}' AND ${col} LIKE ?`, params: [`%${v}%`] };
  if (step.match === "starts_with") return { sql: `${alias}.type = '${type}' AND ${col} LIKE ?`, params: [`${v}%`] };
  if (v.includes("*")) return { sql: `${alias}.type = '${type}' AND ${col} LIKE ?`, params: [v.replace(/\*+/g, "%")] };
  return { sql: `${alias}.type = '${type}' AND ${col} = ?`, params: [v] };
}

/**
 * One CTE per step (s0, s1...) with the visitors who reached it and when. Without revenue, the funnel stops before its
 * first payment step: that step counts customers, and every later step only visitors who paid.
 */
export function funnelVisitors(db: Database, q: StatsQuery, steps: FunnelStep[]): { steps: FunnelStep[]; ctes: string[]; params: SqlValue[] } {
  steps = steps.slice(0, 10);
  const withRevenue = includesRevenue(q);
  if (!withRevenue && steps.some((s) => s.type === "payment")) steps = steps.slice(0, steps.findIndex((s) => s.type === "payment"));
  q = rawWindow(q);
  const f = sessionFilterSql(db, q.filters);
  const ctes: string[] = [];
  const params: SqlValue[] = [];
  steps.forEach((step, i) => {
    const name = `s${i}`;
    if (step.type === "payment") {
      const prev = i > 0 ? `JOIN s${i - 1} ON s${i - 1}.visitor_id = p.visitor_id AND p.ts >= s${i - 1}.t` : "";
      ctes.push(
        `${name} AS (SELECT p.visitor_id, MIN(p.ts) AS t FROM payments p ${prev}
          ${q.filters.length ? `JOIN sessions s ON s.id = p.touch_session_id` : ""}
          WHERE p.site_id = ? AND p.type <> 'refund' AND p.visitor_id IS NOT NULL AND p.ts >= ? AND p.ts < ?${q.filters.length ? f.sql : ""}
          GROUP BY p.visitor_id)`,
      );
      params.push(q.site.id, q.range.from, q.range.to, ...(q.filters.length ? f.params : []));
      return;
    }
    const cond = stepCondition(step, "e");
    const prev = i > 0 ? `JOIN s${i - 1} ON s${i - 1}.visitor_id = e.visitor_id AND e.ts >= s${i - 1}.t` : "";
    // Later steps group by the previous step's visitor (the same value): grouping by e.visitor_id made SQLite walk
    // every event of the website in visitor order instead of the step's events in the range.
    const who = i > 0 ? `s${i - 1}.visitor_id` : "e.visitor_id";
    ctes.push(
      `${name} AS (SELECT ${who} AS visitor_id, MIN(e.ts) AS t FROM events e ${prev}
        ${q.filters.length ? "JOIN sessions s ON s.id = e.session_id" : ""}
        WHERE e.site_id = ? AND e.ts >= ? AND e.ts < ? AND ${cond.sql}${q.filters.length ? f.sql : ""}
        GROUP BY ${who})`,
    );
    params.push(q.site.id, q.range.from, q.range.to, ...cond.params, ...(q.filters.length ? f.params : []));
  });
  return { steps, ctes, params };
}

/** Visitors at each step, and what they paid. */
export async function funnelResults(db: Database, q: StatsQuery, all: FunnelStep[]) {
  q = rawWindow(q);
  const { steps, ctes, params } = funnelVisitors(db, q, all);
  if (!steps.length) return [];
  const withRevenue = includesRevenue(q);
  const selects = steps
    .map(
      (_, i) =>
        `(SELECT COUNT(*) FROM s${i}) AS c${i}` +
        (withRevenue ? `, (SELECT SUM(p.revenue) FROM payments p JOIN s${i} ON s${i}.visitor_id = p.visitor_id WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?) AS r${i}` : ""),
    )
    .join(", ");
  if (withRevenue) steps.forEach(() => params.push(q.site.id, q.range.from, q.range.to));
  const row = await db.first<Record<string, number>>(`WITH ${ctes.join(",\n")} SELECT ${selects}`, params);
  const first = n(row?.c0);
  return steps.map((step, i) => {
    const visitors = n(row?.[`c${i}`]);
    const prev = i === 0 ? visitors : n(row?.[`c${i - 1}`]);
    return {
      step,
      visitors,
      revenue: n(row?.[`r${i}`]),
      conversion_rate: first ? visitors / first : 0,
      step_conversion_rate: prev ? visitors / prev : 0,
      dropoff: Math.max(0, prev - visitors),
    };
  });
}

// ---------------------------------------------------------------------------
// Revenue reports
// ---------------------------------------------------------------------------

export async function listPayments(db: Database, q: StatsQuery, opts: { limit?: number; offset?: number } = {}) {
  const limit = clampInt(opts.limit, 50, 1, 200);
  const offset = clampInt(opts.offset, 0, 0, 1_000_000);
  const attr = attributionColumn(q.site, q.attribution);
  const f = sessionFilterSql(db, q.filters);
  const rows = await db.all<Record<string, unknown>>(
    `SELECT p.*, s.id AS visit_id, s.source, s.channel, s.referrer_domain, s.country, s.city, s.device, s.utm_campaign, v.name AS visitor_name, v.image AS visitor_image
     FROM payments p
     ${q.filters.length ? "JOIN" : "LEFT JOIN"} sessions s ON s.id = p.${attr}
     LEFT JOIN visitors v ON v.site_id = p.site_id AND v.id = p.visitor_id
     WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}
     ORDER BY p.ts DESC LIMIT ${limit} OFFSET ${offset}`,
    [q.site.id, q.range.from, q.range.to, ...f.params],
  );
  // The visit it was credited to is gone (RETENTION_DAYS), so it shows as unattributed.
  return rows.map(withoutBefore).map(({ visit_id, ...r }) => (r[attr] && !visit_id ? { ...r, match_reason: "visit_deleted" } : r));
}

/** Customers acquired in the range, grouped by first-touch source, with lifetime value to date. Filters apply to that first session. */
export async function customerLtv(db: Database, q: StatsQuery, groupBy: "source" | "channel" | "country" | "utm_campaign" = "source") {
  const col = groupBy === "channel" ? "s.channel" : groupBy === "country" ? "s.country" : groupBy === "utm_campaign" ? "s.utm_campaign" : "s.source";
  const f = sessionFilterSql(db, q.filters);
  const rows = await db.all<Record<string, unknown>>(
    `WITH c AS (
       SELECT COALESCE(p.visitor_id, p.customer_id, p.email, p.id) AS ck,
              MIN(p.ts) AS first_ts, SUM(p.revenue) AS ltv,
              SUM(CASE WHEN p.type = 'renewal' THEN 1 ELSE 0 END) AS renewals,
              SUM(CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END) AS orders,
              MAX(p.first_session_id) AS fs
       FROM payments p WHERE p.site_id = ?
       GROUP BY COALESCE(p.visitor_id, p.customer_id, p.email, p.id)
     )
     SELECT CASE WHEN s.id IS NULL THEN '${UNATTRIBUTED}' ELSE COALESCE(${col}, '') END AS value,
            MAX(s.referrer_domain) AS meta,
            COUNT(*) AS customers, SUM(c.ltv) AS revenue, SUM(c.renewals) AS renewals,
            SUM(CASE WHEN c.orders > 1 THEN 1 ELSE 0 END) AS repeat_customers
     FROM c ${q.filters.length ? "JOIN" : "LEFT JOIN"} sessions s ON s.id = c.fs
     WHERE c.first_ts >= ? AND c.first_ts < ?${f.sql}
     GROUP BY CASE WHEN s.id IS NULL THEN '${UNATTRIBUTED}' ELSE COALESCE(${col}, '') END
     ORDER BY revenue DESC`,
    [q.site.id, q.range.from, q.range.to, ...f.params],
  );
  return rows.map((r) => ({
    value: String(r.value ?? ""),
    meta: (r.meta as string | null) ?? null,
    customers: n(r.customers),
    revenue: n(r.revenue),
    avg_ltv: n(r.customers) ? n(r.revenue) / n(r.customers) : 0,
    renewals: n(r.renewals),
    repeat_rate: n(r.customers) ? n(r.repeat_customers) / n(r.customers) : 0,
  }));
}

export async function firstDataTimestamp(db: Database, siteId: string, opts: { payments?: boolean } = {}): Promise<number | null> {
  const payments = opts.payments === false ? "NULL" : "(SELECT MIN(ts) FROM payments WHERE site_id = ?)";
  const row = await db.first<{ t: number | null; p: number | null; i: number | null; r: number | null }>(
    `SELECT (SELECT MIN(started_at) FROM sessions WHERE site_id = ?) AS t, ${payments} AS p,
            (SELECT MIN(i.ts) FROM imported_stats i WHERE i.site_id = ? AND ${DONE_IMPORT}) AS i,
            (SELECT MIN(ts) FROM rollup_days WHERE site_id = ?) AS r`,
    opts.payments === false ? [siteId, siteId, siteId] : [siteId, siteId, siteId, siteId],
  );
  const vals = [row?.t, row?.p, row?.i, row?.r].filter((x): x is number => x !== null && x !== undefined).map(Number);
  return vals.length ? Math.min(...vals) : null;
}
