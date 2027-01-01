import { createPace } from "../../shared/pace";
import type { Database, SqlValue } from "../db/types";
import { paced } from "../db/while-busy";
import { SESSION_DIMENSIONS, type SessionDimension } from "../lib/dimensions";
import { formatLocalDate, startOfLocalDay, type BucketPlan, type Interval } from "../lib/time";
import { GAPS, OTHER, PROP_SEPARATOR, parseProps } from "./rollups";
import type { Site } from "./sites";
import type { Dimension, StatsQuery } from "./stats";

/**
 * Reports over days that only have daily totals left (rollups.ts), together with the raw rows of the days after them.
 *
 * Each function returns the same rows as the query on raw rows in stats.ts that it stands in for. A range is split in
 * two at `cut`: days before it come from the totals, and visits after it from the raw rows. Visitors in the second part
 * count only if they weren't there in the first.
 */

const DAY = 86_400_000;
const HALF_DAY = DAY / 2;
/** Longer ranges use the totals even while the raw rows are still there: reading months of visits takes too long. */
const LONG = 92 * DAY;
/** The last days never have totals yet (SETTLE in rollups.ts), and today isn't over. */
const LATEST = 4 * DAY;

/** Whether a month of the website's visits is too much for D1, so that its reports go one at a time (routes/stats.ts). */
export const isBusy = (site: Site): boolean => (site.raw_days ?? Infinity) * DAY < LONG;

/** Reports may keep D1 busy for this long before they rest, in milliseconds. */
export const FREE_WORK = 1500;
/** The database for one dashboard request (the API and MCP server share a pace, lib/report-pace.ts): on D1, a busy website's reports send one query at a time, with rests once they're a lot of work. */
export const forReports = (db: Database, site: Site): Database => (db.limitedQueries && isBusy(site) ? paced(db, { pace: createPace(FREE_WORK), again: false }) : db);

export interface Split {
  from: number;
  to: number;
  /** Days before it are read from the totals, the rest from the raw rows. */
  cut: number;
}

/** How to read [from, to) from the totals, or null when the raw rows are all there and few enough to read. */
export function splitRange(site: Site, from: number, to: number): Split | null {
  let cut = Math.min(site.rolled_until ?? 0, to);
  // A range that ends within a day (compare=elapsed): that day comes from its raw rows, if they're there.
  const day = startOfLocalDay(site.timezone, to);
  if (day < cut && day >= (site.raw_from ?? 0)) cut = day;
  if (cut <= from) return null;
  const gone = from < (site.raw_from ?? 0);
  // On D1, a busy website's month is already too much (`raw_days`).
  const long = Math.min(LONG, (site.raw_days ?? Infinity) * DAY);
  const mostly = cut - from >= 0.8 * (to - from) || (long < LONG && to - cut <= LATEST);
  return gone || (to - from > long && mostly) ? { from, to, cut } : null;
}

/** The part of the range whose raw rows are all there. Filters, funnels, journeys and lists of visitors need those. */
export function rawWindow(q: StatsQuery): StatsQuery {
  const first = q.site.raw_from ?? 0;
  return q.range.from >= first ? q : { ...q, range: { ...q.range, from: Math.min(first, q.range.to) } };
}

/**
 * What a report has to say about its range: `estimated` when it counts visitors from daily totals, `limitedFrom` (a
 * date) when it only covers the days whose raw rows are there. `kind`: "visits" for reports that always need raw rows,
 * "payments" for those that only read payments, which are never deleted.
 */
export function rangeNotes(q: StatsQuery, kind: "totals" | "visits" | "payments" = "totals"): { estimated?: true; limitedFrom?: string } {
  if (kind === "payments") return {};
  if (kind === "visits" || q.filters.length) {
    const first = q.site.raw_from ?? 0;
    return q.range.from < first ? { limitedFrom: formatLocalDate(q.site.timezone, first) } : {};
  }
  // One day's visitors are counted, not estimated.
  return q.range.to - q.range.from > 1.5 * DAY && splitRange(q.site, q.range.from, q.range.to) ? { estimated: true } : {};
}

// ---------------------------------------------------------------------------
// Visitors over several days
// ---------------------------------------------------------------------------

type Gaps = Record<`g${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8}`, number>;

/** The share of a group of visitors (GAPS) whose previous visit was at most `k` days before. */
function share(k: number, [first, last]: readonly [number, number]): number {
  return k >= last ? 1 : k < first ? 0 : (k - first + 1) / (last - first + 1);
}

/** A day's visitors who weren't there in the `k` days before it. */
function firstSeen(day: Gaps & { visitors: number }, k: number): number {
  return GAPS.reduce((n, gap, i) => n - Number(day[`g${(i + 1) as 1}`]) * share(k, gap), Number(day.visitors));
}

/** firstSeen as SQL, over the rows `r` of a range that starts at `from` and ends at `to`. */
function firstSeenSql(from: number, to: number): string {
  const k = `((r.ts - ${from} + ${HALF_DAY}) / ${DAY})`;
  const longest = Math.ceil((to - from) / DAY);
  const terms = GAPS.map(([first, last], i) => {
    if (first > longest) return "";
    return first === last
      ? ` - CASE WHEN ${k} >= ${first} THEN r.g${i + 1} ELSE 0 END`
      : ` - r.g${i + 1} * (CASE WHEN ${k} >= ${last} THEN 1.0 WHEN ${k} < ${first} THEN 0.0 ELSE (${k} - ${first - 1}) / ${last - first + 1}.0 END)`;
  });
  return `(r.visitors${terms.join("")})`;
}

/** Days are in a range when their middle is: those of a website whose timezone changed don't start at its midnight. */
const daysIn = (s: Split) => [s.from - HALF_DAY, s.cut - HALF_DAY];

const num = (v: unknown) => Number(v ?? 0) || 0;
const BOUNCE = "CASE WHEN o.pageviews <= 1 AND o.goals = 0 THEN 1 ELSE 0 END";
/** As in rollups.ts: keeps SQLite on the index of the time range. */
const VISITOR = "(o.visitor_id || '')";
/** Whether the visitor of `v` was there between two times: a condition with the parameters site, from, to. */
const seenSql = (table: "sessions" | "events", time: string, where = "") =>
  `EXISTS (SELECT 1 FROM ${table} o WHERE o.site_id = ? AND o.visitor_id = v.visitor_id AND o.${time} >= ? AND o.${time} < ?${where})`;

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

/** Visits and visitors in the range. */
export async function periodTotals(db: Database, site: Site, s: Split): Promise<Record<string, number>> {
  const [days, hours, tail] = await Promise.all([
    db.first<{ visitors: number }>(`SELECT SUM${firstSeenSql(s.from, s.cut)} AS visitors FROM rollup_days r WHERE r.site_id = ? AND r.ts >= ? AND r.ts < ?`, [site.id, ...daysIn(s)]),
    db.first<Record<string, number>>(
      `SELECT SUM(new_visitors) AS new_visitors, SUM(visits) AS sessions, SUM(pageviews) AS pageviews, SUM(bounces) AS bounces, SUM(duration) AS duration
       FROM rollup_hours WHERE site_id = ? AND ts >= ? AND ts < ?`,
      [site.id, s.from, s.cut],
    ),
    s.cut < s.to
      ? db.first<Record<string, number>>(
          `SELECT SUM(CASE WHEN ${seenSql("sessions", "started_at")} THEN 0 ELSE 1 END) AS visitors, SUM(v.new_visitors) AS new_visitors,
                  SUM(v.sessions) AS sessions, SUM(v.pageviews) AS pageviews, SUM(v.bounces) AS bounces, SUM(v.duration) AS duration
           FROM (SELECT ${VISITOR} AS visitor_id, MAX(CASE WHEN o.is_new = 1 THEN 1 ELSE 0 END) AS new_visitors, COUNT(*) AS sessions,
                        SUM(o.pageviews) AS pageviews, SUM(${BOUNCE}) AS bounces, SUM(o.duration) AS duration
                 FROM sessions o WHERE o.site_id = ? AND o.started_at >= ? AND o.started_at < ? GROUP BY ${VISITOR}) v`,
          [site.id, s.from, s.cut, site.id, s.cut, s.to],
        )
      : null,
  ]);
  const sum = (key: string) => num(hours?.[key]) + num(tail?.[key]);
  return {
    visitors: Math.round(num(days?.visitors) + num(tail?.visitors)),
    new_visitors: sum("new_visitors"),
    sessions: sum("sessions"),
    pageviews: sum("pageviews"),
    bounces: sum("bounces"),
    duration: sum("duration"),
  };
}

// ---------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------

/** The last bucket that starts at or before `t`. */
function bucketAt(plan: BucketPlan, t: number) {
  let found = plan.buckets[0];
  for (const b of plan.buckets) {
    if (b.start > t) break;
    found = b;
  }
  return found;
}

/** Each bucket's visitors, from the days in it. */
function visitorsPerBucket(plan: BucketPlan, days: (Gaps & { ts: number; visitors: number })[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const day of days) {
    const bucket = bucketAt(plan, Number(day.ts) + HALF_DAY);
    const k = Math.floor((Number(day.ts) - bucket.start + HALF_DAY) / DAY);
    out.set(bucket.key, (out.get(bucket.key) ?? 0) + firstSeen(day, k));
  }
  return out;
}

const GAP_COLUMNS = GAPS.map((_, i) => `g${i + 1}`).join(", ");

/** Visits and visitors per bucket of the chart, as rows with the bucket's key in `b`. */
export async function bucketTotals(db: Database, site: Site, s: Split, plan: BucketPlan, interval: Interval): Promise<Record<string, number>[]> {
  const cutBucket = bucketAt(plan, s.cut);
  const from = Math.max(cutBucket.start, s.from);
  const [days, hours, tail] = await Promise.all([
    interval === "hour"
      ? []
      : db.all<Gaps & { ts: number; visitors: number }>(`SELECT ts, visitors, ${GAP_COLUMNS} FROM rollup_days WHERE site_id = ? AND ts >= ? AND ts < ? ORDER BY ts`, [site.id, ...daysIn(s)]),
    db.all<Record<string, number>>(
      `SELECT ${plan.sql("r.ts")} AS b, SUM(r.visitors) AS visitors, SUM(r.visits) AS sessions, SUM(r.pageviews) AS pageviews, SUM(r.bounces) AS bounces, SUM(r.duration) AS duration
       FROM rollup_hours r WHERE r.site_id = ? AND r.ts >= ? AND r.ts < ? GROUP BY b`,
      [site.id, s.from, s.cut],
    ),
    s.cut < s.to
      ? db.all<Record<string, number>>(
          `SELECT v.b AS b, SUM(CASE WHEN v.b = ${cutBucket.key} AND ${seenSql("sessions", "started_at")} THEN 0 ELSE 1 END) AS visitors,
                  SUM(v.sessions) AS sessions, SUM(v.pageviews) AS pageviews, SUM(v.bounces) AS bounces, SUM(v.duration) AS duration
           FROM (SELECT ${VISITOR} AS visitor_id, ${plan.sql("o.started_at")} AS b, COUNT(*) AS sessions, SUM(o.pageviews) AS pageviews, SUM(${BOUNCE}) AS bounces, SUM(o.duration) AS duration
                 FROM sessions o WHERE o.site_id = ? AND o.started_at >= ? AND o.started_at < ? GROUP BY ${VISITOR}, ${plan.sql("o.started_at")}) v
           GROUP BY v.b`,
          [site.id, from, s.cut, site.id, s.cut, s.to],
        )
      : [],
  ]);
  const visitors = visitorsPerBucket(plan, days);
  const rolled = hours.map((h) => ({ ...h, visitors: interval === "hour" ? num(h.visitors) : (visitors.get(Number(h.b)) ?? 0) }));
  return addUp(rolled, tail);
}

/** Visits and page views of each channel per bucket of the chart. Days are the smallest: the totals have no hours per channel. */
export function bucketChannels(db: Database, site: Site, s: Split, plan: BucketPlan): Promise<Record<string, unknown>[]> {
  return db.all<Record<string, unknown>>(
    `SELECT x.b AS b, x.value AS value, SUM(x.sessions) AS sessions, SUM(x.pageviews) AS pageviews FROM (
       SELECT ${plan.sql(`(r.ts + ${HALF_DAY})`)} AS b, r.value AS value, r.visits AS sessions, r.pageviews AS pageviews
       FROM rollup_stats r WHERE r.site_id = ? AND r.dim = 'channel' AND r.ts >= ? AND r.ts < ?
       UNION ALL
       SELECT ${plan.sql("o.started_at")}, COALESCE(o.channel, ''), 1, o.pageviews FROM sessions o WHERE o.site_id = ? AND o.started_at >= ? AND o.started_at < ?
     ) x GROUP BY x.b, x.value`,
    [site.id, ...daysIn(s), site.id, s.cut, s.to],
  );
}

/** Visitors who completed a goal, per bucket of the chart. */
export async function bucketGoals(db: Database, site: Site, s: Split, plan: BucketPlan, interval: Interval, goal: string): Promise<Record<string, number>[]> {
  const cutBucket = bucketAt(plan, s.cut);
  const from = Math.max(cutBucket.start, s.from);
  const hourly = interval === "hour";
  const [rows, tail] = await Promise.all([
    db.all<Gaps & { ts: number; meta: string; visitors: number }>(
      `SELECT ts, meta, visitors, ${GAP_COLUMNS} FROM rollup_stats WHERE site_id = ? AND dim = '${hourly ? "goal_hour" : "goal"}' AND ts >= ? AND ts < ? AND value = ? ORDER BY ts`,
      // An hour can be in the range when most of its day isn't.
      hourly ? [site.id, s.from - DAY, s.cut, goal] : [site.id, ...daysIn(s), goal],
    ),
    s.cut < s.to
      ? db.all<Record<string, number>>(
          `SELECT v.b AS b, SUM(CASE WHEN v.b = ${cutBucket.key} AND ${seenSql("events", "ts", " AND COALESCE(o.type, '') = 'goal' AND o.name = ?")} THEN 0 ELSE 1 END) AS conversions
           FROM (SELECT ${VISITOR} AS visitor_id, ${plan.sql("o.ts")} AS b FROM events o
                 WHERE o.site_id = ? AND o.type = 'goal' AND o.name = ? AND o.ts >= ? AND o.ts < ? GROUP BY ${VISITOR}, ${plan.sql("o.ts")}) v
           GROUP BY v.b`,
          [site.id, from, s.cut, goal, site.id, goal, s.cut, s.to],
        )
      : [],
  ]);
  const perBucket = new Map<number, number>();
  if (hourly) {
    for (const r of rows) {
      const t = Number(r.meta);
      if (t < s.from || t >= s.cut) continue;
      const key = bucketAt(plan, t).key;
      perBucket.set(key, (perBucket.get(key) ?? 0) + num(r.visitors));
    }
  } else {
    for (const [key, n] of visitorsPerBucket(plan, rows)) perBucket.set(key, n);
  }
  return addUp([...perBucket].map(([b, conversions]) => ({ b, conversions })), tail);
}

/** Adds up the rows of the same bucket, and rounds visitors. */
function addUp(...lists: Record<string, number>[][]): Record<string, number>[] {
  const out = new Map<number, Record<string, number>>();
  for (const row of lists.flat()) {
    const b = Number(row.b);
    const sum = out.get(b) ?? { b };
    out.set(b, sum);
    for (const [key, value] of Object.entries(row)) if (key !== "b") sum[key] = (sum[key] ?? 0) + num(value);
  }
  for (const row of out.values()) for (const key of ["visitors", "conversions"]) if (key in row) row[key] = Math.round(row[key]);
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Breakdowns
// ---------------------------------------------------------------------------

/**
 * The values of a dimension with the most visitors, each with its visits (`sessions`), page views, bounces, duration
 * and events (`completions`). `only`: just this value.
 */
export async function valueTotals(db: Database, site: Site, s: Split, dim: Dimension, only?: string): Promise<Record<string, unknown>[]> {
  const byVisit = dim in SESSION_DIMENSIONS;
  const withCountry = dim === "region" || dim === "city";
  const type = dim === "page" ? "pageview" : dim;
  const table = byVisit ? "sessions" : "events";
  const time = byVisit ? "started_at" : "ts";
  const value = `COALESCE(o.${byVisit ? SESSION_DIMENSIONS[dim as SessionDimension] : dim === "page" ? "path" : "name"}, '')`;
  const meta = withCountry ? "COALESCE(o.country, '')" : dim === "source" ? "MAX(COALESCE(o.referrer_domain, ''))" : "''";
  const one = only === undefined ? "" : " AND r.value = ?";
  const oneRaw = only === undefined ? "" : ` AND ${value} = ?`;
  const params: SqlValue[] = only === undefined ? [] : [only];
  // COALESCE as in rollups.ts: looks each visitor up by their own index, not by the one on the type.
  const same = byVisit ? ` AND ${value} = v.value${withCountry ? " AND COALESCE(o.country, '') = v.meta" : ""}` : ` AND COALESCE(o.type, '') = '${type}' AND ${value} = v.value`;
  const group = `${VISITOR}, ${value}${withCountry ? `, ${meta}` : ""}`;
  const tail = `UNION ALL
      SELECT v.value, v.meta, CASE WHEN ${seenSql(table, time, same)} THEN 0 ELSE 1 END, v.sessions, v.pageviews, v.bounces, v.duration, v.completions
      FROM (SELECT ${VISITOR} AS visitor_id, ${value} AS value, ${meta} AS meta,
                   ${byVisit ? `COUNT(*) AS sessions, SUM(o.pageviews) AS pageviews, SUM(${BOUNCE}) AS bounces, SUM(o.duration) AS duration, 0 AS completions` : "0 AS sessions, COUNT(*) AS pageviews, 0 AS bounces, 0 AS duration, COUNT(*) AS completions"}
            FROM ${table} o WHERE o.site_id = ?${byVisit ? "" : ` AND o.type = '${type}'`} AND o.${time} >= ? AND o.${time} < ?${oneRaw} GROUP BY ${group}) v`;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT x.value AS value, ${withCountry ? "x.meta" : "MAX(x.meta)"} AS meta, SUM(x.visitors) AS visitors, SUM(x.sessions) AS sessions, SUM(x.pageviews) AS pageviews,
            SUM(x.bounces) AS bounces, SUM(x.duration) AS duration, SUM(x.completions) AS completions
     FROM (
      SELECT r.value AS value, r.meta AS meta, ${firstSeenSql(s.from, s.cut)} AS visitors, r.visits AS sessions, r.pageviews AS pageviews, r.bounces AS bounces, r.duration AS duration, r.events AS completions
      FROM rollup_stats r WHERE r.site_id = ? AND r.dim = '${dim}' AND r.ts >= ? AND r.ts < ? AND r.value <> '${OTHER}'${one}
      ${s.cut < s.to ? tail : ""}
     ) x
     GROUP BY x.value${withCountry ? ", x.meta" : ""}
     ORDER BY visitors DESC
     LIMIT 1000`,
    [site.id, ...daysIn(s), ...params, ...(s.cut < s.to ? [site.id, s.from, s.cut, site.id, s.cut, s.to, ...params] : [])],
  );
  return rows.map((r) => ({ ...r, meta: r.meta === "" && !withCountry ? null : r.meta, visitors: Math.max(1, Math.round(num(r.visitors))) }));
}

export interface GoalProperty {
  key: string;
  values: { value: string; completions: number; visitors: number }[];
}

/** The properties of a goal. The totals don't say who came back, so visitors go down by as much as the goal's own. */
export async function goalPropertyTotals(db: Database, site: Site, s: Split, goal: string): Promise<GoalProperty[]> {
  const prefix = goal + PROP_SEPARATOR;
  const [rolled, days, whole, tail] = await Promise.all([
    db.all<{ meta: string; value: string; completions: number; visitors: number }>(
      `SELECT r.meta AS meta, r.value AS value, SUM(r.events) AS completions, SUM(r.visitors) AS visitors FROM rollup_stats r
       WHERE r.site_id = ? AND r.dim = 'prop' AND r.ts >= ? AND r.ts < ? AND SUBSTR(r.meta, 1, ${[...prefix].length}) = ? AND r.value <> '${OTHER}'
       GROUP BY r.meta, r.value ORDER BY SUM(r.events) DESC LIMIT 5000`,
      [site.id, ...daysIn(s), prefix],
    ),
    db.first<{ visitors: number }>("SELECT SUM(visitors) AS visitors FROM rollup_stats WHERE site_id = ? AND dim = 'goal' AND ts >= ? AND ts < ? AND value = ?", [site.id, ...daysIn(s), goal]),
    valueTotals(db, site, { ...s, to: s.cut }, "goal", goal),
    s.cut < s.to
      ? db.all<{ props: string | null; visitor_id: string }>(
          "SELECT props, visitor_id FROM events WHERE site_id = ? AND type = 'goal' AND name = ? AND ts >= ? AND ts < ? ORDER BY ts DESC LIMIT 20000",
          [site.id, goal, s.cut, s.to],
        )
      : [],
  ]);
  const once = num(days?.visitors) ? num(whole[0]?.visitors) / num(days?.visitors) : 1;
  const props = new Map<string, Map<string, { completions: number; visitors: number; ids: Set<string> }>>();
  const entry = (key: string, value: string) => {
    const values = props.get(key) ?? new Map<string, { completions: number; visitors: number; ids: Set<string> }>();
    props.set(key, values);
    const e = values.get(value) ?? { completions: 0, visitors: 0, ids: new Set<string>() };
    values.set(value, e);
    return e;
  };
  for (const r of rolled) {
    const e = entry(r.meta.slice(prefix.length), r.value);
    e.completions += num(r.completions);
    e.visitors += num(r.visitors) * once;
  }
  for (const r of tail) {
    for (const [key, value] of parseProps(r.props)) {
      const e = entry(key, value);
      e.completions++;
      e.ids.add(r.visitor_id);
    }
  }
  return [...props].map(([key, values]) => ({
    key,
    values: [...values]
      .map(([value, e]) => ({ value, completions: e.completions, visitors: Math.max(1, Math.round(e.visitors + e.ids.size)) }))
      .sort((a, b) => b.visitors - a.visitors)
      .slice(0, 100),
  }));
}
