import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/server/db/types";
import type { ResolvedRange } from "../src/server/lib/time";
import type { Site } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "./helpers";
import { pgliteDb } from "./pglite";
import { DAY, fillSite, SITE } from "./rollup-data";

// Reports with a goal as a filter take a shorter way through a big website's visits. Here, they're counted again from the
// rows themselves, in every way that the filters and the range can send them.

const NOW = Date.now();
const MINUTE = 60_000;

type Session = { id: string; visitor_id: string; started_at: number; country: string | null; pageviews: number };
type Event = { session_id: string; visitor_id: string; ts: number; type: string; name: string | null; path: string };

const range = (from: number, to: number) => ({ from, to, interval: "day", previous: { from: 2 * from - to, to: from } }) as ResolvedRange;
const filter = (dim: stats.Dimension, op: stats.FilterOp, ...values: string[]): stats.Filter => ({ dim, op, values });

const FILTERS: Record<string, stats.Filter[]> = {
  signup: [filter("goal", "is", "signup")],
  "not signup": [filter("goal", "is_not", "signup")],
  "two goals": [filter("goal", "is", "signup", "server_goal")],
  "a part of a name": [filter("goal", "contains", "SIGN")],
  "no part of a name": [filter("goal", "not_contains", "sign")],
  "signup and a page": [filter("goal", "is", "signup"), filter("page", "is", "/pricing")],
  "signup and not a page": [filter("goal", "is", "signup"), filter("page", "is_not", "/pricing")],
  "signup in a country": [filter("goal", "is", "signup"), filter("country", "is_not", "US")],
  "a country": [filter("country", "is", "US")],
  "a page": [filter("page", "contains", "pric")],
};
const RANGES: Record<string, ResolvedRange> = { "the last 20 days": range(NOW - 20 * DAY, NOW), "one day long ago": range(NOW - 31 * DAY, NOW - 30 * DAY) };

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("reports with a goal filter (%s)", (_name, makeDb) => {
  let db: Database;
  let site: Site;
  let sessions: Session[];
  let events: Event[];

  beforeAll(async () => {
    db = await makeDb();
    site = await fillSite(db, { end: NOW - 60 * MINUTE, days: 40, perDay: 12, seed: 5 });
    const visit = async (id: string, started: number, last: number, goals: number, rows: [ts: number, type: string, what: string][]) => {
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, country, pageviews, goals) VALUES (?, ?, ?, ?, ?, 'Direct', 'US', ?, ?)", [
        id, SITE, `who-${id}`, started, last, rows.filter((r) => r[1] === "pageview").length, goals,
      ]);
      for (const [i, [ts, type, what]] of rows.entries())
        await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [`${id}-${i}`, SITE, id, `who-${id}`, ts, type, type === "goal" ? what : null, type === "goal" ? "/" : what]);
    };
    for (const [n, r] of Object.values(RANGES).entries()) {
      // Visits that go on while the range begins: one signs up before, one after. Another ends after the range.
      await visit(`before-${n}`, r.from - 90 * MINUTE, r.from + 20 * MINUTE, 1, [[r.from - 90 * MINUTE, "pageview", "/"], [r.from - 60 * MINUTE, "goal", "signup"], [r.from + 20 * MINUTE, "pageview", "/pricing"]]);
      await visit(`after-${n}`, r.from - 10 * MINUTE, r.from + 9 * MINUTE, 1, [[r.from - 10 * MINUTE, "pageview", "/"], [r.from + 5 * MINUTE, "pageview", "/edge"], [r.from + 9 * MINUTE, "goal", "signup"]]);
      await visit(`end-${n}`, r.to - 10 * MINUTE, r.to + 10 * MINUTE, 1, [[r.to - 10 * MINUTE, "pageview", "/edge"], [r.to + 10 * MINUTE, "pageview", "/pricing"], [r.to + 10 * MINUTE, "goal", "signup"]]);
      // The server says much later that the goal was reached, or with a time before the visit.
      await visit(`server-${n}`, r.from + DAY / 2, r.from + DAY / 2, 2, [[r.from + DAY / 2, "pageview", "/server"], [r.from + 9 * DAY, "goal", "server_goal"], [r.from - 50 * DAY, "goal", "signup"]]);
      // Stored out of order: the visit's last time is a little before its last page.
      await visit(`order-${n}`, r.from - 5 * MINUTE, r.from - MINUTE, 1, [[r.from - 5 * MINUTE, "goal", "signup"], [r.from + MINUTE, "pageview", "/order"]]);
      // The same at the end: the page comes just before the range ends, and its visit was stored as beginning just after.
      await visit(`first-${n}`, r.to + 2000, r.to + 2000, 1, [[r.to - 1000, "pageview", "/first"], [r.to + 2000, "goal", "signup"]]);
    }
    const numbers = <T>(rows: Record<string, unknown>[], ...keys: string[]) => rows.map((r) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, Number(r[k])])) })) as T;
    sessions = numbers(await db.all("SELECT id, visitor_id, started_at, country, pageviews FROM sessions"), "started_at", "pageviews");
    events = numbers(await db.all("SELECT session_id, visitor_id, ts, type, name, path FROM events"), "ts");
  }, 120_000);
  afterAll(async () => db?.close?.());

  const fits = (value: string | null, f: stats.Filter) => f.values.some((v) => (f.op === "contains" || f.op === "not_contains" ? (value ?? "").toLowerCase().includes(v.toLowerCase()) : (value ?? "") === v));
  const not = (f: stats.Filter) => f.op === "is_not" || f.op === "not_contains";
  /** Whether a visit fits the filters, whenever its goals and pages were. */
  const chosen = (filters: stats.Filter[]) => {
    const has = (type: string, of: (e: Event) => string | null, f: stats.Filter) => new Set(events.filter((e) => e.type === type && fits(of(e), f)).map((e) => e.session_id));
    const tests = filters.map((f) => {
      if (f.dim === "country") return (s: Session) => fits(s.country, f) !== not(f);
      const ids = f.dim === "goal" ? has("goal", (e) => e.name, f) : has("pageview", (e) => e.path, f);
      return (s: Session) => ids.has(s.id) !== not(f);
    });
    return sessions.filter((s) => tests.every((t) => t(s)));
  };
  const people = (rows: { visitor_id: string }[]) => new Set(rows.map((r) => r.visitor_id)).size;

  it.each(Object.keys(RANGES))("counts the same as the rows do, in %s", async (name) => {
    const r = RANGES[name];
    const inside = (t: number) => t >= r.from && t < r.to;
    for (const [what, filters] of Object.entries(FILTERS)) {
      const q = { site, range: r, filters };
      const fit = chosen(filters);
      const ids = new Set(fit.map((s) => s.id));
      const pages = filters.filter((f) => f.dim === "page");
      const views = events.filter((e) => e.type === "pageview" && inside(e.ts) && ids.has(e.session_id) && pages.every((f) => fits(e.path, f) !== not(f)));
      const expected = Object.fromEntries([...new Set(views.map((e) => e.path))].map((path) => [path, [people(views.filter((e) => e.path === path)), views.filter((e) => e.path === path).length]]));
      const rows = await stats.breakdown(db, { ...q, revenue: false }, "page", { limit: 1000 });
      expect(Object.fromEntries(rows.map((x) => [x.value, [x.visitors, x.pageviews]])), what).toEqual(expected);
      expect(rows.length, what).toBeGreaterThan(0);

      const began = fit.filter((s) => inside(s.started_at));
      expect((await stats.overview(db, q, false)).current, what).toMatchObject({ sessions: began.length, visitors: people(began), pageviews: began.reduce((sum, s) => sum + s.pageviews, 0) });
    }
  });

  it("knows the visits that only touch the range", async () => {
    const r = RANGES["the last 20 days"];
    const paths = (await stats.breakdown(db, { site, range: r, filters: FILTERS.signup }, "page", { limit: 1000 })).map((x) => x.value);
    expect(paths).toEqual(expect.arrayContaining(["/edge", "/server", "/order", "/first"]));
  });
});

describe("reading little", () => {
  const asked = async (filters: stats.Filter[], r: ResolvedRange, dim: "page" | "goal" = "page", part = "AS pageviews") => {
    const db = await testDb();
    const site = await fillSite(db, { end: NOW, days: 2, perDay: 5 });
    let plan = "";
    const all = async (sql: string, params: never) => {
      if (sql.includes(part)) plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)).map((x) => x.detail).join("\n");
      return db.all(sql, params);
    };
    await stats.breakdown({ ...db, all: all as Database["all"] }, { site, range: r, filters }, dim);
    return plan;
  };
  const VISITS = /SEARCH s USING INDEX sessions_site_last_seen [^\n]*\n(?:[^\n]*\n)*?[^\n]*SEARCH e USING INDEX events_session \(session_id=\?\)/;

  it("takes the visits that fit first, and then their pages", async () => {
    for (const filters of [FILTERS.signup, FILTERS["not signup"], FILTERS["a country"], FILTERS["signup and not a page"]]) expect(await asked(filters, RANGES["the last 20 days"])).toMatch(VISITS);
  });

  it("starts from the pages when few are asked for, or for a day long ago", async () => {
    for (const plan of [await asked(FILTERS["a page"], RANGES["the last 20 days"]), await asked(FILTERS.signup, RANGES["one day long ago"])]) {
      expect(plan).not.toMatch(VISITS);
      expect(plan).toMatch(/SEARCH e USING INDEX events_site_type_ts \(site_id=\? AND type=\? AND ts>\? AND ts<\?\)/);
    }
  });

  it("starts the sales of each goal from the payments, with and without filters", async () => {
    for (const filters of [[], FILTERS.signup, FILTERS["a country"], FILTERS["signup and a page"]])
      expect(await asked(filters, RANGES["the last 20 days"], "goal", "FROM payments p")).toMatch(
        /SEARCH p USING INDEX payments_site_ts \(site_id=\? AND ts>\? AND ts<\?\)\n[^\n]*SEARCH e USING INDEX events_visitor \(site_id=\? AND visitor_id=\? AND ts>\? AND ts<\?\)/,
      );
  });

  // What keeps SQLite on its way hides the columns from PostgreSQL's indexes: on a big website, Pages took four times as long.
  it("asks PostgreSQL in plain words", async () => {
    const db = await pgliteDb();
    const site = await fillSite(db, { end: NOW, days: 2, perDay: 5 });
    const asked: string[] = [];
    const all = async (sql: string, params: never) => (asked.push(sql), db.all(sql, params));
    for (const dim of ["page", "goal"] as const) await stats.breakdown({ ...db, all: all as Database["all"] }, { site, range: RANGES["the last 20 days"], filters: FILTERS["not signup"] }, dim);
    expect(asked.filter((sql) => sql.includes("events e")).length).toBeGreaterThan(2);
    for (const sql of asked) expect(sql).not.toMatch(/COALESCE\(e\.type|\|\| ''|\+ 0|goals > 0/);
  });
});
