import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { folderArchive } from "../src/runtime/archive-node";
import { migrate } from "../src/server/db/migrations";
import { nodeSqliteDatabase } from "../src/server/db/sqlite-node";
import type { Database } from "../src/server/db/types";
import type { ArchiveManifest } from "../src/server/services/archive";
import { makeRoom } from "../src/server/services/raw-rows";
import { rollUp } from "../src/server/services/rollups";
import { getSite } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { DAY, fillSite, fullRuntime, rollUpAll, SITE } from "./rollup-data";

// What docs/self-hosting/busy-websites.md says about backups and about deleting a person.

const END = Date.UTC(2026, 5, 1);
const NOW = END + 28 * DAY;
let dir: string;
beforeAll(async () => void (dir = await mkdtemp(join(tmpdir(), "openrev-busy-"))));
afterAll(() => rm(dir, { recursive: true, force: true }));

async function full(name: string) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const db = await nodeSqliteDatabase(join(dir, `${name}.db`));
  await migrate(db);
  await fillSite(db, { end: END, days: 20, perDay: 10 });
  const rt = await fullRuntime(db);
  rt.db.size = async () => 1e9;
  await rollUpAll(rt, NOW);
  // Their totals aren't new any more.
  await db.run("UPDATE rollup_days SET created_at = ?", [NOW - 3 * DAY]);
  return { db, rt, archive: join(dir, `${name}-archive`) };
}

async function overview(db: Database) {
  const range = { from: END - 20 * DAY, to: NOW, interval: "day", timezone: "UTC", previous: { from: 0, to: 1 } };
  return (await stats.overview(db, { site: (await getSite(db, SITE))!, range, filters: [] } as unknown as stats.StatsQuery, false)).current;
}

describe("a backup taken while old visits are being deleted", () => {
  it("restores to the same reports, and the jobs go on from there", async () => {
    const { db, rt, archive } = await full("backup");
    const before = await overview(db);
    rt.archive = folderArchive(archive);
    const budget = { batches: 3, until: Infinity, rows: 20 };
    await makeRoom(rt, NOW, budget);
    await makeRoom(rt, NOW, budget);
    const copy = join(dir, "restored.db");
    await db.run(`VACUUM INTO '${copy}'`);
    // The first instance goes on, and archives more days.
    for (let i = 0; i < 30; i++) await makeRoom(rt, NOW, { batches: Infinity, until: Infinity });
    const files = (await rt.archive.list("openrev/")).sort();
    const left = await db.first("SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM sessions) AS sessions");
    await db.close?.();

    const restored = await nodeSqliteDatabase(copy);
    await migrate(restored);
    const again = { ...rt, db: { ...restored, size: async () => 1e9 } as Database };
    const exact = ({ visitors: _, ...rest }: Record<string, unknown>) => ({ sessions: rest.sessions, pageviews: rest.pageviews, revenue: rest.revenue });
    expect(exact((await overview(restored)) as never)).toEqual(exact(before as never));
    await rollUp(again, NOW);
    for (let i = 0; i < 30; i++) await makeRoom(again, NOW, { batches: Infinity, until: Infinity });
    expect(exact((await overview(restored)) as never)).toEqual(exact(before as never));
    expect(await restored.first("SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM sessions) AS sessions")).toEqual(left);
    expect((await rt.archive.list("openrev/")).sort()).toEqual(files);
    await restored.close?.();
  });
});

describe("scripts/forget-visitor.mjs", () => {
  it("takes a visitor out of the archive, and leaves the rest as it was", async () => {
    const { db, rt, archive } = await full("forget");
    const store = (rt.archive = folderArchive(archive));
    for (let i = 0; i < 30; i++) await makeRoom(rt, NOW, { batches: Infinity, until: Infinity });
    await db.close?.();
    const rows = async () => {
      const out: { id: string; visitor_id: string }[] = [];
      for (const key of await store.list("openrev/")) if (key.endsWith(".gz")) out.push(...gunzipSync((await store.get(key))!).toString().split("\n").filter(Boolean).map((l) => JSON.parse(l)));
      return out.sort((a, b) => (a.id < b.id ? -1 : 1));
    };
    const before = await rows();
    const visitor = before[0].visitor_id;
    const theirs = before.filter((r) => r.visitor_id === visitor).length;
    const forget = () => execFileSync(process.execPath, ["scripts/forget-visitor.mjs", archive, visitor], { encoding: "utf8" });
    expect(forget()).toBe(`${theirs} rows removed\n`);
    expect(await rows()).toEqual(before.filter((r) => r.visitor_id !== visitor));
    for (const key of (await store.list("openrev/")).filter((k) => k.endsWith("manifest.json"))) {
      const manifest = JSON.parse(await readFile(join(archive, key), "utf8")) as ArchiveManifest;
      let total = 0;
      for (const file of manifest.files) {
        const text = gunzipSync(await readFile(join(archive, key, "..", file.name)));
        expect(createHash("sha256").update(text).digest("hex")).toBe(file.sha256);
        expect(text.toString().split("\n").filter(Boolean)).toHaveLength(file.rows);
        total += file.rows;
      }
      expect(manifest.sessions + manifest.events).toBe(total);
    }
    expect(forget()).toBe("0 rows removed\n");
  });
});
