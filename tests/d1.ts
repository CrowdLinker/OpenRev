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

/** Tables, indexes and triggers as they are now, and which migrations ran. */
const schemaOf = async (db: Database) =>
  JSON.stringify([await db.all("SELECT type, name, sql FROM sqlite_master ORDER BY type, name"), await db.all("SELECT id FROM _migrations ORDER BY id")]);

/**
 * The same D1 for all tests of a file, emptied whenever a test asks for one: starting one takes about two seconds.
 * Asking for the next closes the last, so it's not for tests that need two at a time. Only rows are emptied: if a test
 * changed the schema, the next one gets a new D1. Call it once, outside of the tests.
 */
export function sharedD1(): () => Promise<Database> {
  let shared: { db: Database; schema: string; empty: { sql: string }[] } | undefined;
  let last: { close: () => Promise<void> } | undefined;
  const start = async () => {
    const db = await d1Db();
    const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 1) <> '_' AND name NOT LIKE 'sqlite%'");
    return { db, schema: await schemaOf(db), empty: tables.map((t) => ({ sql: `DELETE FROM "${t.name}"` })) };
  };
  afterAll(async () => {
    await last?.close();
    await shared?.db.close?.();
  });
  return async () => {
    await last?.close();
    if (shared && (await schemaOf(shared.db)) !== shared.schema) {
      await shared.db.close?.();
      shared = undefined;
    }
    shared ??= await start();
    await shared.db.batch(shared.empty);
    const handle = handleOf(shared.db);
    last = handle;
    return handle;
  };
}

/** A database that can be closed on its own: what a test left running ends first, and what comes later is refused. */
function handleOf(db: Database): Database & { close: () => Promise<void> } {
  let closed = false;
  const running = new Set<Promise<unknown>>();
  const guard = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (closed) throw new Error("This test's D1 is closed");
    const work = call(...args);
    running.add(work);
    try {
      return await work;
    } finally {
      running.delete(work);
    }
  };
  const guarded = Object.fromEntries((["all", "first", "run", "batch", "reads", "exec"] as const).flatMap((k) => (db[k] ? [[k, guard((db[k] as (...args: unknown[]) => Promise<unknown>).bind(db))]] : [])));
  const close = async () => {
    closed = true;
    await Promise.allSettled(running);
  };
  return { ...db, ...guarded, close };
}
