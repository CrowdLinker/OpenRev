import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { folderArchive } from "../src/runtime/archive-node";
import { r2Archive, type R2BucketBinding } from "../src/runtime/cloudflare";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { archiveDeleteStatement, deleteOldArchives, type ArchiveStore } from "../src/server/services/archive";
import { clearDay, makeRoom, MIN_WINDOW } from "../src/server/services/raw-rows";
import { deleteOldRows, passDays, type DeleteBudget } from "../src/server/services/retention";
import { runScheduled } from "../src/server/services/scheduler";
import { getSite } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "./helpers";
import { pgliteDb } from "./pglite";
import { DAY, fillSite, fullRuntime, rollUpAll, SITE } from "./rollup-data";

vi.mock("cloudflare:sockets", () => ({ connect: () => ({}) }));
vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const END = Date.UTC(2026, 5, 1);
const NOW = END + 3 * DAY;
const DAYS = 60;
const FROM = END - DAYS * DAY;
const all = (): DeleteBudget => ({ batches: Infinity, until: Infinity });
const count = async (db: Database, table: string, where = "1 = 1", params: unknown[] = []) =>
  Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params as never))?.n);

/** The reports whose totals must not change, over the whole time. */
async function reports(db: Database) {
  const site = (await getSite(db, SITE))!;
  const range = { from: FROM, to: NOW, interval: "day", timezone: "UTC", previous: { from: FROM - (NOW - FROM), to: FROM } };
  const q = { site, range, filters: [] } as unknown as stats.StatsQuery;
  const overview = (await stats.overview(db, q)) as unknown as Record<string, unknown>;
  const exact = (rows: unknown) =>
    JSON.parse(JSON.stringify(rows), (key, value) => (/visitor|conversionRate|revenuePer|rate|previous|change|estimated|limitedFrom/i.test(key) ? undefined : value));
  const out: Record<string, unknown> = { overview: exact(overview) };
  for (const dim of ["source", "channel", "country", "page", "entry_page", "goal"]) {
    const rows = exact(await stats.breakdown(db, q, dim as never, { limit: 500 })) as Record<string, unknown>[];
    out[dim] = Array.isArray(rows) ? rows.map((r) => JSON.stringify(r)).sort() : rows;
  }
  return out;
}

async function until(rt: Runtime, times = 200) {
  for (let i = 0; i < times; i++) {
    const { marked, cleared } = await makeRoom(rt, NOW, all());
    if (!marked && !cleared) return;
  }
  throw new Error("makeRoom didn't finish");
}

function memoryArchive() {
  const files = new Map<string, Uint8Array>();
  const store: ArchiveStore = {
    put: async (key, data) => void files.set(key, data),
    get: async (key) => files.get(key) ?? null,
    list: async (prefix) => [...files.keys()].filter((k) => k.startsWith(prefix)),
    delete: async (keys) => keys.forEach((k) => files.delete(k)),
  };
  return { files, store };
}

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("deleting raw rows (%s)", (_name, makeDb) => {
  afterEach(() => vi.restoreAllMocks());

  async function full(perDay = 12) {
    const db = await makeDb();
    await fillSite(db, { end: END, days: DAYS, perDay });
    const rt = await fullRuntime(db);
    await rollUpAll(rt, NOW);
    rt.db.size = async () => 1e9;
    return { db, rt };
  }

  it("deletes the oldest days, keeps the last ones, and changes no total", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await reports(db);
    const events = await count(db, "events");
    await until(rt);
    const site = (await getSite(db, SITE))!;
    expect(site.raw_from).toBeGreaterThan(FROM);
    expect(site.raw_from).toBeLessThanOrEqual(NOW - MIN_WINDOW);
    expect(site.raw_from! + DAY).toBeGreaterThan(NOW - MIN_WINDOW);
    expect(await count(db, "events")).toBeLessThan(events * 0.85);
    expect(await reports(db)).toEqual(before);
    await db.close?.();
  });

  it("keeps everything of people who paid, and the visits a later payment would be credited to", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const payers = "visitor_id IN (SELECT visitor_id FROM payments)";
    const kept = [await count(db, "events", payers), await count(db, "sessions", payers)];
    // Of everyone still there later: their first visit, and the last that wasn't direct.
    const credited = (table = "sessions") =>
      db.all<{ v: string; first: string; touch: string | null }>(
        `SELECT v.id AS v, (SELECT s.id FROM ${table} s WHERE s.visitor_id = v.id ORDER BY s.started_at LIMIT 1) AS first,
                (SELECT s.id FROM ${table} s WHERE s.visitor_id = v.id AND s.channel <> 'Direct' ORDER BY s.started_at DESC LIMIT 1) AS touch
         FROM visitors v WHERE v.last_seen >= ? ORDER BY v.id`,
        [NOW - MIN_WINDOW],
      );
    const before = await credited();
    await until(rt);
    expect([await count(db, "events", payers), await count(db, "sessions", payers)]).toEqual(kept);
    expect(await credited()).toEqual(before);
    const { raw_from } = (await getSite(db, SITE))!;
    // Someone who never came back is gone, with everything that was theirs.
    expect(await count(db, "visitors", `last_seen < ? AND email IS NULL AND id NOT IN (SELECT visitor_id FROM payments)`, [raw_from])).toBe(0);
    expect(await count(db, "sessions", "NOT EXISTS (SELECT 1 FROM visitors v WHERE v.id = sessions.visitor_id)")).toBe(0);
    await db.close?.();
  });

  it("can stop after any few batches and end up the same", async () => {
    const { db, rt } = await full(4);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await reports(db);
    let runs = 0;
    for (let idle = 0; idle < 2 && runs < 3000; runs++) {
      const from = (await getSite(db, SITE))!.raw_from;
      const rows = (await count(db, "events")) + (await count(db, "sessions")) + (await count(db, "visitors"));
      // One batch each for events, visits and visitors: a run starts its day from the top.
      await makeRoom(rt, NOW, { batches: 3, until: Infinity, rows: 5 });
      if (runs % 25 === 0) expect(await reports(db)).toEqual(before);
      const now = (await count(db, "events")) + (await count(db, "sessions")) + (await count(db, "visitors"));
      const open = await count(db, "rollup_days", "cleared_at IS NULL AND ts_end <= ?", [(await getSite(db, SITE))!.raw_from ?? 0]);
      idle = !open && rows === now && from === (await getSite(db, SITE))!.raw_from ? idle + 1 : 0;
    }
    expect(runs).toBeGreaterThan(50);
    expect(await reports(db)).toEqual(before);
    const left = [await count(db, "events"), await count(db, "sessions"), await count(db, "visitors")];
    // In one go, on the same data.
    const other = await full(4);
    await until(other.rt);
    expect(left).toEqual([await count(other.db, "events"), await count(other.db, "sessions"), await count(other.db, "visitors")]);
    await db.close?.();
    await other.db.close?.();
  }, 90_000);

  it("adds a day up again when its totals are wrong, before anything goes", async () => {
    const { db, rt } = await full();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await reports(db);
    const rolled = (await getSite(db, SITE))!.rolled_until;
    await db.run("UPDATE rollup_stats SET pageviews = pageviews + 5 WHERE dim = 'page' AND ts = (SELECT MIN(ts) FROM rollup_days)");
    await db.run("UPDATE rollup_days SET visits = visits + 1 WHERE ts = (SELECT MIN(ts) FROM rollup_days)");
    await until(rt);
    expect(errors.mock.calls.flat().join("\n")).toMatch(/added up again/);
    expect((await getSite(db, SITE))!.rolled_until).toBe(rolled);
    expect(await reports(db)).toEqual(before);
    await db.close?.();
  });

  it("leaves no hole when a day can't be added up", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const events = await count(db, "events");
    const first = Number((await db.first<{ ts: number }>("SELECT MIN(ts) AS ts FROM rollup_days"))!.ts);
    await db.run("UPDATE rollup_days SET visits = visits + 1 WHERE ts = ?", [first]);
    const batch = rt.db.batch.bind(rt.db);
    vi.spyOn(rt.db, "batch").mockImplementation(async (statements) => {
      if (statements.some((s) => /INSERT INTO rollup_stats/.test(s.sql))) throw new Error("cut short");
      return batch(statements);
    });
    await expect(makeRoom(rt, NOW, all())).rejects.toThrow("cut short");
    expect(await count(db, "events")).toBe(events);
    expect(await getSite(db, SITE)).toMatchObject({ rolled_until: first });
    // Not past it either, until its totals are back.
    expect(await makeRoom(rt, NOW, all())).toMatchObject({ marked: 0 });
    vi.restoreAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await reports(db);
    await rollUpAll(rt, NOW);
    await until(rt);
    expect((await getSite(db, SITE))!.raw_from).toBeGreaterThan(first);
    expect(await reports(db)).toEqual(before);
    await db.close?.();
  });

  it("does nothing without RAW_MAX_GB or while the database is small enough", async () => {
    const { db, rt } = await full(3);
    rt.config.rawMaxGb = 1;
    expect(await makeRoom(rt, NOW, all())).toEqual({ marked: 0, cleared: 0 });
    rt.config.rawMaxGb = undefined;
    expect(await makeRoom(rt, NOW, all())).toEqual({ marked: 0, cleared: 0 });
    expect(await runScheduled(rt, NOW)).not.toContain("make-room");
    expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    await db.close?.();
  });

  it("stops when deleting doesn't make the database smaller", async () => {
    const { db, rt } = await full(3);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.run("INSERT INTO instance (key, value) VALUES ('make-room', ?)", [JSON.stringify({ expected: 30_000_000, dropped: 0, at: NOW - DAY / 2 })]);
    expect(await makeRoom(rt, NOW, all())).toEqual({ marked: 0, cleared: 0 });
    // Once a day it tries again, and says so.
    expect((await makeRoom(rt, NOW + DAY, all())).marked).toBeGreaterThan(0);
    expect(errors.mock.calls.flat().join("\n")).toMatch(/doesn't make the database smaller/);
    await db.close?.();
  });

  it("RETENTION_DAYS deletes to the minute, and its days keep their totals", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const totals = async () => ((await reports(db)).overview as Record<string, unknown>);
    const before = await totals();
    rt.config.rawMaxGb = 1;
    rt.config.retentionDays = 40;
    const now = NOW + DAY / 2;
    const cutoff = now - 40 * DAY;
    await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff));
    expect(await count(db, "events", "ts < ?", [cutoff])).toBe(0);
    const rest = await count(db, "events", "ts >= ? AND ts < ?", [cutoff, cutoff + DAY / 2]);
    expect(rest).toBeGreaterThan(0);
    await makeRoom(rt, now, all());
    expect(await count(db, "events", "ts >= ? AND ts < ?", [cutoff, cutoff + DAY / 2])).toBe(rest);
    const after = await totals();
    for (const key of ["pageviews", "sessions", "visits", "revenue"]) expect(after[key]).toEqual(before[key]);
    await db.close?.();
  });

  it("RETENTION_DAYS waits for the totals of a day that has none yet", async () => {
    const db = await makeDb();
    await fillSite(db, { end: END, days: DAYS, perDay: 4 });
    const rt = await fullRuntime(db);
    const { rollUp } = await import("../src/server/services/rollups");
    await rollUp(rt, NOW, { days: 3, until: Infinity });
    const { rolled_until } = (await getSite(db, SITE))!;
    const cutoff = NOW - 30 * DAY;
    const events = await count(db, "events", "ts >= ?", [rolled_until]);
    await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff));
    expect(await count(db, "events", "ts < ?", [rolled_until])).toBe(0);
    expect(await count(db, "events", "ts >= ?", [rolled_until])).toBe(events);
    await db.close?.();
  });

  it("archives a day before its rows go, and only then deletes them", async () => {
    const { db, rt } = await full(5);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    const old = await db.all<{ id: string }>("SELECT id FROM events WHERE ts < ? ORDER BY id", [NOW - MIN_WINDOW - DAY]);
    const visits = await count(db, "sessions", "started_at < ?", [NOW - MIN_WINDOW - DAY]);
    // An archive that loses or changes what it's given: nothing goes.
    for (const get of [async () => null, async (key: string) => { const f = files.get(key)!; return f.slice(0, f.length - 9); }]) {
      rt.archive = { ...store, get };
      await expect(makeRoom(rt, NOW, all())).rejects.toThrow();
      expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    }
    rt.archive = store;
    await until(rt);
    const read = (table: string) =>
      [...files].filter(([key]) => key.includes(`/${table}-`)).flatMap(([, data]) => gunzipSync(data).toString().trim().split("\n").map((line) => JSON.parse(line) as { id: string }));
    const archived = new Set(read("events").map((r) => r.id));
    expect(old.filter(({ id }) => !archived.has(id))).toEqual([]);
    expect(read("sessions").length).toBeGreaterThanOrEqual(visits);
    const manifests = [...files].filter(([key]) => key.endsWith("manifest.json")).map(([, data]) => JSON.parse(new TextDecoder().decode(data)) as { events: number; sessions: number });
    expect(manifests.reduce((n, m) => n + m.events, 0)).toBe(archived.size);
    expect([...files.keys()][0]).toMatch(new RegExp(`^openrev/${SITE}/2026-\\d\\d-\\d\\d_\\d+/`));
    // No names or emails in it.
    expect(JSON.stringify(read("sessions"))).not.toMatch(/example\.net/);
    await db.close?.();
  });

  it("deletes the archive with the website, or its data", async () => {
    const { db, rt } = await full(2);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    await makeRoom(rt, NOW, all());
    files.set("openrev/other/2026-01-01_1/manifest.json", new Uint8Array());
    expect(files.size).toBeGreaterThan(1);
    await db.batch([...deleteSiteStatements(SITE, false), archiveDeleteStatement(SITE)]);
    await deleteOldArchives(db, { ...store, delete: async () => { throw new Error("offline"); } }).catch(() => {});
    await deleteOldArchives(db, store);
    expect([...files.keys()]).toEqual(["openrev/other/2026-01-01_1/manifest.json"]);
    expect(await count(db, "jobs", "name LIKE 'archive-delete:%'")).toBe(0);
    await db.close?.();
  });
});

it("reads only a few visitors' rows per batch, not the website's", async () => {
  const db = await testDb();
  await fillSite(db, { end: END, days: 10, perDay: 400 });
  await db.run("ANALYZE");
  const seen: string[] = [];
  const watch: Database = {
    ...db,
    run: async (sql, params) => (seen.push(sql), db.run(sql, params)),
    batch: async (statements) => (seen.push(...statements.map((s) => s.sql)), db.batch(statements)),
  };
  await clearDay(watch, SITE, END - 9 * DAY, END - 8 * DAY, NOW, all());
  for (const sql of seen.filter((s) => s.startsWith("DELETE"))) {
    const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, Array.from(sql.matchAll(/\?/g), () => 1))).map((r) => r.detail).join("\n");
    expect(plan).not.toMatch(/SCAN (?!CONSTANT)/);
    expect(plan).not.toMatch(/\b(l|p|c)\b[^\n]*\(site_id=\?\)(?! AND)/);
    expect(plan).not.toMatch(/events USING INDEX events_site_ts|sessions USING INDEX sessions_site_started/);
  }
  await db.close?.();
});

it("keeps the archive in a folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openrev-archive-"));
  const store = folderArchive(dir);
  expect(await store.list("openrev/a/")).toEqual([]);
  expect(await store.get("openrev/a/x")).toBeNull();
  await store.put("openrev/a/day/x.gz", new Uint8Array([1, 2]));
  await store.put("openrev/ab/day/y.gz", new Uint8Array([3]));
  expect([...(await store.get("openrev/a/day/x.gz"))!]).toEqual([1, 2]);
  expect(await store.list("openrev/a/")).toEqual(["openrev/a/day/x.gz"]);
  await expect(store.put("../out", new Uint8Array())).rejects.toThrow(/Not a key/);
  await store.delete(["openrev/a/day/x.gz"]);
  expect(await readdir(join(dir, "openrev/a"))).toEqual([]);
  await rm(dir, { recursive: true });
});

it("lists every page of an R2 bucket", async () => {
  const bucket: R2BucketBinding = {
    put: async () => ({}),
    get: async () => null,
    list: async ({ cursor }) => (cursor ? { objects: [{ key: "b" }], truncated: false } : { objects: [{ key: "a" }], truncated: true, cursor: "next" }),
    delete: async () => {},
  };
  expect(await r2Archive(bucket).list("")).toEqual(["a", "b"]);
  expect(await r2Archive(bucket).get("a")).toBeNull();
});
