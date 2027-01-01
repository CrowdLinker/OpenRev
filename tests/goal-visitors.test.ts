import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { resolveRange } from "../src/server/lib/time";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// How many people had seen a page before they reached the goal that the page report is filtered by. Worked out by hand.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["d1", sharedD1()],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

const DAY = 86_400_000;
const ID = "site_beforegoal";

/** One visit: what happened in it, each with how many days ago. */
type Visit = [visitor: string, country: string, ...events: [days: number, what: string][]];

async function fill(db: Database, now: number, visits: Visit[], settings = "{}") {
  await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', ?, ?)", [ID, settings, now]);
  invalidateSite(ID);
  let n = 0;
  for (const [visitor, country, ...events] of visits) {
    const session = `visit-${++n}`;
    const at = (days: number) => Math.round(now - days * DAY);
    await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, country, pageviews, goals) VALUES (?, ?, ?, ?, ?, 'Direct', ?, 1, ?)", [
      session, ID, visitor, at(events[0][0]), at(events.at(-1)![0]), country, events.filter(([, what]) => !what.startsWith("/")).length,
    ]);
    for (const [days, what] of events) {
      const page = what.startsWith("/");
      await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
        `event-${++n}`, ID, session, visitor, at(days), page ? "pageview" : "goal", page ? null : what, page ? what : "/",
      ]);
    }
  }
  return (await getSite(db, ID))!;
}

const VISITS: Visit[] = [
  // ann reads the prices on one day and signs up two days later. /welcome comes after it.
  ["ann", "US", [5, "/pricing"], [4.99, "/pricing"]],
  ["ann", "US", [3, "/"], [2.99, "signup"], [2.98, "/welcome"]],
  // bob does it all in one visit, and signs up again after /docs: the first time counts.
  ["bob", "GB", [4, "/"], [3.99, "/pricing"], [3.98, "signup"]],
  ["bob", "GB", [2, "/docs"], [1.99, "signup"]],
  // cat read the prices 20 days before, which is before the range, and /old more than 30 days before.
  ["cat", "US", [40, "/old"]],
  ["cat", "US", [22, "/pricing"]],
  ["cat", "US", [2, "/"], [1.99, "signup"]],
  // dan signed up before the range, eve reaches another goal, and fay none.
  ["dan", "US", [12, "/pricing"], [11.99, "signup"]],
  ["eve", "US", [2, "/pricing"], [1.99, "trial"]],
  ["fay", "US", [2, "/pricing"]],
];

const is = (dim: stats.Dimension, ...values: string[]): stats.Filter => ({ dim, op: "is", values });
const signup = is("goal", "signup");

describe.each(DATABASES)("people who saw a page before a goal (%s)", (_name, makeDb) => {
  const report = (db: Database, site: Site, filters: stats.Filter[], goalVisitors = true) =>
    stats.breakdown(db, { site, range: resolveRange("UTC", { period: "7d" }), filters }, "page", { limit: 100, goalVisitors });
  const numbers = async (...args: Parameters<typeof report>) => Object.fromEntries((await report(...args)).map((r) => [r.value, [r.visitors, r.goal_visitors]]));

  it("counts each person once, with the pages they had seen by their first time", async () => {
    const { db } = await testRuntime(await makeDb());
    const site = await fill(db, Date.now(), VISITS);

    // visitors: only from visits with the goal. /pricing: bob there, and ann and cat in an earlier visit.
    expect(await numbers(db, site, [signup])).toEqual({ "/": [3, 3], "/pricing": [1, 3], "/docs": [1, 0], "/welcome": [1, 0] });
    // The other numbers stay as they were.
    const rows = await report(db, site, [signup], false);
    expect(rows.every((r) => !("goal_visitors" in r))).toBe(true);
    const strip = ({ goal_visitors: _, ...r }: stats.BreakdownRow) => r;
    const byPage = (list: stats.BreakdownRow[]) => [...list].sort((a, b) => (a.value < b.value ? -1 : 1));
    expect(byPage((await report(db, site, [signup])).map(strip))).toEqual(byPage(rows));
  });

  it("gives a page that was only seen in an earlier visit a row", async () => {
    const { db } = await testRuntime(await makeDb());
    const site = await fill(db, Date.now(), VISITS.slice(0, 2));
    expect(await numbers(db, site, [signup])).toEqual({ "/": [1, 1], "/welcome": [1, 0], "/pricing": [0, 1] });
  });

  it("takes other filters for the visit with the goal, and a page filter for the rows", async () => {
    const { db } = await testRuntime(await makeDb());
    const site = await fill(db, Date.now(), VISITS);
    expect(await numbers(db, site, [signup, is("country", "GB")])).toEqual({ "/": [1, 1], "/pricing": [1, 1], "/docs": [1, 0] });
    expect(await numbers(db, site, [signup, is("page", "/pricing")])).toEqual({ "/pricing": [1, 3] });
    expect(await numbers(db, site, [signup, { dim: "page", op: "contains", values: ["PRIC"] }])).toEqual({ "/pricing": [1, 3] });
  });

  it("leaves the number out when nobody could say what it means", async () => {
    const { db } = await testRuntime(await makeDb());
    const site = await fill(db, Date.now(), VISITS);
    const without: stats.Filter[][] = [
      [],
      [is("country", "US")],
      [is("goal", "signup", "trial")],
      [signup, is("goal", "trial")],
      [{ ...signup, op: "is_not" }],
      [{ ...signup, op: "contains" }],
      [signup, { dim: "page", op: "is_not", values: ["/"] }],
      [signup, { dim: "page", op: "not_contains", values: ["docs"] }],
      [signup, is("outbound", "https://example.org/")],
    ];
    for (const filters of without) expect((await report(db, site, filters)).some((r) => "goal_visitors" in r), JSON.stringify(filters)).toBe(false);
    const q = { site, range: resolveRange("UTC", { period: "7d" }), filters: [signup] };
    for (const dim of ["source", "entry_page", "goal"] as const) expect((await stats.breakdown(db, q, dim, { goalVisitors: true })).some((r) => "goal_visitors" in r)).toBe(false);
  });
});

describe("reading little", () => {
  it("starts from the people who reached the goal, and looks up their own pages", async () => {
    const { db } = await testRuntime(await testDb());
    const site = await fill(db, Date.now(), VISITS);
    for (const filters of [[signup], [signup, is("country", "US")]]) {
      const asked: [string, unknown[]][] = [];
      const seen: Database = { ...db, all: ((sql: string, params: never) => (asked.push([sql, params]), db.all(sql, params))) as Database["all"] };
      await stats.breakdown(seen, { site, range: resolveRange("UTC", { period: "7d" }), filters }, "page", { goalVisitors: true });
      const [sql, params] = asked.find(([s]) => s.includes("reached"))!;
      const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params as never)).map((r) => r.detail).join("\n");
      expect(plan).toMatch(/SEARCH g USING INDEX events_site_type_ts \(site_id=\? AND type=\? AND ts>\? AND ts<\?\)/);
      expect(plan).toMatch(/SCAN r\n.*SEARCH e USING INDEX events_visitor \(site_id=\? AND visitor_id=\? AND ts>\? AND ts<\?\)/);
    }
  });
});

describe("who gets it", () => {
  type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("is in the dashboard, the API and over MCP, says when it's too low, and isn't on share links", async () => {
    const rt = await testRuntime(await testDb());
    const app = createApp(() => rt);
    const call = async (path: string, init: { cookie?: string; key?: string; body?: unknown; method?: string } = {}) => {
      const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.cookie && { Cookie: init.cookie }), ...(init.key && { Authorization: `Bearer ${init.key}` }) };
      const res = await app.request(`http://openrev.test${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers, body: init.body ? JSON.stringify(init.body) : undefined });
      return { status: res.status, json: (await res.json()) as Json, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
    };
    const { cookie } = await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    await fill(rt.db, Date.now(), VISITS);
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) SELECT ?, id, 'owner', 1 FROM users", [ID]);
    const { key } = (await call("/api/account/tokens", { cookie, body: { name: "t" } })).json;
    const ask = "period=7d&filter_goal=signup";
    const seen = (rows: Json[]) => Object.fromEntries(rows.map((r) => [r.value, r.goal_visitors]));
    const expected = { "/": 3, "/pricing": 3, "/docs": 0, "/welcome": 0 };
    const mcp = async (args: Json) => {
      const { result } = (await call("/mcp", { key, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_breakdown", arguments: { websiteId: ID, period: "7d", dimension: "page", ...args } } } })).json;
      return JSON.parse(result.content[0].text);
    };
    const filters = [{ dim: "goal", op: "is", values: ["signup"] }];

    for (const cookieless of [false, true]) {
      const set = await call(`/api/sites/${ID}`, { cookie, method: "PATCH", body: { settings: { cookieless, shareSections: ["dashboard"] } } });
      expect(set.status).toBe(200);
      const dash = await call(`/api/sites/${ID}/stats/breakdown/page?${ask}`, { cookie });
      const v1 = await call(`/api/v1/analytics/pages?websiteId=${ID}&${ask}`, { key });
      const tool = await mcp({ filters });
      for (const [body, rows] of [[dash.json, dash.json.rows], [v1.json, v1.json.data], [tool, tool.rows]]) expect([body.cookieless, seen(rows)]).toEqual([cookieless, expected]);
    }

    // Without a goal, there's no number and nothing to say about it.
    for (const body of [(await call(`/api/sites/${ID}/stats/breakdown/page?period=7d`, { cookie })).json, (await call(`/api/v1/analytics/pages?websiteId=${ID}&period=7d`, { key })).json, await mcp({})]) {
      expect(JSON.stringify(body)).toContain("/pricing");
      expect(JSON.stringify(body)).not.toMatch(/goal_visitors|cookieless/);
    }

    const { share_token: token } = (await call(`/api/sites/${ID}/share`, { cookie, body: { enabled: true } })).json;
    const shared = await call(`/api/share/${token}/stats/breakdown/page?${ask}`);
    expect(shared.json.rows.map((r: Json) => r.value).sort()).toEqual(["/", "/docs", "/pricing", "/welcome"]);
    expect(JSON.stringify(shared.json)).not.toMatch(/goal_visitors|cookieless/);
  });
});
