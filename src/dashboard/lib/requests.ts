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

/** The database time that the server sends with reports from D1, or null. */
export function databaseTime(serverTiming: string | null): number | null {
  const ms = /(?:^|,)\s*db;dur=(\d+)/.exec(serverTiming ?? "")?.[1];
  return ms === undefined ? null : Number(ms);
}

/** Whether the server says that the website is a busy one: its reports are always a lot of work (routes/stats.ts). */
export const isBusyWebsite = (serverTiming: string | null): boolean => /(?:^|,)\s*busy\s*(?:,|$)/.test(serverTiming ?? "");

/**
 * Runs at most `max` tasks at once; the others wait their turn, in order, but after those marked `first`. A task
 * aborted while waiting never runs.
 *
 * Once a task said how long it kept the server's database busy (`took`), heavy ones run one at a time, with the rests of
 * shared/pace.ts. On a busy website, whether the next page's tasks are heavy is known after its first one. On others
 * they rarely are: when nobody has asked for a while, and the database has to read everything from its disk again.
 */
export function createLimiter(max: number) {
  let running = 0;
  let limit = max;
  let careful = false;
  let heavy = false;
  /** Nothing starts before then: the database refused a report. */
  let until = 0;
  const pace = createPace(FREE_WORK);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let planned = false;
  const queue: { start: () => void; first: boolean }[] = [];

  function next() {
    while (queue.length && running < limit) {
      // The top of a page is little enough to go without a rest, except on a busy website.
      const wait = Math.max(until - Date.now(), queue[0].first && !careful ? 0 : pace.rest());
      if (wait > 0) {
        timer ??= setTimeout(() => {
          timer = undefined;
          next();
        }, wait);
        return;
      }
      running++;
      queue.shift()!.start();
    }
  }

  /** Starts tasks once all that are asked for together are here: React runs the effects of a page's lists before its own. */
  function plan() {
    if (planned) return;
    planned = true;
    queueMicrotask(() => {
      planned = false;
      next();
    });
  }

  function acquire(signal: AbortSignal | undefined, first: boolean): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
        reject(abortError(signal));
      };
      const entry = { start, first };
      const behind = first ? queue.findIndex((other) => !other.first) : -1;
      queue.splice(behind < 0 ? queue.length : behind, 0, entry);
      signal?.addEventListener("abort", cancel, { once: true });
      plan();
    });
  }

  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal, first = false): Promise<T> {
      await acquire(signal, first);
      try {
        return await task();
      } finally {
        running--;
        if (careful && !running && !queue.length) limit = 1;
        next();
      }
    },
    /** Called by a running task: how long it kept the database busy, in milliseconds. Null: the server didn't say. */
    took(ms: number | null, busy: boolean) {
      careful = busy;
      // After a heavy one, a light one doesn't mean that those still waiting are light too.
      heavy = (ms ?? 0) > HEAVY || (heavy && queue.length > 0);
      limit = heavy ? 1 : max;
      if (ms) pace.worked(ms);
    },
    /** Called by a running task: the database refused it. The others would be refused too, so all wait for `ms`, and then go one at a time. */
    refused(ms: number) {
      until = Math.max(until, Date.now() + ms);
      heavy = true;
      limit = 1;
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
