import { afterEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { deleteOldRows, passDays, startOf } from "../src/server/services/retention";
import { rollUp } from "../src/server/services/rollups";
import { getSite } from "../src/server/services/sites";
import { pageviewUsage } from "../src/server/services/usage";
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
const count = async (db: Database, table: string, where = "1 = 1", params: number[] = []) => Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params))?.n);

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

    /** Fails to add up the days that start at one of `bad`, or every day. */
    const failingOn = (db: Database, bad: number[] | "all"): Database => ({
      ...db,
      first: async <T>(sql: string, params?: never[]) =>
        sql.includes("COUNT(*) AS visits") && (bad === "all" || bad.some((day) => [day, day + DAY].every((t) => (params as unknown[]).includes(t)))) ? Promise.reject(new Error("timed out")) : db.first<T>(sql, params),
    });
    /** Runs both jobs like the scheduler, every `step`, and returns the time after the last run. */
    const jobs = async (rt: Runtime, from: number, runs: number, step: number, retention = 10, perRun = 5) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      for (let i = 0; i < runs; i++) {
        const now = from + i * step;
        await rollUp(rt, now, { days: perRun, until: Infinity }).catch(() => {});
        const cutoff = now - retention * DAY;
        await deleteOldRows(rt.db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff, now));
      }
      return from + runs * step;
    };
    const MINUTES = 60_000;
    const visits = async (db: Database) => Number((await db.first<{ n: number }>("SELECT SUM(visits) AS n FROM rollup_days"))?.n);

    it("waits for days that had no turn yet, however old they are", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 40, perDay: 8 });
      const all = await count(db, "sessions");
      const rt = await fullRuntime(db);
      const now = end + 2.5 * DAY;
      // RAW_MAX_GB and RETENTION_DAYS are set at the same time. The first run gets through five days.
      await jobs(rt, now, 1, 10 * MINUTES);
      expect(await count(db, "sessions")).toBe(all);
      expect((await pageviewUsage(db, { now })).waitingDays).toBe(28);
      // All have totals after a few runs, and nothing went before.
      const later = await jobs(rt, now + 10 * MINUTES, 10, 10 * MINUTES);
      expect(await days(db)).toHaveLength(40);
      expect(await visits(db)).toBe(all);
      expect((await pageviewUsage(db, { now: later })).waitingDays).toBeUndefined();
      // Then the rows go, and the totals stay. Also when it's lowered further.
      const last = await jobs(rt, now + 3 * DAY, 2, 10 * MINUTES, 10);
      expect(await oldest(db)).toBeGreaterThanOrEqual(last - 10 * DAY - 20 * MINUTES);
      await jobs(rt, last, 2, 10 * MINUTES, 7);
      expect(await visits(db)).toBe(all);
      await db.close?.();
    });

    it("can be lowered while the job catches up", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 40, perDay: 8 });
      const all = await count(db, "sessions");
      const rt = await fullRuntime(db);
      let now = await jobs(rt, end + 2.5 * DAY, 3, 10 * MINUTES, 50);
      expect(await days(db)).toHaveLength(15);
      now = await jobs(rt, now, 10, 10 * MINUTES, 10);
      expect(await days(db)).toHaveLength(40);
      expect(await visits(db)).toBe(all);
      // However slow it is: a day per run, a run per day.
      await db.close?.();
      const slow = await makeDb();
      await fillSite(slow, { end, days: 40, perDay: 8 });
      await jobs(await fullRuntime(slow), end + 2.5 * DAY, 45, DAY, 10, 1);
      expect(await days(slow)).toHaveLength(40);
      expect(await visits(slow)).toBe(all);
      await slow.close?.();
    }, 60_000);

    it.each([["the first day", 40], ["one in the middle", 25]])("gives up on a day that keeps failing after three days, and only on that one: %s", async (_which, ago) => {
      const db = await makeDb();
      await fillSite(db, { end, days: 40, perDay: 8 });
      const bad = end - ago * DAY;
      const rt = await fullRuntime(failingOn(db, [bad]));
      const start = end + 2.5 * DAY;
      const waited = await jobs(rt, start, 11, 6 * 3_600_000);
      expect(waited).toBeLessThan(start + 3 * DAY);
      expect(await days(db)).toHaveLength(40 - ago);
      expect(await count(db, "sessions", "started_at >= ? AND started_at < ?", [bad, bad + DAY])).toBeGreaterThan(0);
      expect((await pageviewUsage(db, { now: waited })).problems).toMatchObject([{ day: new Date(bad).toISOString().slice(0, 10) }]);
      await jobs(rt, waited, 24, 6 * 3_600_000);
      expect(await days(db)).toEqual(Array.from({ length: 40 }, (_, i) => end - (40 - i) * DAY).filter((d) => d !== bad));
      expect(await count(db, "sessions", "started_at >= ? AND started_at < ?", [bad, bad + DAY])).toBe(0);
      expect(await db.all("SELECT key FROM instance WHERE key LIKE 'rollup-problem:%'")).toEqual([]);
      await db.close?.();
    }, 60_000);

    it("still deletes when every day keeps failing, whole days only, and one after the other was tried", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 20, perDay: 4 });
      const rt = await fullRuntime(failingOn(db, "all"));
      const now = await jobs(rt, end + 2.5 * DAY, 12, 6 * 3_600_000);
      expect(await oldest(db)).toBeLessThan(end - 19 * DAY);
      await jobs(rt, now, 30, 10 * MINUTES);
      const cutoff = now - 10 * DAY;
      const { rolled_until } = await site(db);
      expect(rolled_until).toBeGreaterThan(cutoff - DAY);
      expect(rolled_until).toBeLessThanOrEqual(cutoff + DAY);
      expect(await oldest(db)).toBeGreaterThanOrEqual(rolled_until!);
      expect(await days(db)).toEqual([]);
      await db.close?.();
    }, 60_000);

    it("notices a day whose run is cut short each time, and a job that can't even start", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 12, perDay: 4 });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const now = end + 2.5 * DAY;
      const draft = `~${SITE}~cut`;
      await db.run("INSERT INTO instance (key, value) VALUES (?, ?)", [`rollup-draft:${draft}`, JSON.stringify({ at: Date.now() - 2 * 3_600_000, day: end - 12 * DAY })]);
      const rt = await fullRuntime(db);
      await rollUp(rt, now, { days: 0, until: Infinity });
      const problem = JSON.parse(String((await db.first<{ value: string }>("SELECT value FROM instance WHERE key LIKE 'rollup-problem:%'"))?.value));
      expect(problem).toMatchObject({ day: end - 12 * DAY, tries: 1, differs: ["it was cut short"] });
      await db.run("DELETE FROM instance WHERE key LIKE 'rollup-%'");

      // Nothing is ever tried here, and nothing says why. After three days it counts as failing.
      await db.run("UPDATE sites SET rolled_until = ?", [end - 12 * DAY]);
      const stuck = async (at: number) => {
        const cutoff = at - 10 * DAY;
        await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff, at));
      };
      const all = await count(db, "sessions");
      for (let h = 0; h < 72; h += 12) await stuck(now + h * 3_600_000);
      expect(await count(db, "sessions")).toBe(all);
      await stuck(now + 3 * DAY);
      expect((await site(db)).rolled_until).toBe(end - 11 * DAY);
      expect(await oldest(db)).toBeGreaterThanOrEqual(end - 11 * DAY);
      await db.close?.();
    });

    it("doesn't keep the totals of a day it gave up on meanwhile", async () => {
      const db = await makeDb();
      await fillSite(db, { end, days: 6, perDay: 6 });
      vi.spyOn(console, "error").mockImplementation(() => {});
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
      await db.run("INSERT INTO instance (key, value) VALUES (?, ?)", [`rollup-problem:${SITE}`, JSON.stringify({ day: end - 6 * DAY, since: now - 4 * DAY, tries: 9, differs: [] })]);
      expect(await rollUp(await fullRuntime(racing), now, { days: 1, until: Infinity })).toBe(0);
      expect(gaveUp).toBe(true);
      expect(await days(db)).toEqual([]);
      await rollUp(await fullRuntime(db), now, { days: 100, until: Infinity });
      expect(await days(db)).toEqual([5, 4, 3, 2, 1].map((d) => end - d * DAY));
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
