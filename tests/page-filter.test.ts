import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database, SqlValue } from "../src/server/db/types";
import type { ResolvedRange } from "../src/server/lib/time";
import { ingestEvent } from "../src/server/services/ingest";
import type { Site } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { d1Db } from "./d1";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { DAY, fillSite, randomFrom, SITE } from "./rollup-data";

// With a page as a filter, SQLite and D1 look at a visit's last page first, and at its events only if that isn't enough.
// Here, every visit is checked again with the long way.

const NOW = Date.now();
const MINUTE = 60_000;
const FROM = NOW - 20 * DAY;
const range = { from: FROM, to: NOW - DAY, interval: "day", previous: { from: FROM - 19 * DAY, to: FROM } } as ResolvedRange;
const page = (op: stats.FilterOp, ...values: string[]): stats.Filter => ({ dim: "page", op, values });
const goal = (op: stats.FilterOp, ...values: string[]): stats.Filter => ({ dim: "goal", op, values });

describe.each([
  ["sqlite", testDb],
  ["d1", d1Db],
  ["pglite", pgliteDb],
] as const)("reports with a page filter (%s)", (name, open) => {
  let db: Database;
  let site: Site;
  beforeAll(async () => {
    db = await open();
    site = await fillSite(db, { end: NOW, days: 40, perDay: 15, seed: 9 });
    const visit = async (id: string, started: number, exit: string | null, rows: [ts: number, type: string, path: string][], more: { entry?: string; pageviews?: number } = {}) => {
      const views = rows.filter((r) => r[1] === "pageview");
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, pageviews, goals, entry_page, exit_page) VALUES (?, ?, ?, ?, ?, 'Direct', ?, ?, ?, ?)", [
        id, SITE, `who-${id}`, started, started + MINUTE, more.pageviews ?? views.length, rows.filter((r) => r[1] === "goal").length, more.entry ?? views[0]?.[2] ?? null, exit,
      ]);
      for (const [i, [ts, type, path]] of rows.entries())
        await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [`${id}-${i}`, SITE, id, `who-${id}`, ts, type, type === "goal" ? "signup" : null, path]);
    };
    for (const [n, edge] of [range.from, range.to].entries()) {
      // One page on each side of the range's edge, in a visit that begins before it, and in one that's stored as beginning after it.
      await visit(`over-${n}`, edge - MINUTE, "/after", [[edge - MINUTE, "pageview", "/before"], [edge + MINUTE, "pageview", "/after"]]);
      await visit(`stored-${n}`, edge + 2000, "/after", [[edge - 1000, "pageview", "/before"], [edge + MINUTE, "pageview", "/after"]]);
      await visit(`one-${n}`, edge + 2000, "/before", [[edge - 1000, "pageview", "/before"]]);
    }
    const t = FROM + 5 * DAY;
    // It began with a goal, on a page that it didn't view.
    await visit("goal-first", t, "/thanks", [[t, "goal", "/form"], [t + 1000, "pageview", "/thanks"]], { entry: "/form" });
    await visit("goal-only", t, null, [[t, "goal", "/form"]], { entry: "/form" });
    // Nothing says which page was the last one.
    await visit("unknown-last", t, null, [[t, "pageview", "/form"]]);
    // The first page again at the end, and one that only differs in its capitals.
    await visit("round", t, "/a", [[t, "pageview", "/a"], [t + 1000, "pageview", "/B"], [t + 2000, "pageview", "/a"]]);
    // Many visits of every length, on a few pages.
    const random = randomFrom(3);
    for (let i = 0; i < 150; i++) {
      const at = FROM - 2 * DAY + Math.floor(random() * 22 * DAY);
      const rows = Array.from({ length: Math.floor(random() * 5) }, (_, k): [number, string, string] => [at + k * 1000, random() < 0.2 ? "goal" : "pageview", ["/", "/a", "/b", "/a/b", "/100%_off"][Math.floor(random() * 5)]]);
      await visit(`random-${i}`, at, rows.filter((r) => r[1] === "pageview").at(-1)?.[2] ?? null, rows, { entry: rows[0]?.[2] });
    }
  }, 120_000);
  afterAll(async () => db?.close?.());

  /** The visits that fit, by looking at all of their events. */
  const long = (filters: stats.Filter[]) => {
    const params: SqlValue[] = [];
    const sql = filters.map((f) => {
      const not = f.op === "is_not" || f.op === "not_contains";
      const one = not ? { ...f, op: (f.op === "is_not" ? "is" : "contains") as stats.FilterOp } : f;
      const c = stats.valueCondition(f.dim === "page" ? "e.path" : "e.name", one);
      params.push(f.dim === "page" ? "pageview" : "goal", ...c.params);
      return ` AND s.id ${not ? "NOT IN" : "IN"} (SELECT e.session_id FROM events e WHERE e.type = ? AND ${c.sql})`;
    });
    return { sql: sql.join(""), params };
  };
  const fitting = async ({ sql, params }: { sql: string; params: SqlValue[] }) =>
    (await db.all<{ id: string }>(`SELECT s.id FROM sessions s WHERE s.site_id = ?${sql} ORDER BY s.id`, [SITE, ...params])).map((r) => r.id);

  const values = ["/", "/a", "/b", "/A/", "/100%_off", "%", "/pricing", "/post-1", "/form", "/before", "/after", "/never", ""];
  const CASES: stats.Filter[][] = [
    ...values.flatMap((v) => (["is", "is_not", "contains", "not_contains"] as const).map((op) => [page(op, v)])),
    [page("is", "/a", "/pricing", "/never")],
    [page("is_not", "/a", "/b")],
    [page("contains", "post", "pric")],
    [page("not_contains", "post", "a")],
    [page("is", "/a"), page("is", "/b")],
    [page("is", "/a"), page("is_not", "/b")],
    [page("is", "/pricing"), goal("is", "signup")],
    [page("is_not", "/pricing"), goal("is", "signup")],
    [page("is", "/form"), goal("is", "signup")],
    [page("contains", "a"), goal("is_not", "signup")],
  ];

  it("finds the same visits as the long way", async () => {
    for (const filters of CASES) {
      const expected = await fitting(long(filters));
      expect(await fitting(stats.sessionFilterSql(db, filters)), JSON.stringify(filters)).toEqual(expected);
    }
    expect(await fitting(stats.sessionFilterSql(db, [page("is", "/form")]))).toEqual(["unknown-last"]);
    // PostgreSQL finds its own way, and keeps the query it had.
    expect(stats.sessionFilterSql(db, [page("is", "/form")]).sql.includes("exit_page")).toBe(name !== "pglite");
  });

  it("counts the same in the reports, at the range's edges too", async () => {
    for (const filters of CASES) {
      const l = long(filters);
      const [truth] = await db.all<{ n: number; people: number }>(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT s.visitor_id) AS people FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${l.sql}`,
        [SITE, range.from, range.to, ...l.params],
      );
      const q = { site, range, filters };
      const what = JSON.stringify(filters);
      expect((await stats.overview(db, q, false)).current, what).toMatchObject({ sessions: Number(truth.n), visitors: Number(truth.people) });
      const channels = await stats.breakdown(db, { ...q, revenue: false }, "channel", { limit: 100 });
      expect(channels.reduce((sum, r) => sum + (r.sessions ?? 0), 0), what).toBe(Number(truth.n));
    }
    // The page's own time decides in the page report: of each visit that touches the edge, one page is inside.
    const inside = async (path: string) => (await stats.breakdown(db, { site, range, filters: [page("is", path)], revenue: false }, "page", { limit: 10 })).map((r) => [r.value, r.pageviews]);
    expect(await inside("/before")).toEqual([["/before", 3]]);
    expect(await inside("/after")).toEqual([["/after", 2]]);
  });

  it("takes as many pages as before", async () => {
    // D1 takes 100 parameters per query, so each page may be in it only once.
    const filters = Array.from({ length: 4 }, (_, i) => page("is_not", ...Array.from({ length: 20 }, (_, k) => `/none-${i}-${k}`)));
    expect((await fitting(stats.sessionFilterSql(db, filters))).length).toBeGreaterThan(500);
  });
});

describe("visits without their events", () => {
  // To make room, the events of people who never paid go first. Of some, the first and the last visit stay, in case they
  // pay later. That sale is credited to a visit that has nothing but what it says itself.
  it("still knows the last page, and every report says the same", async () => {
    for (const open of [testDb, d1Db]) {
      const db = await open();
      const site = await fillSite(db, { end: NOW - 60 * DAY, days: 1, perDay: 1 });
      await db.run("DELETE FROM payments");
      const old = NOW - 90 * DAY;
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, country, pageviews, goals, entry_page, exit_page) VALUES ('old', ?, 'late', ?, ?, 'Google', 'Organic Search', 'US', 3, 0, '/', '/pricing')", [SITE, old, old]);
      await db.run(
        `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, first_session_id, last_session_id, touch_session_id, customer_id, email, created_at)
         VALUES ('sale', ?, 'stripe', 'sale', 'new', 4900, 'USD', 4900, 'USD', ?, 'late', 'old', 'old', 'old', 'cus', 'late@example.net', ?)`,
        [SITE, FROM + DAY, FROM + DAY],
      );
      const sales = async (...filters: stats.Filter[]) => {
        const q = { site, range, filters, revenue: true };
        const overview = Number((await stats.overview(db, q, false)).current.revenue);
        const list = (await stats.listPayments(db, q)).reduce((sum, p) => sum + Number(p.revenue), 0);
        const sources = (await stats.breakdown(db, q, "source", { limit: 100 })).reduce((sum, r) => sum + Number(r.revenue ?? 0), 0);
        expect([list, sources], JSON.stringify(filters)).toEqual([overview, overview]);
        return overview;
      };
      expect(await sales()).toBe(4900);
      expect(await sales(page("is", "/pricing"))).toBe(4900);
      expect(await sales(page("is_not", "/pricing"))).toBe(0);
      // Nobody can tell any more which other pages it viewed.
      expect(await sales(page("is", "/docs"))).toBe(0);
      await db.close?.();
    }
  });
});

describe("what a visit says about itself", () => {
  it("has the page that was viewed last, and no page of a goal", async () => {
    const rt = await testRuntime();
    const site = await fillSite(rt.db, { end: NOW - 60 * DAY, days: 1, perDay: 1 });
    const meta = { ip: "1.2.3.4", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36", geo: { country: null, region: null, city: null, latitude: null, longitude: null } };
    const send = (path: string, name?: string) =>
      ingestEvent(rt, { websiteId: site.id, href: `https://example.com${path}`, visitorId: "visitor-page-0001", sessionId: "session-page-0001", ...(name ? { type: "goal", name } : { type: "pageview" }) }, meta);
    const row = () => rt.db.first<{ entry_page: string; exit_page: string; pageviews: number }>("SELECT entry_page, exit_page, pageviews FROM sessions WHERE site_id = ? AND started_at > ?", [site.id, NOW - DAY]);
    expect(await send("/form", "signup")).toMatchObject({ ok: true });
    expect(await row()).toMatchObject({ exit_page: null, pageviews: 0 });
    await send("/thanks");
    expect(await row()).toMatchObject({ exit_page: "/thanks", pageviews: 1 });
    await send("/docs", "signup");
    expect(await row()).toMatchObject({ exit_page: "/thanks", pageviews: 1 });
    await send("/docs");
    expect(await row()).toMatchObject({ exit_page: "/docs", pageviews: 2 });
  });
});
