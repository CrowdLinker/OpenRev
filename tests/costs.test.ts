import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { costBetween, dayNumber, isDay, monthStart, positionOf } from "../src/server/lib/cost-days";
import { ratesOn } from "../src/server/lib/fx-history";
import { resolveRange } from "../src/server/lib/time";
import { convertWaitingCosts, deleteCosts, listCosts, mayBeSame, parseCost, recomputeCosts, saveCosts, updateCost } from "../src/server/services/costs";
import { ingestEvent, type RequestMeta } from "../src/server/services/ingest";
import { getSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const BASE = "http://openrev.test";
const NOW = Date.parse("2026-06-20T15:00:00Z");

/** Days of a cost, from the start of `from` to the end of `to`. */
const between = (c: Parameters<typeof costBetween>[0], amount: number, from: string, to: string) => costBetween(c, amount, dayNumber(from), dayNumber(to) + 1);

describe("spreading a cost over its days", () => {
  it("adds up to the cent however the days are cut", () => {
    const c = { day_from: "2026-01-01", day_to: "2026-01-07", monthly: 0 };
    const days = Array.from({ length: 7 }, (_, i) => between(c, 1000, `2026-01-0${i + 1}`, `2026-01-0${i + 1}`));
    expect(days.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(Math.max(...days) - Math.min(...days)).toBeLessThanOrEqual(1);
    expect(between(c, 1000, "2025-01-01", "2027-01-01")).toBe(1000);
    expect(between(c, 1000, "2026-01-08", "2026-02-01")).toBe(0);
  });

  it("counts a monthly cost once a month, also when it starts on the 31st", () => {
    const c = { day_from: "2026-01-31", day_to: null, monthly: 1 };
    expect([0, 1, 2, 3].map((k) => new Date(monthStart("2026-01-31", k) * 86_400_000).toISOString().slice(0, 10))).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    expect(between(c, 3000, "2026-01-31", "2026-02-27")).toBe(3000);
    expect(between(c, 3000, "2026-01-31", "2026-04-29")).toBe(9000);
    expect(between(c, 3000, "2020-01-01", "2026-01-30")).toBe(0);
    // Years in, the month still starts where it should.
    const old = { day_from: "2016-03-01", day_to: null, monthly: 1 };
    expect(between(old, 3000, "2026-05-01", "2026-05-31")).toBe(3000);
    // The last month is only paid up to the last day.
    expect(between({ day_from: "2026-04-01", day_to: "2026-04-15", monthly: 1 }, 3000, "2026-01-01", "2026-12-31")).toBe(1500);
  });

  it("puts instants on the website's days, also when the clocks change", () => {
    const tz = "America/New_York";
    expect(positionOf(tz, Date.parse("2026-03-08T05:00:00Z"))).toBe(dayNumber("2026-03-08"));
    // 8 March has 23 hours there: noon is 11 hours in.
    expect(positionOf(tz, Date.parse("2026-03-08T16:00:00Z"))).toBeCloseTo(dayNumber("2026-03-08") + 11 / 23, 6);
    expect(positionOf(tz, Date.parse("2026-03-09T04:00:00Z"))).toBe(dayNumber("2026-03-09"));
  });

  it("only takes real dates", () => {
    expect(["2026-02-28", "2028-02-29"].every(isDay)).toBe(true);
    expect(["2026-02-30", "2026-2-3", "20260203", "", null, 20260203].some(isDay)).toBe(false);
  });
});

describe("reading one cost", () => {
  const site = { currency: "EUR" };
  it("uses the website's currency and the names visits have", () => {
    expect(parseCost(site, { amount: "12.50", date: "2026-05-01", source: "google", channel: "paid search" })).toMatchObject({
      amount: 1250, currency: "EUR", day_from: "2026-05-01", day_to: "2026-05-01", source: "Google", channel: "Paid Search", monthly: 0,
    });
    expect(parseCost(site, { amount: 500, currency: "jpy", from: "2026-05-01", repeat: "monthly", campaign: "spring" })).toMatchObject({ amount: 500, currency: "JPY", day_to: null, monthly: 1 });
  });

  it.each([
    [{ date: "2026-05-01", source: "x" }, /amount/],
    [{ amount: null, date: "2026-05-01", source: "x" }, /amount/],
    [{ amount: true, date: "2026-05-01", source: "x" }, /amount/],
    [{ amount: -1, date: "2026-05-01", source: "x" }, /amount/],
    [{ amount: 1, source: "x" }, /day/],
    [{ amount: 1, date: "2026-02-30", source: "x" }, /day/],
    [{ amount: 1, from: "2026-05-02", to: "2026-05-01", source: "x" }, /before/],
    [{ amount: 1, date: "2026-05-01" }, /what the cost was for/],
    [{ amount: 1, date: "2026-05-01", channel: "Billboards" }, /channel/],
    [{ amount: 1, date: "2026-05-01", source: "x", currency: "EURO" }, /currency/],
    [{ amount: 1, date: "2026-05-01", source: "x", repeat: "weekly" }, /repeat/],
    [{ amount: 1, date: "2026-05-01", source: "x", clicks: -2 }, /clicks/],
    ["12", /object/],
  ])("refuses %j", (input, message) => {
    expect(() => parseCost(site, input)).toThrow(message);
  });

  it("knows when two costs may be the same money", () => {
    const cost = (c: object) => parseCost(site, { amount: 1, date: "2026-05-01", ...c });
    expect(mayBeSame(cost({ source: "Google" }), cost({ source: "google", campaign: "brand" }))).toBe(true);
    expect(mayBeSame(cost({ source: "Google", campaign: "a" }), cost({ source: "Google", campaign: "b" }))).toBe(false);
    expect(mayBeSame(cost({ source: "Google" }), cost({ source: "Bing" }))).toBe(false);
    expect(mayBeSame(cost({ channel: "Paid Search" }), cost({ channel: "Paid Search", source: "Google" }))).toBe(false);
    expect(mayBeSame(cost({ channel: "Paid Search" }), cost({ channel: "Paid Search" }))).toBe(true);
    expect(mayBeSame(cost({ source: "Google", name: "Ads" }), cost({ source: "Google", name: "Agency" }))).toBe(false);
    expect(mayBeSame(cost({ source: "Google" }), cost({ source: "Google", date: "2026-05-02" }))).toBe(false);
    expect(mayBeSame(cost({ source: "Google" }), cost({ source: "Google", date: undefined, from: "2026-04-15", repeat: "monthly" }))).toBe(true);
  });
});

const meta: RequestMeta = {
  ip: "1.2.3.4",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  geo: { country: "US", city: "", region: "" },
};

describe.each(DATABASES)("costs (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let siteId = "";
  let site: Site;
  let key = "";
  let blindKey = "";

  function client(token?: string) {
    let cookie = "";
    return async (path: string, body?: unknown, method?: string) => {
      const res = await app.request(BASE + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
      return { status: res.status, json: (await res.json().catch(() => null)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
  }
  const owner = client();
  const viewer = client();
  const blind = client();
  const mcp = async (token: string, name: string, args: object) => {
    const r = await client(token)("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const result = r.json.result;
    return { error: !!result?.isError || !!r.json.error, text: (result?.content?.[0]?.text ?? r.json.error?.message ?? "") as string };
  };
  const save = (costs: object[], opts: Partial<Parameters<typeof saveCosts>[3]> = {}) => saveCosts(rt, site, costs, { origin: "api", now: NOW, ...opts });
  const all = async () => (await listCosts(rt.db, site, resolveRange(site.timezone, { period: "custom", from: "2020-01-01", to: "2026-12-31" }, NOW), { now: NOW, limit: 500 })).costs;
  const member = async (who: ReturnType<typeof client>, email: string, role: string, canSeeRevenue: boolean) => {
    await who("/api/auth/signup", { email, password: "supersecret", name: email });
    const id = (await rt.db.first<{ id: string }>("SELECT id FROM users WHERE email = ?", [email]))!.id;
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, ?, ?)", [siteId, id, role, canSeeRevenue ? 1 : 0, 1]);
    return id;
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await owner("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    siteId = (await owner("/api/sites", { domain: "example.com" })).json.site.id;
    key = (await owner(`/api/sites/${siteId}/keys`, { name: "app" })).json.key;
    await owner("/api/admin/settings", { signupEnabled: true }, "PATCH");
    await member(viewer, "viewer@example.com", "viewer", true);
    await member(blind, "blind@example.com", "admin", false);
    blindKey = (await blind(`/api/sites/${siteId}/keys`, { name: "blind" })).json.key;
    site = (await getSite(rt.db, siteId))!;
  });

  beforeEach(async () => {
    vi.stubGlobal("fetch", async () => new Response("no network in tests", { status: 503 }));
    await rt.db.run("DELETE FROM costs");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("saves a cost once, however often it's sent", async () => {
    const cost = { amount: 100, date: "2026-06-01", source: "google", campaign: "brand", channel: "Paid Search" };
    expect((await save([cost]))[0].status).toBe("created");
    expect((await save([cost]))[0].status).toBe("unchanged");
    // A late correction replaces the amount, and the cost keeps its id.
    const [{ id }] = await all();
    expect(await save([{ ...cost, amount: 90 }])).toEqual([{ index: 0, status: "updated", id }]);
    expect((await all()).map((c) => [c.id, c.amount])).toEqual([[id, 9000]]);
  });

  it("follows a cost with an id to other days", async () => {
    await save([{ id: "inv-1", amount: 100, date: "2026-01-01", source: "Newsletter" }]);
    expect((await save([{ id: "inv-1", amount: 100, date: "2026-06-01", source: "Newsletter" }]))[0].status).toBe("updated");
    expect((await all()).map((c) => c.from)).toEqual(["2026-06-01"]);
  });

  it("asks before the same money counts twice", async () => {
    await save([{ amount: 300, from: "2026-06-01", to: "2026-06-30", source: "Google" }], { origin: "manual" });
    const day = { id: "g:1", amount: 10, date: "2026-06-05", source: "Google", campaign: "brand" };
    const [conflict] = await save([day], { origin: "assistant" });
    expect(conflict).toMatchObject({ status: "conflict", conflict: { amount: 30000, origin: "manual" } });
    expect(await all()).toHaveLength(1);
    expect((await save([day], { onConflict: "keep" }))[0].status).toBe("created");
    expect(await all()).toHaveLength(2);
    // Accepted once: a correction isn't asked about again.
    expect((await save([{ ...day, amount: 12 }]))[0].status).toBe("updated");
    await rt.db.run("DELETE FROM costs WHERE external_id IS NOT NULL");
    expect((await save([day], { onConflict: "replace" }))[0].status).toBe("created");
    expect((await all()).map((c) => c.campaign)).toEqual(["brand"]);
  });

  it("asks someone who types the same cost again, and can keep both", async () => {
    const cost = { amount: 50, date: "2026-06-01", source: "Newsletter" };
    await save([cost], { origin: "manual" });
    expect((await save([cost], { origin: "manual" }))[0].status).toBe("conflict");
    expect((await save([cost], { origin: "manual", onConflict: "keep" }))[0].status).toBe("created");
    expect(await all()).toHaveLength(2);
  });

  it("tells costs in one request apart", async () => {
    const cost = { amount: 50, date: "2026-06-01", source: "Google", campaign: "sale" };
    expect((await save([cost, cost])).map((r) => [r.status, r.conflict_index])).toEqual([["created", undefined], ["conflict", 0]]);
    // Sent again: the second one still isn't a correction of the first.
    expect((await save([cost, { ...cost, amount: 30 }])).map((r) => r.status)).toEqual(["unchanged", "conflict"]);
    // Two ad campaigns whose links carry the same tag, with an id each.
    await rt.db.run("DELETE FROM costs");
    const two = [{ ...cost, id: "a" }, { ...cost, id: "b" }];
    expect((await save(two)).map((r) => r.status)).toEqual(["created", "created"]);
    expect((await save(two.map((c) => ({ ...c, amount: 60 })))).map((r) => r.status)).toEqual(["updated", "updated"]);
    expect((await save([{ amount: "x" }, { ...cost, date: "2026-06-02" }])).map((r) => r.status)).toEqual(["error", "created"]);
  });

  it("refuses an id that's used twice in one request", async () => {
    const cost = { id: "77", amount: 10, date: "2026-06-01", source: "Google" };
    const results = await save([cost, { ...cost, date: "2026-06-02", amount: 20 }]);
    expect(results.map((r) => r.status)).toEqual(["created", "error"]);
    expect((await all()).map((c) => c.amount)).toEqual([1000]);
  });

  it("says how much a replacement would delete", async () => {
    await save(Array.from({ length: 5 }, (_, i) => ({ id: `d${i}`, amount: 100, date: `2026-06-0${i + 1}`, source: "Google" })));
    const month = { amount: 50, from: "2026-05-15", to: "2026-06-30", source: "Google" };
    expect((await save([month]))[0]).toMatchObject({ status: "conflict", conflict_count: 5, conflict_total: 50000 });
    await save([month], { onConflict: "replace" });
    expect((await all()).map((c) => c.amount)).toEqual([5000]);
  });

  it("can be sent again with keep, any number of times", async () => {
    const cost = { amount: 50, date: "2026-06-01", source: "Google" };
    const list = [cost, cost, { ...cost, amount: 5 }];
    for (let i = 0; i < 3; i++) await save(list, { onConflict: "keep" });
    expect((await all()).map((c) => c.amount).sort((a, b) => a - b)).toEqual([500, 5000, 5000]);
    // Once kept, they aren't asked about again either.
    expect((await save(list)).map((r) => r.status)).toEqual(["unchanged", "unchanged", "unchanged"]);
  });

  it("isn't fooled by channels it filled in itself", async () => {
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, utm_campaign) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["s-pmax", siteId, "v-pmax", NOW - 1000, NOW, "Display", "Google", "pmax"]);
    await save([{ amount: 3000, from: "2026-06-01", to: "2026-06-30", source: "Google", campaign: "pmax" }]);
    expect((await all())[0]).toMatchObject({ channel: "Display", channel_auto: true });
    expect((await save([{ amount: 5, date: "2026-06-03", source: "Google" }]))[0].status).toBe("conflict");
    expect((await save([{ amount: 5, date: "2026-06-03", source: "Google", channel: "Paid Search" }]))[0].status).toBe("conflict");
    await rt.db.run("DELETE FROM sessions WHERE id = 's-pmax'");
  });

  it("counts costs from before the first visit in All time", async () => {
    await save([{ amount: 7, date: "2021-03-01", source: "Google" }]);
    const { total } = await listCosts(rt.db, site, resolveRange(site.timezone, { period: "all" }, NOW, NOW - 86_400_000), { now: NOW });
    expect(total).toBe(700);
  });

  it("saves nothing in a dry run", async () => {
    expect(await save([{ amount: 1, date: "2026-06-01", source: "Google" }], { dryRun: true })).toEqual([{ index: 0, status: "created" }]);
    expect(await all()).toEqual([]);
  });

  it("saves a full file", async () => {
    const costs = Array.from({ length: 5000 }, (_, i) => ({ id: `c${i}`, amount: 1, date: "2026-06-01", source: "Google", campaign: `c${i}` }));
    expect(new Set((await save(costs)).map((r) => r.status))).toEqual(new Set(["created"]));
    expect(new Set((await save(costs)).map((r) => r.status))).toEqual(new Set(["unchanged"]));
    expect(Number((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM costs"))!.n)).toBe(5000);
  });

  it("changes a cost, field by field", async () => {
    const [{ id }] = await save([{ amount: 100, date: "2026-06-01", source: "Google", campaign: "brand" }]);
    const edit = (patch: object, onConflict?: "replace" | "keep") => updateCost(rt, site, id!, patch as Record<string, unknown>, { now: NOW, onConflict });
    await edit({ amount: 80 });
    await edit({ date: "2026-06-10" });
    expect((await all())[0]).toMatchObject({ id, amount: 8000, from: "2026-06-10", to: "2026-06-10", campaign: "brand" });
    await edit({ repeat: "monthly" });
    expect((await all())[0]).toMatchObject({ from: "2026-06-10", to: null, repeat: "monthly" });
    await edit({ repeat: null });
    expect((await all())[0]).toMatchObject({ from: "2026-06-10", to: "2026-06-10", repeat: null });
    await edit({ from: "2026-06-01", to: "2026-06-30", campaign: "" });
    expect((await all())[0]).toMatchObject({ from: "2026-06-01", to: "2026-06-30", campaign: null });
    await save([{ amount: 5, date: "2026-07-05", source: "Google" }]);
    expect(await edit({ to: "2026-07-31" })).toMatchObject({ status: "conflict", conflict: { amount: 500 } });
    expect(await edit({ to: "2026-07-31" }, "replace")).toMatchObject({ status: "updated" });
    expect(await all()).toHaveLength(1);
    await expect(edit({ amount: "a lot" })).rejects.toThrow(/amount/);
    expect(await updateCost(rt, site, "nope", { amount: 1 })).toBeNull();
  });

  it("lists the part of each cost that falls in the range, never of days to come", async () => {
    await save([
      { amount: 300, from: "2026-06-01", to: "2026-06-30", source: "Google" },
      { amount: 31, from: "2026-05-01", repeat: "monthly", source: "Podcast" },
    ]);
    const june = resolveRange(site.timezone, { period: "custom", from: "2026-06-01", to: "2026-06-30" }, NOW);
    const { costs, total, count } = await listCosts(rt.db, site, june, { now: NOW });
    // The 20th is today: 20 of June's 30 days.
    expect(costs.map((c) => [c.source, c.in_range])).toEqual([["Google", 20000], ["Podcast", Math.round((3100 * 20) / 30)]]);
    expect([count, total]).toEqual([2, 20000 + 2067]);
  });

  it("fills in the channel from the visits", async () => {
    await ingestEvent(rt, { type: "pageview", websiteId: siteId, href: "https://example.com/?utm_source=partner&utm_medium=affiliate&utm_campaign=june", visitorId: "visitor-aaaa-0000", sessionId: "session-aaaa-0000" }, meta);
    await save([{ amount: 1, date: "2026-06-01", campaign: "June" }, { amount: 1, date: "2026-06-01", source: "Google" }, { amount: 1, date: "2026-06-01", source: "Flyers" }], { now: Date.now() });
    expect(Object.fromEntries((await all()).map((c) => [c.source ?? c.campaign, c.channel]))).toEqual({ June: "Affiliate", Google: "Paid Search", Flyers: null });
  });

  it("converts at the rate of the cost's day, and again when the website's currency changes", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      asked.push(String(url));
      if (!String(url).includes("..")) return new Response("{}", { status: 503 });
      // Friday's rate stands for the weekend.
      return Response.json({ rates: { "2026-03-06": { EUR: 0.8, GBP: 0.5 } } });
    });
    const [{ id }] = await save([{ amount: 80, currency: "EUR", date: "2026-03-08", source: "Google" }]);
    expect((await all())[0]).toMatchObject({ amount: 8000, currency: "EUR", cost: 10000 });
    expect(asked.some((u) => u.includes("2026-03-01..2026-03-08"))).toBe(true);
    const gbp = { ...site, currency: "GBP" };
    // Read before it's converted: already in the new currency, at today's rate.
    const before = await listCosts(rt.db, gbp, resolveRange(site.timezone, { period: "all" }, NOW), { now: NOW });
    expect(before.total).toBeGreaterThan(5000);
    expect(before.total).not.toBe(10000);
    await recomputeCosts(rt, gbp);
    expect(await rt.db.first("SELECT cost, cost_currency FROM costs WHERE id = ?", [id!])).toMatchObject({ cost: 5000, cost_currency: "GBP" });
    const rates = await ratesOn(rt.db, ["2026-03-08", "2026-05-01"], fetch, NOW);
    expect(rates("2026-03-08").EUR).toBe(0.8);
    // Nothing known near that day: today's rate, not one of two months before.
    expect(rates("2026-05-01").EUR).not.toBe(0.8);
  });

  it("converts again when a day's rate couldn't be fetched", async () => {
    const cost = { amount: 80, currency: "EUR", date: "2026-03-07", source: "Bing" };
    const amount = () => rt.db.first<{ cost: number }>("SELECT cost, cost_currency FROM costs WHERE site_id = ?", [siteId]);
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    await save([cost]);
    expect((await amount())!.cost).not.toBe(10000);
    // Still down: it goes on waiting
    await convertWaitingCosts(rt);
    expect(await amount()).toMatchObject({ cost_currency: "" });
    vi.stubGlobal("fetch", async (url: string) => (String(url).includes("..") ? Response.json({ rates: { "2026-03-06": { EUR: 0.8 } } }) : new Response("no", { status: 503 })));
    await convertWaitingCosts(rt);
    expect(await amount()).toMatchObject({ cost: 10000, cost_currency: "USD" });
    expect(await save([cost])).toMatchObject([{ status: "unchanged" }]);
  });

  it("says what's in the way in the website's currency", async () => {
    await save([{ amount: 100, from: "2026-05-01", to: "2026-05-31", source: "Google" }]);
    const gbp = { ...(await getSite(rt.db, siteId))!, currency: "GBP" };
    const [r] = await saveCosts(rt, gbp, [{ amount: 1, date: "2026-05-02", source: "Google" }], { origin: "api", now: NOW });
    expect(r.status).toBe("conflict");
    expect(r.conflict_total).toBeLessThan(10000);
    expect(r.conflict!.cost).toBe(r.conflict_total);
    const [bing] = await save([{ amount: 1, date: "2026-05-02", source: "Bing" }]);
    expect(await updateCost(rt, gbp, bing.id!, { source: "Google" }, { now: NOW })).toMatchObject({ status: "conflict", conflict_total: r.conflict_total });
  });

  it("sees the costs someone else saves at the same moment", async () => {
    const site = (await getSite(rt.db, siteId))!;
    // Another request saves after this one has read what's there.
    const during = (other: () => Promise<unknown>): Runtime => {
      let once = true;
      return { ...rt, db: { ...rt.db, batch: async (list) => (once && ((once = false), await other()), rt.db.batch(list)) } };
    };
    const month = { amount: 100, from: "2026-06-01", to: "2026-06-30", source: "Google" };
    const part = { amount: 30, from: "2026-06-15", to: "2026-06-20", source: "Google" };
    expect(await saveCosts(during(() => save([month])), site, [part], { origin: "api", now: NOW })).toMatchObject([{ status: "conflict", conflict_total: 10000 }]);
    // The same new cost twice at once: both get the id it has.
    const bing = { ...month, source: "Bing" };
    let first: string | undefined;
    const [second] = await saveCosts(during(async () => (first = (await save([bing]))[0].id)), site, [bing], { origin: "api", now: NOW });
    expect(second).toMatchObject({ status: "unchanged", id: first });
    // Changing one, too
    const [reddit] = await save([{ ...part, source: "Reddit" }]);
    expect(await updateCost(during(() => save([{ ...part, source: "Quora" }])), site, reddit.id!, { source: "Quora" }, { now: NOW })).toMatchObject({ status: "conflict" });
    expect((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM costs WHERE site_id = ?", [siteId]))!.n).toBe(4);
    // The cost that is changed gets deleted: the one it would have replaced stays.
    const [vimeo] = await save([{ ...part, source: "Vimeo" }]);
    await save([{ ...part, source: "Twitch" }]);
    expect(await updateCost(during(() => deleteCosts(rt.db, siteId, [vimeo.id!])), site, vimeo.id!, { source: "Twitch" }, { now: NOW, onConflict: "replace" })).toBeNull();
    expect((await all()).filter((c) => c.source === "Twitch")).toHaveLength(1);
    // Many at once
    const many = await Promise.all([1, 2, 3, 4].map((amount) => save([{ ...month, amount, source: "TikTok" , name: `n${amount}` }, { ...month, amount, source: "Yahoo", from: `2026-06-0${amount}` }])));
    expect(many.filter((r) => r[1].status === "created")).toHaveLength(1);
    expect(many.every((r) => r[0].status === "created")).toBe(true);
  });

  it("is for members who see revenue, and only admins write", async () => {
    const path = `/api/sites/${siteId}/costs`;
    const cost = { amount: 20, date: "2026-06-01", source: "Google" };
    const made = await owner(path, cost);
    expect(made.json.results[0]).toMatchObject({ status: "created" });
    const id = made.json.results[0].id;
    const listed = await viewer(`${path}?period=custom&from=2026-06-01&to=2026-06-30`);
    expect(listed.json.costs).toHaveLength(1);
    expect(listed.json.costs[0]).toMatchObject({ origin: "manual", amount: 2000 });
    expect((await viewer(path, cost)).status).toBe(403);
    expect((await viewer(`${path}/${id}`, { amount: 1 }, "PATCH")).status).toBe(403);
    expect((await viewer(`${path}/${id}`, undefined, "DELETE")).status).toBe(403);
    for (const r of [await blind(path), await blind(path, cost), await blind(`${path}/${id}`, { amount: 1 }, "PATCH"), await blind(`${path}/${id}`, undefined, "DELETE"), await blind(`/api/sites/${siteId}/export/costs`)]) {
      expect(r.status).toBe(403);
    }
    expect((await client()(path)).status).toBe(401);
    expect((await owner(`${path}/${id}`, { amount: 25 }, "PATCH")).json.result.status).toBe("updated");
    expect((await owner(`${path}/${id}`, undefined, "DELETE")).status).toBe(200);
    expect((await owner(`${path}/${id}`, undefined, "DELETE")).status).toBe(404);
  });

  it("isn't on share links", async () => {
    await owner(`/api/sites/${siteId}/costs`, { amount: 20, date: "2026-06-01", source: "Google" });
    await owner(`/api/sites/${siteId}`, { isPublic: true }, "PATCH");
    const res = await client()(`/api/sites/${siteId}/costs`);
    expect([401, 403, 404]).toContain(res.status);
    await owner(`/api/sites/${siteId}`, { isPublic: false }, "PATCH");
  });

  it("works over the API", async () => {
    const api = client(key);
    const cost = { amount: 20, date: "2026-06-01", source: "Google" };
    const made = await api("/api/v1/costs", { ...cost, id: "x-1" });
    expect(made.status).toBe(201);
    expect((await api("/api/v1/costs", { ...cost, id: "x-1" })).status).toBe(200);
    const conflict = await api("/api/v1/costs", cost);
    expect([conflict.status, conflict.json.data.conflict.external_id]).toEqual([409, "x-1"]);
    expect((await api("/api/v1/costs", { amount: 1 })).status).toBe(422);
    expect((await api("/api/v1/costs", { ...cost, on_conflict: "whatever" })).status).toBe(422);
    expect((await api("/api/v1/costs", { costs: [] })).status).toBe(422);
    expect((await api("/api/v1/costs", { costs: [{ ...cost, date: "2026-06-02" }, { amount: 1 }] })).json.data.map((r: { status: string }) => r.status)).toEqual(["created", "error"]);
    const list = await api("/api/v1/costs?period=custom&from=2026-06-01&to=2026-06-30");
    expect(list.json).toMatchObject({ status: "success", count: 2, total: 4000, currency: "USD" });
    const id = made.json.data.id;
    expect((await api(`/api/v1/costs/${id}`, { amount: 30 }, "PATCH")).json.data.status).toBe("updated");
    expect((await api(`/api/v1/costs/${id}`, undefined, "DELETE")).status).toBe(200);
    expect((await client(blindKey)("/api/v1/costs")).status).toBe(403);
    expect((await client(blindKey)("/api/v1/costs", cost)).status).toBe(403);
    const spec = (await api("/api/v1/openapi.json")).json;
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(["/costs", "/costs/{id}"]));
  });

  it("works for assistants", async () => {
    const add = await mcp(key, "add_costs", { costs: [{ id: "google-ads:1:2:2026-06-01", amount: 12.34, date: "2026-06-01", source: "Google", campaign: "brand", clicks: 5, impressions: 100 }] });
    expect(add.error).toBe(false);
    expect((await all())[0]).toMatchObject({ origin: "assistant", amount: 1234, clicks: 5, impressions: 100 });
    const list = await mcp(key, "list_costs", { period: "custom", from: "2026-06-01", to: "2026-06-30" });
    expect(list.text).toContain("google-ads:1:2:2026-06-01");
    for (const [name, args] of [["list_costs", {}], ["add_costs", { costs: [{ amount: 1, date: "2026-06-01", source: "x" }] }], ["delete_costs", { ids: ["x"] }]] as const) {
      expect((await mcp(blindKey, name, args)).error, name).toBe(true);
    }
    const [{ id }] = await all();
    expect((await mcp(key, "delete_costs", { ids: [id] })).error).toBe(false);
    expect(await all()).toEqual([]);
  });

  it("stays inside its website", async () => {
    const otherId = (await owner("/api/sites", { domain: "other.example" })).json.site.id;
    const [{ id }] = (await owner(`/api/sites/${siteId}/costs`, { amount: 20, date: "2026-06-01", source: "Google" })).json.results;
    expect((await owner(`/api/sites/${otherId}/costs/${id}`, { amount: 1 }, "PATCH")).status).toBe(404);
    expect((await owner(`/api/sites/${otherId}/costs/${id}`, undefined, "DELETE")).status).toBe(404);
    await owner(`/api/sites/${otherId}/costs`, { amount: 5, date: "2026-06-01", source: "Google" });
    await owner(`/api/sites/${otherId}`, undefined, "DELETE");
    expect(await rt.db.all("SELECT site_id FROM costs")).toEqual([{ site_id: siteId }]);
  });
});
