import type { Database, SqlValue } from "../db/types";
import { markVisits, replaySettings } from "./replay";
import type { Site } from "./sites";
import { funnelVisitors, sessionFilterSql, type FunnelStep, type StatsQuery } from "./stats";

/** Finding recordings: the list with its filters, and what the player shows next to one. */

export const SHOWS = ["all", "paid", "left", "checkout", "goal", "errors", "trouble"] as const;

export interface RecordingFilter {
  /** "left": reached a checkout and didn't pay. "errors": errors only. "trouble": errors, rage clicks or dead clicks. */
  show: (typeof SHOWS)[number];
  /** Visits that reached this goal, or viewed this page. */
  goal?: string;
  page?: string;
  visitor?: string;
  session?: string;
  /** The visits behind this payment. */
  payment?: string;
  device?: string;
  /** Visitors who reached a step (from 0), or with `left` the ones who got no further. */
  funnel?: { steps: FunnelStep[]; step: number; left: boolean };
}

export const PAGE = 30;
/** Nobody pages further than this. */
const LAST = 100_000;
/** The latest visits get their marks when the list is opened, older ones in the hourly run. */
const FRESH = 2 * 86_400_000;

const SHOW_SQL: Record<RecordingFilter["show"], string> = {
  all: "",
  paid: " AND r.paid = 1",
  left: " AND r.checkout = 1 AND r.paid = 0",
  checkout: " AND r.checkout = 1",
  goal: " AND r.goals > 0",
  errors: " AND r.errors > 0",
  trouble: " AND (r.errors > 0 OR r.rage > 0 OR r.dead > 0)",
};

/** The payments a visit led to, as "paid" is marked (services/replay.ts). */
const PAID_BY = "p.site_id = r.site_id AND p.visitor_id = r.visitor_id AND p.last_session_id = r.session_id AND p.type = 'new'";

const COLUMNS = `r.id, r.session_id, r.visitor_id, r.started_at, r.last_at, r.entry_page, r.parts, r.bytes, r.pages, r.clicks, r.errors,
  r.rage, r.dead, r.goals, r.checkout, r.paid, s.source, s.channel, s.referrer_domain, s.country, s.city, s.device, s.browser, s.os,
  v.name AS visitor_name, v.email AS visitor_email`;

type Row = Record<string, unknown>;

/** Who paid is revenue data: left out for people who can't see revenue. */
const visible = (row: Row, revenue: boolean): Row => {
  if (revenue) return row;
  const { paid: _paid, revenue: _revenue, ...rest } = row;
  return rest;
};

/** What D1 takes in one query. A long funnel repeats the filters for each step. */
const MAX_PARAMS = 100;

/**
 * The recordings that match, newest first. Null when the funnel doesn't have the step, "too_many" with too many filters.
 * With `mark: false` it only reads: the latest visits then get their marks in the hourly run.
 */
export async function listRecordings(db: Database, q: StatsQuery, filter: RecordingFilter, opts: { revenue: boolean; offset: number; limit?: number; mark?: boolean }, now = Date.now()) {
  const site = q.site;
  const limit = opts.limit ?? PAGE;
  if (opts.offset > LAST) return { recordings: [], more: false };
  if (!opts.offset && opts.mark !== false) await markVisits(db, site.id, replaySettings(site.settings), now - FRESH, now);
  const params: SqlValue[] = [];
  let with_ = "";
  let where = "";
  const and = (sql: string, ...values: SqlValue[]) => {
    where += ` AND ${sql}`;
    params.push(...values);
  };
  if (filter.funnel) {
    const { step, left } = filter.funnel;
    const funnel = funnelVisitors(db, q, filter.funnel.steps.slice(0, step + 2));
    if (step + (left ? 1 : 0) >= funnel.steps.length) return null;
    with_ = `WITH ${funnel.ctes.slice(0, step + 2).join(",\n")} `;
    params.push(...funnel.params);
    where += ` AND r.visitor_id IN (SELECT visitor_id FROM s${step})`;
    if (left) where += ` AND r.visitor_id NOT IN (SELECT visitor_id FROM s${step + 1} WHERE visitor_id IS NOT NULL)`;
  }
  params.push(site.id);
  // One visitor's or one sale's recordings, whenever they were.
  if (!filter.visitor && !filter.session && !filter.payment) and("r.started_at >= ? AND r.started_at < ?", q.range.from, q.range.to);
  where += SHOW_SQL[filter.show];
  if (filter.visitor) and("r.visitor_id = ?", filter.visitor);
  if (filter.session) and("r.session_id = ?", filter.session);
  if (filter.payment) {
    and("EXISTS (SELECT 1 FROM payments p WHERE p.site_id = r.site_id AND p.id = ? AND p.visitor_id = r.visitor_id AND r.started_at <= p.ts)", filter.payment);
  }
  if (filter.device) and("s.device = ?", filter.device);
  if (filter.goal) and("EXISTS (SELECT 1 FROM events e WHERE e.session_id = r.session_id AND e.site_id = r.site_id AND e.type = 'goal' AND e.name = ?)", filter.goal);
  if (filter.page) and("EXISTS (SELECT 1 FROM events e WHERE e.session_id = r.session_id AND e.site_id = r.site_id AND e.type = 'pageview' AND e.path = ?)", filter.page);
  const f = sessionFilterSql(db, q.filters);
  if (params.length + f.params.length > MAX_PARAMS) return "too_many" as const;
  const rows = await db.all<Row>(
    `${with_}SELECT ${COLUMNS}${opts.revenue ? `, (SELECT SUM(p.revenue) FROM payments p WHERE ${PAID_BY}) AS revenue` : ""}
     FROM replay_recordings r
     LEFT JOIN sessions s ON s.id = r.session_id
     LEFT JOIN visitors v ON v.site_id = r.site_id AND v.id = r.visitor_id
     WHERE r.site_id = ? AND r.deleted_at IS NULL AND r.parts > 0${where}${f.sql}
     ORDER BY r.started_at DESC, r.id LIMIT ${limit + 1} OFFSET ${opts.offset}`,
    [...params, ...f.params],
  );
  return { recordings: rows.slice(0, limit).map((r) => visible(r, opts.revenue)), more: rows.length > limit && opts.offset + limit <= LAST };
}

/** One recording with what OpenRev knows of the visit: its events, its sales, and the visitor's other recordings. */
export async function recordingDetails(db: Database, site: Site, id: string, revenue: boolean) {
  const row = await db.first<Row>(
    `SELECT ${COLUMNS} FROM replay_recordings r
     LEFT JOIN sessions s ON s.id = r.session_id
     LEFT JOIN visitors v ON v.site_id = r.site_id AND v.id = r.visitor_id
     WHERE r.id = ? AND r.site_id = ? AND r.deleted_at IS NULL`,
    [id, site.id],
  );
  if (!row) return null;
  const [events, payments, others] = await Promise.all([
    db.all<Row>("SELECT ts, type, name, path FROM events WHERE session_id = ? AND site_id = ? ORDER BY ts LIMIT 500", [String(row.session_id), site.id]),
    revenue
      ? db.all<Row>("SELECT ts, type, revenue, provider, description FROM payments WHERE site_id = ? AND visitor_id = ? AND last_session_id = ? ORDER BY ts LIMIT 20", [
          site.id,
          String(row.visitor_id),
          String(row.session_id),
        ])
      : [],
    db.all<Row>(
      "SELECT id, started_at, last_at, pages FROM replay_recordings WHERE site_id = ? AND visitor_id = ? AND id <> ? AND deleted_at IS NULL AND parts > 0 ORDER BY started_at DESC LIMIT 10",
      [site.id, String(row.visitor_id), id],
    ),
  ]);
  return { recording: visible(row, revenue), events, payments, others };
}
