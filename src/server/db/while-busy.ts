import { createPace } from "../../shared/pace";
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
 * For work that reads a lot, such as daily totals or a busy website's reports. On D1, this sends one query at a time, and
 * rests as shared/pace.ts says. With `again`, it tries again what D1 refuses: that hasn't been done then. Other
 * databases stay as they are.
 */
export function paced(db: Database, { free, again }: { free: number; again: boolean }): Database {
  const { busyMs } = db;
  if (!busyMs) return db;
  const pace = createPace(free);
  let last: Promise<unknown> = Promise.resolve();
  const inTurn =
    <A extends unknown[], R>(query: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      const mine = last.then(async () => {
        const wait = pace.rest();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        const before = busyMs();
        try {
          return await (again ? whileBusy(() => query.apply(db, args)) : query.apply(db, args));
        } finally {
          pace.worked(busyMs() - before);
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

/** For the scheduled jobs: nobody waits for them. */
export const inBackground = (db: Database): Database => paced(db, { free: 0, again: true });
