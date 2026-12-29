import { createPace, type Pace } from "../../shared/pace";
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

/** A report that couldn't begin after this long, in milliseconds, is refused as busy: hardly anything was done for it. */
const START = 20_000;
/** From here on a report doesn't rest any more. Clients often give up after 60 seconds, and then all of it was for nothing. */
const END = 45_000;
/** A report that kept the database busy for less than this, in milliseconds, hasn't really begun. */
const LITTLE = 100;
/** Work may turn out smaller than it was counted, so nobody sleeps longer than this in one go. */
const LOOK_AGAIN = 250;

/**
 * For work that reads a lot, such as daily totals or a busy website's reports. On D1, this sends one query at a time, and
 * rests as shared/pace.ts says. With `again`, it tries again what D1 refuses: that hasn't been done then. Other
 * databases stay as they are.
 *
 * `inTime` is for a request whose caller gives up after a minute, with a `pace` that it shares with others (START, END).
 */
export function paced(db: Database, { pace, again, inTime }: { pace: Pace; again: boolean; inTime?: boolean }): Database {
  const { busyMs } = db;
  if (!busyMs) return db;
  const began = Date.now();
  let worked = 0;
  /** Waits for the database's rest. Requests that share a pace wake up together, so each looks again. */
  const rest = async () => {
    for (;;) {
      // Who has begun goes first: two reports that are done are better than six that are halfway.
      const waits = inTime && worked < LITTLE;
      const wait = pace.rest(waits ? 0.5 : 1);
      if (wait <= 0) return;
      if (waits && Date.now() + wait - began > START) throw new DatabaseBusyError(new Error("other reports come first"), Math.ceil(wait / 1000));
      if (inTime && !waits && Date.now() + wait - began > END) return;
      await new Promise((resolve) => setTimeout(resolve, inTime ? Math.min(wait, LOOK_AGAIN) : wait));
    }
  };
  let last: Promise<unknown> = Promise.resolve();
  const inTurn =
    <A extends unknown[], R>(query: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      const mine = last.then(async () => {
        await rest();
        const before = busyMs();
        const counted = pace.starts();
        try {
          return await (again ? whileBusy(() => query.apply(db, args)) : query.apply(db, args));
        } finally {
          const ms = busyMs() - before;
          worked += ms;
          pace.worked(ms, counted);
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
export const inBackground = (db: Database): Database => paced(db, { pace: createPace(0), again: true });
