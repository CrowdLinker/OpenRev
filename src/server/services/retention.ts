import type { Database } from "../db/types";

/** Rows deleted per statement. Cloudflare advises about 1,000: D1 stops a statement after 30 seconds, and other requests wait for it. */
const BATCH_ROWS = 1000;
/** Batches per run. Each takes two D1 queries, and one Worker invocation may run about 1,000 for all jobs together. */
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
     SELECT id FROM ids WHERE id IS NOT NULL AND EXISTS (SELECT 1 FROM ${table} o WHERE o.site_id = ids.id AND o.${time} < ?)`,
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

/**
 * Deletes events and sessions older than `cutoff` (RETENTION_DAYS), oldest first, in small batches. A run that reaches
 * its budget returns false, and the next one goes on from there: each batch stands on its own, so it can stop anywhere.
 */
export async function deleteOldRows(db: Database, cutoff: number, budget: DeleteBudget = deleteBudget()): Promise<boolean> {
  const rows = budget.rows ?? BATCH_ROWS;
  for (const { id } of await sitesWithOldRows(db, "events", "ts", cutoff)) {
    for (let end: number | null = 0; end !== null; ) {
      if (!(await takeBatch(budget))) return false;
      end = await batchEnd(db, "events", "ts", id, cutoff, rows);
      await db.run("DELETE FROM events WHERE site_id = ? AND ts < ?", [id, end === null ? cutoff : end + 1]);
    }
  }
  for (const { id } of await sitesWithOldRows(db, "sessions", "started_at", cutoff)) {
    for (let end: number | null = 0; end !== null; ) {
      if (!(await takeBatch(budget))) return false;
      end = await batchEnd(db, "sessions", "started_at", id, cutoff, rows);
      const before = end === null ? cutoff : end + 1;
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
          params: [id, id, before, before],
        },
        { sql: "DELETE FROM sessions WHERE site_id = ? AND started_at < ?", params: [id, before] },
      ]);
    }
  }
  return true;
}
