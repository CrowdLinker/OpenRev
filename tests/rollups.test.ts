import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ROW_BYTES } from "../src/server/db/postgres";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { SESSION_DIMENSIONS } from "../src/server/lib/dimensions";
import { handSiteId, setByHand } from "../src/server/services/by-hand";
import { recordServerGoal } from "../src/server/services/ingest";
import { deleteOldRows, passDays } from "../src/server/services/retention";
import { checkDay, eraseStatements, GAPS, MAX_VALUES, nextMidnight, OTHER, PROP_SEPARATOR, rawMaxGbFromEnv, rawTotals, rollUp, rollUpDay } from "../src/server/services/rollups";
import { pageviewUsage } from "../src/server/services/usage";
import { runScheduled } from "../src/server/services/scheduler";
import { offsetAt } from "../src/server/lib/time";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { DAY, fillSite, fullRuntime, rollUpAll, SITE } from "./rollup-data";

vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

// Europe's clocks go back on 25 October 2026, inside every range below.
const END = Date.UTC(2026, 10, 1);
const NOW = END + 5 * DAY;
type Row = Record<string, string | number | null>;
const num = (v: unknown) => Number(v ?? 0);
/** Every total there is, also of a day that was never finished. */
const dump = async (d: Database) => [
  (await d.all<Row>("SELECT * FROM rollup_days ORDER BY site_id, ts")).map(({ created_at: _, ...r }) => r),
  await d.all<Row>("SELECT * FROM rollup_hours ORDER BY site_id, ts"),
  (await d.all<Row>("SELECT * FROM rollup_stats")).map((r) => JSON.stringify(r)).sort(),
];
/** The same totals, added up from the start. */
async function rebuilt(db: Database) {
  for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) await db.run(`DELETE FROM ${table}`);
  await db.run("UPDATE sites SET rolled_until = NULL");
  await rollUpAll(await fullRuntime(db), NOW);
  return dump(db);
}
/** Runs `then` once, right before the day's totals are put in place. */
function beforeKeeping(db: Database, then: () => Promise<unknown>): Database {
  let done = false;
  return {
    ...db,
    batch: async (list) => {
      if (!done && list[0]?.sql.startsWith("UPDATE sites SET rollup_version = ?, rolled_until")) {
        done = true;
        await then();
      }
      return db.batch(list);
    },
  };
}

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("daily totals (%s)", (_name, makeDb) => {
  let db: Database;
  afterEach(async () => {
    vi.restoreAllMocks();
    await db?.close?.();
  });

  it.each(["UTC", "Europe/Ljubljana", "Asia/Kolkata", "America/St_Johns"])("adds up every day, value by value, in %s", async (timezone) => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 8, timezone });
    expect(await rollUpAll(await fullRuntime(db), NOW)).toBeGreaterThanOrEqual(8);
    const sessions = await db.all<Row>("SELECT * FROM sessions");
    const events = await db.all<Row>("SELECT * FROM events");
    const days = await db.all<Row>("SELECT * FROM rollup_days ORDER BY ts");
    const stats = await db.all<Row>("SELECT * FROM rollup_stats");
    expect(days.reduce((n, d) => n + num(d.visits), 0)).toBe(sessions.length);
    expect(num((await getSite(db, site.id))?.rolled_until)).toBe(num(days[days.length - 1].ts_end));

    for (const [i, day] of days.entries()) {
      const [from, to] = [num(day.ts), num(day.ts_end)];
      if (i) expect(from).toBe(num(days[i - 1].ts_end));
      expect(nextMidnight(timezone, from)).toBe(to);
      const inDay = (t: unknown) => num(t) >= from && num(t) < to;
      const visits = sessions.filter((s) => inDay(s.started_at));
      expect(num(day.visitors)).toBe(new Set(visits.map((s) => s.visitor_id)).size);
      expect(num(day.bounces)).toBe(visits.filter((s) => num(s.pageviews) <= 1 && num(s.goals) === 0).length);
      expect(num(day.views)).toBe(events.filter((e) => e.type === "pageview" && inDay(e.ts)).length);

      for (const [dim, column] of Object.entries(SESSION_DIMENSIONS)) {
        const country = dim === "region" || dim === "city";
        const expected = new Map<string, { visitors: Set<unknown>; visits: number; pageviews: number; duration: number }>();
        for (const s of visits) {
          const key = `${s[column] ?? ""}|${country ? s.country : ""}`;
          const e = expected.get(key) ?? { visitors: new Set(), visits: 0, pageviews: 0, duration: 0 };
          expected.set(key, e);
          e.visitors.add(s.visitor_id);
          e.visits++;
          e.pageviews += num(s.pageviews);
          e.duration += num(s.duration);
        }
        const stored = stats.filter((r) => r.dim === dim && num(r.ts) === from);
        expect(stored).toHaveLength(expected.size);
        for (const r of stored) {
          const e = expected.get(`${r.value}|${country ? r.meta : ""}`);
          expect([num(r.visitors), num(r.visits), num(r.pageviews), num(r.duration)]).toEqual([e?.visitors.size, e?.visits, e?.pageviews, e?.duration]);
        }
      }
      const goalHours = new Map<string, { visitors: Set<unknown>; events: number }>();
      for (const e of events.filter((x) => x.type === "goal" && inDay(x.ts))) {
        const local = num(e.ts) + offsetAt(timezone, num(e.ts));
        const key = `${e.name}|${Math.max(num(e.ts) - (num(e.ts) % 3_600_000), num(e.ts) - (local % 3_600_000))}`;
        const g = goalHours.get(key) ?? { visitors: new Set(), events: 0 };
        goalHours.set(key, g);
        g.visitors.add(e.visitor_id);
        g.events++;
      }
      expect(new Map(stats.filter((r) => r.dim === "goal_hour" && num(r.ts) === from).map((r) => [`${r.value}|${r.meta}`, [num(r.visitors), num(r.events)]]))).toEqual(
        new Map([...goalHours].map(([k, g]) => [k, [g.visitors.size, g.events]])),
      );
      const props = new Map<string, number>();
      for (const e of events.filter((x) => x.type === "goal" && x.props && inDay(x.ts))) {
        for (const [k, v] of Object.entries(JSON.parse(String(e.props)))) props.set(`${e.name}${PROP_SEPARATOR}${k}=${v}`, (props.get(`${e.name}${PROP_SEPARATOR}${k}=${v}`) ?? 0) + 1);
      }
      expect(new Map(stats.filter((r) => r.dim === "prop" && num(r.ts) === from).map((r) => [`${r.meta}=${r.value}`, num(r.events)]))).toEqual(props);
    }
  });

  it("never counts a source that was set by hand as a visit, and keeps it when old visits are deleted", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 8 });
    const rt = await fullRuntime(db);
    await rollUpAll(rt, NOW);
    const before = await dump(db);
    await db.run(
      "INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, created_at) VALUES ('hand', ?, 'stripe', 'hand', 'new', 900, 'USD', 900, 'USD', ?, ?)",
      [site.id, END - 5 * DAY, END],
    );
    await setByHand(rt, site, "hand", { source: "Podcast" });
    const kept = () => db!.all("SELECT id FROM sessions WHERE site_id = ?", [handSiteId(site.id)]);
    expect(await kept()).toHaveLength(1);
    expect(await rebuilt(db)).toEqual(before);
    const later = Date.now() + 3 * DAY;
    expect(await deleteOldRows(db, END, { batches: 1000, until: Infinity }, await passDays(rt, END, later))).toBe(true);
    expect(await db.all("SELECT id FROM sessions WHERE site_id = ?", [site.id])).toEqual([]);
    // Also without RAW_MAX_GB, when no website's rows wait for their totals.
    expect(await deleteOldRows(db, END, { batches: 1000, until: Infinity })).toBe(true);
    expect(await kept()).toHaveLength(1);
    expect(await dump(db)).toEqual(before);
  });

  it("knows how long ago each day's visitors came before", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 40, perDay: 8 });
    await rollUpAll(await fullRuntime(db), NOW);
    const sessions = await db.all<Row>("SELECT visitor_id, started_at, source FROM sessions");
    for (const [rows, match] of [
      [await db.all<Row>("SELECT * FROM rollup_days WHERE site_id = ?", [site.id]), () => true],
      [await db.all<Row>("SELECT * FROM rollup_stats WHERE site_id = ? AND dim = 'source' AND value = 'Google'", [site.id]), (s: Row) => s.source === "Google"],
    ] as [Row[], (s: Row) => boolean][]) {
      for (const row of rows) {
        const mine = sessions.filter(match);
        const day = Math.floor(num(row.ts) / DAY);
        const expected = GAPS.map(() => 0);
        for (const visitor of new Set(mine.filter((s) => Math.floor(num(s.started_at) / DAY) === day).map((s) => s.visitor_id))) {
          const before = mine.filter((s) => s.visitor_id === visitor && num(s.started_at) < num(row.ts)).map((s) => Math.floor(num(s.started_at) / DAY));
          if (before.length) expected[GAPS.findIndex(([, to]) => day - Math.max(...before) <= to)]++;
        }
        expect(GAPS.map((_, i) => num(row[`g${i + 1}`]))).toEqual(expected);
      }
    }
  });

  it("does nothing until the database is half full, or without RAW_MAX_GB", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 4 });
    const rt = await testRuntime(db);
    expect(await rollUp(rt, NOW)).toBe(0);
    expect(await runScheduled(rt, NOW)).not.toContain("rollups");
    db.size = async () => 4_900_000_000;
    rt.config.rawMaxGb = 10;
    expect(await rollUp(rt, NOW)).toBe(0);
    db.size = async () => 5_000_000_000;
    expect(await rollUp(rt, NOW, { days: 1, until: Infinity })).toBe(1);
    // Once begun, it goes on.
    db.size = async () => 1;
    expect(await rollUp(rt, NOW, { days: 100, until: Infinity })).toBeGreaterThanOrEqual(3);
  });

  it("begins sooner on D1, and says from how many days on reports read the totals", async () => {
    db = await makeDb();
    if (db.dialect === "postgres") return;
    await fillSite(db, { end: END, days: 6 });
    const d1 = { ...db, dialect: db.dialect, limitedQueries: true } as Database;
    const rt = await testRuntime(d1);
    rt.config.rawMaxGb = 8;
    d1.size = async () => 900_000_000;
    expect(await rollUp(rt, NOW)).toBe(0);
    d1.size = async () => 1_000_000_000;
    expect(await rollUp(rt, NOW, { days: 100, until: Infinity })).toBeGreaterThanOrEqual(5);
    // A quiet website: far more days than anyone asks for.
    expect((await getSite(db, SITE))?.raw_days).toBeGreaterThan(92);

    // The same website with 33,000 pageviews a day.
    await db.run("UPDATE rollup_days SET pageviews = 33000");
    await db.run("DELETE FROM rollup_days WHERE ts = (SELECT MAX(ts) FROM rollup_days)");
    await db.run("UPDATE sites SET rolled_until = (SELECT MAX(ts_end) FROM rollup_days)");
    expect(await rollUp(rt, NOW, { days: 100, until: Infinity })).toBe(1);
    const days = (await getSite(db, SITE))!.raw_days!;
    expect(days).toBeGreaterThanOrEqual(9);
    expect(days).toBeLessThan(14);

    // With visits on the first and the last day only, the days in between count as well.
    await db.run("DELETE FROM rollup_days WHERE ts = (SELECT MAX(ts) FROM rollup_days)");
    await db.run("UPDATE sites SET rolled_until = (SELECT MAX(ts_end) FROM rollup_days)");
    await db.run("DELETE FROM rollup_days WHERE ts > (SELECT MIN(ts) FROM rollup_days)");
    expect(await rollUp(rt, NOW, { days: 100, until: Infinity })).toBe(1);
    expect((await getSite(db, SITE))!.raw_days).toBeGreaterThan(30);
  });

  it("leaves days alone that ended less than two days ago, and skips empty ones", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 3 });
    const rt = await fullRuntime(db);
    await rollUpAll(rt, END + DAY);
    expect((await db.all<Row>("SELECT ts FROM rollup_days ORDER BY ts")).map((r) => num(r.ts))).toEqual([END - 3 * DAY, END - 2 * DAY]);
    await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES ('later', ?, 'v-later', ?, ?, 'Direct')", [SITE, END + 30 * DAY, END + 30 * DAY]);
    await rollUpAll(rt, END + 40 * DAY);
    expect((await db.all<Row>("SELECT ts FROM rollup_days ORDER BY ts")).map((r) => num(r.ts))).toEqual([END - 3 * DAY, END - 2 * DAY, END - DAY, END + 30 * DAY]);
    await rollUpAll(rt, END + 40 * DAY);
    expect(num((await db.first<Row>("SELECT COUNT(*) AS n FROM rollup_days"))?.n)).toBe(4);
  });

  it("can be cut short at every step, and still ends up with the same totals", async () => {
    const whole = await makeDb();
    await fillSite(whole, { end: END, days: 2 });
    await rollUpAll(await fullRuntime(whole), NOW);
    db = await makeDb();
    await fillSite(db, { end: END, days: 2 });
    let steps = 0;
    for (let failAt = 1; ; failAt++) {
      let calls = 0;
      const failing: Database = {
        ...db,
        batch: (list) => (++calls === failAt ? Promise.reject(new Error("cut short")) : db.batch(list)),
      };
      try {
        await rollUp(await fullRuntime(failing), NOW, { days: 1, until: Infinity });
        break;
      } catch (err) {
        expect(String(err)).toContain("cut short");
        expect(num((await db.first<Row>("SELECT COUNT(*) AS n FROM rollup_days"))?.n)).toBe(0);
        steps++;
      }
    }
    expect(steps).toBeGreaterThan(5);
    await rollUpAll(await fullRuntime(db), NOW);
    expect(await dump(db)).toEqual(await dump(whole));
    await whole.close?.();
  });

  it("keeps a day's totals only when they match the raw rows", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 1 });
    const [start, end] = [END - DAY, END];
    expect(await rollUpDay(db, site, start, end, NOW)).toEqual([]);
    const raw = await rawTotals(db, site.id, start, end);
    expect(await checkDay(db, site.id, start, end, raw)).toEqual([]);
    await db.run("UPDATE rollup_stats SET visits = visits + 1 WHERE dim = 'country' AND value = 'US'");
    await db.run("DELETE FROM rollup_hours WHERE ts = (SELECT MAX(ts) FROM rollup_hours WHERE visits > 0)");
    const wrong = await checkDay(db, site.id, start, end, raw);
    expect(wrong[0]).toBe(`country visits: ${raw.visits + 1} instead of ${raw.visits}`);
    expect(wrong.some((w) => w.startsWith("hours visits"))).toBe(true);

    // A visit that changes while its day is added up: nothing is kept, and the next run gets it right.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) await db.run(`DELETE FROM ${table}`);
    await db.run("UPDATE sites SET rolled_until = NULL");
    await db.run("DELETE FROM rollup_days");
    let changed = false;
    const racing: Database = {
      ...db,
      first: async <T>(sql: string, params?: never[]) => {
        if (!changed && sql.includes("new_visitors") && sql.includes("FROM sessions")) {
          changed = true;
          await db.run("UPDATE sessions SET duration = duration + 5 WHERE id = ?", [`${SITE}-session-3`]);
        }
        return db.first<T>(sql, params);
      },
    };
    expect(await rollUpAll(await fullRuntime(racing), NOW)).toBe(0);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("don't match"));
    for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) expect(num((await db.first<Row>(`SELECT COUNT(*) AS n FROM ${table}`))?.n)).toBe(0);
    expect((await getSite(db, site.id))?.rolled_until).toBeUndefined();
    expect(await rollUpAll(await fullRuntime(db), NOW)).toBe(1);
  });

  it("says which day can't be added up, and goes on with the other websites", async () => {
    db = await makeDb();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await fillSite(db, { end: END, days: 3, perDay: 5 });
    await fillSite(db, { end: END, days: 3, perDay: 5, site: "rollup-site-0002" });
    // One website's visits can't be read right, and later not at all.
    let throws = false;
    const failing: Database = {
      ...db,
      first: async <T>(sql: string, params?: never[]) => {
        const row = await db.first<T>(sql, params);
        if (!sql.includes("COUNT(*) AS visits") || (params as unknown[])?.[0] !== SITE) return row;
        if (throws) throw new Error("timed out");
        return { ...row, bounces: 1000 } as T;
      },
    };
    const rt = await fullRuntime(failing);
    expect(await rollUp(rt, NOW, { days: 4, until: Infinity })).toBe(3);
    expect((await pageviewUsage(db, { now: NOW })).problems).toBeUndefined();
    // Another try doesn't take the place of the website that works.
    await rollUp(rt, NOW + 1000, { days: 4, until: Infinity });
    throws = true;
    await expect(rollUp(rt, NOW + 2000, { days: 4, until: Infinity })).rejects.toThrow("timed out");
    expect((await pageviewUsage(db, { now: NOW })).problems).toEqual([
      { site: SITE, day: new Date(END - 3 * DAY).toISOString().slice(0, 10), since: new Date(NOW).toISOString(), differs: ["failed: timed out"] },
    ]);
    expect(error).toHaveBeenCalled();
    // Solved: the note goes too.
    expect(await rollUpAll(await fullRuntime(db), NOW)).toBe(3);
    expect((await pageviewUsage(db, { now: NOW })).problems).toBeUndefined();
  });

  it("gets to every website when there are more than one run can do", async () => {
    db = await makeDb();
    const rows = Array.from({ length: 30 }, (_, i) => i);
    await db.batch(rows.map((i) => ({ sql: "INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'x', 'UTC', 'USD', '{}', 0)", params: [`many-${i}`] })));
    await db.batch(rows.flatMap((i) => [1, 2, 3].map((d) => ({ sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, 'v', ?, ?, 'Direct')", params: [`${i}-${d}`, `many-${i}`, END - d * DAY, END - d * DAY] }))));
    const rt = await fullRuntime(db);
    for (let run = 0; run < 5; run++) expect(await rollUp(rt, NOW, { days: 6, until: Infinity })).toBe(6);
    // The first day of each, before the second of any.
    expect((await db.all<Row>("SELECT site_id FROM rollup_days GROUP BY site_id")).length).toBe(30);
  });

  it("adds up the values beyond the biggest ones as one", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 1, perDay: 5 });
    const rows = Array.from({ length: MAX_VALUES + 50 }, (_, i) => i);
    for (let i = 0; i < rows.length; i += 20)
      await db.run(
        `INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES ${rows.slice(i, i + 20).map(() => "(?, ?, 's', 'v', ?, 'pageview', ?)").join(", ")}`,
        rows.slice(i, i + 20).flatMap((k) => [`many-${k}`, site.id, END - DAY + k, `/order/${k}`]),
      );
    await rollUpAll(await fullRuntime(db), NOW);
    const pages = await db.all<Row>("SELECT value, pageviews FROM rollup_stats WHERE dim = 'page'");
    expect(pages).toHaveLength(MAX_VALUES + 1);
    expect(num(pages.find((p) => p.value === OTHER)?.pageviews)).toBeGreaterThanOrEqual(50);
    expect(pages.reduce((n, p) => n + num(p.pageviews), 0)).toBe(num((await db.first<Row>("SELECT COUNT(*) AS n FROM events WHERE type = 'pageview'"))?.n));
  });

  it("counts a server goal that arrives after its day was added up", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 3 });
    const rt = await fullRuntime(db);
    await rollUpAll(rt, NOW);
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    // The latest visit of someone who left after one page: with the goal it's no longer a bounce.
    const bounced = await db.first<Row>(
      `SELECT s.* FROM sessions s WHERE s.pageviews = 1 AND s.goals = 0 AND NOT EXISTS (SELECT 1 FROM sessions l WHERE l.visitor_id = s.visitor_id AND l.started_at > s.started_at) ORDER BY s.id LIMIT 1`,
    );
    const visitorId = String(bounced?.visitor_id);
    // Now, at another time in the past, and again that day.
    expect((await recordServerGoal(rt, site, { name: "renewed", visitorId })).ok).toBe(true);
    expect((await recordServerGoal(rt, site, { name: "renewed", visitorId, timestamp: END - 2.5 * DAY, props: { plan: "pro" } })).ok).toBe(true);
    expect((await recordServerGoal(rt, site, { name: "renewed", visitorId, timestamp: END - 2.4 * DAY, props: { plan: "pro" } })).ok).toBe(true);
    expect((await recordServerGoal(rt, site, { name: "renewed", visitorId, timestamp: END - 2.3 * DAY, props: { plan: "free" } })).ok).toBe(true);
    await rollUpAll(rt, NOW);
    expect(num((await db.first<Row>("SELECT SUM(redo) AS n FROM rollup_days"))?.n)).toBe(0);
    expect(
      (await db.all<Row>("SELECT dim, value, visitors, events FROM rollup_stats WHERE dim IN ('goal', 'prop') AND (value = 'renewed' OR meta LIKE 'renewed%') ORDER BY dim, value")).map((r) => [r.dim, r.value, num(r.visitors), num(r.events)]),
    ).toEqual([
      ["goal", "renewed", 1, 3],
      ["prop", "free", 1, 1],
      ["prop", "pro", 1, 2],
    ]);
    const after = await dump(db);
    expect(after).toEqual(await rebuilt(db));
  });

  it("adds up later days again when a goal of an earlier day changes how long ago the last one was", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 6 });
    const rt = await fullRuntime(db);
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const visitorId = String((await db.first<Row>("SELECT visitor_id FROM sessions ORDER BY id LIMIT 1"))?.visitor_id);
    await recordServerGoal(rt, site, { name: "renewed", visitorId, timestamp: END - 1.5 * DAY });
    await rollUpAll(rt, NOW);
    const gap = async () => (await db.all<Row>("SELECT g1, g2 FROM rollup_stats WHERE dim = 'goal' AND value = 'renewed' AND ts = ?", [END - 2 * DAY])).map((r) => [num(r.g1), num(r.g2)]);
    expect(await gap()).toEqual([[0, 0]]);
    await recordServerGoal(rt, site, { name: "renewed", visitorId, timestamp: END - 2.5 * DAY });
    await rollUpAll(rt, NOW);
    expect(await gap()).toEqual([[1, 0]]);
    const after = await dump(db);
    expect(after).toEqual(await rebuilt(db));
  });

  it("doesn't lose a goal that comes in while its day is being added up, the first time or again", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 1 });
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const visitorId = String((await db.first<Row>("SELECT visitor_id FROM sessions WHERE goals = 0 ORDER BY id LIMIT 1"))?.visitor_id);
    const rt = await fullRuntime(db);
    const goal = () => recordServerGoal(rt, site, { name: "renewed", visitorId, timestamp: END - DAY / 2 });
    const stored = async () => (await db.all<Row>("SELECT events FROM rollup_stats WHERE dim = 'goal' AND value = 'renewed'")).map((r) => num(r.events));

    expect(await rollUpAll(await fullRuntime(beforeKeeping(db, goal)), NOW)).toBe(0);
    expect(num((await db.first<Row>("SELECT COUNT(*) AS n FROM rollup_days"))?.n)).toBe(0);
    await rollUpAll(rt, NOW);
    expect(await stored()).toEqual([1]);

    // Two at once, and one more while the day is added up again: its old totals stay until the new ones are right.
    await Promise.all([goal(), goal()]);
    expect(await rollUpAll(await fullRuntime(beforeKeeping(db, goal)), NOW)).toBe(0);
    expect(await stored()).toEqual([1]);
    expect(num((await db.first<Row>("SELECT redo FROM rollup_days"))?.redo)).toBeGreaterThan(0);
    expect(await rollUpAll(rt, NOW)).toBe(1);
    expect(await stored()).toEqual([4]);
    // Nothing went wrong, so nothing is reported.
    expect(error).not.toHaveBeenCalled();
    const after = await dump(db);
    expect(after).toEqual(await rebuilt(db));
  });

  it("keeps two runs that overlap apart, whichever is slower", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 1 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const other = await fullRuntime(db);
    // A whole run between another one's check and its last step.
    expect(await rollUpAll(await fullRuntime(beforeKeeping(db, async () => expect(await rollUpAll(other, NOW)).toBe(1))), NOW)).toBe(0);
    const once = await dump(db);
    expect(once).toEqual(await rebuilt(db));

    // Both write their goal properties, and check their day, before either is done. The one that started first wins,
    // and then the other one.
    for (const firstWins of [true, false]) {
      for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) await db.run(`DELETE FROM ${table}`);
      await db.run("UPDATE sites SET rolled_until = NULL");
      const steps: Record<string, { reached: () => void; when: Promise<void> }> = {};
      for (const name of ["second checked", "first checked", "one done"]) {
        let reached = () => {};
        steps[name] = { when: new Promise<void>((resolve) => (reached = resolve)), reached: () => reached() };
      }
      let second: Promise<number> | undefined;
      let started = false;
      const secondDb = beforeKeeping(db, async () => {
        steps["second checked"].reached();
        await steps[firstWins ? "one done" : "first checked"].when;
      });
      const slow = beforeKeeping(db, async () => {
        steps["first checked"].reached();
        if (!firstWins) await steps["one done"].when;
      });
      const firstDb: Database = {
        ...slow,
        batch: async (list) => {
          if (!started && list[0]?.sql.includes("'prop'")) {
            started = true;
            second = fullRuntime(secondDb).then((rt) => rollUpAll(rt, NOW));
            if (!firstWins) void second.then(steps["one done"].reached);
            await steps["second checked"].when;
          }
          return slow.batch(list);
        },
      };
      const first = await rollUpAll(await fullRuntime(firstDb), NOW);
      if (firstWins) steps["one done"].reached();
      expect([first, await second]).toEqual(firstWins ? [1, 0] : [0, 1]);
      expect(await dump(db)).toEqual(once);
    }
    expect(await db.all("SELECT key FROM instance WHERE key LIKE 'rollup-%'")).toEqual([]);
    expect((await getSite(db, site.id))?.rolled_until).toBe(END);
  });

  it("clears what a run that was cut short left behind, but not what another run is busy with", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 1 });
    const left = async (id: string, age: number) => {
      const draft = `~${SITE}~${id}`;
      await db.run("INSERT INTO rollup_hours (site_id, ts, visits) VALUES (?, ?, 1)", [draft, END]);
      await db.run("INSERT INTO instance (key, value) VALUES (?, ?)", [`rollup-draft:${draft}`, JSON.stringify({ at: Date.now() - age, day: END })]);
    };
    await left("old", 2 * 3_600_000);
    await left("busy", 60_000);
    await rollUpAll(await fullRuntime(db), NOW);
    const drafts = async () => (await db.all<Row>("SELECT site_id FROM rollup_hours WHERE site_id <> ?", [SITE])).map((r) => r.site_id);
    expect(await drafts()).toEqual([`~${SITE}~busy`]);
    await db.batch(deleteSiteStatements(SITE, false));
    expect(await drafts()).toEqual([]);
    expect(await db.all("SELECT key FROM instance WHERE key LIKE 'rollup-draft:%'")).toEqual([]);
  });

  it("leaves no note about a website that is reset right before the note", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 1 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing: Database = {
      ...db,
      first: async <T>(sql: string, params?: never[]) => (sql.includes("COUNT(*) AS visits") ? Promise.reject(new Error("timed out")) : db.first<T>(sql, params)),
      batch: async (list) => {
        if (list.some((s) => String(s.params?.[0]).startsWith("rollup-problem:"))) await db.batch(deleteSiteStatements(SITE, false));
        return db.batch(list);
      },
    };
    await expect(rollUpAll(await fullRuntime(failing), NOW)).rejects.toThrow("timed out");
    expect(await db.all("SELECT key FROM instance WHERE key LIKE 'rollup-problem:%'")).toEqual([]);
  });

  it("leaves nothing behind when the website is reset while a day is added up", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 1 });
    const reset = () => db.batch(deleteSiteStatements(SITE, false));
    expect(await rollUpAll(await fullRuntime(beforeKeeping(db, reset)), NOW)).toBe(0);
    expect(await dump(db)).toEqual([[], [], []]);
    expect((await getSite(db, SITE))?.rolled_until).toBeUndefined();
    expect(await db.all("SELECT key FROM instance WHERE key LIKE 'rollup-problem:%'")).toEqual([]);
  });

  it("never adds a day up again from what's left of its visits", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 1 });
    const rt = await fullRuntime(db);
    await rollUpAll(rt, NOW);
    const before = await dump(db);
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    await db.run("DELETE FROM events WHERE type = 'pageview' AND id LIKE '%-p0'");
    const visitorId = String((await db.first<Row>("SELECT visitor_id FROM sessions ORDER BY id LIMIT 1"))?.visitor_id);
    await recordServerGoal(rt, site, { name: "renewed", visitorId, timestamp: END - DAY / 2 });
    expect(await rollUpAll(rt, NOW)).toBe(0);
    expect(await dump(db)).toEqual(before);
  });

  it("adds days up again without a person who is erased, but never one that has lost other rows", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 8, perDay: 8 });
    const rt = await fullRuntime(db);
    await rollUpAll(rt, NOW);
    const days = await db.all<{ ts: number; ts_end: number }>("SELECT ts, ts_end FROM rollup_days ORDER BY ts");
    // Rows of the third day that aren't theirs are gone already, and of the fourth only visits.
    const [events, visits] = [days[2], days[3]].map((d) => [Number(d.ts), Number(d.ts_end)]);
    const seen = (await db.all<{ visitor_id: string }>("SELECT DISTINCT visitor_id FROM sessions ORDER BY visitor_id")).map((r) => r.visitor_id);
    const [other, ...people] = seen;
    await db.run("UPDATE events SET visitor_id = ? WHERE id = (SELECT MIN(id) FROM events WHERE ts >= ? AND ts < ?)", [other, ...events]);
    await db.run("DELETE FROM events WHERE visitor_id = ? AND ts >= ? AND ts < ?", [other, ...events]);
    await db.run("UPDATE sessions SET visitor_id = ? WHERE id = (SELECT MIN(id) FROM sessions WHERE started_at >= ? AND started_at < ?)", [other, ...visits]);
    await db.run("DELETE FROM sessions WHERE visitor_id = ? AND started_at >= ? AND started_at < ?", [other, ...visits]);
    const of = (d: Database, ts: number) => Promise.all(["rollup_days", "rollup_stats"].map((t) => d.all(`SELECT * FROM ${t} WHERE ts = ? ORDER BY ${t === "rollup_days" ? "ts" : "dim, value, meta"}`, [ts])));
    const before = [await of(db, events[0]), await of(db, visits[0])];
    // All but one visitor, more than fit in one statement, and the last one before the others were dealt with.
    const erase = (ids: string[]) => db.batch([...eraseStatements(SITE, ids), ...ids.flatMap((id) => ["events", "sessions"].map((t) => ({ sql: `DELETE FROM ${t} WHERE site_id = ? AND visitor_id = ?`, params: [SITE, id] })))]);
    await erase(people.slice(1));
    await erase(people.slice(0, 1));
    for (let i = 0; i < 10; i++) await rollUpAll(rt, NOW);
    expect(await db.all("SELECT ts FROM rollup_days WHERE redo > 0 OR erased > 0")).toEqual([]);
    expect([await of(db, events[0]), await of(db, visits[0])]).toEqual(before);
    // The other days have only the one who is left.
    const whole = `ts NOT IN (${events[0]}, ${visits[0]})`;
    const left = await db.first<Row>(`SELECT COUNT(*) AS n FROM sessions WHERE NOT (started_at >= ? AND started_at < ?) AND NOT (started_at >= ? AND started_at < ?)`, [...events, ...visits]);
    const kept = await db.first<Row>(`SELECT SUM(visits) AS n, COUNT(*) AS days FROM rollup_days WHERE ${whole}`);
    expect(num(kept?.n)).toBe(num(left?.n));
    expect(num(kept?.days)).toBe(days.length - 2);
  });

  it("doesn't add up what RETENTION_DAYS left of a day that was marked before RAW_MAX_GB was taken away", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 4, perDay: 8 });
    const rt = await fullRuntime(db);
    await rollUpAll(rt, NOW);
    const totals = async () => (await dump(db)).slice(1);
    const before = await totals();
    const { visitor_id: id } = (await db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions ORDER BY started_at DESC LIMIT 1"))!;
    const day = (await db.first<{ ts: number }>("SELECT ts FROM rollup_days ORDER BY ts DESC LIMIT 1"))!;
    await db.batch([...eraseStatements(SITE, [id]), ...["events", "sessions"].map((t) => ({ sql: `DELETE FROM ${t} WHERE visitor_id = ?`, params: [id] }))]);
    expect(await db.first("SELECT ts FROM rollup_days WHERE redo > 0 AND ts = ?", [day.ts])).not.toBeNull();
    // Half of the last day goes, and everything before.
    const cutoff = Number(day.ts) + DAY / 2;
    rt.config.rawMaxGb = 0;
    expect(await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff, NOW))).toBe(true);
    rt.config.rawMaxGb = (await fullRuntime(db)).config.rawMaxGb;
    invalidateSite(SITE);
    for (let i = 0; i < 5; i++) await rollUpAll(rt, NOW);
    expect(await totals()).toEqual(before);
  });

  it("adds up goals by the hour beyond the biggest ones per hour, and values that come later stay within the limit", async () => {
    db = await makeDb();
    const site = await fillSite(db, { end: END, days: 1, perDay: 5 });
    const rows = Array.from({ length: MAX_VALUES + 50 }, (_, i) => i);
    for (let i = 0; i < rows.length; i += 20)
      await db.run(
        `INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES ${rows.slice(i, i + 20).map(() => "(?, ?, 's', 'v', ?, 'goal', ?, '/')").join(", ")}`,
        rows.slice(i, i + 20).flatMap((k) => [`many-${k}`, site.id, END - DAY + (k % 24) * 3_600_000, `goal-${k}`]),
      );
    const rt = await fullRuntime(db);
    expect(await rollUpAll(rt, NOW)).toBe(1);
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const visitorId = String((await db.first<Row>("SELECT visitor_id FROM sessions ORDER BY id LIMIT 1"))?.visitor_id);
    await recordServerGoal(rt, site, { name: "zzz", visitorId, timestamp: END - DAY / 2 });
    expect(await rollUpAll(rt, NOW)).toBe(1);
    const goals = num((await db.first<Row>("SELECT COUNT(*) AS n FROM events WHERE type = 'goal'"))?.n);
    for (const dim of ["goal", "goal_hour"]) {
      const stored = await db.all<Row>("SELECT value, meta, events FROM rollup_stats WHERE dim = ?", [dim]);
      expect(stored.filter((r) => r.value !== OTHER)).toHaveLength(MAX_VALUES);
      expect(stored.filter((r) => r.value === OTHER).length).toBeGreaterThan(dim === "goal" ? 0 : 1);
      expect(stored.reduce((n, r) => n + num(r.events), 0)).toBe(goals);
    }
  });

  it("names the day that can't be added up by the website's own calendar", async () => {
    db = await makeDb();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await fillSite(db, { end: END, days: 1, timezone: "Asia/Tokyo" });
    await db.run("DELETE FROM sessions WHERE started_at < ?", [END - 9 * 3_600_000]);
    await db.run("DELETE FROM events WHERE ts < ?", [END - 9 * 3_600_000]);
    const failing: Database = { ...db, first: async <T>(sql: string, params?: never[]) => (sql.includes("COUNT(*) AS visits") ? Promise.reject(new Error("timed out")) : db.first<T>(sql, params)) };
    for (let i = 0; i < 3; i++) await expect(rollUpAll(await fullRuntime(failing), NOW)).rejects.toThrow("timed out");
    // 1 November in Tokyo starts at 15:00 on 31 October in UTC.
    expect((await pageviewUsage(db, { now: NOW })).problems?.map((p) => p.day)).toEqual(["2026-11-01"]);
  });

  it("goes when the website is reset or deleted", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 2 });
    await rollUpAll(await fullRuntime(db), NOW);
    await db.batch(deleteSiteStatements(SITE, false));
    for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) expect(num((await db.first<Row>(`SELECT COUNT(*) AS n FROM ${table}`))?.n)).toBe(0);
    expect((await getSite(db, SITE))?.rolled_until).toBeUndefined();
  });

  // PostgreSQL's counts of the rows come late, so this one needs a database that no other test used.
  let unused: Database;
  beforeAll(async () => {
    unused = await makeDb();
  });
  it("says how big the database is", async () => {
    db = unused;
    const before = await db.size!();
    await fillSite(db, { end: END, days: 20 });
    // PostgreSQL reports its row counts with a delay, or at once after ANALYZE. Only of these tables: without names it
    // goes through every table of the database, also those of all other tests.
    const count = async () => {
      if (db.dialect === "postgres") await db.exec(`ANALYZE ${Object.keys(ROW_BYTES).join(", ")}`);
    };
    await count();
    expect(await db.size!()).toBeGreaterThan(before + 100_000);
    const full = await db.size!();
    await db.run("DELETE FROM events");
    await count();
    // The room that deleted rows left doesn't count.
    expect(await db.size!()).toBeLessThan(full * 0.8);
  });
});

it("refuses a benchmark option without a number", async () => {
  const { spawnSync } = await import("node:child_process");
  const { existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const file = `${tmpdir()}/openrev-bench-${process.pid}.db`;
  for (const args of [["--pageviews"], ["--pageviews", "many"]]) {
    const run = spawnSync(process.execPath, ["scripts/bench-rollups.mjs", "fill", file, ...args], { encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("--pageviews needs a number");
    expect(existsSync(file)).toBe(false);
  }
});

it("reads RAW_MAX_GB", () => {
  expect([undefined, "", "0", "-3", "abc", "8", "0.4", 8].map(rawMaxGbFromEnv)).toEqual([undefined, undefined, undefined, undefined, undefined, 8, 0.4, 8]);
});

it("reads only a day's rows and its visitors' own, never a website's whole past", async () => {
  const db = await testDb();
  await fillSite(db, { end: END, days: 4 });
  const plans: string[] = [];
  const explain = async (sql: string, params?: never[]) => {
    // The oldest row that has no totals yet: the index gives it at once.
    if (/SELECT MIN\((o\.)?started_at\)/.test(sql)) return;
    for (const row of await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)) if (/^(SEARCH|SCAN) (o|sessions|events)\b/.test(row.detail)) plans.push(row.detail);
  };
  const watched: Database = {
    ...db,
    all: async (sql: string, params?: never[]) => (await explain(sql, params), db.all(sql, params)) as never,
    first: async (sql: string, params?: never[]) => (await explain(sql, params), db.first(sql, params)) as never,
    batch: async (list) => {
      for (const s of list) if (s.sql.startsWith("INSERT")) await explain(s.sql, s.params as never[]);
      return db.batch(list);
    },
  };
  expect(await rollUp(await fullRuntime(watched), NOW, { days: 1, until: Infinity })).toBe(1);
  expect(plans.length).toBeGreaterThan(60);
  expect(plans.filter((p) => !/(started_at|ts)>\? AND (started_at|ts)<\?|\bid>\?/.test(p))).toEqual([]);
});
