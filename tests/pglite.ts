import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { inject, onTestFinished } from "vitest";
import { postgresSize, toPostgresPlaceholders } from "../src/server/db/postgres";
import { normalizeParams, type Database, type SqlValue, type Statement } from "../src/server/db/types";

/** What pglite-setup.ts prepared, read once per test file. */
const prepared = new Map<string, Promise<Blob>>();
function copyOf(file: string): Promise<Blob> {
  let blob = prepared.get(file);
  if (!blob) prepared.set(file, (blob = readFile(file).then((bytes) => new Blob([bytes]))));
  return blob;
}

/**
 * In-process PostgreSQL (WASM) used to check that every query also runs on Postgres. Every call gives a database of its
 * own, with the full schema. `migrate: false` leaves it empty, for upgrade tests that apply older migrations first.
 */
export async function pgliteDb(opts: { migrate?: boolean } = {}): Promise<Database> {
  const files = inject("pglite");
  const { pg, db } = openPglite(await copyOf(opts.migrate === false ? files.empty : files.migrated));
  await pg.waitReady;
  // A copy holds about 200 MB until it's closed. One made for a whole file (in beforeAll) is closed by its file, or stays.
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
