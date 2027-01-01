import type { Runtime } from "../src/server/context";
import { migrate } from "../src/server/db/migrations";
import { nodeSqliteDatabase } from "../src/server/db/sqlite-node";
import { postgresDatabase } from "../src/server/db/postgres";
import type { Database } from "../src/server/db/types";
import { reused } from "./reuse";

/** A real PostgreSQL server (CI sets TEST_DATABASE_URL). */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

/** Each call gets a schema of its own with nothing in it, which another test of the file may have used before (reuse.ts). */
export const realPostgresDb = reused(newPostgresDb);

async function newPostgresDb(): Promise<Database> {
  const schema = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = await postgresDatabase(TEST_DATABASE_URL!);
  await admin.exec(`CREATE SCHEMA ${schema}`);
  await admin.close?.();
  // Idle connections close after a second: test files run side by side, and the server takes 100 connections in all.
  // At least two connections: the PostgreSQL lock tests hold one batch open while another request runs.
  const db = await postgresDatabase(TEST_DATABASE_URL!, { schema, max: Math.max(2, Number(process.env.DATABASE_POOL_SIZE || 10)), idleTimeout: 1 });
  await migrate(db);
  return db;
}

/** Refuses what Cloudflare D1 refuses and SQLite doesn't: more than five SELECTs in one UNION. */
function refuseLikeD1(sql: string): void {
  const terms = [1];
  for (const [t] of sql.replace(/'[^']*'/g, "''").matchAll(/[()]|\b(UNION|INTERSECT|EXCEPT)\b/gi)) {
    if (t === "(") terms.push(1);
    else if (t === ")") terms.pop();
    else if (++terms[terms.length - 1] > 5) throw new Error(`D1 takes 5 SELECTs in one UNION at most: ${sql.slice(0, 200)}`);
  }
}

/** Creates an in-memory SQLite database with the full schema applied. */
export async function testDb(): Promise<Database> {
  const db = await nodeSqliteDatabase(":memory:");
  await migrate(db);
  return {
    ...db,
    all: async (sql, params) => (refuseLikeD1(sql), db.all(sql, params)),
    first: async (sql, params) => (refuseLikeD1(sql), db.first(sql, params)),
    run: async (sql, params) => (refuseLikeD1(sql), db.run(sql, params)),
    batch: async (statements) => (statements.forEach((s) => refuseLikeD1(s.sql)), db.batch(statements)),
  };
}

export async function testRuntime(db?: Database): Promise<Runtime> {
  const database = db ?? (await testDb());
  const pending: Promise<unknown>[] = [];
  return {
    platform: "node",
    db: database,
    config: { secret: "test-secret" },
    waitUntil: (p) => {
      pending.push(p.catch(() => {}));
    },
  };
}

/**
 * A text without its times (1798807490070) and random ids (c36adf46-3851-4900-8fb3-aaae543f70e2): their digits can be any,
 * also those of an amount that mustn't be in the text.
 */
export const withoutIds = (text: string) => text.replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "id").replace(/\b1\d{12}\b/g, "time");
