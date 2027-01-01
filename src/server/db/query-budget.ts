import type { Runtime } from "../context";
import type { Database, SqlValue, Statement } from "./types";

/**
 * How many queries one run of a Worker may send to D1: 50 on Cloudflare's Free plan, 1,000 on Workers Paid
 * (https://developers.cloudflare.com/d1/platform/limits/). Every one after that fails, so the scheduled jobs count them
 * and leave the rest for the next run. A batch is one query.
 */
const FREE_PLAN = 50;
const PAID_PLAN = 1000;
/** Left alone: a read that D1 refused because it was busy is sent again (d1.ts), and may count twice. */
const SPARE = 3;

/** D1_QUERIES_PER_RUN. RAW_MAX_GB needs the Paid plan, so whoever set that doesn't have to set this too. */
export function queriesPerRunFromEnv(value: string | number | undefined, rawMaxGb?: number): number {
  const limit = Math.floor(Number(value || 0));
  if (Number.isFinite(limit) && limit > 0) return Math.max(FREE_PLAN, limit);
  return rawMaxGb ? PAID_PLAN : FREE_PLAN;
}

/** Whether the settings say that this is Workers Paid. */
export const paidPlanFromEnv = (value: string | number | undefined, rawMaxGb?: number): boolean => queriesPerRunFromEnv(value, rawMaxGb) > FREE_PLAN;

/** The same runtime, with a database that counts its queries towards `limit`. For one run: the count never starts again. */
export function limitQueries(rt: Runtime, limit: number): Runtime {
  let left = limit - SPARE;
  const { db } = rt;
  const count = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => {
    left--;
    return fn.apply(db, args);
  };
  const read = db.reads && joinReads({ all: count(db.all) as Database["all"], reads: count(db.reads) });
  return {
    ...rt,
    db: {
      dialect: db.dialect,
      limitedQueries: db.limitedQueries,
      all: read ? (read as Database["all"]) : (count(db.all) as typeof db.all),
      first: read ? (async (sql: string, params?: SqlValue[]) => (await read(sql, params))[0] ?? null) as Database["first"] : (count(db.first) as typeof db.first),
      run: count(db.run),
      batch: (statements) => (statements.length ? count(db.batch)(statements) : Promise.resolve([])),
      exec: count(db.exec),
      busyMs: db.busyMs,
      size: db.size && count(db.size),
    },
    queriesLeft: () => left,
    freePlan: limit <= FREE_PLAN,
  };
}

/**
 * Sends what's read at the same moment as one query. Each trip to D1 takes about 1 ms of computing, however much it asks,
 * and the Free plan gives a run 10 ms.
 */
function joinReads(db: Required<Pick<Database, "all" | "reads">>) {
  type Read = Statement & { done: (rows: Record<string, unknown>[]) => void; failed: (err: unknown) => void };
  let waiting: Read[] = [];
  const alone = (r: Read) => db.all(r.sql, r.params).then(r.done, r.failed);
  const send = async () => {
    // What the code asks for at the same moment is here after a few steps, however deep in functions it's asked.
    for (let i = 0; i < 20; i++) await null;
    const now = waiting;
    waiting = [];
    if (now.length === 1) return alone(now[0]);
    try {
      const rows = await db.reads(now.map(({ sql, params }) => ({ sql, params })));
      now.forEach((r, i) => r.done(rows[i]));
    } catch {
      // One that can't be read doesn't take the others with it.
      await Promise.all(now.map(alone));
    }
  };
  return (sql: string, params?: SqlValue[]) =>
    new Promise<Record<string, unknown>[]>((done, failed) => {
      waiting.push({ sql, params, done, failed });
      if (waiting.length === 1) void send();
    });
}

/** Asks several things that don't depend on each other: at once on D1, where that makes them one query, and in turn elsewhere. */
export async function together<T extends (() => Promise<unknown>)[]>(db: Database, ...ask: T): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const answers: unknown[] = [];
  if (db.limitedQueries) answers.push(...(await Promise.all(ask.map((fn) => fn()))));
  else for (const fn of ask) answers.push(await fn());
  return answers as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

/** Runs what only writes, and doesn't look at how much: on D1 as one query. If that fails, one by one, so that none keeps the others from it. */
export async function writeTogether(db: Database, write: (db: Database) => Promise<unknown>): Promise<void> {
  if (!db.limitedQueries) return void (await write(db));
  const all: Statement[] = [];
  await write({
    ...db,
    run: async (sql, params) => (all.push({ sql, params }), { changes: 0 }),
    batch: async (list) => (all.push(...list), list.map(() => ({ changes: 0 }))),
  });
  try {
    await db.batch(all);
  } catch {
    let failed: unknown;
    for (const s of all) await db.run(s.sql, s.params).catch((err) => (failed ??= err));
    if (failed) throw failed;
  }
}

/** How many queries this run may still send. Infinity where nothing limits them: everywhere but on Cloudflare. */
export const queriesLeft = (rt: Runtime): number => rt.queriesLeft?.() ?? Infinity;

/** What a sync can take for one website: reading it and its keys, exchange rates, a few batches, and how far it got. */
export const SYNC_QUERIES = 12;

/** What a scheduled job returns when it stopped because of the limit and goes on in the next run, not after its usual time. */
export const UNFINISHED = Symbol("unfinished");
