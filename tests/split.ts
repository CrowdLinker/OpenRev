import { it } from "vitest";
import type { Database } from "../src/server/db/types";
import { realPostgresDb, TEST_DATABASE_URL } from "./helpers";

type Databases = [string, () => Promise<Database>][];

let server = false;

/**
 * For x-postgres.test.ts, which then imports x.test.ts: this file runs its tests on the PostgreSQL server, and x.test.ts
 * those on the other databases. A file runs its tests one after the other, and these take minutes, so two run at once.
 */
export function onlyPostgres() {
  server = true;
  // A file without a single test is an error.
  if (!TEST_DATABASE_URL) it.skip("needs a PostgreSQL server in TEST_DATABASE_URL", () => {});
}

/** The databases whose turn it is in this file. */
export function split(databases: Databases): Databases {
  return databases.filter(([, make]) => (make === realPostgresDb) === server);
}
