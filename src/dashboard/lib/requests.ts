/**
 * Pacing for the dashboard's API requests: no browser APIs beyond fetch's types, so tests run it under Node.
 */

/** Stats requests a page runs at once. A dashboard asks for a dozen reports; together they'd all hit the database at the same moment. */
export const MAX_STATS_REQUESTS = 4;

/** Times a GET is retried when the server answers 503 (its database is busy for a few seconds). */
export const BUSY_RETRIES = 2;

/** Whether a request is one of the read-only reports (`.../stats/...`) that the limiter paces. */
export const isStatsRequest = (method: string, path: string) => method === "GET" && /\/stats\//.test(path);

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("The request was aborted", "AbortError");
}

/** Runs at most `max` tasks at once; the others wait their turn, in order. A task aborted while waiting never runs. */
export function createLimiter(max: number) {
  let running = 0;
  const queue: (() => void)[] = [];

  function acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (running < max) {
      running++;
      return Promise.resolve();
    }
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
    });
  }

  function release() {
    const next = queue.shift();
    // The slot goes straight to the next task, so `running` stays the same.
    if (next) next();
    else running--;
  }

  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      await acquire(signal);
      try {
        return await task();
      } finally {
        release();
      }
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
