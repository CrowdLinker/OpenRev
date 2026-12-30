import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import type { BillingUnit } from "../src/server/lib/billing";
import { markOf, retentionReport, RETENTION_MONTHS, standingAt, type RetentionGroup, type RetentionReport } from "../src/server/services/customer-retention";
import { buildSubscription } from "../src/server/services/mrr";
import { getSite } from "../src/server/services/sites";
import type { Filter } from "../src/server/services/stats";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const T0 = Date.UTC(2025, 0, 10, 9);
const every = (unit: BillingUnit, count = 1) => ({ unit, count });
/** Charges on these days after the first payment. */
const paid = (days: number[], interval: ReturnType<typeof every> | null = every("month")) => days.map((d) => ({ ts: T0 + d * DAY, revenue: 2900, interval, session: null }));
const after = (charges: ReturnType<typeof paid>, today: number) => {
  const now = T0 + today * DAY;
  const subs = charges.length ? [buildSubscription("s", charges, now)] : [];
  return Object.fromEntries(RETENTION_MONTHS.map((m) => [m, standingAt(subs, markOf(T0, m), now)]));
};
const MONTHLY = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];

describe("who is still paying", () => {
  it("monthly: stays while renewals come, and has left after the last one", () => {
    expect(after(paid(MONTHLY), 380)).toEqual({ 1: "paying", 2: "paying", 3: "paying", 6: "paying", 12: "paying" });
    // Three payments, then canceled.
    expect(after(paid(MONTHLY.slice(0, 3)), 380)).toEqual({ 1: "paying", 2: "paying", 3: "left", 6: "left", 12: "left" });
    // One payment and gone: that's month 1.
    expect(after(paid([0]), 380)).toEqual({ 1: "left", 2: "left", 3: "left", 6: "left", 12: "left" });
  });

  it("months that aren't over yet are neither", () => {
    expect(after(paid([0, 31]), 45)).toEqual({ 1: "paying", 2: "too_early", 3: "too_early", 6: "too_early", 12: "too_early" });
    // Day 35: the renewal of day 30 may still come.
    expect(after(paid([0]), 35)[1]).toBe("too_early");
    expect(after(paid([0]), 38)[1]).toBe("left");
    // The last payment was 5 days late, so the next one may be as well.
    expect(after(paid([0, 35]), 69)[2]).toBe("too_early");
    expect(after(paid([0, 35]), 73)[2]).toBe("left");
  });

  it("yearly: not asked before the year is over", () => {
    expect(after(paid([0], every("year")), 300)).toEqual({ 1: "not_asked", 2: "not_asked", 3: "not_asked", 6: "not_asked", 12: "too_early" });
    expect(after(paid([0], every("year")), 380)[12]).toBe("left");
    expect(after(paid([0, 365], every("year")), 380)).toEqual({ 1: "not_asked", 2: "not_asked", 3: "not_asked", 6: "not_asked", 12: "paying" });
    expect(after(paid([0, 91], every("month", 3)), 120)).toEqual({ 1: "not_asked", 2: "not_asked", 3: "paying", 6: "too_early", 12: "too_early" });
  });

  it("a plan change counts as paying again", () => {
    // Monthly, then yearly from the second month on.
    const charges = [...paid([0]), ...paid([31], every("year"))];
    expect(after(charges, 300)).toEqual({ 1: "paying", 2: "paying", 3: "paying", 6: "paying", 12: "too_early" });
  });

  it("a failed payment that is paid weeks later was never a loss, and a long pause is one while it lasts", () => {
    // The renewal of day 59 came on day 75.
    expect(after(paid([0, 31, 75, 105, 136, 166, 197]), 200)).toMatchObject({ 2: "paying", 3: "paying", 6: "paying" });
    // Paused for three months.
    expect(after(paid([0, 31, 160, 190]), 200)).toEqual({ 1: "paying", 2: "left", 3: "left", 6: "paying", 12: "too_early" });
  });

  it("without a payment that counts, they have left, also a yearly one", () => {
    expect(after([], 200)).toEqual({ 1: "left", 2: "left", 3: "left", 6: "left", 12: "too_early" });
  });

  it("a second subscription next to the first one says nothing until it's renewed", () => {
    const now = T0 + 380 * DAY;
    const both = (second: ReturnType<typeof paid>, first = paid([0])) => {
      const subs = [buildSubscription("a", first, now), buildSubscription("b", second, now)];
      return RETENTION_MONTHS.map((m) => standingAt(subs, markOf(T0, m), now));
    };
    // The first one ended, and the one of day 10 was renewed on day 40.
    expect(both(paid([10, 40]))).toEqual(["not_asked", "paying", "left", "left", "left"]);
    expect(both(paid([10], every("year")))).toEqual(["not_asked", "not_asked", "not_asked", "not_asked", "not_asked"]);
    // The first one was renewed.
    expect(both(paid([10], every("year")), paid([0, 31])).slice(0, 3)).toEqual(["paying", "not_asked", "not_asked"]);
    // Two days before the end of the first one: they moved to a yearly plan.
    expect(both(paid([28], every("year")))).toEqual(["paying", "paying", "paying", "paying", "paying"]);
  });

  it("someone who moves to another subscription stays", () => {
    const now = T0 + 200 * DAY;
    const subs = [buildSubscription("old", paid([0, 31]), now), buildSubscription("new", paid([70, 100, 131, 161, 192]), now)];
    expect(RETENTION_MONTHS.slice(0, 4).map((m) => standingAt(subs, markOf(T0, m), now))).toEqual(["paying", "paying", "paying", "paying"]);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("the report (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let sites = 0;
  const NOW = Math.floor(Date.now() / DAY) * DAY;

  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}, method = body ? "POST" : "GET") => {
    const res = await app.request("http://openrev.test" + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    return { status: res.status, json: await res.json() };
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
  });
  afterAll(() => rt.db.close?.());

  /** A website of its own, with short ways to add visits and payments. Days count back from today. */
  async function website() {
    const id = (await call("/api/sites", { domain: `shop${++sites}.example`, timezone: "UTC", currency: "USD" })).json.site.id as string;
    const statements: { sql: string; params: (string | number | null)[] }[] = [];
    let nth = 0;
    const visit = (who: string, daysAgo: number, v: { source: string; channel: string; campaign?: string; country?: string }) =>
      statements.push({
        sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, utm_campaign, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: [`${id}-${who}`, id, `${id}-${who}`, NOW - daysAgo * DAY, NOW - daysAgo * DAY, v.source, v.channel, v.campaign ?? null, v.country ?? "US"],
      });
    const pay = (who: string, daysAgo: number, p: { sub?: string | null; type?: string; amount?: number; every?: BillingUnit; tx?: string; ref?: string; refundOf?: string; visitor?: string | null; customer?: string; session?: string | null } = {}) => {
      const tx = p.tx ?? `tx-${++nth}`;
      const type = p.type ?? "new";
      const amount = p.amount ?? 2900;
      statements.push({
        sql: `INSERT INTO payments (id, site_id, provider, transaction_id, ref, type, amount, currency, revenue, revenue_currency, ts, visitor_id, customer_id, touch_session_id, subscription_id,
                billing_interval, billing_interval_count, refund_of, created_at) VALUES (?, ?, 'stripe', ?, ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          `${id}-${tx}`, id, tx, p.ref ?? null, type, amount, amount, NOW - daysAgo * DAY, p.visitor === undefined ? `${id}-${who}` : p.visitor, p.customer ?? null,
          p.session === undefined ? `${id}-${who}` : p.session, p.sub === undefined ? `sub-${who}` : p.sub, type === "refund" ? null : (p.every ?? "month"), type === "refund" ? null : 1, p.refundOf ?? null, NOW,
        ],
      });
    };
    /** `times` monthly payments, the first one `daysAgo`. */
    const monthly = (who: string, daysAgo: number, times: number) => {
      for (let i = 0; i < times; i++) pay(who, daysAgo - i * 30, { type: i ? "renewal" : "new" });
    };
    const save = async () => {
      for (let i = 0; i < statements.length; i += 50) await rt.db.batch(statements.slice(i, i + 50));
      statements.length = 0;
    };
    const report = async (group: RetentionGroup = "channel", o: { days?: number; filters?: Filter[]; costs?: boolean } = {}): Promise<RetentionReport> => {
      await save();
      const site = (await getSite(rt.db, id))!;
      const from = NOW - (o.days ?? 1000) * DAY;
      const range = { from, to: NOW + DAY, period: "all", interval: "day", fromDate: dayOf(from), toDate: dayOf(NOW), previous: { from, to: from } } as never;
      return retentionReport(rt.db, { site, range, filters: o.filters ?? [], attribution: null, imported: true, revenue: true }, group, { now: NOW, costs: o.costs });
    };
    return { id, visit, pay, monthly, save, report, statements };
  }
  const google = { source: "Google", channel: "Paid Search", campaign: "brand" };
  const x = { source: "X", channel: "Social" };
  const month = (r: { months: RetentionReport["total"]["months"] } | undefined, m: number) => r?.months.find((v) => v.month === m);

  it("shows the share still paying by channel, and none for small groups", async () => {
    const s = await website();
    // Twelve from Google Ads 100 days ago: nine stay, three paid once. Four from X, all still there.
    for (let i = 0; i < 12; i++) {
      s.visit(`g${i}`, 100, google);
      s.monthly(`g${i}`, 100, i < 9 ? 4 : 1);
    }
    for (let i = 0; i < 4; i++) {
      s.visit(`x${i}`, 100, x);
      s.monthly(`x${i}`, 100, 4);
    }
    const r = await s.report();
    expect(r.rows.map((v) => [v.value, v.customers, v.subscribers])).toEqual([["Paid Search", 12, 12], ["Social", 4, 4]]);
    expect(month(r.rows[0], 1)).toEqual({ month: 1, asked: 12, still_paying: 9, share: 0.75, not_asked_yet: 0, canceled: 0, too_early: 0 });
    expect(month(r.rows[0], 3)).toMatchObject({ asked: 12, share: 0.75 });
    expect(month(r.rows[0], 6)).toMatchObject({ asked: 0, share: null, too_early: 12 });
    expect(month(r.rows[1], 1)).toMatchObject({ asked: 4, still_paying: 4, share: null });
    expect(month(r.total, 1)).toMatchObject({ asked: 16, still_paying: 13, share: 13 / 16 });
    expect(r).toMatchObject({ costs_included: false, min_asked: 10, total: { cost: null }, first_answer_at: markOf(NOW - 100 * DAY, 1) });
    // Filters follow the visit behind the first payment.
    const only = await s.report("source", { filters: [{ dim: "channel", op: "is", values: ["Social"] }] });
    expect(only.rows.map((v) => [v.value, v.channel, v.customers])).toEqual([["X", "Social", 4]]);
    expect(only.total.customers).toBe(4);
    // Customers won in the period only.
    expect((await s.report("channel", { days: 90 })).total.customers).toBe(0);
  });

  it("keeps yearly plans, one-time buyers and unknown beginnings apart", async () => {
    const s = await website();
    s.visit("year", 120, google);
    s.pay("year", 120, { every: "year", amount: 29_000 });
    s.visit("once", 120, google);
    s.pay("once", 120, { sub: null });
    // Known since a renewal: nobody knows when they first paid.
    s.pay("old", 120, { type: "renewal" });
    s.pay("old", 90, { type: "renewal" });
    // An imported sale without a visit.
    s.pay("import", 120, { session: null });
    s.pay("import", 90, { type: "renewal", session: null });
    const r = await s.report();
    expect(r.rows.map((v) => [v.value, v.customers, v.subscribers])).toEqual([["Paid Search", 2, 1], ["__unattributed__", 1, 1]]);
    expect(month(r.rows[0], 3)).toEqual({ month: 3, asked: 0, still_paying: 0, share: null, not_asked_yet: 1, canceled: 0, too_early: 0 });
    // The first answer of a known source comes with the yearly renewal.
    expect(r.first_answer_at).toBe(markOf(NOW - 120 * DAY, 12));
  });

  it("says how many yearly customers have canceled already, unless they paid again", async () => {
    const s = await website();
    const goal = (who: string, daysAgo: number, name: string) =>
      s.statements.push({ sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name) VALUES (?, ?, ?, ?, ?, 'goal', ?)", params: [`${s.id}-${who}-${name}`, s.id, `${s.id}-${who}`, `${s.id}-${who}`, NOW - daysAgo * DAY, name] });
    for (const who of ["stays", "canceled", "ended", "back", "monthly"]) {
      s.visit(who, 120, google);
      s.pay(who, 120, { every: who === "monthly" ? "month" : "year", amount: 29_000 });
    }
    goal("stays", 119, "signup");
    goal("canceled", 60, "subscription_cancel_scheduled");
    goal("ended", 60, "subscription_ended");
    goal("back", 60, "subscription_ended");
    s.pay("back", 50, { sub: "sub-back-again", every: "year", amount: 29_000 });
    goal("monthly", 100, "subscription_cancel_scheduled");
    const r = await s.report();
    expect(month(r.rows[0], 3)).toEqual({ month: 3, asked: 1, still_paying: 0, share: null, not_asked_yet: 4, canceled: 2, too_early: 0 });
    expect(month(r.total, 12)).toMatchObject({ canceled: 0, too_early: 5 });
  });

  it("a payment refunded in full doesn't count, a part of it does", async () => {
    const s = await website();
    for (const who of ["full", "part", "byref", "nameless", "year"]) s.visit(who, 50, google);
    s.pay("full", 50, { tx: "a1" });
    s.pay("full", 20, { type: "renewal", tx: "a2" });
    s.pay("full", 19, { type: "refund", amount: -2900, refundOf: "a2" });
    s.pay("part", 50, { tx: "b1" });
    s.pay("part", 20, { type: "renewal", tx: "b2" });
    s.pay("part", 19, { type: "refund", amount: -1000, refundOf: "b2" });
    // Stripe names the charge, which payment_refs knows, and two parts make a whole.
    s.pay("byref", 50, { tx: "in_1" });
    s.pay("byref", 20, { type: "renewal", tx: "in_2" });
    s.pay("byref", 19, { type: "refund", amount: -1900, refundOf: "ch_2" });
    s.pay("byref", 18, { type: "refund", amount: -1000, refundOf: "ch_2" });
    s.statements.push({ sql: "INSERT INTO payment_refs (site_id, provider, ref, transaction_id, created_at) VALUES (?, 'stripe', 'ch_2', 'in_2', ?)", params: [s.id, NOW] });
    // An older refund that doesn't say which payment it's for: the last one of the same amount.
    s.pay("nameless", 50);
    s.pay("nameless", 20, { type: "renewal" });
    s.pay("nameless", 19, { type: "refund", amount: -2900 });
    // A yearly plan paid back in the first week wasn't kept.
    s.pay("year", 50, { every: "year", amount: 29_000, tx: "y1" });
    s.pay("year", 45, { type: "refund", amount: -29_000, refundOf: "y1" });
    const r = await s.report();
    expect(r.total).toMatchObject({ customers: 5, subscribers: 5 });
    expect(month(r.total, 1)).toMatchObject({ asked: 5, still_paying: 1, not_asked_yet: 0 });
  });

  it("a renewal that doesn't say who paid belongs to who started the subscription", async () => {
    const s = await website();
    s.visit("ann", 50, x);
    s.pay("ann", 50);
    s.pay("ann", 20, { visitor: null, customer: "cus_ann", session: null });
    const r = await s.report("source");
    expect(r.total.customers).toBe(1);
    expect(month(r.rows[0], 1)).toMatchObject({ asked: 1, still_paying: 1 });
  });

  it("puts costs next to it, with how long they took to come back", async () => {
    const s = await website();
    for (let i = 0; i < 2; i++) {
      s.visit(`g${i}`, 70, google);
      s.monthly(`g${i}`, 70, 3);
    }
    s.visit("free", 70, { ...google, channel: "Organic Search" });
    s.monthly("free", 70, 1);
    const day = dayOf(NOW - 71 * DAY);
    const cost = (channel: string | null, date = day) => call(`/api/sites/${s.id}/costs`, { date, amount: 100, source: "Google", channel });
    expect((await cost("Paid Search")).status).toBe(200);
    let r = await s.report("source");
    // $100 for two customers who pay $29 a month: paid back with the second month's payments.
    expect(r.rows.map((v) => [v.value, v.channel, v.cost, v.cost_per_customer, v.payback_days])).toEqual([["Google", "Paid Search", 10_000, 5000, 30], ["Google", "Organic Search", null, null, null]]);
    expect(r.total).toMatchObject({ cost: 10_000, payback_days: 30 });
    expect((await s.report("source", { costs: false })).total.cost).toBeNull();
    // Costs know no country.
    r = await s.report("source", { filters: [{ dim: "country", op: "is", values: ["US"] }] });
    expect(r).toMatchObject({ costs_included: false, unmatched_filters: ["country"], total: { customers: 3, cost: null } });
    // A cost of the source without a channel is about all of it.
    await cost(null, dayOf(NOW - 72 * DAY));
    await rt.db.run("UPDATE costs SET channel = NULL WHERE site_id = ? AND channel_auto = 1", [s.id]);
    r = await s.report("source");
    expect(r.rows.map((v) => [v.value, v.channel, v.customers, v.cost])).toEqual([["Google", null, 3, 20_000]]);
  });

  it("counts a renewal towards the costs that only names its subscription, and a refund of it too", async () => {
    const back = async (who: { visitor?: null; session?: null }) => {
      const s = await website();
      s.visit("ann", 70, google);
      s.pay("ann", 70);
      s.pay("ann", 40, { type: "renewal", ...who });
      s.pay("ann", 10, { type: "renewal", tx: "last", ...who });
      await s.save();
      expect((await call(`/api/sites/${s.id}/costs`, { date: dayOf(NOW - 71 * DAY), amount: 58, source: "Google", channel: "Paid Search" })).status).toBe(200);
      const before = await s.report("source");
      s.pay("ann", 5, { type: "refund", amount: -2900, refundOf: "last", ...who });
      s.pay("ann", 4, { type: "refund", amount: -2900, ...who });
      const after = await s.report("source");
      for (const r of [before, after]) expect(r.total).toMatchObject({ customers: 1, paid_back: r.rows[0].paid_back, payback_days: r.rows[0].payback_days });
      return [before, after].map((r) => [r.rows[0].paid_back, r.rows[0].payback_days]);
    };
    const known = await back({});
    expect(known).toEqual([[1.5, 30], [0.5, null]]);
    expect(await back({ visitor: null, session: null })).toEqual(known);
  });

  it("finds a connected campaign by its name and by its tag", async () => {
    const s = await website();
    for (const [who, campaign] of [["ann", "brand"], ["ben", "other"]]) {
      s.visit(who, 70, { ...google, campaign });
      s.monthly(who, 70, 3);
    }
    await s.save();
    await rt.db.run("UPDATE sessions SET ad_platform = 'google_ads', campaign_id = '1' WHERE id = ?", [`${s.id}-ann`]);
    await rt.db.run("INSERT INTO ad_accounts (site_id, ad_platform, account_id, currency, timezone, config, created_at) VALUES (?, 'google_ads', '1', 'USD', 'UTC', 'x', 1)", [s.id]);
    await rt.db.run("INSERT INTO ad_names (site_id, ad_platform, level, id, name) VALUES (?, 'google_ads', 'campaign', '1', 'Brand 2026')", [s.id]);
    const by = async (op: Filter["op"], value: string) => (await s.report("utm_campaign", { filters: [{ dim: "utm_campaign", op, values: [value] }] })).rows.map((r) => [r.value, r.customers]);
    expect((await s.report("utm_campaign")).rows.map((r) => r.value).sort()).toEqual(["Brand 2026", "other"]);
    expect(await by("is", "Brand 2026")).toEqual([["Brand 2026", 1]]);
    expect(await by("is", "brand")).toEqual([["Brand 2026", 1]]);
    expect(await by("is_not", "Brand 2026")).toEqual([["other", 1]]);
    // Other filters still go by the visit.
    expect((await s.report("utm_campaign", { filters: [{ dim: "utm_campaign", op: "is", values: ["Brand 2026"] }, { dim: "country", op: "is", values: ["DE"] }] })).rows).toEqual([]);
  });

  it("reads tens of thousands of payments in pages, each by the index on time", async () => {
    const s = await website();
    s.visit("one", 50, x);
    s.monthly("one", 50, 2);
    await s.save();
    // More than two pages at the same moment, so that the id has to tell them apart.
    await rt.db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, customer_id, subscription_id, billing_interval, billing_interval_count, created_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10100)
       SELECT '${s.id}-many-' || i, '${s.id}', 'stripe', 'many-' || i, 'new', 500, 'USD', 500, 'USD', ${NOW - 60 * DAY}, 'cus-' || i, 'subs-' || i, 'month', 1, ${NOW} FROM n`,
      [],
    );
    const seen: { sql: string; params: unknown[] }[] = [];
    const all = rt.db.all;
    rt.db.all = (async (sql: string, params: unknown[] = []) => (seen.push({ sql, params }), all.call(rt.db, sql, params as never))) as typeof all;
    let r: RetentionReport;
    try {
      r = await s.report();
    } finally {
      rt.db.all = all;
    }
    expect(r.total).toMatchObject({ customers: 10_101, subscribers: 10_101 });
    expect(month(r.total, 1)).toMatchObject({ asked: 10_101, still_paying: 1 });
    const pages = seen.filter((v) => /LIMIT 5000/.test(v.sql));
    // Once, not again for the subscriptions.
    expect(pages).toHaveLength(3);
    if (_name === "pglite" || _name === "postgres") return;
    for (const { sql, params } of [...pages, ...seen.filter((v) => /FROM sessions/.test(v.sql))]) {
      const plan = (await rt.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, params as never)).map((v) => v.detail).join("\n");
      if (/FROM sessions/.test(sql)) expect(plan).toContain("SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)");
      else expect(plan).toContain("SEARCH p USING INDEX payments_site_ts (site_id=? AND ts>? AND ts<?)");
    }
  });

  it("answers in the dashboard, the REST API and MCP, for all time by default", async () => {
    const s = await website();
    s.visit("ann", 200, x);
    s.monthly("ann", 200, 7);
    await s.save();
    const { key } = (await call(`/api/sites/${s.id}/keys`, { name: "test" })).json;
    const auth = { Authorization: `Bearer ${key}` };
    const page = await call(`/api/sites/${s.id}/stats/retention?group=source`);
    expect(page.status).toBe(200);
    expect(page.json).toMatchObject({ group: "source", currency: "USD", range: { period: "all" }, rows: [{ value: "X", customers: 1 }] });
    const v1 = await call("/api/v1/analytics/retention?group=source", undefined, auth);
    expect(v1.json).toMatchObject({ status: "success", currency: "USD", total: { customers: 1 }, count: 1, data: page.json.rows });
    expect((await call("/api/v1/analytics/retention?period=30d", undefined, auth)).json.data).toEqual([]);
    const tool = await call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_retention", arguments: { group_by: "source" } } }, auth);
    expect(JSON.parse(tool.json.result.content[0].text)).toMatchObject({ rows: page.json.rows, months: [1, 2, 3, 6, 12] });
    // On a share link with the MRR tab: without costs, unless those are shared too.
    await call(`/api/sites/${s.id}/costs`, { date: "2020-01-01", amount: 5, source: "X" });
    expect((await call(`/api/sites/${s.id}/stats/retention`)).json.total.cost).toBe(500);
    const token = (await call(`/api/sites/${s.id}/share`, { enabled: true })).json.share_token as string;
    await call(`/api/sites/${s.id}`, { settings: { shareSections: ["mrr"] } }, {}, "PATCH");
    expect((await call(`/api/share/${token}/stats/retention`)).json.total).toMatchObject({ customers: 1, cost: null });
  });
});
