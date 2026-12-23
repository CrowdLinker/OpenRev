import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { SESSION_DIMENSIONS } from "../src/server/lib/dimensions";
import { recordServerGoal } from "../src/server/services/ingest";
import { checkDay, GAPS, MAX_VALUES, nextMidnight, OTHER, PROP_SEPARATOR, rawMaxGbFromEnv, rawTotals, rollUp, rollUpDay } from "../src/server/services/rollups";
import { pageviewUsage } from "../src/server/services/usage";
import { runScheduled } from "../src/server/services/scheduler";
import { offsetAt } from "../src/server/lib/time";
import { getSite } from "../src/server/services/sites";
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
    const dump = async (d: Database) => [
      (await d.all<Row>("SELECT * FROM rollup_days ORDER BY ts")).map(({ created_at: _, ...r }) => r),
      await d.all<Row>("SELECT * FROM rollup_hours ORDER BY ts"),
      (await d.all<Row>("SELECT * FROM rollup_stats")).map((r) => JSON.stringify(r)).sort(),
    ];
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
      { site: SITE, day: new Date(END - 3 * DAY).toISOString(), since: new Date(NOW).toISOString(), differs: ["failed: timed out"] },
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
    for (const day of await db.all<Row>("SELECT * FROM rollup_days")) {
      const raw = await rawTotals(db, site.id, num(day.ts), num(day.ts_end));
      expect([day.goals, day.bounces].map(num)).toEqual([raw.goals, raw.bounces]);
      expect(await checkDay(db, site.id, num(day.ts), num(day.ts_end), raw)).toEqual([]);
    }
    expect(await db.all<Row>("SELECT dim, visitors, events FROM rollup_stats WHERE value IN ('renewed') OR (dim = 'prop' AND meta LIKE 'renewed%') ORDER BY dim").then((rows) => rows.map((r) => [r.dim, num(r.visitors), num(r.events)]))).toEqual([
      ["goal", 1, 2],
      ["goal_hour", 1, 1],
      ["goal_hour", 1, 1],
      ["prop", 1, 2],
    ]);
  });

  it("goes when the website is reset or deleted", async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 2 });
    await rollUpAll(await fullRuntime(db), NOW);
    await db.batch(deleteSiteStatements(SITE, false));
    for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) expect(num((await db.first<Row>(`SELECT COUNT(*) AS n FROM ${table}`))?.n)).toBe(0);
    expect((await getSite(db, SITE))?.rolled_until).toBeUndefined();
  });

  it("says how big the database is", async () => {
    db = await makeDb();
    const before = await db.size!();
    await fillSite(db, { end: END, days: 20 });
    // PostgreSQL reports its row counts with a delay, or at once after ANALYZE.
    if (db.dialect === "postgres") await db.exec("ANALYZE");
    expect(await db.size!()).toBeGreaterThan(before + 100_000);
    const full = await db.size!();
    await db.run("DELETE FROM events");
    if (db.dialect === "postgres") await db.exec("ANALYZE");
    // The room that deleted rows left doesn't count.
    expect(await db.size!()).toBeLessThan(full * 0.8);
  });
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
