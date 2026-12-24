import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { d1Database, type D1DatabaseBinding, type D1PreparedStatement } from "../src/server/db/d1";
import { migrate, migrations } from "../src/server/db/migrations";
import { limitQueries } from "../src/server/db/query-budget";
import type { Database } from "../src/server/db/types";
import { testDb, testRuntime } from "./helpers";

/** Cloudflare's Free plan refuses every D1 query after the 50th of a request. A batch counts as one. */
const FREE = 50;
/** What 0.2.3 has. */
const V0_2_3 = 16;

/** The binding, but it counts queries, and refuses them above the limit. */
function counted(d1: D1DatabaseBinding, limit = FREE) {
  const seen = { n: 0 };
  const count = () => {
    if (++seen.n > limit) throw new Error("D1_ERROR: too many API requests by single worker invocation");
  };
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const w: D1PreparedStatement = {
      bind: (...v) => wrap(s.bind(...v)),
      all: async () => (count(), s.all()),
      first: async () => (count(), s.first()),
      run: async () => (count(), s.run()),
    };
    real.set(w, s);
    return w;
  };
  const binding: D1DatabaseBinding = {
    prepare: (sql) => wrap(d1.prepare(sql)),
    batch: async (list) => (count(), d1.batch(list.map((s) => real.get(s)!))),
  };
  return { db: d1Database(binding), seen };
}

const schema = async (db: Database) =>
  (await db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY name")).map((r) => `${r.name}: ${r.sql.replace(/--.*$/gm, "").replace(/\s+/g, " ")}`);
const appliedIds = async (db: Database) => (await db.all<{ id: number }>("SELECT id FROM _migrations ORDER BY id")).map((r) => Number(r.id));
const all = migrations.map((m) => m.id);

/** Runs `fn` with only some migrations, or with others added. */
async function withMigrations(list: typeof migrations, fn: () => Promise<void>) {
  const before = migrations.splice(0, migrations.length, ...list);
  try {
    await fn();
  } finally {
    migrations.splice(0, migrations.length, ...before);
  }
}

describe("migrations on local D1", () => {
  let dir: string;
  let proxy: { env: Record<string, D1DatabaseBinding>; dispose: () => Promise<void> };
  let used = 0;
  const fresh = () => proxy.env[`DB${used++}`];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "openrev-d1-"));
    const d1_databases = Array.from({ length: 6 }, (_, i) => ({ binding: `DB${i}`, database_name: `test${i}`, database_id: `test${i}` }));
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ name: "d1-test", compatibility_date: "2025-09-01", d1_databases }));
    proxy = await getPlatformProxy<Record<string, D1DatabaseBinding>>({ configPath: join(dir, "wrangler.json"), persist: false });
  }, 60_000);
  afterAll(async () => {
    await proxy?.dispose();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("stay well below the Free plan's queries, for a new database and an upgrade from 0.2.3", async () => {
    const d1 = fresh();
    const first = counted(d1);
    await migrate(first.db);
    expect(first.seen.n).toBe(migrations.length + 2);
    // The request that migrates needs some queries for itself. When this fails, there are too many migrations for one
    // each: let `migrate` send several of them in one batch, each with its row.
    expect(first.seen.n).toBeLessThanOrEqual(45);
    // The same tables and indexes as on SQLite, so nothing gets lost in splitting them into statements.
    const sqlite = await testDb();
    expect(await schema(first.db)).toEqual(await schema(sqlite));
    await sqlite.close?.();
    // The next isolate only looks.
    const next = counted(d1);
    await migrate(next.db);
    expect(next.seen.n).toBe(1);

    const old = fresh();
    await withMigrations(migrations.filter((m) => m.id <= V0_2_3), () => migrate(counted(old).db));
    const upgrade = counted(old);
    expect(await appliedIds(d1Database(old))).toHaveLength(V0_2_3);
    await migrate(upgrade.db);
    expect(upgrade.seen.n).toBe(migrations.length - V0_2_3 + 1);
    expect(await appliedIds(upgrade.db)).toEqual(all);
    expect(await schema(upgrade.db)).toEqual(await schema(first.db));

    // The scheduled run may be the first after an upgrade, and counts its queries.
    const cron = fresh();
    await withMigrations(migrations.filter((m) => m.id <= V0_2_3), () => migrate(counted(cron).db));
    const run = counted(cron);
    const rt = limitQueries({ ...(await testRuntime(run.db)), platform: "cloudflare" }, FREE);
    await migrate(rt.db);
    expect(run.seen.n).toBe(migrations.length - V0_2_3 + 1);
  }, 60_000);

  it("leave neither the change nor its row when the queries run out or a statement fails, and finish later", async () => {
    const d1 = fresh();
    const db = d1Database(d1);
    // Each run gets a few queries further.
    for (let i = 0; i < 20 && (await appliedIds(db).catch(() => [])).length < migrations.length; i++) await migrate(counted(d1, 6).db).catch((err) => expect(String(err)).toContain("too many API requests"));
    expect(await appliedIds(db)).toEqual(all);

    const id = all[all.length - 1] + 1;
    const add = (sql: string) => [...migrations, { id, name: "test", sql }];
    const change = "CREATE TABLE later (id INTEGER PRIMARY KEY);\nALTER TABLE sites ADD COLUMN later TEXT;\n";
    await withMigrations(add(`${change}ALTER TABLE missing ADD COLUMN x TEXT;`), async () => {
      await expect(migrate(db)).rejects.toThrow(/missing/);
    });
    expect(await appliedIds(db)).toEqual(all);
    expect((await schema(db)).some((s) => s.includes("later"))).toBe(false);
    await withMigrations(add(change), async () => {
      await migrate(db);
      await migrate(db);
    });
    expect(await appliedIds(db)).toEqual([...all, id]);
    expect((await schema(db)).filter((s) => s.includes("later"))).toHaveLength(2);
  }, 60_000);

  it("are applied once when two isolates start together, or the answer to a batch gets lost", async () => {
    const d1 = fresh();
    const [a, b] = [d1Database(d1), d1Database(d1)];
    // Both have looked, and found no list, before either applies anything.
    let waiting = 0;
    let go = () => {};
    const both = new Promise<void>((resolve) => (go = resolve));
    const together = (db: Database): Database => {
      let first = true;
      return {
        ...db,
        all: async (sql, params) => {
          try {
            return (await db.all(sql, params)) as never;
          } finally {
            if (first) {
              first = false;
              if (++waiting === 2) go();
              await both;
            }
          }
        },
      };
    };
    await Promise.all([migrate(together(a)), migrate(together(b))]);
    expect(await appliedIds(a)).toEqual(all);

    const lost = d1Database(fresh());
    let n = 0;
    await migrate({ ...lost, batch: async (list) => { const r = await lost.batch(list); if (++n === 3) throw new Error("Network connection lost"); return r; } });
    expect(n).toBe(migrations.length);
    expect(await appliedIds(lost)).toEqual(all);
  }, 60_000);
});
