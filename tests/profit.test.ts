import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { buildStatsQuery } from "../src/server/routes/helpers";
import { setByHand, undoByHand } from "../src/server/services/by-hand";
import { saveCosts } from "../src/server/services/costs";
import { profitReport, type ProfitGroup } from "../src/server/services/profit";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { fullRuntime, rollUpAll } from "./rollup-data";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const BASE = "http://openrev.test";
const at = (day: string) => Date.parse(`${day}T12:00:00Z`);

describe.each(DATABASES)("profit (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let site: Site;
  let key = "";
  let blindKey = "";
  let share = "";
  let nth = 0;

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
  const blind = client();

  const visit = async (visitor: string, day: string, v: { channel?: string; source?: string; campaign?: string; country?: string } = {}) => {
    const id = `s${nth++}`;
    await rt.db.run(
      "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, utm_campaign, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, site.id, visitor, at(day) - 1000, at(day), v.channel ?? "Paid Search", v.source ?? "Google", v.campaign ?? null, v.country ?? "US"],
    );
    return id;
  };
  const pay = (visitor: string, day: string, amount: number, session: string | null, type = "new", first = session) =>
    rt.db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, visitor_id, ts, type, amount, currency, revenue, revenue_currency, first_session_id, last_session_id, touch_session_id, created_at)
       VALUES (?, ?, 'api', ?, ?, ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?, ?)`,
      [`p${nth}`, site.id, `t${nth++}`, visitor, at(day), type, amount, amount, first, session, session, at(day)],
    );
  const cost = (c: object) => saveCosts(rt, site, [c], { origin: "api" });
  const report = async (group: ProfitGroup, query: Record<string, string> = {}) =>
    profitReport(rt.db, await buildStatsQuery(rt.db, site, { from: "2026-06-01", to: "2026-06-30", ...query }, { revenue: true }), group);

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await owner("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    const id = (await owner("/api/sites", { domain: "example.com" })).json.site.id;
    key = (await owner(`/api/sites/${id}/keys`, { name: "app" })).json.key;
    share = (await owner(`/api/sites/${id}/share`, { enabled: true })).json.share_token ?? (await getSite(rt.db, id))!.share_token;
    await owner("/api/admin/settings", { signupEnabled: true }, "PATCH");
    await blind("/api/auth/signup", { email: "blind@example.com", password: "supersecret", name: "Blind" });
    const blindId = (await rt.db.first<{ id: string }>("SELECT id FROM users WHERE email = 'blind@example.com'"))!.id;
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, 'admin', 0, 1)", [id, blindId]);
    blindKey = (await blind(`/api/sites/${id}/keys`, { name: "blind" })).json.key;
    site = (await getSite(rt.db, id))!;
  });
  beforeEach(async () => {
    for (const t of ["costs", "payments", "sessions"]) await rt.db.run(`DELETE FROM ${t}`);
  });

  it("puts costs next to revenue, first payments and renewals apart", async () => {
    const a = await visit("a", "2026-06-02");
    await pay("a", "2026-06-02", 3000, a);
    await pay("a", "2026-06-20", 1000, a, "renewal");
    await pay("a", "2026-06-21", -500, a, "refund");
    await cost({ amount: 10, from: "2026-06-01", to: "2026-06-30", channel: "Paid Search", source: "Google" });
    const { rows, totals } = await report("channel");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      value: "Paid Search", visitors: 1, cost: 1000, revenue: 3500, new_revenue: 3000, renewal_revenue: 1000, refunds: 500, profit: 2500, roas: 3.5, new_roas: 3,
      new_customers: 1, cost_per_customer: 1000, note: null,
    });
    expect(totals).toMatchObject({ cost: 1000, revenue: 3500, profit: 2500 });
  });

  it("credits money whose source was set by hand to that source, and never as a visitor", async () => {
    const a = await visit("a", "2026-06-02", { channel: "Referral", source: "blog.example" });
    await pay("a", "2026-06-02", 1000, a);
    await pay("nobody", "2026-06-10", 4000, null);
    await pay("nobody", "2026-06-24", 500, null, "renewal");
    await pay("else", "2026-06-11", 700, null);
    await rt.db.run("UPDATE payments SET visitor_id = NULL, customer_id = 'c1' WHERE visitor_id = 'nobody'");
    await rt.db.run("UPDATE payments SET visitor_id = NULL, customer_id = 'c2' WHERE visitor_id = 'else'");
    const ids = (await rt.db.all<{ id: string }>("SELECT id FROM payments WHERE customer_id IS NOT NULL ORDER BY ts")).map((r) => r.id);
    await cost({ amount: 15, from: "2026-06-01", to: "2026-06-30", source: "my podcast" });
    const of = async (group: ProfitGroup, query = {}) => (await report(group, query)).rows;
    const before = await of("source");
    expect(before.find((r) => r.cost)).toMatchObject({ value: "my podcast", revenue: 0, note: "costs_without_visits" });

    // The first sale's source is named: the customer's renewal follows. The other customer never bought on the website.
    await setByHand(rt, site, ids[0], { source: "My podcast" });
    await setByHand(rt, site, ids[1], { outside: true });
    const rows = await of("source");
    expect(rows.find((r) => r.cost)).toMatchObject({
      visitors: 0, cost: 1500, revenue: 4500, new_revenue: 4000, renewal_revenue: 500, profit: 3000, new_customers: 1, cost_per_customer: 1500, paid_back: 3, payback_days: 0, note: null,
    });
    expect(rows.find((r) => r.value === "__unattributed__")).toMatchObject({ revenue: 700, visitors: 0 });
    expect(rows.find((r) => r.value === "blog.example")).toMatchObject({ revenue: 1000, visitors: 1 });
    for (const group of ["channel", "utm_campaign"] as const) expect((await of(group)).reduce((sum, r) => sum + r.visitors, 0), group).toBe(1);
    // Also when filtering by it, and it isn't a visit that was deleted.
    expect((await report("source", { filters: JSON.stringify([{ dim: "source", op: "is", values: ["my podcast"] }]) })).totals).toMatchObject({ cost: 1500, revenue: 4500, new_customers: 1 });
    expect((await report("source")).deleted_visits_revenue).toBe(0);

    await undoByHand(rt, site, ids[0]);
    await undoByHand(rt, site, ids[1]);
    expect(await of("source")).toEqual(before);
  });

  it("says when a subscription has paid its cost back, also after the period", async () => {
    const a = await visit("a", "2026-06-02");
    await pay("a", "2026-06-02", 1000, a);
    await pay("a", "2026-07-02", 1000, a, "renewal");
    await pay("a", "2026-08-01", 1000, a, "renewal");
    // Won before the period: their renewal is revenue in June, but doesn't pay June's costs back.
    const old = await visit("old", "2026-05-01");
    await pay("old", "2026-05-01", 9000, old);
    await pay("old", "2026-06-01", 9000, old, "renewal");
    await cost({ amount: 25, date: "2026-06-02", channel: "Paid Search", source: "Google" });
    const [r] = (await report("channel")).rows;
    expect(r).toMatchObject({ revenue: 10000, new_customers: 1, new_customers_revenue: 3000, paid_back: 1.2, payback_days: 60 });
    await cost({ amount: 15, date: "2026-06-03", channel: "Paid Search", source: "Google" });
    expect((await report("channel")).rows[0]).toMatchObject({ paid_back: 0.75, payback_days: null });
  });

  it("counts what customers have paid up to now, not payments dated later", async () => {
    await cost({ amount: 15, date: "2026-06-02", channel: "Paid Search" });
    const s = await visit("ann", "2026-06-02");
    await pay("ann", "2026-06-02", 1000, s);
    await pay("ann", "2026-07-02", 1000, s, "renewal");
    const q = await buildStatsQuery(rt.db, site, { from: "2026-06-01", to: "2026-06-30" }, { revenue: true });
    const on = async (day: string) => (await profitReport(rt.db, q, "channel", { now: at(day) })).totals;
    expect(await on("2026-06-20")).toMatchObject({ new_customers_revenue: 1000, payback_days: null });
    expect(await on("2026-07-03")).toMatchObject({ new_customers_revenue: 2000, payback_days: 30 });
  });

  it.each([["since the first payment", false], ["with older payments", true]])("gives a renewal and a refund that only name their subscription to who started it (%s)", async (_when, older) => {
    const plan = (visitor: string, sub: string) => rt.db.run("UPDATE payments SET subscription_id = ? WHERE visitor_id = ?", [sub, visitor]);
    /** These only say which subscription they're for. */
    const nameless = (visitor: string) => rt.db.run("UPDATE payments SET visitor_id = NULL, first_session_id = NULL, last_session_id = NULL, touch_session_id = NULL WHERE visitor_id = ? AND type <> 'new'", [visitor]);
    const [a, b] = [await visit("a", "2026-06-02"), await visit("b", "2026-06-03", { channel: "Email" })];
    await pay("a", "2026-06-02", 1000, a);
    await pay("a", "2026-07-02", 1000, a, "renewal");
    await pay("a", "2026-08-01", 1000, a, "renewal");
    await pay("b", "2026-06-03", 1000, b);
    await pay("b", "2026-07-03", 1000, b, "renewal");
    await pay("b", "2026-07-04", -1000, b, "refund");
    await plan("a", "sub_a");
    await plan("b", "sub_b");
    if (older) {
      // Started before the period: what it pays in it is nobody's who was won in it.
      await pay("old", "2026-05-01", 9000, await visit("old", "2026-05-01"));
      await pay("old", "2026-06-05", 9000, null, "renewal");
      await plan("old", "sub_old");
    }
    await cost({ amount: 25, date: "2026-06-02", channel: "Paid Search", source: "Google" });
    await cost({ amount: 15, date: "2026-06-02", channel: "Email" });
    const back = async () => (await report("channel")).rows.filter((r) => r.cost).map((r) => [r.value, r.new_customers, r.new_customers_revenue, r.paid_back, r.payback_days]).sort();
    const known = await back();
    expect(known).toEqual([["Email", 1, 1000, 1000 / 1500, null], ["Paid Search", 1, 3000, 1.2, 60]]);
    for (const v of ["a", "b", "old"]) await nameless(v);
    expect(await back()).toEqual(known);
    // Another provider can have the same id.
    await rt.db.run("UPDATE payments SET provider = 'stripe' WHERE visitor_id IS NULL AND subscription_id = 'sub_a'");
    expect(await back()).toEqual([known[0], ["Paid Search", 1, 1000, 0.4, null]]);
  });

  it("isn't paid back when refunds took the money away again", async () => {
    const a = await visit("a", "2026-06-02");
    await pay("a", "2026-06-02", 3000, a);
    await pay("a", "2026-06-10", -3000, a, "refund");
    await cost({ amount: 25, date: "2026-06-02", channel: "Paid Search", source: "Google" });
    expect((await report("channel")).totals).toMatchObject({ paid_back: 0, payback_days: null, new_customers: 1 });
  });

  it("keeps a source's ads apart from its free visits", async () => {
    await pay("a", "2026-06-02", 1000, await visit("a", "2026-06-02"));
    await pay("b", "2026-06-02", 7000, await visit("b", "2026-06-02", { channel: "Organic Search" }));
    await cost({ amount: 5, date: "2026-06-02", source: "Google", channel: "Paid Search" });
    const { rows } = await report("source");
    expect(rows.map((r) => [r.value, r.channel, r.cost, r.revenue, r.note])).toEqual([
      ["Google", "Paid Search", 500, 1000, null],
      ["Google", "Organic Search", 0, 7000, "revenue_without_costs"],
    ]);
  });

  it("compares a source as a whole when its cost names no channel", async () => {
    await pay("a", "2026-06-02", 1000, await visit("a", "2026-06-02", { source: "Flyers", channel: "Referral" }));
    await pay("b", "2026-06-02", 2000, await visit("b", "2026-06-02", { source: "Flyers", channel: "Other" }));
    await cost({ amount: 5, date: "2026-06-02", source: "flyers" });
    expect((await rt.db.first<{ channel: string | null }>("SELECT channel FROM costs"))!.channel).toBeNull();
    expect((await report("source")).rows.map((r) => [r.value, r.channel, r.cost, r.revenue])).toEqual([["Flyers", null, 500, 3000]]);
  });

  it("matches campaigns whatever their case, and says what doesn't match", async () => {
    await pay("a", "2026-06-02", 1000, await visit("a", "2026-06-02", { campaign: "Spring_Sale" }));
    await visit("b", "2026-06-02", { campaign: "awareness" });
    await pay("c", "2026-06-02", 400, null);
    for (const [campaign, amount] of [["spring_sale", 3], ["awareness", 2], ["typo", 1]] as const) await cost({ amount, date: "2026-06-02", source: "Google", campaign });
    expect((await report("utm_campaign")).rows.map((r) => [r.value.toLowerCase(), r.cost, r.revenue, r.note])).toEqual([
      ["spring_sale", 300, 1000, null],
      ["awareness", 200, 0, "costs_without_revenue"],
      ["typo", 100, 0, "costs_without_visits"],
      ["__unattributed__", 0, 400, "revenue_without_costs"],
    ]);
  });

  it("doesn't compare costs and revenue that only share having no campaign", async () => {
    await pay("a", "2026-06-02", 9000, await visit("a", "2026-06-02", { channel: "Organic Search" }));
    await cost({ amount: 5, date: "2026-06-02", source: "Newsletter", channel: "Email" });
    const { rows, totals } = await report("utm_campaign");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ value: "", cost: 500, revenue: 9000, roas: null, cost_per_customer: null, paid_back: null, note: "not_comparable" });
    expect(totals.roas).toBe(18);
  });

  it("follows the attribution model", async () => {
    const first = await visit("a", "2026-06-01", { channel: "Paid Social", source: "Facebook" });
    const last = await visit("a", "2026-06-05");
    await pay("a", "2026-06-05", 1000, last, "new", first);
    await cost({ amount: 5, date: "2026-06-01", source: "Facebook", channel: "Paid Social" });
    const byModel = async (attribution: string) => (await report("channel", { attribution })).rows.find((r) => r.value === "Paid Social")!;
    expect(await byModel("last_touch")).toMatchObject({ revenue: 0, new_customers: 0 });
    expect(await byModel("first_touch")).toMatchObject({ revenue: 1000, new_customers: 1, cost_per_customer: 500 });
    expect((await report("channel", { attribution: "first_touch" })).attribution).toBe("first_touch");
  });

  it("filters costs by what they know, and leaves them out otherwise", async () => {
    await pay("a", "2026-06-02", 1000, await visit("a", "2026-06-02"));
    await cost({ amount: 5, date: "2026-06-02", source: "Google", channel: "Paid Search" });
    await cost({ amount: 7, date: "2026-06-02", source: "Facebook", channel: "Paid Social" });
    const filters = (dim: string, op: string, value: string) => ({ filters: JSON.stringify([{ dim, op, values: [value] }]) });
    expect((await report("channel", filters("channel", "is", "Paid Social"))).totals).toMatchObject({ cost: 700, revenue: 0 });
    expect((await report("channel", filters("source", "is_not", "Google"))).totals.cost).toBe(700);
    expect((await report("channel", filters("source", "contains", "goo"))).totals).toMatchObject({ cost: 500, revenue: 1000 });
    const country = await report("channel", filters("country", "is", "US"));
    expect(country).toMatchObject({ costs_included: false, unmatched_filters: ["country"], totals: { cost: 0, revenue: 1000, roas: null } });
    expect(country.rows[0].note).toBeNull();
  });

  it("counts only customers whose first payment is a new sale", async () => {
    // Known from before the payments were connected
    await pay("old", "2026-06-03", 5000, await visit("old", "2026-06-03"), "renewal");
    await pay("gone", "2026-06-04", -2000, await visit("gone", "2026-06-04"), "refund");
    // Won in May, buys again
    await pay("again", "2026-05-02", 1000, await visit("again", "2026-05-02"));
    await pay("again", "2026-06-05", 900, await visit("again", "2026-06-05"));
    // Without a visitor: known by customer id or email, or not at all
    for (const [i, c, e, day] of [[1, "c1", null, "2026-06-06"], [2, "c1", null, "2026-06-16"], [3, null, "x@example.com", "2026-06-06"], [4, null, "x@example.com", "2026-06-16"], [5, null, null, "2026-06-06"]] as const) {
      await pay("tmp", day, 100, null);
      await rt.db.run("UPDATE payments SET visitor_id = NULL, customer_id = ?, email = ?, transaction_id = ? WHERE visitor_id = 'tmp'", [c, e, `lone${i}`]);
    }
    await cost({ amount: 25, date: "2026-06-02", channel: "Paid Search", source: "Google" });
    const r = await report("channel");
    expect(r.rows[0]).toMatchObject({ value: "Paid Search", new_customers: 0, cost_per_customer: null, paid_back: 0, new_revenue: 900 });
    expect(r.totals).toMatchObject({ new_customers: 3, new_customers_revenue: 500 });
  });

  it("filters costs and revenue alike, whatever the case", async () => {
    await pay("a", "2026-06-02", 1000, await visit("a", "2026-06-02", { campaign: "Spring_Sale" }));
    await visit("b", "2026-06-02", { campaign: "Autumn" });
    await cost({ amount: 5, date: "2026-06-02", source: "Google", campaign: "spring_sale" });
    await cost({ amount: 2, date: "2026-06-02", source: "Google", campaign: "autumn" });
    const by = async (op: string, value: string) => report("utm_campaign", { filters: JSON.stringify([{ dim: "utm_campaign", op, values: [value] }]) });
    expect((await by("is", "spring_sale")).totals).toMatchObject({ cost: 500, revenue: 1000 });
    expect((await by("is_not", "spring_sale")).totals).toMatchObject({ cost: 200, revenue: 0 });
    expect((await by("is", "AUTUMN")).rows[0]).toMatchObject({ visitors: 1, note: "costs_without_revenue" });
  });

  it("says what a filter leaves out because the cost doesn't name it", async () => {
    await pay("a", "2026-06-02", 1000, await visit("a", "2026-06-02", { source: "Flyers", channel: "Referral" }));
    await cost({ amount: 50, date: "2026-06-02", campaign: "flyers" });
    const by = (op: string, value: string) => report("channel", { filters: JSON.stringify([{ dim: "channel", op, values: [value] }]) });
    expect(await by("is", "Referral")).toMatchObject({ costs_included: true, costs_left_out: 5000, totals: { cost: 0, revenue: 1000 } });
    expect(await by("is_not", "Email")).toMatchObject({ costs_left_out: 5000, totals: { cost: 0 } });
    expect(await by("is", "")).toMatchObject({ costs_left_out: 0, totals: { cost: 5000, revenue: 0 } });
    expect((await report("channel")).costs_left_out).toBe(0);
  });

  it("still knows that there were visits when only their daily totals are left", async () => {
    await visit("a", "2026-06-02", { channel: "Paid Search" });
    await pay("b", "2026-06-03", 1000, await visit("b", "2026-06-03", { channel: "Email", source: "Newsletter" }));
    await cost({ amount: 25, date: "2026-06-02", source: "Google", channel: "Paid Search" });
    await cost({ amount: 5, date: "2026-06-02", source: "Typo", channel: "Paid Search" });
    const filtered = { filters: JSON.stringify([{ dim: "channel", op: "is", values: ["Paid Search"] }]) };
    const notes = async () => Promise.all([report("source"), report("source", filtered), report("channel")]).then((all) => all.map((x) => x.rows.map((r) => [r.value, r.revenue, r.note])));
    const before = await notes();
    expect(before[0].slice(0, 2)).toEqual([["Google", 0, "costs_without_revenue"], ["Typo", 0, "costs_without_visits"]]);
    await rollUpAll(await fullRuntime(rt.db), Date.parse("2026-07-10T00:00:00Z"));
    await rt.db.run("UPDATE sites SET raw_from = rolled_until");
    await rt.db.run("DELETE FROM sessions WHERE visitor_id NOT IN (SELECT visitor_id FROM payments)");
    invalidateSite(site.id);
    site = (await getSite(rt.db, site.id))!;
    try {
      expect(site.raw_from).toBeGreaterThan(at("2026-06-03"));
      expect(await notes()).toEqual(before);
    } finally {
      for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) await rt.db.run(`DELETE FROM ${table}`);
      await rt.db.run("UPDATE sites SET raw_from = NULL, rolled_until = NULL");
      invalidateSite(site.id);
      site = (await getSite(rt.db, site.id))!;
    }
  });

  it("notices ads that arrive as free visits", async () => {
    await visit("a", "2026-06-02", { channel: "Organic Search" });
    await cost({ amount: 25, date: "2026-06-02", source: "Google", channel: "Paid Search" });
    expect((await report("source")).rows[0]).toMatchObject({ value: "Google", channel: "Paid Search", note: "costs_without_visits" });
    await visit("b", "2026-06-02");
    expect((await report("source")).rows[0].note).toBe("costs_without_revenue");
  });

  it("says how much revenue lost its visit", async () => {
    const s = await visit("a", "2026-06-02");
    await pay("a", "2026-06-02", 1000, s);
    await pay("b", "2026-06-02", 300, null);
    await cost({ amount: 5, date: "2026-06-02", source: "Google", channel: "Paid Search" });
    expect((await report("channel")).deleted_visits_revenue).toBe(0);
    await rt.db.run("DELETE FROM sessions WHERE id = ?", [s]);
    const r = await report("channel");
    expect(r).toMatchObject({ deleted_visits_revenue: 1000, totals: { revenue: 1300, new_customers: 2 } });
    expect(r.rows.find((x) => x.value === "__unattributed__")).toMatchObject({ revenue: 1300 });
  });

  it("names the attribution model it used", async () => {
    expect((await report("channel", { attribution: "linear" })).attribution).toBe("last_non_direct");
  });

  it("has totals that don't depend on the grouping", async () => {
    await pay("a", "2026-06-02", 1000, await visit("a", "2026-06-02", { campaign: "x" }));
    await pay("b", "2026-06-03", 333, null);
    await cost({ amount: 9.99, from: "2026-05-20", to: "2026-06-11", source: "Google", channel: "Paid Search" });
    await cost({ amount: 3, date: "2026-06-11", channel: "Paid Other" });
    const all = await Promise.all((["channel", "source", "utm_campaign"] as const).map((g) => report(g)));
    for (const r of all) {
      expect(r.totals).toEqual(all[0].totals);
      for (const k of ["cost", "revenue", "new_customers", "new_customers_revenue"] as const) expect(r.rows.reduce((s, x) => s + x[k], 0), k).toBe(r.totals[k]);
    }
  });

  it("is only for who sees revenue, and on share links only when costs are shared", async () => {
    await cost({ amount: 5, date: "2026-06-02", source: "Google" });
    const range = "from=2026-06-01&to=2026-06-30";
    const url = `/api/sites/${site.id}/stats`;
    expect((await owner(`${url}/profit?${range}`)).json.totals.cost).toBe(500);
    expect((await owner(`${url}/meta`)).json.showCosts).toBe(true);
    expect((await blind(`${url}/profit?${range}`)).status).toBe(403);
    expect((await blind(`${url}/meta`)).json.showCosts).toBe(false);
    expect((await client(blindKey)(`/api/v1/analytics/profit?${range}`)).status).toBe(403);
    const v1 = (await client(key)(`/api/v1/analytics/profit?${range}&group=source`)).json;
    expect(v1).toMatchObject({ status: "success", group: "source", totals: { cost: 500 }, data: [{ value: "Google" }] });

    const visitor = client();
    const shared = async () => [(await visitor(`/api/share/${share}/stats/profit?${range}`)).status, (await visitor(`/api/share/${share}/stats/meta`)).json.showCosts];
    const set = (settings: object, who = owner) => who(`/api/sites/${site.id}`, { settings }, "PATCH");
    expect(await shared()).toEqual([403, false]);
    expect((await set({ shareCosts: true }, blind)).status).toBe(403);
    expect((await set({ shareCosts: true })).status).toBe(200);
    expect(await shared()).toEqual([200, true]);
    // Without revenue there are no costs either, and tabs that show neither don't open them.
    await set({ hideRevenue: true });
    expect(await shared()).toEqual([403, false]);
    await set({ hideRevenue: false, shareSections: ["funnels"] });
    expect((await shared())[0]).toBe(403);
    await set({ shareSections: ["revenue"] });
    expect((await shared())[0]).toBe(200);
    // The list of single costs isn't part of what's shared.
    expect([401, 403, 404]).toContain((await visitor(`/api/share/${share}/costs`)).status);
    await set({ shareCosts: false });
    expect(await shared()).toEqual([403, false]);
  });
});
