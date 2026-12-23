import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { getInstanceValue, setInstanceValue } from "./instance";

/** Rows deleted per statement. Cloudflare advises about 1,000: D1 stops a statement after 30 seconds, and other requests wait for it. */
const BATCH_ROWS = 1000;
/**
 * Batches per run. Each takes two D1 queries, or three for sessions, so a run takes at most about 225 of the 1,000 one
 * Worker invocation may run for all jobs together.
 */
const MAX_BATCHES = 75;
const MAX_MS = 20_000;

export interface DeleteBudget {
  /** Batches this run may still delete. */
  batches: number;
  /** When to stop, on the clock of `Date.now()`. */
  until: number;
  /** Rows per batch. Smaller only in tests. */
  rows?: number;
}

export const deleteBudget = (): DeleteBudget => ({ batches: MAX_BATCHES, until: Date.now() + MAX_MS });

/** Whether the budget has room for one more batch, which this takes. The pause lets waiting requests through: node:sqlite blocks the process. */
export async function takeBatch(budget: DeleteBudget): Promise<boolean> {
  if (budget.batches <= 0 || Date.now() >= budget.until) return false;
  budget.batches--;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return true;
}

/**
 * Every website id with rows older than `cutoff` in `table`. It hops from one id to the next in the (site_id, time)
 * index, so it reads a few rows per website, and also finds rows left behind by a deleted website.
 */
function sitesWithOldRows(db: Database, table: "events" | "sessions", time: string, cutoff: number) {
  return db.all<{ id: string }>(
    `WITH RECURSIVE ids (id) AS (
       SELECT MIN(site_id) FROM ${table}
       UNION ALL
       SELECT (SELECT MIN(t.site_id) FROM ${table} t WHERE t.site_id > ids.id) FROM ids WHERE ids.id IS NOT NULL
     )
     SELECT id FROM ids WHERE id IS NOT NULL AND EXISTS (SELECT 1 FROM ${table} o WHERE o.site_id = ids.id AND o.${time} < ?)
     ORDER BY id`,
    [cutoff],
  );
}

/** The end of the next batch: the time of its last row, or null when fewer than a batch are left. Rows with that same time go with it. */
async function batchEnd(db: Database, table: "events" | "sessions", time: string, siteId: string, cutoff: number, rows: number): Promise<number | null> {
  const row = await db.first<{ t: number }>(
    `SELECT ${time} AS t FROM ${table} WHERE site_id = ? AND ${time} < ? ORDER BY ${time} LIMIT 1 OFFSET ${rows - 1}`,
    [siteId, cutoff],
  );
  return row ? Number(row.t) : null;
}

type Table = "events" | "sessions";
const TIME = { events: "ts", sessions: "started_at" } as const;

/** Deletes a website's next batch of old rows. Returns false when it was the last one. */
async function deleteBatch(db: Database, table: Table, siteId: string, cutoff: number, rows: number): Promise<boolean> {
  const end = await batchEnd(db, table, TIME[table], siteId, cutoff, rows);
  const before = end === null ? cutoff : end + 1;
  if (table === "events") {
    await db.run("DELETE FROM events WHERE site_id = ? AND ts < ?", [siteId, before]);
    return end !== null;
  }
  await db.batch([
    // A visitor's row keeps the start of their latest session (ingest.ts); before old sessions go, it takes their
    // last activity, so "last seen" stays right for visitors whose sessions are all deleted.
    {
      // "+ 0" keeps SQLite on sessions_visitor, so each lookup reads one visitor's sessions, not the site's.
      sql: `UPDATE visitors SET last_seen = (
              SELECT MAX(s.last_seen_at + 0) FROM sessions s WHERE s.site_id = visitors.site_id AND s.visitor_id = visitors.id)
            WHERE site_id = ? AND id IN (SELECT o.visitor_id FROM sessions o WHERE o.site_id = ? AND o.started_at < ?)
              AND EXISTS (SELECT 1 FROM sessions s WHERE s.site_id = visitors.site_id AND s.visitor_id = visitors.id
                AND s.started_at < ? AND s.last_seen_at > visitors.last_seen)`,
      params: [siteId, siteId, before, before],
    },
    { sql: "DELETE FROM sessions WHERE site_id = ? AND started_at < ?", params: [siteId, before] },
  ]);
  return end !== null;
}

/**
 * Where run number `turn` starts in a list of `count`, when a run gets through about `step` of them: about where the
 * last run ended. The step has no divisor in common with `count`, so over time every place gets to be first. After every
 * round it moves on by one more: otherwise the even runs would always start at the same half of the places.
 */
export function startOf(turn: number, count: number, step: number): number {
  const divisor = (a: number, b: number): number => (b ? divisor(b, a % b) : a);
  while (step > 1 && divisor(step, count) > 1) step--;
  return count ? (turn * Math.max(1, step) + Math.floor(turn / count)) % count : 0;
}

/** The number of this run: one more than the last one's. Not from the clock, since runs every ten minutes would always be even. */
async function nextTurn(db: Database): Promise<number> {
  const turn = (Number(await getInstanceValue(db, TURN)) || 0) + 1;
  await setInstanceValue(db, TURN, String(turn));
  return turn;
}
const TURN = "retention-turn";

/**
 * Raw rows stay at least this long after their day's totals were written. A backup that copies one table after the
 * other can take hours: this way it always has a day's raw rows, its totals, or both.
 */
export const BACKUP_GAP = 2 * 86_400_000;
/** How much longer than RETENTION_DAYS rows stay when their day can't be added up. */
const MAX_WAIT = 3 * 86_400_000;

/**
 * For websites with daily totals (rollups.ts): moves `raw_from` past the days that RETENTION_DAYS deletes, so reports
 * read their totals. Returns until when each website's rows may go: not before their day has been added up for a while.
 * Null when there are no daily totals. A day that can't be added up only waits three days: RETENTION_DAYS is a promise to delete.
 */
export async function passDays(rt: Runtime, cutoff: number, now = Date.now()): Promise<((siteId: string) => number) | null> {
  const db = rt.db;
  if (!(await db.first("SELECT 1 AS begun FROM sites WHERE rolled_until IS NOT NULL LIMIT 1"))) return null;
  // Everything before a website's first day whose totals are new, or are to be added up again.
  const settled = `COALESCE((SELECT MIN(y.ts) FROM rollup_days y WHERE y.site_id = sites.id AND (y.created_at > ? OR y.redo > 0) AND y.ts >= COALESCE(sites.raw_from, 0)), sites.rolled_until, 0)`;
  const passed = `(SELECT MAX(d.ts_end) FROM rollup_days d WHERE d.site_id = sites.id AND d.ts < ? AND d.ts_end <= ${settled})`;
  const params = [cutoff, now - BACKUP_GAP];
  await db.run(`UPDATE sites SET raw_from = ${passed} WHERE rolled_until IS NOT NULL AND COALESCE(raw_from, 0) < ${passed}`, [...params, ...params]);
  if (!rt.config.rawMaxGb) return null;
  const rows = await db.all<{ id: string; settled: number }>(`SELECT id, ${settled} AS settled FROM sites`, [now - BACKUP_GAP]);
  const until = new Map(rows.map((s) => [s.id, Number(s.settled)]));
  return (siteId) => Math.max(until.get(siteId) ?? Infinity, cutoff - MAX_WAIT);
}

/**
 * Deletes events and sessions older than `cutoff` (RETENTION_DAYS), oldest first, in small batches. A run that reaches
 * its budget returns false, and the next one goes on from there: each batch stands on its own, so it can stop anywhere.
 *
 * Nobody waits for ever, also when deletes are slow and time runs out before the batches do: the table that goes first
 * gets half of the batches and half of the time, and the other one goes first in the next run. Websites take turns batch
 * by batch, and each run starts at another one. `keepFrom`: a website's rows from this time on stay for now (passDays).
 */
export async function deleteOldRows(db: Database, cutoff: number, budget: DeleteBudget = deleteBudget(), keepFrom: ((siteId: string) => number) | null = null): Promise<boolean> {
  const turn = await nextTurn(db);
  const began = Date.now();
  const rows = budget.rows ?? BATCH_ROWS;
  const half = Math.max(1, Math.floor(budget.batches / 2));
  const waiting: Record<Table, string[]> = { events: [], sessions: [] };
  const order: Table[] = turn % 2 ? ["sessions", "events"] : ["events", "sessions"];
  for (const table of order) {
    const sites = (await sitesWithOldRows(db, table, TIME[table], cutoff)).map((s) => s.id);
    const start = startOf(turn, sites.length, half);
    waiting[table] = [...sites.slice(start), ...sites.slice(0, start)];
  }
  const work = async (table: Table, batches: number, until = Infinity) => {
    for (const queue = waiting[table]; queue.length && batches > 0 && Date.now() < until; batches--) {
      if (!(await takeBatch(budget))) return;
      const id = queue.shift()!;
      if (await deleteBatch(db, table, id, Math.min(cutoff, keepFrom?.(id) ?? cutoff), rows)) queue.push(id);
    }
  };
  await work(order[0], half, began + (budget.until - began) / 2);
  await work(order[1], Infinity);
  await work(order[0], Infinity);
  return !waiting.events.length && !waiting.sessions.length;
}
