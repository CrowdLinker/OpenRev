/**
 * D1 allows about 5 seconds of work in any 10, and refuses everything after that, visits included. So whoever has a lot
 * to ask leaves the database alone in between: twice as long as the work took, which is a third of the time at most.
 */
const REST = 2;

export interface Pace {
  /** Adds work that's done, in milliseconds. */
  worked(ms: number): void;
  /** How long to leave the database alone now, in milliseconds. */
  rest(): number;
}

/** `free`: this much work may come together before the first rest. It comes back while nothing is asked. */
export function createPace(free: number): Pace {
  let debt = 0;
  let at = 0;
  return {
    worked(ms) {
      const now = Date.now();
      // Only the time in between was a rest.
      debt = Math.max(0, debt - Math.max(0, now - at - ms) / REST) + ms;
      at = now;
    },
    rest: () => Math.max(0, Math.ceil((debt - free) * REST - (Date.now() - at))),
  };
}
