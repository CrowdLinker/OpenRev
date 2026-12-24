import { formatLocalDate } from "../lib/time";
import type { Database } from "../db/types";
import { getInstanceValue } from "./instance";
import { ROOM_STATE, type RoomState } from "./raw-rows";
import { retentionWaiting } from "./retention";
import { rollupProblems, type RollupProblem } from "./rollups";

/**
 * Instance usage: pageviews per calendar month in UTC, for the whole instance and per website.
 *
 * Only pageview events count: goals, outbound clicks and identify/payment calls aren't pageviews, engagement pings
 * never become events, and imported history and crawler hits live in their own tables. Nothing is counted on ingest:
 * the report reads the events table, so tracking writes nothing extra for it. The counts walk the
 * `events_site_type_ts (site_id, type, ts)` index one website at a time, over the requested months only, reading
 * index entries but no table rows; the cost is one index entry per pageview in that window.
 */

/** How many whole months before the current one a report covers by default, and at most. */
export const USAGE_MONTHS_DEFAULT = 12;
export const USAGE_MONTHS_MAX = 24;

export interface UsageMonth {
  /** The calendar month in UTC, `YYYY-MM`. */
  month: string;
  pageviews: number;
}

export interface UsageReport {
  timezone: "UTC";
  /** Start of the first month. */
  from: string;
  /** When the report was made: the current month counts up to here. */
  to: string;
  /** The whole instance, oldest month first; the last one is the current month so far. */
  months: UsageMonth[];
  /** Every website, in the order they were added, with the same months. */
  sites: { id: string; name: string; domain: string; months: UsageMonth[] }[];
  /**
   * With RAW_MAX_GB: days that can't be added up, or deleted, after a few tries. The website's later days wait for them,
   * so the database keeps growing. Left out when there are none.
   */
  problems?: { site: string; day: string; since: string; differs: string[] }[];
  /** With RAW_MAX_GB: since when the database is bigger than that with nothing left to delete. Left out when it isn't. */
  full?: { since: string; size: number; max: number };
  /** With RAW_MAX_GB and RETENTION_DAYS: how many days are old enough to be deleted, but wait to be added up first. */
  waitingDays?: number;
}

/** A day is only worth telling about when it failed this many times: a goal for an old visit can get in the way once. */
const PROBLEM_TRIES = 3;

/** Start of the UTC calendar month `offset` months from the one containing `t`. */
export function monthStart(t: number, offset = 0): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1);
}

/** Parses the `months` query parameter: a whole number from 1 to USAGE_MONTHS_MAX, or the default when absent. An empty value is not absent. */
export function parseUsageMonths(value: string | undefined): number | null {
  if (value === undefined) return USAGE_MONTHS_DEFAULT;
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= USAGE_MONTHS_MAX ? n : null;
}

/**
 * The count behind the report: pageviews per website and month, where `m` is the month's position in `labels`.
 * `site_id IN (SELECT id FROM sites)` lets SQLite seek the (site_id, type, ts) index once per website; without a
 * condition on site_id it would scan the whole index, every event ever recorded. The month bounds are bound values
 * (at most 26 of them), so the same SQL runs on D1, SQLite and PostgreSQL. The count stops at `now`, the report's `to`:
 * a pageview stamped later that's already written by the time the query runs waits for the next report.
 */
export function usageCountQuery(now: number, previous: number) {
  // The first day of each month in the report, oldest first, then the first day of next month as the end.
  const starts = Array.from({ length: previous + 2 }, (_, i) => monthStart(now, i - previous));
  const labels = starts.slice(0, -1).map((t) => new Date(t).toISOString().slice(0, 7));
  const inner = starts.slice(1, -1);
  const month = inner.length ? `CASE ${inner.map((_, i) => `WHEN ts < ? THEN ${i}`).join(" ")} ELSE ${inner.length} END` : "0";
  return {
    starts,
    labels,
    sql: `SELECT site_id, ${month} AS m, COUNT(*) AS n FROM events
          WHERE site_id IN (SELECT id FROM sites) AND type = 'pageview' AND ts >= ? AND ts < ?
          GROUP BY site_id, m`,
    params: [...inner, starts[0], now + 1],
    // Websites whose older raw rows are gone: hours of the daily totals before that day, and events from it on. Hours
    // start on the hour in UTC (services/rollups.ts), so months are made of whole ones.
    rolled: (site: { id: string; raw_from: number }) => ({
      sql: `SELECT x.m AS m, SUM(x.n) AS n FROM (
              SELECT ${month} AS m, SUM(views) AS n FROM rollup_hours WHERE site_id = ? AND ts >= ? AND ts < ? GROUP BY m
              UNION ALL
              SELECT ${month} AS m, COUNT(*) AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? AND ts < ? GROUP BY m
            ) x GROUP BY x.m`,
      params: [...inner, site.id, starts[0], Math.min(site.raw_from, now + 1), ...inner, site.id, Math.max(site.raw_from, starts[0]), now + 1],
    }),
  };
}

/** Pageviews in the current UTC month so far and the `months` whole months before it. */
export async function pageviewUsage(db: Database, opts: { months?: number; now?: number } = {}): Promise<UsageReport> {
  const now = opts.now ?? Date.now();
  const { starts, labels, sql, params, rolled } = usageCountQuery(now, opts.months ?? USAGE_MONTHS_DEFAULT);
  const [sites, counts, adding, deleting, room, waiting] = await Promise.all([
    db.all<{ id: string; name: string; domain: string; timezone: string; raw_from: number | null }>("SELECT id, name, domain, timezone, raw_from FROM sites ORDER BY created_at ASC, id ASC"),
    db.all<{ site_id: string; m: number; n: number }>(sql, params),
    rollupProblems(db),
    rollupProblems(db, "delete"),
    getInstanceValue(db, ROOM_STATE),
    retentionWaiting(db, now),
  ]);

  const perSite = new Map(sites.map((s) => [s.id, labels.map(() => 0)]));
  const total = labels.map(() => 0);
  const gone = sites.filter((s) => s.raw_from !== null && Number(s.raw_from) > starts[0]).map((s) => ({ id: s.id, raw_from: Number(s.raw_from) }));
  const all = counts.filter((row) => !gone.some((s) => s.id === row.site_id));
  for (const s of gone) {
    const q = rolled(s);
    all.push(...(await db.all<{ m: number; n: number }>(q.sql, q.params)).map((row) => ({ ...row, site_id: s.id })));
  }
  for (const row of all) {
    const m = Number(row.m);
    const n = Number(row.n);
    const site = perSite.get(row.site_id);
    // A website deleted between the two queries.
    if (!site || !(m >= 0 && m < labels.length)) continue;
    site[m] += n;
    total[m] += n;
  }
  const told = (p: RollupProblem | undefined, s: { id: string; timezone: string }) =>
    p && p.tries >= PROBLEM_TRIES ? [{ site: s.id, day: formatLocalDate(s.timezone, p.day), since: new Date(p.since).toISOString(), differs: p.differs }] : [];
  const problems = sites.flatMap((s) => [...told(adding.get(s.id), s), ...told(deleting.get(s.id), s)]);
  const full = room ? (JSON.parse(room) as Partial<RoomState>).full : undefined;
  const series = (values: number[]) => labels.map((label, i) => ({ month: label, pageviews: values[i] }));
  return {
    timezone: "UTC",
    from: new Date(starts[0]).toISOString(),
    to: new Date(now).toISOString(),
    months: series(total),
    sites: sites.map((s) => ({ id: s.id, name: s.name, domain: s.domain, months: series(perSite.get(s.id)!) })),
    ...(problems.length ? { problems } : {}),
    ...(full ? { full: { since: new Date(full.since).toISOString(), size: full.size, max: full.max } } : {}),
    ...(waiting && { waitingDays: waiting.days }),
  };
}
