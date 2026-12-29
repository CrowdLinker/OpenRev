/**
 * D1 allows about 5 seconds of work in any 10, and refuses everything after that, visits included. So whoever has a lot
 * to ask leaves the database alone in between: twice as long as the work took, which is a third of the time at most.
 */
const REST = 2;

/** What a query is taken to need before anyone knows, in milliseconds. */
const FIRST_GUESS = 600;

export interface Pace {
  /** Counts a query that starts now, with what the last ones took. Pass the answer to `worked`. */
  starts(): number;
  /** Adds work that's done, in milliseconds, in place of what `starts` counted. */
  worked(ms: number, counted?: number): void;
  /** How long to leave the database alone now, in milliseconds. With `part`, as if only that part of `free` were free. */
  rest(part?: number): number;
}

/**
 * `free`: this much work may come together before the first rest. It comes back while nothing is asked.
 *
 * It's all numbers, so requests of a server can share one: on Workers, a request can't wait for another's promise. One
 * that is cut off leaves nothing behind but the work counted for it, which passes like any other.
 */
export function createPace(free: number): Pace {
  /** When the database has had its rest for everything so far. */
  let rested = 0;
  /** When the last work was done. */
  let at = 0;
  let guess = FIRST_GUESS;
  return {
    starts() {
      rested = Math.max(rested, Date.now()) + guess * (1 + REST);
      return guess;
    },
    worked(ms, counted = 0) {
      const now = Date.now();
      // Only the time in between was a rest.
      rested = Math.max(rested - counted * (1 + REST), now - ms) + Math.min(ms, now - at) + ms * REST;
      at = now;
      if (ms) guess = (guess + ms) / 2;
    },
    rest: (part = 1) => Math.max(0, Math.ceil(rested - Date.now() - free * REST * part)),
  };
}
