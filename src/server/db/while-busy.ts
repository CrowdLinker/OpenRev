import { DatabaseBusyError } from "./types";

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
