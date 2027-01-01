import { isDeepStrictEqual } from "node:util";
import { onTestFinished } from "vitest";
import type { Database } from "../src/server/db/types";

/** A database that can be closed on its own: what a test left running ends first, and what comes later is refused. */
export function handleOf(db: Database, name = "database"): Database & { close: () => Promise<void> } {
  let closed = false;
  const running = new Set<Promise<unknown>>();
  const guard = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (closed) throw new Error(`This test's ${name} is closed`);
    const work = call(...args);
    running.add(work);
    try {
      return await work;
    } finally {
      running.delete(work);
    }
  };
  const guarded = Object.fromEntries((["all", "first", "run", "batch", "reads", "exec", "transaction"] as const).flatMap((k) => (db[k] ? [[k, guard((db[k] as (...args: unknown[]) => Promise<unknown>).bind(db))]] : [])));
  const close = async () => {
    closed = true;
    await Promise.allSettled(running);
  };
  return { ...db, ...guarded, close };
}

/** Everything in the schema that a test could change: tables, columns, constraints, indexes, triggers, functions, and which migrations ran. */
const SCHEMA = `SELECT 'column' AS kind, c.relname || '.' || a.attname AS name, format_type(a.atttypid, a.atttypmod) || a.attnotnull || COALESCE(pg_get_expr(d.adbin, d.adrelid), '') AS def
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
  WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind <> 'i'
  UNION ALL SELECT 'index', c.relname, pg_get_indexdef(c.oid) FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'i'
  UNION ALL SELECT 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = current_schema()::regnamespace
  UNION ALL SELECT 'trigger', t.tgname, pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal
  UNION ALL SELECT 'function', oid::regprocedure::text, prosrc FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
  UNION ALL SELECT 'migration', CAST(id AS TEXT), name FROM _migrations
  ORDER BY 1, 2, 3`;
const schemaOf = async (db: Database) => JSON.stringify(await db.all(SCHEMA));

type Used = { db: Database; schema: string; tables: string[] };

/** Empties a database for the next test. False when that doesn't make it as good as new. */
async function emptied({ db, schema, tables }: Used): Promise<boolean> {
  try {
    if ((await schemaOf(db)) !== schema) return false;
    // Few tables have rows, and TRUNCATE takes its time for each.
    const full = (await db.first<Record<string, boolean>>(`SELECT ${tables.map((t) => `EXISTS (SELECT 1 FROM "${t}") AS "${t}"`).join(", ")}`))!;
    const names = tables.filter((t) => full[t]).map((t) => `"${t}"`);
    if (names.length) await db.exec(`TRUNCATE ${names.join(", ")}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes PostgreSQL databases that the tests of a file use one after the other: a new one with the full schema takes up
 * to a second. A test never sees the rows of another, as a used one is emptied first, and thrown away if a test changed
 * its schema. Two at a time in one test are two databases. What a test left running ends first, and what comes later is
 * refused.
 *
 * PostgreSQL's own count of the rows (n_live_tup) may still have some of an earlier test, as it comes late. For a test
 * about that, make the database in beforeAll: one made outside of a test isn't shared, and nobody used it before.
 */
export function reused(make: () => Promise<Database>): () => Promise<Database> {
  const free: Used[] = [];
  return async () => {
    let done: (() => Promise<void>) | undefined;
    try {
      onTestFinished(() => done?.());
    } catch {
      return make();
    }
    let used: Used | undefined;
    while (!used && free.length) {
      const next = free.pop()!;
      if (await emptied(next)) used = next;
      else await next.db.close?.();
    }
    if (!used) {
      const db = await make();
      const tables = await db.all<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_migrations' ORDER BY tablename");
      used = { db, schema: await schemaOf(db), tables: tables.map((t) => t.name) };
    }
    const mine = used;
    const handle = handleOf(mine.db);
    // Closed by the test, or once it's over.
    let closing: Promise<void> | undefined;
    done = () => (closing ??= handle.close().then(() => void free.push(mine)));
    return { ...handle, close: done };
  };
}

/**
 * Fills a database once and puts the same rows into the next ones, for data that takes long to make. `fill` has to give
 * the same each time. A row that isn't back as it was is an error.
 */
export function remembered(make: () => Promise<Database>, fill: (db: Database) => Promise<void>): () => Promise<Database> {
  let kept: Promise<Map<string, Record<string, unknown>[]>> | undefined;
  const rowsOf = async (db: Database) => {
    const list = db.dialect === "postgres" ? "SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()" : "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'";
    const all = new Map<string, Record<string, unknown>[]>();
    for (const { name } of await db.all<{ name: string }>(`${list} ORDER BY 1`)) {
      const rows = name === "_migrations" ? [] : await db.all(`SELECT * FROM "${name}"`);
      if (rows.length) all.set(name, rows);
    }
    return all;
  };
  // PostgreSQL gives the rows of a table in any order.
  const sorted = (all: Map<string, Record<string, unknown>[]>) => [...all].map(([table, rows]) => [table, rows.map((r) => JSON.stringify(r)).sort()]);
  return async () => {
    const db = await make();
    if (!kept) {
      await fill(db);
      kept = rowsOf(db);
      await kept;
      return db;
    }
    const rows = await kept;
    for (const [table, list] of rows) {
      const columns = Object.keys(list[0]!);
      const into = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")})`;
      if (db.dialect === "postgres") await db.run(`${into} SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM json_populate_recordset(NULL::"${table}", CAST(CAST(? AS TEXT) AS json))`, [JSON.stringify(list)]);
      else await db.batch(list.map((row) => ({ sql: `${into} VALUES (${columns.map(() => "?").join(", ")})`, params: columns.map((c) => row[c]) as never })));
    }
    if (!isDeepStrictEqual(sorted(await rowsOf(db)), sorted(rows))) throw new Error("The rows aren't back as they were");
    return db;
  };
}
