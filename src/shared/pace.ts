/**
 * D1 allows about 5 seconds of work in any 10, and refuses everything after that, visits included. So whoever has a lot
 * to ask leaves the database alone in between: twice as long as the work took, which is a third of the time at most.
 */
const REST = 2;

/** What a query is taken to need before anyone knows, in milliseconds. */
const FIRST_GUESS = 600;

/** Nobody waits longer for a query than this, in milliseconds. D1 ends one after 30 seconds. */
const LOST = 30_000;

/** A query that was started: when, and what it's taken to need, in milliseconds. */
export interface Started {
  at: number;
  guess: number;
}

export interface Pace {
  /** Counts a query that starts now, with what the last ones took. Pass the answer to `worked`. */
  starts(): Started;
  /** Adds work that's done, in milliseconds, in place of what was counted for `query`. */
  worked(ms: number, query?: Started): void;
  /** How long to leave the database alone now, in milliseconds. With `part`, as if only that part of `free` were free. */
  rest(part?: number): number;
}

/**
 * `free`: this much work may come together before the first rest. It comes back while nothing is asked.
 *
 * It's all numbers, so requests of a server can share one: on Workers, a request can't wait for another's promise. One
 * that is cut off leaves nothing behind but the work counted for it, which passes.
 */
export function createPace(free: number): Pace {
  /** When the database has had its rest for what's done. */
  let rested = 0;
  /** When the last work was done. */
  let at = 0;
  let guess = FIRST_GUESS;
  /** Not done yet, in the order they started. */
  let started: Started[] = [];
  return {
    starts() {
      const now = Date.now();
      const query = { at: now, guess };
      started = [...started.filter((q) => now - q.at < LOST), query];
      return query;
    },
    worked(ms, query) {
      const now = Date.now();
      started = started.filter((q) => q !== query);
      // Only the time in between was a rest.
      rested = Math.max(rested, now - ms) + Math.min(ms, now - at) + ms * REST;
      at = now;
      if (ms) guess = (guess + ms) / 2;
    },
    rest(part = 1) {
      const now = Date.now();
      let until = rested;
      for (const q of started) if (now - q.at < LOST) until = Math.max(until, q.at) + q.guess * (1 + REST);
      return Math.max(0, Math.ceil(until - now - free * REST * part));
    },
  };
}
