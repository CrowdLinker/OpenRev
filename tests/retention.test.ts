import { afterEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { deleteOldRows, passDays, startOf } from "../src/server/services/retention";
import { rollUp } from "../src/server/services/rollups";
import { getSite } from "../src/server/services/sites";
import { runScheduled } from "../src/server/services/scheduler";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { fillSite, fullRuntime, SITE } from "./rollup-data";

vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 1, 12);

const session = (db: Database, site: string, id: string, visitor: string, ts: number, last = ts) =>
  db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, ?, ?, ?, 'Direct')", [id, site, visitor, ts, last]);
const event = (db: Database, site: string, id: string, ts: number) =>
  db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, 's', 'v', ?, 'pageview', '/')", [id, site, ts]);
const count = async (db: Database, table: string) => Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n);

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("retention (%s)", (_name, makeDb) => {
  afterEach(() => vi.restoreAllMocks());

  /** 25 old and 5 recent rows on each of two websites; the second one has no row in `sites`, as after deleting it. */
  async function fill(db: Database) {
    for (const site of ["site-a", "site-b"]) {
      for (let i = 0; i < 30; i++) {
        const ts = NOW - (i < 25 ? 40 * DAY - i * 1000 : DAY);
        await session(db, site, `${site}-${i}`, `${site}-v${i % 3}`, ts);
        await event(db, site, `${site}-e${i}`, ts);
      }
      for (let v = 0; v < 3; v++) await db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, 0, 0, 10)", [site, `${site}-v${v}`]);
    }
  }

  it("deletes old rows of every website in batches, and only those", async () => {
    const db = await makeDb();
    await fill(db);
    const cutoff = NOW - 30 * DAY;
    const deletes = vi.spyOn(db, "run");
    expect(await deleteOldRows(db, cutoff, { batches: 100, until: Infinity, rows: 10 })).toBe(true);
    expect(deletes.mock.calls.filter(([sql]) => sql.startsWith("DELETE FROM events"))).toHaveLength(6);
    for (const [table, time] of [["events", "ts"], ["sessions", "started_at"]]) {
      expect(await count(db, table)).toBe(10);
      expect(await db.first(`SELECT 1 FROM ${table} WHERE ${time} < ?`, [cutoff])).toBeNull();
    }
    await db.close?.();
  });

  it("stops at its budget and goes on in the next run", async () => {
    const db = await makeDb();
    await fill(db);
    const cutoff = NOW - 30 * DAY;
    expect(await deleteOldRows(db, cutoff, { batches: 2, until: Infinity, rows: 10 })).toBe(false);
    // One batch of each.
    expect([await count(db, "events"), await count(db, "sessions")]).toEqual([50, 50]);
    expect(await deleteOldRows(db, cutoff, { batches: 100, until: 0, rows: 10 })).toBe(false);
    expect([await count(db, "events"), await count(db, "sessions")]).toEqual([50, 50]);
    let runs = 0;
    while (!(await deleteOldRows(db, cutoff, { batches: 2, until: Infinity, rows: 10 }))) runs++;
    expect(runs).toBeGreaterThan(2);
    expect([await count(db, "events"), await count(db, "sessions")]).toEqual([10, 10]);
    await db.close?.();
  });

  describe("with daily totals", () => {
    const end = Date.UTC(2026, 10, 1);
    const oldest = async (db: Database) => Number((await db.first<{ t: number }>("SELECT MIN(ts) AS t FROM events"))?.t);
    const retain = async (rt: Runtime, now: number, batches = 100) => {
      const cutoff = now - 30 * DAY;
      return deleteOldRows(rt.db, cutoff, { batches, until: Infinity, rows: 10 }, await passDays(rt, cutoff, now));
    };
    const days = async (db: Database) => (await db.all<{ ts: number }>("SELECT ts FROM rollup_days ORDER BY ts")).map((d) => Number(d.ts));
    const site = async (db: Database) => (await getSite(db, SITE))!;

    it("waits for a day's totals, and until they've been there for two days", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 6, perDay: 6 });
      const rt = await fullRuntime(db);
      // Two of the six days are older than 30 days, and all have totals, but those are new.
      const now = end + 26 * DAY;
      await rollUp(rt, now, { days: 100, until: Infinity });
      const before = await oldest(db);
      await retain(rt, now);
      expect(await oldest(db)).toBe(before);
      expect((await site(db)).raw_from).toBeUndefined();
      await retain(rt, now + 2 * DAY);
      expect(await oldest(db)).toBeGreaterThanOrEqual(end - 2 * DAY);
      // Reports read the totals of the days whose rows are gone.
      expect((await site(db)).raw_from).toBe(end - 2 * DAY);
      await db.close?.();
    });

    it("waits three days at most, also when no day could ever be added up", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 6, perDay: 12 });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const failing: Database = { ...db, first: async <T>(sql: string, params?: never[]) => (sql.includes("COUNT(*) AS visits") ? Promise.reject(new Error("timed out")) : db.first<T>(sql, params)) };
      // Until noon of the fourth day, rows are older than 30 days.
      const now = end + 27.5 * DAY;
      await expect(rollUp(await fullRuntime(failing), now)).rejects.toThrow("timed out");
      const rt = await fullRuntime(db);
      // The first day has waited long enough. The run stops in the middle of it.
      expect(await retain(rt, now, 2)).toBe(false);
      expect(await oldest(db)).toBeLessThan(end - 5 * DAY);
      // It isn't added up from what's left. The next one is, and all of it is still there.
      const left = Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE ts >= ?", [end - 5 * DAY]))?.n);
      await rollUp(rt, now, { days: 100, until: Infinity });
      expect(await days(db)).toEqual([5, 4, 3, 2, 1].map((d) => end - d * DAY));
      expect(await site(db)).toMatchObject({ raw_from: end - 5 * DAY });
      while (!(await retain(rt, now)));
      expect(await oldest(db)).toBeGreaterThanOrEqual(end - 5 * DAY);
      expect(await count(db, "events")).toBe(left);
      await db.close?.();
    });

    it("doesn't keep the totals of a day it gave up on meanwhile", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 6, perDay: 6 });
      const now = end + 28 * DAY;
      let gaveUp = false;
      const racing: Database = {
        ...db,
        batch: async (list) => {
          if (!gaveUp && list[0]?.sql.startsWith("UPDATE sites SET rollup_version = ?, rolled_until")) {
            gaveUp = true;
            await retain(await fullRuntime(db), now, 2);
          }
          return db.batch(list);
        },
      };
      await db.run("INSERT INTO instance (key, value) VALUES (?, ?)", [`rollup-problem:${SITE}`, JSON.stringify({ day: end - 6 * DAY, since: now, tries: 1, differs: [] })]);
      expect(await rollUp(await fullRuntime(racing), now, { days: 1, until: Infinity })).toBe(0);
      expect(await days(db)).toEqual([]);
      await rollUp(await fullRuntime(db), now, { days: 100, until: Infinity });
      // The limit is midnight four days before the end, so the day that starts there is the first with totals.
      expect((await days(db))[0]).toBe(end - 4 * DAY);
      await db.close?.();
    });
  });

  it("deletes more rows with one timestamp than fit a batch", async () => {
    const db = await makeDb();
    for (let i = 0; i < 25; i++) await event(db, "site-a", `e${i}`, NOW - 40 * DAY);
    expect(await deleteOldRows(db, NOW - 30 * DAY, { batches: 100, until: Infinity, rows: 10 })).toBe(true);
    expect(await count(db, "events")).toBe(0);
    await db.close?.();
  });

  it("keeps the last activity of a visitor whose sessions go in different batches", async () => {
    const db = await makeDb();
    await db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES ('site-a', 'v', ?, ?, 25)", [NOW - 40 * DAY, NOW - 40 * DAY]);
    // The first session is the one with the latest activity.
    for (let i = 0; i < 25; i++) await session(db, "site-a", `s${i}`, "v", NOW - 40 * DAY + i, i ? NOW - 40 * DAY + i : NOW - 35 * DAY);
    expect(await deleteOldRows(db, NOW - 30 * DAY, { batches: 100, until: Infinity, rows: 10 })).toBe(true);
    expect(await count(db, "sessions")).toBe(0);
    expect(Number((await db.first<{ last_seen: number }>("SELECT last_seen FROM visitors"))?.last_seen)).toBe(NOW - 35 * DAY);
    await db.close?.();
  });

  it("gets to every website, however many have something to delete before each run", async () => {
    const db = await makeDb();
    const cutoff = NOW - 30 * DAY;
    // More websites than one run has batches for, one of them with a backlog that never ends.
    const arrive = async (run: number) => {
      const statements = [];
      for (let s = 0; s < 80; s++) {
        for (let i = 0; i < (s === 7 ? 40 : 1); i++) {
          statements.push(
            { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, 's', 'v', ?, 'pageview', '/')", params: [`${run}-${s}-${i}`, `site-${s}`, cutoff - 1000 + run] },
            { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, 'v', ?, ?, 'Direct')", params: [`${run}-${s}-${i}`, `site-${s}`, cutoff - 1000 + run, cutoff - 1000 + run] },
          );
        }
      }
      await db.batch(statements);
    };
    const busy = "site_id = 'site-7'";
    for (let run = 1; run <= 8; run++) {
      await arrive(run);
      await deleteOldRows(db, cutoff, { batches: 75, until: Infinity, rows: 10 });
      // Nothing of another website waits for more than three runs.
      const old = [cutoff - 1000 + run - 3];
      expect(await db.first(`SELECT id FROM sessions WHERE started_at <= ? AND NOT ${busy}`, old)).toBeNull();
      expect(await db.first(`SELECT id FROM events WHERE ts <= ? AND NOT ${busy}`, old)).toBeNull();
    }
    for (let run = 9; run <= 14; run++) await deleteOldRows(db, cutoff, { batches: 75, until: Infinity, rows: 10 });
    expect([await count(db, "events"), await count(db, "sessions")]).toEqual([0, 0]);
    await db.close?.();
  });

  it("gets to both tables of every website when a run only has time for one slow batch", async () => {
    const db = await makeDb();
    const statements = [];
    for (let s = 0; s < 12; s++) {
      for (let i = 0; i < 40; i++) {
        const at = NOW - 40 * DAY + i;
        statements.push(
          { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, 's', 'v', ?, 'pageview', '/')", params: [`${s}-${i}`, `site-${s}`, at] },
          { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, 'v', ?, ?, 'Direct')", params: [`${s}-${i}`, `site-${s}`, at, at] },
        );
      }
    }
    await db.batch(statements);
    // Every ten minutes, as on Cloudflare, with 20 seconds a run and deletes that take longer.
    let clock = NOW;
    const time = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const slow = { ...db, run: async (sql: string, params?: never[]) => (sql.startsWith("DELETE") && (clock += 25_000), db.run(sql, params)), batch: async (list: never[]) => ((clock += 25_000), db.batch(list)) } as typeof db;
    for (let run = 1; run <= 36; run++) {
      clock = NOW + run * 600_000;
      expect(await deleteOldRows(slow, NOW - 30 * DAY, { batches: 75, until: clock + 20_000, rows: 1 })).toBe(false);
      // Both within two runs.
      if (run === 2) expect([await count(db, "events"), await count(db, "sessions")]).toEqual([479, 479]);
    }
    time.mockRestore();
    for (const table of ["events", "sessions"]) {
      const left = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} GROUP BY site_id`);
      expect(left.filter((s) => Number(s.n) < 40), table).toHaveLength(12);
    }
    await db.close?.();
  });

  it("gives the second table half of the time", async () => {
    const db = await makeDb();
    await fill(db);
    let clock = NOW;
    const time = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const slow = { ...db, run: async (sql: string, params?: never[]) => (sql.startsWith("DELETE") && (clock += 4_000), db.run(sql, params)), batch: async (list: never[]) => ((clock += 4_000), db.batch(list)) } as typeof db;
    const before = [await count(db, "events"), await count(db, "sessions")];
    await deleteOldRows(slow, NOW - 30 * DAY, { batches: 75, until: clock + 20_000, rows: 1 });
    time.mockRestore();
    expect(await count(db, "events")).toBeLessThan(before[0]);
    expect(await count(db, "sessions")).toBeLessThan(before[1]);
    await db.close?.();
  });

  it("runs from the scheduler only when RETENTION_DAYS is set", async () => {
    const db = await makeDb();
    await fill(db);
    const rt = await testRuntime(db);
    expect(await runScheduled(rt, NOW)).not.toContain("retention");
    expect(await count(db, "events")).toBe(60);
    rt.config.retentionDays = 30;
    expect(await runScheduled(rt, NOW)).toContain("retention");
    expect([await count(db, "events"), await count(db, "sessions")]).toEqual([10, 10]);
    await db.close?.();
  });
});

it("finds the end of a batch from the index alone", async () => {
  const db = await testDb();
  const plan = await db.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN SELECT ts AS t FROM events WHERE site_id = ? AND ts < ? ORDER BY ts LIMIT 1 OFFSET 999`,
    ["a", 1],
  );
  expect(plan.map((r) => r.detail).join("\n")).toMatch(/USING COVERING INDEX events_site_ts/);
});

it("starts each run where the last one ended, and at every website in time", () => {
  for (const count of [1, 2, 37, 38, 74, 80, 370]) {
    for (const every of [1, 10]) {
      const starts = new Set(Array.from({ length: count }, (_, i) => startOf(i * every, count, 37)));
      // Every ten minutes (Cloudflare) is still close enough to every website for a run to reach it.
      expect(starts.size).toBeGreaterThanOrEqual(Math.ceil(count / every));
    }
  }
});
