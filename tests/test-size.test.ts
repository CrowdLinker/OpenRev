import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { MAX_WEEKS, smallestImprovement, testSize, visitorsPerVersion } from "../src/server/lib/test-size";
import { splitRange } from "../src/server/services/rollup-reports";
import { getSite, type Site } from "../src/server/services/sites";
import { testPage, testSizeQuery, testSizeReport } from "../src/server/services/test-size";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime, withoutIds } from "./helpers";
import { pgliteDb } from "./pglite";
import { DAY, fillSite, fullRuntime, rollUpAll, SITE } from "./rollup-data";

vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const HOUR = 3_600_000;
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("how big a test has to be", () => {
  it("needs as many visitors as the usual calculators say", () => {
    expect([visitorsPerVersion(0.02, 20), visitorsPerVersion(0.02, 10), visitorsPerVersion(0.05, 20), visitorsPerVersion(0.01, 20)]).toEqual([21106, 80679, 8155, 42691]);
  });

  const at = (visitors: number, conversions: number, improvement = 20, more: { goal?: string; days?: number } = {}) => testSize({ days: 28, goal: null, visitors, conversions, improvement, ...more });

  it("says how many whole weeks it takes", () => {
    expect(at(40_000, 800)).toMatchObject({ verdict: "yes", answer: "About 5 weeks", weeks: 5, visitors_per_version: 21106, conversions_needed: 929, visitors_per_week: 10_000, rate: 0.02 });
    // Never less than two, however many come.
    expect(at(4_000_000, 80_000)).toMatchObject({ answer: "About 2 weeks", weeks: 2 });
  });

  it("says too long above 8 weeks, with the number and what to do instead", () => {
    const r = at(10_000, 200);
    expect(r).toMatchObject({ verdict: "too_long", weeks: 17, answer: "Too long: about 17 weeks", smallest_improvement: 30 });
    expect(r.advice).toBe("Too few sales for this. Look for a change of 30% or more, or measure an earlier step, which more visitors reach.");
    expect(at(10_000, 200, 50).verdict).toBe("yes");
    // The advice holds: what it names fits, and one percent less doesn't.
    const weeks = (percent: number) => (2 * visitorsPerVersion(0.02, percent)!) / 2500;
    expect(weeks(30)).toBeLessThanOrEqual(MAX_WEEKS);
    expect(weeks(29)).toBeGreaterThan(MAX_WEEKS);
  });

  it("doesn't name an improvement when not even twice as many would show", () => {
    const r = at(500, 2);
    expect(r).toMatchObject({ verdict: "too_long", answer: "Too long: more than a year", smallest_improvement: null });
    expect(r.weeks).toBeGreaterThan(52);
    expect(r.advice).toContain("Even twice as many wouldn't show in 8 weeks");
  });

  it("has an answer without sales, without visitors, too early, and when there is no room for more", () => {
    expect(at(5000, 0)).toMatchObject({ verdict: "no_conversions", answer: "No sales to compare", rate: 0, weeks: null, smallest_improvement: null });
    expect(at(5000, 0, 20, { goal: "signup" }).advice).toContain("“signup”");
    expect(at(0, 0)).toMatchObject({ verdict: "no_visitors", rate: 0, weeks: null });
    expect(at(0, 3)).toMatchObject({ verdict: "no_visitors", rate: 0 });
    expect(at(5000, 100, 20, { days: 6 })).toMatchObject({ verdict: "too_early", weeks: null });
    expect(at(0, 0, 20, { days: 0 })).toMatchObject({ verdict: "too_early", visitors_per_week: 0 });
    expect(at(5000, 4500)).toMatchObject({ verdict: "too_high", weeks: null });
    expect(at(5000, 9000)).toMatchObject({ verdict: "too_high", rate: 1 });
    expect(smallestImprovement(1, 1e9)).toBeNull();
  });
});

describe("the page someone means", () => {
  const site = { domain: "example.com" } as Site;
  it("is the path, however it's written", () => {
    for (const text of ["/pricing", "pricing", " /pricing/ ", "/pricing?plan=pro#faq", "https://example.com/pricing", "https://www.example.com/pricing/", "example.com/pricing"]) expect(testPage(site, text), text).toBe("/pricing");
    expect(testPage(site, "example.com")).toBe("/");
    expect(testPage(site, "/#/pricing")).toBe("/#/pricing");
    expect(testPage(site, "/caf%C3%A9")).toBe("/café");
    expect(testPage(site, "/a%00b")).toBeNull();
    expect(testPage(site, "https://")).toBeNull();
  });
});

const TZ = "Europe/Ljubljana";
// Clocks went back on October 25, inside the 28 days.
const TODAY = Date.UTC(2026, 10, 9, 23);
const NOW = TODAY + 10 * HOUR;

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("counting for a test (%s)", (_name, makeDb) => {
  let db: Database;
  let raw: Site;
  let rolled: Site;
  let events: { visitor_id: string; ts: number; type: string; name: string | null; path: string }[];
  let sessions: { visitor_id: string; started_at: number }[];
  let payments: { id: string; visitor_id: string | null; type: string; ts: number }[];
  const [FROM, TO] = [Date.UTC(2026, 9, 12, 22), TODAY];

  beforeAll(async () => {
    db = await makeDb();
    await fillSite(db, { end: NOW, days: 60, timezone: TZ, perDay: 30, seed: 11 });
    // One sale of someone nobody saw, on a day that counts.
    await db.run("UPDATE payments SET visitor_id = NULL, touch_session_id = NULL WHERE id = (SELECT MIN(id) FROM payments WHERE type = 'new' AND ts >= ? AND ts < ?)", [FROM, TO]);
    await rollUpAll(await fullRuntime(db), NOW);
    const site = (await getSite(db, SITE))!;
    raw = { ...site, rolled_until: undefined, raw_from: undefined };
    rolled = { ...site, raw_days: 7 };
    const numbers = <T>(rows: Record<string, unknown>[], key: string) => rows.map((r) => ({ ...r, [key]: Number(r[key]) })) as T;
    events = numbers(await db.all("SELECT visitor_id, ts, type, name, path FROM events"), "ts");
    sessions = numbers(await db.all("SELECT visitor_id, started_at FROM sessions"), "started_at");
    payments = numbers(await db.all("SELECT id, visitor_id, type, ts FROM payments"), "ts");
  }, 120_000);
  afterAll(async () => db?.close?.());

  const report = async (site: Site, goal: string | null, page: string | null = null) => testSizeReport(db, await testSizeQuery(db, site, NOW), { goal, page, improvement: 20 });
  const inside = (t: number) => t >= FROM && t < TO;
  const people = (rows: { visitor_id: string | null }[]) => new Set(rows.map((r) => r.visitor_id)).size;
  const saw = (page: string) => (row: { visitor_id: string | null; ts: number }) => events.some((e) => e.type === "pageview" && e.path === page && e.visitor_id === row.visitor_id && inside(e.ts) && e.ts <= row.ts);

  it("takes the last 28 full days on the website's clock", async () => {
    const q = await testSizeQuery(db, raw, NOW);
    expect([q.range.from, q.range.to, q.range.fromDate, q.range.toDate]).toEqual([FROM, TO, "2026-10-13", "2026-11-09"]);
    expect((await report(raw, null)).days).toBe(28);
  });

  it("counts first purchases, never renewals or refunds", async () => {
    const bought = payments.filter((p) => p.type === "new" && inside(p.ts));
    const all = await report(raw, null);
    expect(all.visitors).toBe(people(sessions.filter((s) => inside(s.started_at))));
    expect(all.conversions).toBe(new Set(bought.map((p) => p.visitor_id ?? p.id)).size);
    expect(all.conversions).toBeGreaterThan(5);
    expect(payments.filter((p) => p.type !== "new" && inside(p.ts)).length).toBeGreaterThan(0);
    const names = (await db.all<{ name: string }>("SELECT DISTINCT name FROM events WHERE type = 'goal'")).map((r) => r.name);
    for (const goal of names) expect((await report(raw, goal)).conversions, goal).toBe(people(events.filter((e) => e.type === "goal" && e.name === goal && inside(e.ts))));
    expect(await report(raw, "never_reached")).toMatchObject({ conversions: 0, verdict: "no_conversions" });
  });

  it("with a page, counts who saw it and what they did after that", async () => {
    let fewer = 0;
    for (const page of ["/", "/pricing"]) {
      const viewers = people(events.filter((e) => e.type === "pageview" && e.path === page && inside(e.ts)));
      const buyers = payments.filter((p) => p.type === "new" && p.visitor_id && inside(p.ts));
      const signups = events.filter((e) => e.type === "goal" && e.name === "signup" && inside(e.ts));
      expect(await report(raw, null, page), page).toMatchObject({ page, visitors: viewers, conversions: people(buyers.filter(saw(page))) });
      expect(await report(raw, "signup", page), page).toMatchObject({ visitors: viewers, conversions: people(signups.filter(saw(page))) });
      fewer += people(buyers) - people(buyers.filter(saw(page)));
    }
    expect(fewer).toBeGreaterThan(0);
    expect(await report(raw, null, "/nowhere")).toMatchObject({ visitors: 0, conversions: 0, verdict: "no_visitors" });
  });

  it("reads a busy website's totals, and gets about the same", async () => {
    expect(splitRange(rolled, FROM, TO)).not.toBeNull();
    for (const goal of [null, "signup"]) {
      const [exact, about] = [await report(raw, goal), await report(rolled, goal)];
      expect(Math.abs(about.visitors / exact.visitors - 1)).toBeLessThan(0.05);
      expect(Math.abs(about.conversions - exact.conversions)).toBeLessThanOrEqual(Math.max(2, exact.conversions * 0.1));
    }
    // Who saw a page first is only in the visits.
    expect(await report(rolled, null, "/pricing")).toEqual(await report(raw, null, "/pricing"));
  });

  it("covers fewer days when visits began later, or are gone", async () => {
    const id = "young-site-0001";
    const start = TODAY - 10 * DAY + 5 * HOUR;
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'young.example', 'Young', ?, 'USD', '{}', 1)", [id, TZ]);
    const young = (await getSite(db, id))!;
    expect(await report(young, null)).toMatchObject({ days: 28, visitors: 0, verdict: "no_visitors" });
    const visit = (n: number, at: number) =>
      db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, ?, ?, ?, 'Direct')", [`young-${n}`, id, `young-visitor-${n}`, at, at]);
    await visit(1, NOW - HOUR);
    expect(await report(young, null)).toMatchObject({ days: 0, verdict: "too_early" });
    await visit(2, start);
    await visit(3, start + 2 * DAY);
    // The first day began before the first visit, so it's not a full one.
    expect(await report(young, null)).toMatchObject({ days: 9, visitors: 1, verdict: "no_conversions" });
    const gone = { ...raw, raw_from: TODAY - 14 * DAY };
    expect((await report(gone, null, "/")).days).toBe(14);
  });
});

describe("who may ask", () => {
  let app: ReturnType<typeof createApp>;
  let db: Database;
  let siteId = "";
  let owner = "";
  let member = "";

  const call = async (path: string, init: { cookie?: string; key?: string; body?: unknown; method?: string } = {}) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.cookie) headers.Cookie = init.cookie;
    if (init.key) headers.Authorization = `Bearer ${init.key}`;
    const res = await app.request(`http://openrev.test${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers, body: init.body ? JSON.stringify(init.body) : undefined });
    return { status: res.status, json: (await res.json()) as Json, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const keyOf = async (cookie: string) => (await call("/api/account/tokens", { cookie, body: { name: "t" } })).json.key as string;
  const tool = async (key: string, args: Json) => {
    const r = (await call("/mcp", { key, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_test_size", arguments: { websiteId: siteId, ...args } } } })).json.result;
    return { error: !!r.isError, text: r.content[0].text as string };
  };

  beforeAll(async () => {
    db = await testDb();
    const rt = await testRuntime(db);
    app = createApp(() => rt);
    owner = (await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } })).cookie;
    siteId = (await call("/api/sites", { cookie: owner, body: { domain: "example.com", timezone: "UTC" } })).json.site.id;
    const { url } = (await call(`/api/sites/${siteId}/invites`, { cookie: owner, body: { email: "member@example.com", role: "viewer" } })).json;
    member = (await call("/api/auth/signup", { body: { email: "member@example.com", password: "supersecret", invite: new URL(url).pathname.split("/").pop() } })).cookie;
    const now = Date.now();
    for (let i = 0; i < 40; i++) {
      const at = now - (2 + (i % 27)) * DAY;
      const visitor = `visitor-${i}`;
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, ?, ?, ?, 'Direct')", [`s-${i}`, siteId, visitor, at, at]);
      if (i % 4 === 0) await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, ?, 'goal', 'signup', '/')", [`e-${i}`, siteId, `s-${i}`, visitor, at]);
      const pay = (type: string) =>
        db.run("INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at) VALUES (?, ?, 'stripe', ?, ?, 900, 'USD', 900, 'USD', ?, ?, ?)", [`p-${type}-${i}`, siteId, `t-${type}-${i}`, type, at, visitor, at]);
      if (i % 5 === 0) await pay("renewal");
      if (i % 10 === 0) await pay("new");
    }
  });
  afterAll(() => db.close?.());

  it("answers owners in the dashboard, the API and over MCP alike", async () => {
    const stats = await call(`/api/sites/${siteId}/stats/test-size`, { cookie: owner });
    expect(stats).toMatchObject({ status: 200, json: { goal: null, improvement: 20, conversions: 4, cookieless: false } });
    const key = await keyOf(owner);
    const v1 = await call(`/api/v1/analytics/test-size?websiteId=${siteId}&goal=Signup&improvement=50`, { key });
    expect(v1).toMatchObject({ status: 200, json: { data: { goal: "signup", improvement: 50, conversions: 10 } } });
    const mcp = await tool(key, { goal: "signup", improvement: 50 });
    expect([mcp.error, JSON.parse(mcp.text)]).toEqual([false, { range: v1.json.range, ...v1.json.data }]);
    expect(JSON.parse((await tool(key, {})).text)).toMatchObject({ goal: null, conversions: 4 });
  });

  it("refuses purchases to a member without revenue, and tells nothing about them with a goal", async () => {
    const path = `/api/sites/${siteId}/stats/test-size`;
    expect((await call(path, { cookie: member })).status).toBe(403);
    expect((await call(`${path}?goal=%20`, { cookie: member })).status).toBe(403);
    const goal = await call(`${path}?goal=signup`, { cookie: member });
    expect(goal).toMatchObject({ status: 200, json: { conversions: 10, goal: "signup" } });
    expect(goal.json).toEqual((await call(`${path}?goal=signup`, { cookie: owner })).json);
    expect(withoutIds(JSON.stringify(goal.json))).not.toMatch(/revenue|payment|customer|sales|900/);
    const key = await keyOf(member);
    expect((await call(`/api/v1/analytics/test-size?websiteId=${siteId}`, { key })).status).toBe(403);
    expect((await call(`/api/v1/analytics/test-size?websiteId=${siteId}&goal=signup`, { key })).status).toBe(200);
    const refused = await tool(key, {});
    expect([refused.error, refused.text]).toEqual([true, expect.stringContaining("can't see revenue")]);
    expect((await tool(key, { goal: "signup" })).error).toBe(false);
  });

  it("doesn't take another improvement or an address that isn't one", async () => {
    const path = `/api/sites/${siteId}/stats/test-size`;
    for (const ask of ["improvement=15", "improvement=abc", "page=%2Fa%2500b", "goal=%3F%3F"]) expect((await call(`${path}?${ask}`, { cookie: owner })).status, ask).toBe(400);
  });

  it("says when everyone counts as new each day, and has an answer with renewals only", async () => {
    await call(`/api/sites/${siteId}`, { cookie: owner, method: "PATCH", body: { settings: { cookieless: true } } });
    await db.run("DELETE FROM payments WHERE type = 'new'");
    expect((await call(`/api/sites/${siteId}/stats/test-size`, { cookie: owner })).json).toMatchObject({ cookieless: true, conversions: 0, verdict: "no_conversions", answer: "No sales to compare" });
  });
});
