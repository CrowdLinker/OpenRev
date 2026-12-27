import { DatabaseBusyError, type Database } from "./types";

/** Waits between tries, in milliseconds. D1 refuses queries for up to 10 seconds, and can do so several times in a row. */
const WAITS = [1000, 2000, 4000, 6000, 8000, 8000, 8000, 8000, 8000];
/** No new try after this long. For a visitor who has left, Workers end it 30 seconds after that. */
const GIVE_UP = 50_000;

/**
 * Runs `task` again while the database refuses it as overloaded (DatabaseBusyError). For what nobody will send again,
 * such as a visit. `task` starts from the beginning each time, so it has to be safe to repeat.
 */
export async function whileBusy<T>(task: () => Promise<T>): Promise<T> {
  const started = Date.now();
  for (let i = 0; ; i++) {
    try {
      return await task();
    } catch (err) {
      // Stretched or shortened by up to a quarter, so that events refused together don't come back together.
      const wait = (WAITS[i] ?? 0) * (0.75 + Math.random() / 2);
      if (!(err instanceof DatabaseBusyError) || !wait || Date.now() + wait - started > GIVE_UP) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/**
 * For work that reads a lot, such as daily totals or a busy website's reports. D1 allows about 5 seconds of work in any
 * 10, and refuses everything after that, visits included. So there, this sends one query at a time, and after each it
 * leaves the database alone for `rest` times as long as the query took. With `again`, it tries again what is refused:
 * D1 hasn't done it then. Other databases stay as they are.
 */
export function paced(db: Database, { rest, again }: { rest: number; again: boolean }): Database & { worked?: () => number } {
  if (!db.limitedQueries) return db;
  let last: Promise<unknown> = Promise.resolve();
  let ready = 0;
  let worked = 0;
  const inTurn =
    <A extends unknown[], R>(query: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      const mine = last.then(async () => {
        const wait = ready - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        const started = Date.now();
        try {
          return await (again ? whileBusy(() => query.apply(db, args)) : query.apply(db, args));
        } finally {
          const took = Date.now() - started;
          worked += took;
          ready = Date.now() + rest * took;
        }
      });
      last = mine.catch(() => {});
      return mine;
    };
  return {
    ...db,
    all: inTurn(db.all) as Database["all"],
    first: inTurn(db.first) as Database["first"],
    run: inTurn(db.run),
    batch: inTurn(db.batch),
    reads: db.reads && inTurn(db.reads),
    withoutReadLimit: undefined,
    /** How long its queries took so far, in milliseconds, with the time they waited in D1's queue. */
    worked: () => worked,
  };
}

/** For the scheduled jobs: nobody waits for them. */
export const inBackground = (db: Database): Database => paced(db, { rest: 2, again: true });
