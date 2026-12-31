import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { inject, onTestFinished } from "vitest";
import { postgresSize, toPostgresPlaceholders } from "../src/server/db/postgres";
import { normalizeParams, type Database, type SqlValue, type Statement } from "../src/server/db/types";
import { reused } from "./reuse";

/** What pglite-setup.ts prepared, read once per test file. */
const prepared = new Map<string, Promise<Blob>>();
function copyOf(file: string): Promise<Blob> {
  let blob = prepared.get(file);
  if (!blob) prepared.set(file, (blob = readFile(file).then((bytes) => new Blob([bytes]))));
  return blob;
}

async function newPglite(which: "empty" | "migrated"): Promise<Database> {
  const { pg, db } = openPglite(await copyOf(inject("pglite")[which]));
  await pg.waitReady;
  return db;
}
const migrated = reused(() => newPglite("migrated"));

/**
 * In-process PostgreSQL (WASM) used to check that every query also runs on Postgres. Every call gives a database with
 * the full schema and nothing in it, which another test of the file may have used before (reuse.ts): a copy takes a
 * third of a second and 200 MB. `migrate: false` gives a new one without a schema, for upgrade tests that apply older
 * migrations first.
 */
export async function pgliteDb(opts: { migrate?: boolean } = {}): Promise<Database> {
  if (opts.migrate !== false) return migrated();
  const db = await newPglite("empty");
  try {
    onTestFinished(() => db.close!());
  } catch {
    // Not in a test.
  }
  return db;
}

/** Mirrors the production adapter in src/server/db/postgres.ts (BIGINT/NUMERIC returned as numbers). */
export function openPglite(loadDataDir?: Blob): { pg: PGlite; db: Database } {
  const pg = new PGlite({
    loadDataDir,
    parsers: {
      20: (v: string) => Number(v),
      1700: (v: string) => Number(v),
    },
  });
  const conv = (rows: Record<string, unknown>[]) => rows;
  const db: Database = {
    dialect: "postgres",
    async all<T>(sql: string, params?: SqlValue[]) {
      const r = await pg.query(toPostgresPlaceholders(sql), normalizeParams(params) as unknown[]);
      return conv(r.rows as Record<string, unknown>[]) as T[];
    },
    async first<T>(sql: string, params?: SqlValue[]) {
      const r = await pg.query(toPostgresPlaceholders(sql), normalizeParams(params) as unknown[]);
      return ((r.rows as T[])[0] ?? null) as T | null;
    },
    async run(sql: string, params?: SqlValue[]) {
      const r = await pg.query(toPostgresPlaceholders(sql), normalizeParams(params) as unknown[]);
      return { changes: r.affectedRows ?? 0 };
    },
    async batch(statements: Statement[]) {
      const changes: { changes: number }[] = [];
      await pg.transaction(async (tx) => {
        for (const s of statements) changes.push({ changes: (await tx.query(toPostgresPlaceholders(s.sql), normalizeParams(s.params) as unknown[])).affectedRows ?? 0 });
      });
      return changes;
    },
    async exec(sql: string) {
      await pg.exec(sql);
    },
    // Like the production adapter, so migrations take their advisory lock here too.
    async transaction<T>(fn: (tx: Database) => Promise<T>) {
      return await pg.transaction(async (tx) => {
        const q = async (sql: string, params?: SqlValue[]) =>
          tx.query(toPostgresPlaceholders(sql), normalizeParams(params) as unknown[]);
        return fn({
          dialect: "postgres",
          all: async <R>(sql: string, params?: SqlValue[]) => (await q(sql, params)).rows as R[],
          first: async <R>(sql: string, params?: SqlValue[]) => ((await q(sql, params)).rows as R[])[0] ?? null,
          run: async (sql: string, params?: SqlValue[]) => ({ changes: (await q(sql, params)).affectedRows ?? 0 }),
          batch: async (statements: Statement[]) => {
            const changes: { changes: number }[] = [];
            for (const s of statements) changes.push({ changes: (await q(s.sql, s.params)).affectedRows ?? 0 });
            return changes;
          },
          exec: async (sql: string) => {
            await tx.exec(sql);
          },
        });
      });
    },
    size() {
      return postgresSize(this);
    },
    async close() {
      if (!pg.closed) await pg.close();
    },
  };
  return { pg, db };
}
