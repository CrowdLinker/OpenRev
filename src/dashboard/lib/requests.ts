/**
 * Pacing for the dashboard's API requests: no browser APIs beyond fetch's types, so tests run it under Node.
 */
import { createPace } from "../../shared/pace";

/** Stats requests a page runs at once. A dashboard asks for a dozen reports; together they'd all hit the database at the same moment. */
export const MAX_STATS_REQUESTS = 4;

/** Times a GET is retried when the server answers 503 (its database is busy for a few seconds). */
export const BUSY_RETRIES = 2;

/** Whether a request is one of the read-only reports (`.../stats/...`) that the limiter paces. */
export const isStatsRequest = (method: string, path: string) => method === "GET" && /\/stats\//.test(path);

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("The request was aborted", "AbortError");
}

/** A report that kept the server's database busy for longer than this, in milliseconds, goes alone. */
const HEAVY = 500;
/** A page's reports may keep it busy for this long before they rest. */
const FREE_WORK = 2000;

/** The database time that the server sends for a busy website's reports, or null. */
export function databaseTime(serverTiming: string | null): number | null {
  const ms = /(?:^|,)\s*db;dur=(\d+)/.exec(serverTiming ?? "")?.[1];
  return ms === undefined ? null : Number(ms);
}

/**
 * Runs at most `max` tasks at once; the others wait their turn, in order. A task aborted while waiting never runs.
 *
 * Once a task said how long it kept the server's database busy (`took`), heavy ones run one at a time, with the rests of
 * shared/pace.ts. Whether the next page's tasks are heavy is known after its first one.
 */
export function createLimiter(max: number) {
  let running = 0;
  let limit = max;
  let careful = false;
  const pace = createPace(FREE_WORK);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queue: (() => void)[] = [];

  function next() {
    while (queue.length && running < limit) {
      const wait = pace.rest();
      if (wait > 0) {
        timer ??= setTimeout(() => {
          timer = undefined;
          next();
        }, wait);
        return;
      }
      running++;
      queue.shift()!();
    }
  }

  function acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        const i = queue.indexOf(start);
        if (i >= 0) queue.splice(i, 1);
        reject(abortError(signal));
      };
      queue.push(start);
      signal?.addEventListener("abort", cancel, { once: true });
      next();
    });
  }

  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      await acquire(signal);
      try {
        return await task();
      } finally {
        running--;
        if (careful && !running && !queue.length) limit = 1;
        next();
      }
    },
    /** Called by a running task: how long it kept the database busy, in milliseconds. Null: the website isn't a busy one. */
    took(ms: number | null) {
      careful = ms !== null;
      limit = ms !== null && ms > HEAVY ? 1 : max;
      if (ms) pace.worked(ms);
    },
    get running() {
      return running;
    },
    get waiting() {
      return queue.length;
    },
  };
}

/**
 * How long to wait before retrying after a 503: the server's Retry-After (seconds, 1 to 10, else 3), stretched or
 * shortened by up to a quarter at random so that the requests of one page don't all come back together.
 */
export function retryDelayMs(retryAfter: string | null, random: () => number = Math.random): number {
  const seconds = Number(retryAfter);
  const base = Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.max(seconds, 1), 10) : 3;
  return Math.round(base * 1000 * (0.75 + random() * 0.5));
}

/** Waits `ms`, or rejects as soon as the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const cancel = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener("abort", cancel, { once: true });
  });
}
