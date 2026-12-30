import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { getPlatformProxy } from "wrangler";
import { d1Database, type D1DatabaseBinding } from "../src/server/db/d1";
import { migrate } from "../src/server/db/migrations";
import type { Database } from "../src/server/db/types";

/** Cloudflare's own D1, run by workerd on this machine. */
export async function d1Db(): Promise<Database> {
  const dir = mkdtempSync(join(tmpdir(), "openrev-d1-"));
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ name: "d1-test", compatibility_date: "2025-09-01", d1_databases: [{ binding: "DB", database_name: "test", database_id: "test" }] }));
  const proxy = await getPlatformProxy<{ DB: D1DatabaseBinding }>({ configPath: join(dir, "wrangler.json"), persist: false });
  const db = d1Database(proxy.env.DB);
  await migrate(db);
  return { ...db, close: async () => (await proxy.dispose(), rmSync(dir, { recursive: true, force: true })) };
}

/**
 * The same D1 for all tests of a file, emptied whenever a test asks for one: starting one takes about two seconds.
 * For tests that are done with a database before they ask for the next. Call it once, outside of the tests.
 */
export function sharedD1(): () => Promise<Database> {
  let started: Promise<{ db: Database; empty: string[] }> | undefined;
  const start = async () => {
    const db = await d1Db();
    const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\'");
    return { db, empty: tables.map((t) => `DELETE FROM "${t.name}"`) };
  };
  afterAll(async () => void (await (await started)?.db.close?.()));
  return async () => {
    const { db, empty } = await (started ??= start());
    await db.batch(empty.map((sql) => ({ sql })));
    // An object of its own, as with a new one: some tests replace its functions. The file closes it, not the test.
    return { ...db, close: undefined };
  };
}
