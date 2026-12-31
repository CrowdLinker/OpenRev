import type { Database } from "../src/server/db/types";
import { realPostgresDb } from "./helpers";

type Databases = [string, () => Promise<Database>][];

let server = false;

/**
 * For x-postgres.test.ts, which then imports x.test.ts: this file runs its tests on the PostgreSQL server, and x.test.ts
 * those on the other databases. A file runs its tests one after the other, and these take minutes, so two run at once.
 */
export function onlyPostgres() {
  server = true;
}

/** The databases whose turn it is in this file. */
export function split(databases: Databases): Databases {
  return databases.filter(([, make]) => (make === realPostgresDb) === server);
}
