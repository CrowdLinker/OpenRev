import type { Database, Statement } from "../db/types";

/**
 * A run can be stopped at any moment: Cloudflare ends one that computes for too long (10 ms on the Free plan), Vercel
 * one that takes too long, and a server can restart. So a job is claimed for a short time, and only once it's done does
 * its usual time begin. One that was stopped comes back when its claim is over.
 *
 * jobs.last_run_at says both. Above zero: when the job last ran. Below zero: a claim, -(until * 10 + n), with `until` in
 * milliseconds, and `n` counting the times in a row that it was begun and not finished, this one included.
 */

/** A bit less than 20 minutes: runs that are 10 minutes apart aren't so to the second, and it should be the second one. */
export const HOLD_MS = 19 * 60_000;
/** Where nothing ends a run, a job may take longer than any claim: it holds a short one, and renews it this often. */
export const SHORT_HOLD_MS = 2 * 60_000;
const RENEW_MS = 30_000;
/** Begun and stopped this often in a row, a job waits its usual time, so that it can't stop the others in every run. */
export const MAX_STOPS = 3;

/** When a job is due again, going by its row, and how often in a row it was stopped. */
export function readJob(lastRunAt: number, everyMs: number): { dueAt: number; stops: number } {
  if (lastRunAt >= 0) return { dueAt: lastRunAt + everyMs, stops: 0 };
  return { dueAt: Math.floor(-lastRunAt / 10), stops: -lastRunAt % 10 };
}

/**
 * The smallest and the largest last_run_at of a job that's due: a claim that's over, or a last run that's long enough ago.
 * Also finds rows that are older than `now - everyMs`, claims included.
 */
export const dueBetween = (now: number, everyMs: number): [number, number] => [-(now * 10 + 9), now - everyMs];

export interface Claim {
  /** One statement, so two instances calling runScheduled at once (Vercel functions, Node replicas sharing a PostgreSQL database) can't both have it. */
  take: Statement;
  /** Ends the claim: the job last ran at `at`. Changes nothing if someone else has the job by now. */
  finish(at: number): Statement;
  /** Keeps the claim until the returned function is called. */
  renew(db: Database): () => Promise<void>;
}

/** `after`: how long the run that began at `now` has been going. */
export function claimJob(name: string, everyMs: number, now: number, holdMs = HOLD_MS, after = 0): Claim {
  let until = now + after + holdMs;
  const mine = () => [name, -(until * 10 + 9), -(until * 10)];
  return {
    take: {
      sql: `INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at =
              CASE WHEN jobs.last_run_at < 0 THEN excluded.last_run_at - ((-jobs.last_run_at) % 10) ELSE excluded.last_run_at END
            WHERE jobs.last_run_at BETWEEN ? AND ?`,
      params: [name, -(until * 10 + 1), ...dueBetween(now, everyMs)],
    },
    finish: (at) => ({ sql: "UPDATE jobs SET last_run_at = ? WHERE name = ? AND last_run_at BETWEEN ? AND ?", params: [at, ...mine()] }),
    renew(db) {
      let last: Promise<void> = Promise.resolve();
      const timer = setInterval(() => {
        last = last
          .then(async () => {
            const res = await db.run("UPDATE jobs SET last_run_at = last_run_at - ? WHERE name = ? AND last_run_at BETWEEN ? AND ?", [RENEW_MS * 10, ...mine()]);
            if (res.changes) until += RENEW_MS;
          })
          // It has time for more tries.
          .catch(() => {});
      }, RENEW_MS);
      (timer as { unref?: () => void }).unref?.();
      return () => {
        clearInterval(timer);
        return last;
      };
    },
  };
}

/** Lets a job that was stopped too often wait its usual time. Returns whether this call did it, so it's logged once. */
export async function giveUp(db: Database, name: string, lastRunAt: number, now: number): Promise<boolean> {
  return (await db.run("UPDATE jobs SET last_run_at = ? WHERE name = ? AND last_run_at = ?", [now, name, lastRunAt])).changes > 0;
}
