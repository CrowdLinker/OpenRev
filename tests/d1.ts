import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
