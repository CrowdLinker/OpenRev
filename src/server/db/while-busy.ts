import { DatabaseBusyError, type Database } from "./types";

/** Waits between tries, in milliseconds. D1 refuses queries for up to 10 seconds, and can do so twice in a row. */
const WAITS = [1000, 2000, 4000, 6000, 8000];
/** No new try after this long: Workers end background work 30 seconds after the visitor has left. */
const GIVE_UP = 24_000;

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

/** After each query, the database is left alone for this many times as long as the query took. */
const REST = 2;

/**
 * For background work that reads a lot, such as daily totals. D1 allows about 5 seconds of work in any 10, and refuses
 * everything after that, visits included. So there, this sends one query at a time, rests after each, and tries again
 * what is refused: D1 hasn't done it then. Other databases stay as they are.
 */
export function paced(db: Database): Database {
  if (!db.limitedQueries) return db;
  let last: Promise<unknown> = Promise.resolve();
  let ready = 0;
  const inTurn =
    <A extends unknown[], R>(query: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      const mine = last.then(async () => {
        const wait = ready - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        const started = Date.now();
        try {
          return await whileBusy(() => query.apply(db, args));
        } finally {
          ready = Date.now() + REST * (Date.now() - started);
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
  };
}
