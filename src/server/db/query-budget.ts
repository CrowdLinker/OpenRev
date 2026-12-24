import type { Runtime } from "../context";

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

/** The same runtime, with a database that counts its queries towards `limit`. For one run: the count never starts again. */
export function limitQueries(rt: Runtime, limit: number): Runtime {
  let left = limit - SPARE;
  const { db } = rt;
  const count = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => {
    left--;
    return fn.apply(db, args);
  };
  return {
    ...rt,
    db: {
      dialect: db.dialect,
      limitedQueries: db.limitedQueries,
      all: count(db.all) as typeof db.all,
      first: count(db.first) as typeof db.first,
      run: count(db.run),
      batch: (statements) => (statements.length ? count(db.batch)(statements) : Promise.resolve([])),
      exec: count(db.exec),
      size: db.size && count(db.size),
    },
    queriesLeft: () => left,
  };
}

/** How many queries this run may still send. Infinity where nothing limits them: everywhere but on Cloudflare. */
export const queriesLeft = (rt: Runtime): number => rt.queriesLeft?.() ?? Infinity;

/** What a sync can take for one website: reading it and its keys, exchange rates, a few batches, and how far it got. */
export const SYNC_QUERIES = 12;

/** What a scheduled job returns when it stopped because of the limit and goes on in the next run, not after its usual time. */
export const UNFINISHED = Symbol("unfinished");
