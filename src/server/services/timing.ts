import type { Database } from "../db/types";
import { formatLocalDate, offsetSegments, offsetSql, type OffsetSegment } from "../lib/time";
import { periodTotals, rawWindow, splitRange } from "./rollup-reports";
import { attributionColumn, includesRevenue, sessionFilterSql, type StatsQuery } from "./stats";

/**
 * Who comes back, and when people come and buy: new against returning visitors with what they bought, and a grid of
 * weekdays and hours in the website's timezone.
 *
 * Visits come from the hourly totals (rollup_hours) where stats.ts reads totals too, and those are kept for ever.
 * Purchases are always read themselves: they're few and never deleted. Imported history is left out. It's daily, so it
 * has no hours, and it doesn't say who had been there before.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CELLS = 7 * 24;

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;

/**
 * Below these, a grid shows chance rather than a pattern: a week has 168 hours, and every weekday has to be there at
 * least twice.
 */
export const MIN_DAYS = 14;
export const MIN_PURCHASES = 100;
export const MIN_VISITORS = 500;

/** One number per weekday and hour, from midnight to 11 pm. */
export type Week = Record<(typeof WEEKDAYS)[number], number[]>;

interface Grid {
  /** Counted from here: the start of the range, or the first visit or purchase when that's later. Null without any. */
  from: number | null;
  from_date: string | null;
  /** Whether there's enough to read a pattern from, and if not, what's missing. */
  enough: boolean;
  missing: "days" | "amount" | null;
  /** How many times each hour of the week was in the range. Clocks that change make one more or one less. */
  times: Week;
}

interface Buyers {
  revenue: number;
  payments: number;
  customers: number;
}

interface Group extends Buyers {
  visitors: number;
  conversion_rate: number;
  revenue_per_visitor: number;
}

export interface TimingReport {
  /** Null in cookieless mode, where everyone gets a new id each day. */
  new: Group | null;
  returning: Group | null;
  /** Purchases that no visitor is known for. Null for viewers who can't see revenue. */
  unknown: Buyers | null;
  /** Not in the groups: nobody decided to buy at that moment. */
  renewal_revenue: number;
  refunds: number;
  hours: {
    /** `total` adds up the hours, so who came in two of them is in it twice. `people` counts them once: that's what `enough` goes by. */
    visitors: Grid & { total: number; people: number; visitors: Week };
    /** Purchases, without renewals. The whole of it is revenue data (lib/revenue.ts). */
    payments: (Grid & { total: number; payments: Week; revenue: Week }) | null;
  };
}

const num = (v: unknown) => Number(v ?? 0) || 0;

const week = (cells: number[]): Week => Object.fromEntries(WEEKDAYS.map((d, i) => [d, cells.slice(i * 24, i * 24 + 24)])) as Week;

/** The hour on the website's clock, counted from 1970, and the hour of the week it is (0: Monday, midnight). 1970 began on a Thursday. */
const localHour = (col: string, segments: OffsetSegment[]) => `((${col} + ${offsetSql(col, segments)}) / ${HOUR})`;
const cellSql = (col: string, segments: OffsetSegment[]) => `((${localHour(col, segments)} + 72) % ${CELLS})`;

/** How many times each hour of the week began or went on between two times. */
export function hoursOfWeek(tz: string, from: number, to: number): number[] {
  const out = new Array<number>(CELLS).fill(0);
  if (to <= from) return out;
  let start = from;
  for (const { until, offset } of offsetSegments(tz, from, to)) {
    const end = Math.min(until ?? to, to);
    for (let hour = Math.floor((start + offset) / HOUR); hour * HOUR < end + offset; hour++) out[(hour + 72) % CELLS]++;
    start = end;
  }
  return out;
}

function cells(rows: Record<string, unknown>[], column: string): number[] {
  const out = new Array<number>(CELLS).fill(0);
  for (const r of rows) out[num(r.cell)] += num(r[column]);
  return out;
}

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

function grid(tz: string, first: number | null, from: number, to: number, total: number, needed: number): Grid {
  if (first === null) return { from: null, from_date: null, enough: false, missing: "amount", times: week(new Array<number>(CELLS).fill(0)) };
  const start = Math.max(first, from);
  const missing = total < needed ? "amount" : to - start < MIN_DAYS * DAY - 2 * HOUR ? "days" : null;
  return { from: start, from_date: formatLocalDate(tz, start), enough: !missing, missing, times: week(hoursOfWeek(tz, start, to)) };
}

/** The hours, on the website's clock, of the first visit that OpenRev counted itself and of the first purchase. */
async function firstTimes(db: Database, siteId: string, tz: string, revenue: boolean): Promise<{ visit: number | null; purchase: number | null }> {
  const purchase = revenue ? "(SELECT MIN(ts) FROM payments WHERE site_id = ? AND type = 'new')" : "NULL";
  const row = await db.first<Record<"visit" | "hour" | "purchase", number | null>>(
    `SELECT (SELECT MIN(started_at) FROM sessions WHERE site_id = ?) AS visit,
            (SELECT MIN(ts) FROM rollup_hours WHERE site_id = ? AND visits > 0) AS hour, ${purchase} AS purchase`,
    revenue ? [siteId, siteId, siteId] : [siteId, siteId],
  );
  const hour = (...times: (number | null | undefined)[]) => {
    const known = times.filter((t) => t !== null && t !== undefined).map(Number);
    if (!known.length) return null;
    const time = Math.min(...known);
    const { offset } = offsetSegments(tz, time, time + 1)[0];
    return Math.floor((time + offset) / HOUR) * HOUR - offset;
  };
  return { visit: hour(row?.visit, row?.hour), purchase: hour(row?.purchase) };
}

export async function timingReport(db: Database, q: StatsQuery, now = Date.now()): Promise<TimingReport> {
  // With filters, only the days with raw rows count, as in the rest of the dashboard.
  if (q.filters.length) q = rawWindow(q);
  const { site } = q;
  const tz = site.timezone;
  const { from } = q.range;
  const to = Math.max(from, Math.min(q.range.to, now));
  const hasFilters = q.filters.length > 0;
  const f = sessionFilterSql(db, q.filters);
  const segments = offsetSegments(tz, from, q.range.to);
  const split = hasFilters ? null : splitRange(site, from, q.range.to);
  const withRevenue = includesRevenue(q);
  const comesBack = !site.settings.cookieless;
  /** First there within the range. A visit can say so itself; `first_seen` stays when RETENTION_DAYS deleted that visit. */
  const firstSeen = (visitor: string) => `(SELECT v.first_seen FROM visitors v WHERE v.site_id = ? AND v.id = ${visitor})`;
  const firstVisit = (visitor: string) =>
    `EXISTS (SELECT 1 FROM sessions n WHERE n.site_id = ? AND n.visitor_id = ${visitor} AND n.is_new = 1 AND n.started_at >= ${from} AND n.started_at < ${q.range.to})`;

  /** Visitors of each hour, added up per hour of the week. An hour that clocks repeat is two hours. */
  const hourly = (start: number, end: number) => {
    const hour = localHour("s.started_at", segments);
    return db.all<Record<string, unknown>>(
      `SELECT x.cell AS cell, SUM(x.visitors) AS visitors FROM (
         SELECT ${cellSql("s.started_at", segments)} AS cell, COUNT(DISTINCT s.visitor_id) AS visitors
         FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}
         GROUP BY ${hour}${segments.length > 1 ? `, ${offsetSql("s.started_at", segments)}` : ""}
       ) x GROUP BY x.cell`,
      [site.id, start, end, ...f.params],
    );
  };
  // Purchases follow the visit they're credited to, like all revenue.
  const credited = hasFilters ? `JOIN sessions s ON s.id = p.${attributionColumn(site, q.attribution)}` : "";

  const [first, who, rolled, raw, buyers, bought] = await Promise.all([
    firstTimes(db, site.id, tz, withRevenue),
    split
      ? periodTotals(db, site, split)
      : db.first<Record<string, number>>(
          `SELECT COUNT(*) AS visitors, SUM(CASE WHEN d.is_new = 1 THEN 1 ${hasFilters ? `WHEN ${firstVisit("d.visitor_id")} THEN 1 ` : ""}ELSE 0 END) AS new_visitors
           FROM (SELECT s.visitor_id AS visitor_id, MAX(s.is_new) AS is_new FROM sessions s
                 WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql} GROUP BY s.visitor_id) d`,
          [...(hasFilters ? [site.id] : []), site.id, from, q.range.to, ...f.params],
        ),
    split
      ? db.all<Record<string, unknown>>(
          `SELECT ${cellSql("r.ts", segments)} AS cell, SUM(r.visitors) AS visitors FROM rollup_hours r
           WHERE r.site_id = ? AND r.ts >= ? AND r.ts < ? GROUP BY ${cellSql("r.ts", segments)}`,
          [site.id, from, split.cut],
        )
      : [],
    split && split.cut >= q.range.to ? [] : hourly(split ? split.cut : from, q.range.to),
    withRevenue
      ? db.all<Record<string, unknown>>(
          `SELECT x.type AS type, x.who AS who, SUM(x.revenue) AS revenue, COUNT(*) AS payments, COUNT(DISTINCT x.buyer) AS customers
           FROM (SELECT p.type AS type, p.revenue AS revenue, COALESCE(p.visitor_id, p.customer_id, p.email, p.id) AS buyer,
                        CASE WHEN p.type <> 'new' OR p.visitor_id IS NULL THEN 'unknown'
                             WHEN ${firstVisit("p.visitor_id")} THEN 'new'
                             WHEN ${firstSeen("p.visitor_id")} >= ${from} THEN 'new'
                             WHEN ${firstSeen("p.visitor_id")} < ${from} THEN 'returning'
                             ELSE 'unknown' END AS who
                 FROM payments p ${credited} WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}) x
           GROUP BY x.type, x.who`,
          [site.id, site.id, site.id, site.id, from, q.range.to, ...f.params],
        )
      : [],
    withRevenue
      ? db.all<Record<string, unknown>>(
          `SELECT ${cellSql("p.ts", segments)} AS cell, COUNT(*) AS payments, SUM(p.revenue) AS revenue
           FROM payments p ${credited} WHERE p.site_id = ? AND p.type = 'new' AND p.ts >= ? AND p.ts < ?${f.sql}
           GROUP BY ${cellSql("p.ts", segments)}`,
          [site.id, from, q.range.to, ...f.params],
        )
      : [],
  ]);

  const purchases = (group: string): Buyers => {
    // In cookieless mode nobody can be told apart, so every purchase is in one group.
    const rows = buyers.filter((r) => r.type === "new" && (comesBack ? r.who === group : group === "unknown"));
    return { revenue: sum(rows.map((r) => num(r.revenue))), payments: sum(rows.map((r) => num(r.payments))), customers: sum(rows.map((r) => num(r.customers))) };
  };
  const revenueOf = (type: string) => sum(buyers.filter((r) => r.type === type).map((r) => num(r.revenue)));
  const group = (name: "new" | "returning", visitors: number): Group => {
    const b = purchases(name);
    return { visitors, ...b, conversion_rate: visitors ? Math.min(1, b.customers / visitors) : 0, revenue_per_visitor: visitors ? b.revenue / visitors : 0 };
  };
  const people = num(who?.visitors);
  const newVisitors = num(who?.new_visitors);
  const visitors = cells([...rolled, ...raw], "visitors");
  const payments = cells(bought, "payments");
  const [came, paid] = [sum(visitors), sum(payments)];
  return {
    new: comesBack ? group("new", newVisitors) : null,
    returning: comesBack ? group("returning", Math.max(0, people - newVisitors)) : null,
    unknown: withRevenue ? purchases("unknown") : null,
    renewal_revenue: revenueOf("renewal"),
    refunds: -revenueOf("refund") || 0,
    hours: {
      visitors: { ...grid(tz, first.visit, from, to, people, MIN_VISITORS), total: came, people, visitors: week(visitors) },
      payments: withRevenue ? { ...grid(tz, first.purchase, from, to, paid, MIN_PURCHASES), total: paid, payments: week(payments), revenue: week(cells(bought, "revenue")) } : null,
    },
  };
}
