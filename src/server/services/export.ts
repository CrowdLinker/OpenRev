import type { Database, SqlValue } from "../db/types";
import { withoutBefore } from "./payments";
import type { Site } from "./sites";

/**
 * What a download reads (routes/export.ts sends it). Rows are read in pages, so a table of any size takes the memory of
 * one page. A page starts where the last one ended, at a row rather than after a number of rows, so it costs the same at
 * the end of a table as at its start.
 */

/** Rows read at once. D1 answers with all of a query's rows as one text, and a Worker has 128 MB. */
export const PAGE = 2000;
/**
 * The same on Cloudflare's Free plan, where a request may compute for 10 ms. 2,000 visits took 9 ms on a fast computer,
 * and 21 ms the first time; 500 took about 2.5.
 */
export const SHORT_PAGE = 500;

/** The last row of a page: what the rows are sorted by, and its id. */
export type At = [value: string | number, id: string];

export interface ExportPage {
  /** Names of the columns. Empty when a page has no rows and doesn't know them. */
  cols: string[];
  rows: unknown[][];
  /** The rows for JSON, when they aren't just the columns with their names. */
  json?: unknown[];
  /** Null: this was the last page. */
  next: At | null;
}

export interface ExportSource {
  /** Tells the columns apart from others, when they can change while a download runs. */
  columns?: string;
  count(db: Database): Promise<number>;
  /** `short`: a smaller page, for a request that may only compute for a moment. */
  page(db: Database, at: At | null, short: boolean): Promise<ExportPage>;
}

export interface ExportRange {
  /** Days in the website's timezone, both included. */
  fromDay: string | null;
  toDay: string | null;
  from: number;
  /** Not included. */
  to: number;
}

/** Reads one row more than fits: that's how a page knows whether it's the last. */
export function pageOf<T>(rows: T[], size: number): { rows: T[]; last: T | null } {
  return rows.length > size ? { rows: rows.slice(0, size), last: rows[size - 1] } : { rows, last: null };
}

/** Tables with a time, the newest rows first: what comes in during a download is before its first row. */
function byTime(table: "sessions" | "events" | "payments", col: "started_at" | "ts", site: Site, range: ExportRange): ExportSource {
  const which = `site_id = ? AND ${col} >= ? AND ${col} < ?`;
  return newestFirst(table, col, which, [site.id, range.from, range.to]);
}

/** `ours`: columns that say nothing about the row, only what OpenRev still has to do with it. */
function newestFirst(table: string, col: string, which: string, params: SqlValue[], ours: readonly string[] = []): ExportSource {
  return {
    count: async (db) => Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${which}`, params))?.n ?? 0),
    page: async (db, at, short) => {
      const size = short ? SHORT_PAGE : PAGE;
      const read = await db.all<Record<string, unknown>>(
        // `col <= ?` on its own, so the index is used up to there.
        `SELECT * FROM ${table} WHERE ${which}${at ? ` AND ${col} <= ? AND (${col} < ? OR id < ?)` : ""} ORDER BY ${col} DESC, id DESC LIMIT ${size + 1}`,
        [...params, ...(at ? [at[0], at[0], at[1]] : [])],
      );
      const { rows, last } = pageOf(read, size);
      const cols = Object.keys(withoutBefore(rows[0] ?? {})).filter((k) => !ours.includes(k));
      return { cols, rows: rows.map((r) => cols.map((k) => r[k])), next: last ? [last[col] as string | number, String(last.id)] : null };
    },
  };
}

/** Costs whose days touch the range. One without a last day goes on. */
function costs(site: Site, { fromDay, toDay }: ExportRange): ExportSource {
  const which = `site_id = ?${fromDay ? " AND (day_to IS NULL OR day_to >= ?)" : ""}${toDay ? " AND day_from <= ?" : ""}`;
  return newestFirst("costs", "day_from", which, [site.id, ...(fromDay ? [fromDay] : []), ...(toDay ? [toDay] : [])]);
}

/** By when they first failed. Without those that aren't known to be this website's, as in the report. */
const failedPayments = (site: Site, range: ExportRange): ExportSource =>
  newestFirst("failed_payments", "first_failed_at", "site_id = ? AND first_failed_at >= ? AND first_failed_at < ? AND counts = 1", [site.id, range.from, range.to], ["integration_id", "counts", "look_at", "looks", "forget_at", "alerted_at"]);

const VISITOR_COLS = ["site_id", "id", "first_seen", "last_seen", "sessions", "user_id", "name", "email", "image", "props"];

/**
 * How long before the period a visit may have begun that went on into it. A tab that's left open goes on with its visit
 * when someone comes back to it days later.
 */
const GOES_ON = 30 * 86_400_000;

/**
 * Visitors who were first seen before the end of the range and last seen after its start. By id: when they were last
 * seen changes while the download runs, and someone could then be skipped. `started`: who comes later isn't in it.
 *
 * A visitor's row moves last_seen when a visit begins, and the visit has the last activity. So those last seen in the
 * 30 days before the period are looked up in their visits.
 *
 * `+ 0`, or SQLite looks for each visitor through all visits of the website, by their last activity (as in stats.ts).
 */
function visitors(site: Site, range: ExportRange, started: number): ExportSource {
  const to = Math.min(range.to, started);
  return {
    count: async (db) => Number((await db.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM visitors v WHERE v.site_id = ? AND v.last_seen >= ? AND v.first_seen < ? AND (v.last_seen >= ?
         OR (SELECT MAX(s.last_seen_at + 0) FROM sessions s WHERE s.site_id = v.site_id AND s.visitor_id = v.id) >= ?)`,
      [site.id, range.from - GOES_ON, to, range.from, range.from],
    ))?.n ?? 0),
    page: async (db, at, short) => {
      const size = short ? SHORT_PAGE : PAGE;
      // All visitors in turn, and which are in the range: a short range of a big website would otherwise read all of
      // them in one query.
      const read = await db.all<Record<string, unknown>>(
        `SELECT v.site_id, v.id, v.first_seen, v.last_seen, v.sessions, v.user_id, v.name, v.email, v.image, v.props,
                CASE WHEN v.last_seen >= ? AND v.first_seen < ?
                     THEN COALESCE((SELECT MAX(s.last_seen_at + 0) FROM sessions s WHERE s.site_id = v.site_id AND s.visitor_id = v.id), v.last_seen) END AS active
         FROM visitors v WHERE v.site_id = ?${at ? " AND v.id > ?" : ""} ORDER BY v.id LIMIT ${size + 1}`,
        [range.from - GOES_ON, to, site.id, ...(at ? [at[1]] : [])],
      );
      const { rows, last } = pageOf(read, size);
      const wanted = rows
        .filter((r) => r.active !== null)
        .map((r) => ({ ...r, last_seen: Math.max(Number(r.last_seen), Number(r.active)) }) as Record<string, unknown>)
        .filter((r) => Number(r.last_seen) >= range.from);
      return { cols: wanted.length ? VISITOR_COLS : [], rows: wanted.map((r) => VISITOR_COLS.map((k) => r[k])), next: last ? ["", String(last.id)] : null };
    },
  };
}

export const EXPORT_KINDS = ["sessions", "events", "payments", "failed_payments", "costs", "visitors"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export function tableSource(kind: ExportKind, site: Site, range: ExportRange, started: number): ExportSource {
  if (kind === "costs") return costs(site, range);
  if (kind === "failed_payments") return failedPayments(site, range);
  if (kind === "visitors") return visitors(site, range, started);
  return byTime(kind, kind === "sessions" ? "started_at" : "ts", site, range);
}
