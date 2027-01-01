import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newCheck } from "../src/server/services/seller-report-check";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { mergeMonths, mergeSmall, MIN_CUSTOMERS, namesSomeone, type SellerReport } from "../src/server/lib/seller-report";
import { createUser } from "../src/server/services/auth";
import { encryptConfig } from "../src/server/services/integrations";
import { linkSubscription, recordPayment } from "../src/server/services/payments";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime, withoutTimes } from "./helpers";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { makeRoom } from "../src/server/services/raw-rows";
import { fillSite, fullRuntime, rollUpAll } from "./rollup-data";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

/** Closed after each test: left open, their connections add up to more than a PostgreSQL server takes. */
const open: Database[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const db of open.splice(0)) await db.close?.();
});

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const at = (day: string) => Date.parse(`${day}T12:00:00Z`);
const BASE = "http://openrev.test";
let ips = 0;

function client(app: ReturnType<typeof createApp>) {
  let cookie = "";
  const n = ++ips;
  const ip = `10.9.${n >> 8}.${n & 255}`;
  return async (path: string, body?: unknown, method?: string) => {
    const res = await app.request(BASE + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "X-Forwarded-For": ip, ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    return { status: res.status, headers: res.headers, json: (await res.json().catch(() => null)) as Json };
  };
}

interface Pay {
  id: string;
  day: string;
  who: string;
  amount?: number;
  type?: string;
  via?: string | null;
  provider?: string;
  session?: string | null;
  visitor?: string | null;
  email?: string;
  customer?: string | null;
  sub?: string;
}

async function setup(make: () => Promise<Database>) {
  const db = await make();
  open.push(db);
  const rt: Runtime = await testRuntime(db);
  const app = createApp(() => rt);
  const owner = client(app);
  expect((await owner("/api/auth/signup", { email: "owner@example.com", password: "password123", name: "Owner" })).status).toBeLessThan(300);
  const site = (await owner("/api/sites", { domain: "shop.example", name: "Shop", timezone: "UTC", currency: "USD" })).json.site.id as string;
  await rt.db.run("UPDATE sites SET created_at = ?", [at("2026-01-01")]);
  const visit = (id: string, day: string, channel: string, source: string, campaign: string | null = null) =>
    rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, channel, source, utm_campaign) VALUES (?, ?, ?, ?, ?, 2, ?, ?, ?)", [
      id, site, `v-${id}`, at(day), at(day), channel, source, campaign,
    ]);
  const pay = (p: Pay) => {
    const amount = p.amount ?? 1000;
    return rt.db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, first_session_id, last_session_id, touch_session_id,
        customer_id, email, name, subscription_id, received_via, created_at) VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        `row-${p.id}`, site, p.provider ?? "stripe", p.id, p.type ?? "new", amount, amount, at(p.day), p.visitor ?? null, p.session ?? null, p.session ?? null, p.session ?? null,
        p.customer === undefined ? `cus_${p.who}` : p.customer, p.email ?? `${p.who}@buyers.example`, `Name ${p.who}`, p.sub ?? null, p.via === undefined ? "webhook" : p.via,
      ],
    );
  };
  const connect = async (id: string, provider: string, config: Record<string, string>) =>
    rt.db.run("INSERT INTO integrations (id, site_id, provider, config, created_at) VALUES (?, ?, ?, ?, 1)", [id, site, provider, await encryptConfig(rt, config)]);
  const reports = `/api/sites/${site}/reports`;
  const start = async (body: Record<string, unknown> = {}) => (await owner(reports, { from: "2026-01", to: "2026-03", ...body })).json.report;
  const freeze = async (id: string) => {
    const made = await owner(`${reports}/${id}/freeze`, {});
    if (made.status !== 200) return { made, text: "", data: null as unknown as SellerReport };
    const text = (await owner(`${reports}/${id}`)).json.data as string;
    return { made, text, data: JSON.parse(text) as SellerReport };
  };
  const make1 = async (body: Record<string, unknown> = {}) => {
    const r = await start(body);
    return { id: r.id as string, ...(await freeze(r.id)) };
  };
  return { rt, app, owner, site, visit, pay, connect, reports, start, freeze, make: make1 };
}

/** Six customers from search and six from a newsletter, paying in each of the three months. */
async function shop(s: Awaited<ReturnType<typeof setup>>) {
  for (let i = 0; i < 12; i++) {
    await s.visit(`s${i}`, "2026-01-05", i < 6 ? "Organic Search" : "Email", i < 6 ? "Google" : "Newsletter", i < 6 ? null : "spring");
    for (const m of ["01", "02", "03"]) await s.pay({ id: `t${i}-${m}`, day: `2026-${m}-10`, who: `c${i}`, session: `s${i}`, visitor: `v-s${i}`, type: m === "01" ? "new" : "renewal", sub: `sub${i}` });
  }
}

describe("rules that keep single customers out", () => {
  const group = (name: string, revenue: number, ...who: number[]) => ({ name, revenue, who: new Set(who) });
  const join = (into: ReturnType<typeof group> | null, g: ReturnType<typeof group>) => {
    const out = into ?? group("small", 0);
    out.revenue += g.revenue;
    g.who.forEach((w) => out.who.add(w));
    return out;
  };

  it("never leaves a rest that belongs to a few customers", () => {
    const { shown, small } = mergeSmall([group("a", 90, 1, 2, 3, 4, 5, 6, 7), group("b", 50, 8, 9, 10, 11, 12), group("c", 10, 13)], join);
    // c alone could be worked out from the total, so the smallest of the others goes with it.
    expect(shown.map((g) => g.name)).toEqual(["a"]);
    expect(small!.who.size).toBe(6);
    expect(small!.revenue).toBe(60);
  });

  it("counts a customer in two small groups once", () => {
    const { shown, small } = mergeSmall([group("a", 90, 1, 2, 3, 4, 5), group("b", 5, 6, 7, 8), group("c", 5, 6, 7, 8)], join);
    expect(shown).toEqual([]);
    expect(small!.who.size).toBe(8);
  });

  it("joins months until they have enough customers, the end with the months before", () => {
    const m = (label: string, ...who: number[]) => ({ from: label, to: label, revenue: who.length, who: new Set(who) });
    const out = mergeMonths([m("1"), m("2", 1, 2), m("3", 3, 4, 5), m("4", 1, 2, 3, 4, 5), m("5"), m("6", 1)], (a, b) => ({ from: a.from, to: b.to, revenue: a.revenue + b.revenue, who: new Set([...a.who, ...b.who]) }));
    expect(out.map((x) => [x.from, x.to])).toEqual([["1", "1"], ["2", "3"], ["4", "6"]]);
    expect(out.filter((x) => x.who.size).every((x) => x.who.size >= MIN_CUSTOMERS)).toBe(true);
  });

  it("knows names that point at a person", () => {
    for (const bad of ["jane@example.com", "jane%40example.com", "+1 (415) 555-0100", "a1b2c3d4e5f60718293a4b5c", "0f8fad5b-d9cb-469f-a165-70867728950e"]) expect(namesSomeone(bad), bad).toBe(true);
    for (const fine of ["Google", "spring-sale-2026", "black_friday_20261127", "news.ycombinator.com"]) expect(namesSomeone(fine), fine).toBe(false);
  });
});

describe.each(DATABASES)("seller's report (%s)", (_name, make) => {
  it("adds up revenue by month, channel, source and campaign, net of refunds", async () => {
    const s = await setup(make);
    await shop(s);
    for (let i = 0; i < 5; i++) await s.pay({ id: `r${i}`, day: "2026-03-20", who: `c${i}`, session: `s${i}`, type: "refund", amount: -400 });
    await s.pay({ id: "late", day: "2026-04-02", who: "c1", amount: 99_999 });
    const { data } = await s.make();
    expect(data.total).toEqual({ revenue: 34_000, payments: 36, customers: 12, new_customers: 12, unknown_payments: 0 });
    expect(data.months.map((m) => [m.from, m.revenue, m.customers])).toEqual([["2026-01", 12_000, 12], ["2026-02", 12_000, 12], ["2026-03", 10_000, 12]]);
    expect(data.channels!.map((c) => [c.name, c.revenue, c.customers])).toEqual([["Email", 18_000, 5], ["Organic Search", 16_000, 5]]);
    expect(data.sources!.map((c) => [c.channel, c.name, c.revenue])).toEqual([["Email", "Newsletter", 18_000], ["Organic Search", "Google", 16_000]]);
    expect(data.campaigns!.map((c) => [c.name, c.revenue])).toEqual([["spring", 18_000], ["No campaign", 16_000]]);
    expect(data.customers).toMatchObject({ refunds: 2000, refund_payments: 5, refund_share: 6, biggest_channel: { name: "Email", share: 53 }, biggest: 9 });
    expect(data.traced).toEqual({ linked: 100, deleted: 0, unlinked: 0, before: 0, elsewhere: 0, by_hand: 0, not_checked: 0, of_traceable: 100, at_provider: null });
    expect(data.mrr!.months.map((m) => [m.mrr, m.subscribers])).toEqual([[12_000, 12], [12_000, 12], [12_000, 12]]);
    expect(data.traffic!.months[0]).toMatchObject({ month: "2026-01", visits: 12, pageviews: 24 });
    expect(data.openrev).toMatch(/^\d+\.\d+/);
    expect(data.left_out).toEqual([]);
  });

  it("has no personal data and no money of fewer than five customers", async () => {
    const s = await setup(make);
    await shop(s);
    await s.visit("sx", "2026-02-01", "Referral", "jane.doe@corp.example", "for-jane@corp.example");
    await s.pay({ id: "tx-secret", day: "2026-02-15", who: "whale", amount: 777_700, session: "sx", visitor: "v-sx" });
    await s.pay({ id: "rx", day: "2026-03-15", who: "whale", amount: -1234, type: "refund", session: "sx" });
    const { text, data } = await s.make();
    for (const secret of ["@", "cus_", "whale", "Name ", "v-s", "row-", "tx-secret", "sub1", "7777", "1234"]) expect(withoutTimes(text), secret).not.toContain(secret);
    for (const r of [...data.channels!, ...data.sources!, ...data.campaigns!]) expect(r.customers).toBeGreaterThanOrEqual(MIN_CUSTOMERS);
    // The one customer's channel took a second one with it, or the total would give them away.
    expect(data.channels!.filter((c) => c.small)).toHaveLength(1);
    expect(data.customers!.refunds).toBeNull();
    expect(data.customers!.biggest).toBeGreaterThan(90);
  });

  it("never lets a small provider be worked out from the total and the others", async () => {
    const s = await setup(make);
    await shop(s);
    // One customer a month pays by hand: enough over the period, too few in each month.
    for (let i = 0; i < 6; i++) await s.pay({ id: `m${i}`, day: `2026-0${1 + (i % 3)}-20`, who: `m${i}`, provider: "api", via: "api", amount: 5000 });
    const { data } = await s.make();
    expect(data.months).toHaveLength(3);
    expect(data.providers.map((p) => p.name)).toEqual(["Payments API", "Stripe"]);
    // Two customers a month by hand: Stripe's months are put together the same way.
    for (const p of data.providers) expect(p.months.map((m) => [m.from, m.to])).toEqual([["2026-01", "2026-03"]]);
    expect(data.providers.map((p) => p.months[0].amount)).toEqual([30_000, 36_000]);
  });

  it("puts small providers together, in the report's currency", async () => {
    const s = await setup(make);
    await shop(s);
    for (let i = 0; i < 3; i++) await s.pay({ id: `m${i}`, day: "2026-02-20", who: `m${i}`, provider: "api", via: "api" });
    for (let i = 0; i < 3; i++) await s.pay({ id: `g${i}`, day: "2026-02-20", who: `g${i}`, provider: "gumroad" });
    await s.rt.db.run("UPDATE payments SET currency = 'EUR', amount = 900 WHERE provider = 'gumroad'");
    const { data } = await s.make();
    expect(data.providers.map((p) => p.name)).toEqual(["Stripe"]);
    expect(data.small_providers!.names).toEqual(["Gumroad · EUR", "Payments API · USD"]);
    expect(data.small_providers!.months.map((m) => m.amount)).toEqual([0, 6000, 0]);
    expect(data.left_out_providers).toEqual([]);
  });

  it("leaves out a provider with a few customers, everywhere, and says so", async () => {
    const s = await setup(make);
    await shop(s);
    const plain = (await s.make()).data;
    // Two of them also pay with Stripe: they stay customers, without this money.
    for (const who of ["c1", "c2", "whale"]) await s.pay({ id: `m-${who}`, day: "2026-02-20", who, provider: "api", via: "api", amount: 777_700, sub: `m-${who}` });
    const { data, text } = await s.make();
    expect(data.left_out_providers).toEqual([{ name: "Payments API · USD", reason: "few" }]);
    expect(data.small_providers).toBeNull();
    expect(withoutTimes(text)).not.toContain("7777");
    const { made_at: _a, left_out_providers: _b, ...rest } = data;
    const { made_at: _c, left_out_providers: _d, ...before } = plain;
    expect(rest).toEqual(before);
  });

  it("makes no report for a handful of customers, counting one who paid under two ids once", async () => {
    const s = await setup(make);
    for (let i = 0; i < 4; i++) await s.pay({ id: `t${i}`, day: "2026-02-10", who: `c${i}` });
    await s.pay({ id: "t9", day: "2026-02-11", who: "other", customer: "cus_new", email: "C0@buyers.example" });
    const { made } = await s.make();
    expect(made.status).toBe(422);
    expect(made.json.error).toContain("This period has 4");
  });

  it("says what stands behind the payments", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x" });
    await s.connect("i2", "polar", { accessToken: "polar_x", environment: "sandbox" });
    const vias: [string, string | null][] = [["stripe", "webhook"], ["stripe", "import"], ["gumroad", "webhook_token"], ["stripe", "api"], ["custom", "webhook"], ["woocommerce", "webhook"], ["stripe", null], ["polar", "webhook"], ["paddle", "webhook"], ["paddle", "webhook"]];
    for (const [i, [provider, via]] of vias.entries()) await s.pay({ id: `t${i}`, day: "2026-02-10", who: `c${i}`, provider, via });
    const { data } = await s.make();
    expect(Object.fromEntries(data.evidence.map((e) => [e.kind, e.share]))).toEqual({ signed: 30, imported: 10, address: 10, owner: 30, unknown: 10, test: 10 });
    expect(data.checks.map((c) => [c.name, c.mode, c.state])).toEqual([["Stripe", "unknown", "no_key"], ["Polar", "test", "unfinished"]]);
  });

  const invoice = (id: string, who: string, day: string, extra: Record<string, unknown> = {}) => ({
    id, subscription: `s_${id}`, billing_reason: "subscription_create", amount_paid: 1000, currency: "usd", customer: `cus_${who}`, account_name: "Shop Inc", created: at(day) / 1000, ...extra,
  });
  async function stripeShop(s: Awaited<ReturnType<typeof setup>>, key: string) {
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: key });
    for (let i = 0; i < 8; i++) await s.pay({ id: `in_${i}`, day: "2026-02-10", who: `c${i}` });
    const list = [
      ...[0, 1, 2, 3, 4].map((i) => invoice(`in_${i}`, `c${i}`, "2026-02-10")),
      invoice("in_5", "c5", "2026-02-10", { amount_paid: 900 }), // another amount
      invoice("in_6", "c6", "2026-01-10"), // another month
      invoice("in_90", "c90", "2026-02-11"), // not in OpenRev
      invoice("in_91", "c91", "2025-02-11"), // not in OpenRev, before the period
      // in_7 isn't at the provider at all
    ];
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url instanceof Request ? url.url : url);
      calls.push(`${init?.method ?? "GET"} ${u}`);
      return Response.json({ data: u.includes("/invoices") ? list : [], has_more: false });
    });
    const r = await s.start();
    let done = false;
    for (let n = 0; n < 5 && !done; n++) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
    expect(done).toBe(true);
    return { id: r.id as string, calls };
  }

  it("looks payments up at the provider and tells found, changed and missing ones apart", async () => {
    const s = await setup(make);
    const { id, calls } = await stripeShop(s, "rk_live_x");
    expect(calls.length).toBe(3);
    expect(calls.every((c) => c.startsWith("GET https://api.stripe.com/"))).toBe(true);
    const { data } = await s.freeze(id);
    expect(data.providers[0].found).toBe(5);
    expect(data.checks).toEqual([{ provider: "stripe", name: "Stripe", account: "Shop Inc", mode: "live", state: "done", at: expect.any(String), missing: 1, missing_refunds: 0, different: 2, missing_before: 1, not_found: 1, filtered: false }]);
    expect(data.evidence).toEqual([{ kind: "checked", share: 63 }, { kind: "signed", share: 38 }]);
    expect(data.total.payments).toBe(8); // nothing added or corrected
    // Marks of this check don't count for a report made without one.
    const again = await s.make();
    expect(again.data.evidence).toEqual([{ kind: "signed", share: 100 }]);
  });

  it("no longer calls a payment found at the provider when a webhook changes its amount", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    const site = (await getSite(s.rt.db, s.site))!;
    const refund = (i: number, amount: number) =>
      recordPayment(s.rt, site, { provider: "stripe", transactionId: `refund_ch_${i}`, type: "refund", amount, currency: "USD", timestamp: at("2026-02-12"), customerId: `cus_c${i}`, cumulative: true, receivedVia: "webhook" });
    const charge = (i: number, amount_refunded: number, livemode: boolean) => ({ id: `ch_${i}`, amount_refunded, currency: "usd", customer: `cus_c${i}`, created: at("2026-02-10") / 1000, livemode });
    let charges = [charge(0, 100, true), charge(1, 100, true), charge(2, 100, false)];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/charges") ? charges : [], has_more: false }));
    const lookUp = async () => {
      const r = await s.start();
      for (let done = false; !done; ) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
      return r.id as string;
    };
    const marks = async () => (await s.rt.db.all<{ checked_as: string | null }>("SELECT checked_as FROM payments WHERE type = 'refund' ORDER BY transaction_id")).map((p) => p.checked_as);
    for (let i = 0; i < 6; i++) await s.pay({ id: `in_${i}`, day: "2026-02-10", who: `c${i}` });
    for (let i = 0; i < 3; i++) await refund(i, 100);
    await refund(0, 200);
    expect(await marks()).toEqual([null, null, null]); // never looked up
    await refund(0, 100);

    const id = await lookUp();
    expect(await marks()).toEqual(["plain", "plain", "test"]);
    await refund(1, 100); // the same again
    await refund(0, 900);
    await refund(2, 900); // still a test
    expect(await marks()).toEqual(["different", "plain", "test"]);
    const { data } = await s.freeze(id);
    expect(data.checks[0].not_found).toBe(6); // the sales: the provider did list the refunds
    expect(data.providers[0].found).toBe(2); // not the changed one

    charges = [charge(0, 900, true), charge(1, 100, true), charge(2, 900, false)];
    await lookUp();
    expect(await marks()).toEqual(["plain", "plain", "test"]);
  });

  it("tells for how much of the linked money the provider holds the same visitor id", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    const held = ["visitor-0", "visitor-1", "somebody-else", null, null];
    for (let i = 0; i < 5; i++) {
      await s.visit(`s${i}`, "2026-02-09", "Email", "Newsletter");
      await s.pay({ id: `in_${i}`, day: "2026-02-10", who: `c${i}`, session: `s${i}`, visitor: `visitor-${i}` });
    }
    const data = held.map((id, i) => invoice(`in_${i}`, `c${i}`, "2026-02-10", { metadata: id ? { openrev_visitor_id: id } : {} }));
    vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/invoices") ? data : [], has_more: false }));
    const r = await s.start();
    for (let done = false; !done; ) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
    expect((await s.freeze(r.id)).data.traced).toMatchObject({ linked: 100, at_provider: 40 });
  });

  it("doesn't confirm customers and subscriptions the provider doesn't know", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    for (let i = 0; i < 6; i++) await s.pay({ id: `in_${i}`, day: "2026-02-10", who: `made-up-${i}`, via: "api" });
    await s.pay({ id: "in_6", day: "2026-02-10", who: "real", via: "webhook", sub: "another" });
    const data = [0, 1, 2, 3, 4, 5, 6].map((i) => invoice(`in_${i}`, "real", "2026-02-10"));
    vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/invoices") ? data : [], has_more: false }));
    const r = await s.start();
    for (let done = false; !done; ) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
    const report = (await s.freeze(r.id)).data;
    expect(report.checks[0].different).toBe(7);
    expect(report.evidence.map((e) => e.kind)).toEqual(["signed", "owner"]);
  });

  it("confirms the first charge after a trial, which the provider lists as a renewal", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    for (const who of ["trial", "other"]) await s.pay({ id: `in_${who}`, day: "2026-02-10", who, sub: `sub_${who}` });
    // On the same subscription, a payment that the provider lists as the first sale still can't be a renewal.
    await s.pay({ id: "in_wrong", day: "2026-02-10", who: "trial", sub: "sub_trial", type: "renewal" });
    await linkSubscription(s.rt.db, s.site, "stripe", { transactionId: "in_trial", subscriptionId: "sub_trial", trialEndedAt: at("2026-02-10") });
    const data = ["trial", "other"].map((who) => invoice(`in_${who}`, who, "2026-02-10", { billing_reason: "subscription_cycle", subscription: `sub_${who}` }));
    data.push(invoice("in_wrong", "trial", "2026-02-10", { subscription: "sub_trial" }));
    vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/invoices") ? data : [], has_more: false }));
    const r = await s.start();
    for (let done = false; !done; ) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
    const rows = await s.rt.db.all<{ transaction_id: string; checked_as: string }>("SELECT transaction_id, checked_as FROM payments ORDER BY transaction_id");
    expect(rows.map((p) => [p.transaction_id, p.checked_as])).toEqual([["in_other", "different"], ["in_trial", "plain"], ["in_wrong", "different"]]);
  });

  it("counts customers, not their subscriptions, before it shows MRR, and rounds it", async () => {
    const s = await setup(make);
    for (let i = 0; i < 5; i++) await s.pay({ id: `a${i}`, day: "2026-01-10", who: "agency", sub: `sub${i}`, amount: 5000 });
    for (let i = 0; i < 6; i++) await s.pay({ id: `t${i}`, day: "2026-02-10", who: `c${i}`, sub: `other${i}`, amount: 5333 });
    const { data } = await s.make();
    expect(data.mrr!.months[0]).toEqual({ month: "2026-01", mrr: null, subscribers: 5 });
    expect(data.mrr!.rounded_to).toBe(500);
    for (const m of data.mrr!.months) expect((m.mrr ?? 0) % 500).toBe(0);
    for (const c of data.mrr!.changes) expect(Math.abs(c.amount) % 500).toBe(0);
  });

  it("counts a subscription as staying only when it went on", async () => {
    const s = await setup(make);
    // From December on, so that months of every length come by. Half of them stop after three payments.
    for (let i = 0; i < 12; i++) {
      const day = (m: number) => new Date(Date.UTC(2025, m, 10)).toISOString().slice(0, 10);
      for (let m = 0; m < (i % 2 ? 3 : 4); m++) await s.pay({ id: `t${i}-${m}`, day: day((i >> 1) + m), who: `c${i}`, sub: `sub${i}`, type: m ? "renewal" : "new" });
    }
    const { data } = await s.make({ from: "2025-01" });
    expect(data.retention![0]).toMatchObject({ name: "All subscriptions", after: { "3": { of: 12, share: 50 } } });
  });

  it("doesn't count payments that don't say who paid as customers", async () => {
    const s = await setup(make);
    for (let i = 0; i < 6; i++) await s.pay({ id: `x${i}`, day: "2026-01-10", who: "nobody", customer: null, email: "" });
    await s.rt.db.run("UPDATE payments SET email = NULL");
    const { made } = await s.make();
    expect(made.status).toBe(422);
    expect(made.json.error).toContain("don't tell who paid");
    await shop(s);
    const { data } = await s.make();
    expect(data.total).toMatchObject({ customers: 12, unknown_payments: 6, payments: 42, revenue: 42_000 });
    expect(data.customers!.biggest).toBe(7);
  });

  it("says that one channel is big when it has too few customers to be named", async () => {
    const s = await setup(make);
    await shop(s);
    await s.visit("sx", "2026-02-01", "Referral", "partner.example");
    await s.pay({ id: "big", day: "2026-02-15", who: "big", amount: 500_000, session: "sx" });
    expect((await s.make()).data.customers!.biggest_channel).toEqual({ name: null, share: 93 });
  });

  it("puts providers' months together along the lines of the report's months", async () => {
    const s = await setup(make);
    // January 7 customers, February 3 more by Stripe and API, March many.
    const plan: [string, string, number][] = [["2026-01-10", "stripe", 7], ["2026-02-10", "stripe", 3], ["2026-03-10", "stripe", 6], ["2026-01-11", "api", 2], ["2026-02-11", "api", 1], ["2026-03-11", "api", 5]];
    for (const [n, [day, provider, count]] of plan.entries()) for (let i = 0; i < count; i++) await s.pay({ id: `p${n}-${i}`, day, who: `w${n}-${i}`, provider, via: provider === "api" ? "api" : "webhook", amount: 1000 + n });
    const { data } = await s.make();
    const starts = data.months.map((m) => m.from);
    for (const p of data.providers) for (const m of p.months) {
      expect(starts).toContain(m.from);
      expect(data.months.map((x) => x.to)).toContain(m.to);
    }
  });

  it("doesn't let one payment be worked out from a channel and a campaign", async () => {
    const s = await setup(make);
    await shop(s);
    await s.visit("plain", "2026-02-01", "Email", "Newsletter");
    await s.pay({ id: "single", day: "2026-02-15", who: "single", amount: 12_345, session: "plain" });
    const { data } = await s.make();
    expect(data.rounded_to).toBeGreaterThan(100);
    for (const r of [...data.channels!, ...data.sources!, ...data.campaigns!]) {
      expect(r.revenue % data.rounded_to).toBe(0);
      expect(r.customers % 5).toBe(0);
      expect(r).not.toHaveProperty("payments");
    }
  });

  it("doesn't tell what a new customer paid through two months, but gives an exact total to compare", async () => {
    const s = await setup(make);
    for (let m = 1; m <= 3; m++) for (let i = 0; i < 12; i++) await s.pay({ id: `a${m}-${i}`, day: `2026-0${m}-05`, who: `c${i}` });
    for (let m = 2; m <= 3; m++) await s.pay({ id: `n${m}`, day: `2026-0${m}-06`, who: "new", amount: 7123 });
    const { data, text } = await s.make();
    expect(data.months_rounded_to).toBeGreaterThan(100);
    for (const m of data.months) expect(m.revenue % data.months_rounded_to).toBe(0);
    for (const m of data.providers[0].months) expect(m.amount % data.providers[0].rounded_to).toBe(0);
    expect([data.total.revenue, data.providers[0].total]).toEqual([50_246, 50_246]);
    expect(withoutTimes(text)).not.toContain("19123");
  });

  it("keeps rounding when refunds are higher than the money paid", async () => {
    const s = await setup(make);
    await shop(s);
    for (let i = 0; i < 6; i++) await s.pay({ id: `r${i}`, day: "2026-03-20", who: `c${i}`, session: `s${i}`, type: "refund", amount: -9000 });
    const { data } = await s.make();
    expect(data.total.revenue).toBeLessThan(0);
    expect(data.rounded_to).toBeGreaterThan(100);
  });

  it("doesn't tell one subscriber's MRR through the changes", async () => {
    const s = await setup(make);
    await s.pay({ id: "stays", day: "2026-01-05", who: "stays", sub: "stays", amount: 7123 });
    await s.pay({ id: "stays2", day: "2026-02-05", who: "stays", sub: "stays", amount: 7123, type: "renewal" });
    await s.pay({ id: "stays3", day: "2026-03-05", who: "stays", sub: "stays", amount: 7123, type: "renewal" });
    for (let i = 0; i < 6; i++) await s.pay({ id: `g${i}`, day: "2026-01-06", who: `g${i}`, sub: `g${i}`, amount: 2500 });
    const { data } = await s.make();
    expect(data.mrr!.months.at(-1)!.mrr).toBeNull();
    expect(data.mrr!.changes).toEqual([]);
    expect(data.mrr!.changes_left_out).toBe(true);
  });

  it("shows no share or number of refunds of a few customers", async () => {
    const s = await setup(make);
    await shop(s);
    await s.pay({ id: "r", day: "2026-03-20", who: "c1", session: "s1", type: "refund", amount: -1000 });
    expect((await s.make()).data.customers).toMatchObject({ refunds: null, refund_share: null, refund_payments: null });
  });

  it("says when a provider's payments don't tell who paid", async () => {
    const s = await setup(make);
    await shop(s);
    await s.pay({ id: "anon", day: "2026-02-15", who: "x", customer: null, provider: "api", via: "api" });
    await s.rt.db.run("UPDATE payments SET email = NULL, visitor_id = NULL WHERE transaction_id = 'anon'");
    expect((await s.make()).data.left_out_providers).toEqual([{ name: "Payments API · USD", reason: "anonymous" }]);
  });

  it("stops a look-up when the settings were changed", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    const r = await s.start();
    expect(JSON.stringify(r)).not.toContain("settings");
    await s.rt.db.run("UPDATE integrations SET config = 'other' WHERE id = 'i1'");
    vi.stubGlobal("fetch", async () => Response.json({ data: [], has_more: false }));
    expect((await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).status).toBe(400);
  });

  it("starts the traffic with the first visit, not with zeros", async () => {
    const s = await setup(make);
    await shop(s);
    await s.rt.db.run("DELETE FROM sessions WHERE started_at < ?", [at("2026-02-01")]);
    await s.visit("later", "2026-03-02", "Email", "Newsletter");
    const { traffic } = (await s.make()).data;
    expect(traffic!.since).toBe("2026-03");
    expect(traffic!.months.map((m) => m.month)).toEqual(["2026-03"]);
    // To the day, also within the first month.
    expect(traffic!.since_day).toBe("2026-03-02");
    expect((await s.make({ from: "2026-03" })).data.traffic).toMatchObject({ since: null, since_day: "2026-03-02" });
  });

  it("says that visitors are an estimate when they come from daily totals", async () => {
    const s = await setup(make);
    await shop(s);
    const before = (await s.make()).data.traffic!;
    expect(before.estimated).toBeUndefined();
    await rollUpAll(await fullRuntime(s.rt.db), at("2026-12-01"));
    // The visits themselves are gone.
    await s.rt.db.run("UPDATE sites SET raw_from = rolled_until");
    await s.rt.db.run("DELETE FROM sessions");
    invalidateSite(s.site);
    const after = (await s.make()).data.traffic!;
    expect(after.estimated).toBe(true);
    const exact = (t: typeof before) => t.months.map(({ month, visits, pageviews }) => ({ month, visits, pageviews }));
    expect(exact(after)).toEqual(exact(before));
    // Never came more than once here, so even they're the same.
    expect(after.channels).toEqual(before.channels);
  });

  it("covers months whose visits are mostly deleted, with the same sales, and leaves an older report as it was", async () => {
    const s = await setup(make);
    const DAY = 86_400_000;
    const end = at("2026-07-01") - DAY / 2;
    const site = "long-website-01";
    // Two years, or less where adding up each day takes long.
    const [from, months] = _name === "sqlite" ? ["2024-07", 24] : ["2026-03", 4];
    await fillSite(s.rt.db, { site, end, days: Math.round((end - at(`${from}-01`)) / DAY) + 1, perDay: 4 });
    await s.rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) SELECT ?, id, 'owner', 1 FROM users", [site]);
    const reports = `/api/sites/${site}/reports`;
    const stored = async (id: string) => {
      const { data, report } = (await s.owner(`${reports}/${id}`)).json;
      return { id, data: data as string, fingerprint: report.fingerprint as string };
    };
    const report = async () => {
      const made = await s.owner(reports, { from, to: "2026-06" });
      expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
      const { id } = made.json.report;
      expect((await s.owner(`${reports}/${id}/freeze`, {})).status).toBe(200);
      return stored(id);
    };
    const old = await report();
    const before = JSON.parse(old.data) as SellerReport;
    expect(before.traffic!.estimated).toBeUndefined();

    const now = end + 60 * DAY;
    const rt = await fullRuntime(s.rt.db);
    rt.db.size = async () => 1e9;
    await rollUpAll(rt, now);
    await s.rt.db.run("UPDATE rollup_days SET created_at = ?", [now - 3 * DAY]);
    const visits = async () => Number((await s.rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE site_id = ?", [site]))!.n);
    const all = await visits();
    for (let done = false; !done; ) {
      const { marked, cleared } = await makeRoom(rt, now, { batches: Infinity, until: Infinity });
      done = !marked && !cleared;
    }
    invalidateSite(site);
    expect(await visits()).toBeLessThan(all / 2);

    const after = JSON.parse((await report()).data) as SellerReport;
    const { traffic: a, made_at: _a, ...salesBefore } = before;
    const { traffic: b, made_at: _b, ...salesAfter } = after;
    expect(salesAfter).toEqual(salesBefore);
    expect(b).toMatchObject({ estimated: true, since: null, imported: 0 });
    expect(b!.months).toHaveLength(months);
    const exact = (t: typeof a) => t!.months.map(({ month, visits, pageviews }) => ({ month, visits, pageviews }));
    expect(exact(b)).toEqual(exact(a));
    const about = (x: number, y: number) => expect(Math.abs(x - y), `${x} for ${y}`).toBeLessThanOrEqual(Math.max(3, y * 0.03));
    b!.months.forEach((m, i) => about(m.visitors, a!.months[i].visitors));
    for (const c of a!.channels) about(b!.channels.find((x) => x.name === c.name)!.visitors, c.visitors);
    // What was frozen before is the same text, with the same fingerprint.
    expect(old.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await stored(old.id)).toEqual(old);
  }, 120_000);

  it("never calls test payments real ones", async () => {
    const s = await setup(make);
    const { id } = await stripeShop(s, "rk_test_x");
    const { data } = await s.freeze(id);
    expect(data.checks[0].mode).toBe("test");
    expect(data.evidence).toEqual([{ kind: "test", share: 100 }]);
    expect(data.months.every((m) => !m.checked)).toBe(true);
  });

  it("reads from each payment whether it's a test when the key doesn't tell", async () => {
    const s = await setup(make);
    await s.connect("i1", "lemonsqueezy", { webhookSecret: "x", apiKey: "eyJ0" });
    const order = (i: number, extra: object) => ({ type: "orders", id: String(i), attributes: { status: "paid", total: 1000, currency: "USD", customer_id: `c${i}`, created_at: "2026-02-10T12:00:00Z", ...extra } });
    for (let i = 0; i < 12; i++) await s.pay({ id: `order_${i}`, day: "2026-02-10", who: `c${i}`, customer: `c${i}`, provider: "lemonsqueezy" });
    const report = async (test: (i: number) => object) => {
      // The 13th isn't stored: a test that isn't there isn't missing.
      const data = Array.from({ length: 13 }, (_, i) => order(i, test(i)));
      vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/orders") ? data : [] }));
      const r = await s.start();
      for (let done = false; !done; ) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
      const made = (await s.freeze(r.id)).data;
      return [made.checks[0].mode, made.checks[0].missing, made.evidence.map((e) => [e.kind, e.share])];
    };
    expect(await report((i) => ({ test_mode: i >= 6 }))).toEqual(["live", 0, [["checked", 50], ["test", 50]]]);
    expect(await report(() => ({ test_mode: true }))).toEqual(["test", 0, [["test", 100]]]);
    // A test stays one when something else about it differs.
    expect(await report((i) => ({ test_mode: i > 0, ...(i > 0 ? { customer_id: "another" } : {}) }))).toEqual(["live", 0, [["checked", 8], ["test", 92]]]);
  });

  it("says when the owner counts test payments, and knows a connection the owner marked as a test", async () => {
    const s = await setup(make);
    await shop(s);
    expect((await s.make()).data.counts_tests).toBe(false);
    await s.rt.db.run("UPDATE sites SET settings = ?", [JSON.stringify({ countTestPayments: true })]);
    expect((await s.make()).data.counts_tests).toBe(true);
    const row = { id: "i", provider: "stripe", config: await encryptConfig(s.rt, { apiKey: "rk_live_x" }) } as Parameters<typeof newCheck>[1];
    expect((await newCheck(s.rt, row)).mode).toBe("live");
    expect((await newCheck(s.rt, Object.assign(row, { test_mode: 1 }))).mode).toBe("test");
  });

  it("says that tests may be in it when the setting is off again, but not for a provider of the owner's own", async () => {
    const s = await setup(make);
    for (let i = 0; i < 6; i++) await s.pay({ id: `a${i}`, day: "2026-02-10", who: `c${i}`, via: "api", provider: "own-shop" });
    expect((await s.make()).data).toMatchObject({ counts_tests: false, maybe_tests: false });
    for (let i = 0; i < 6; i++) await s.pay({ id: `t${i}`, day: "2026-02-10", who: `t${i}`, via: "api" });
    expect((await s.make()).data).toMatchObject({ counts_tests: false, maybe_tests: true });
  });

  it("rounds months by the money paid, also when nearly all of it was given back", async () => {
    const s = await setup(make);
    for (let i = 0; i < 12; i++) {
      await s.pay({ id: `p${i}`, day: "2026-02-10", who: `c${i}`, amount: 10_000 });
      await s.pay({ id: `r${i}`, day: "2026-02-11", who: `c${i}`, type: "refund", amount: -9990 });
    }
    const { data } = await s.make();
    expect([data.months_rounded_to, data.providers[0].rounded_to].every((x) => x >= 1000)).toBe(true);
  });

  it("calls nothing from a test account checked, also when the website counts tests", async () => {
    const s = await setup(make);
    await s.rt.db.run("UPDATE sites SET settings = ?", [JSON.stringify({ countTestPayments: true })]);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    await s.rt.db.run("UPDATE integrations SET test_mode = 1 WHERE id = 'i1'");
    for (let i = 0; i < 6; i++) await s.pay({ id: `in_${i}`, day: "2026-02-10", who: `c${i}`, via: "api" });
    const data = Array.from({ length: 6 }, (_, i) => invoice(`in_${i}`, `c${i}`, "2026-02-10", { livemode: true }));
    vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/invoices") ? data : [], has_more: false }));
    const r = await s.start();
    for (let done = false; !done; ) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
    const report = (await s.freeze(r.id)).data;
    expect([report.counts_tests, report.checks[0].mode, report.total.revenue]).toEqual([true, "test", 6000]);
    expect(report.evidence).toEqual([{ kind: "test", share: 100 }]);
    expect(report.months.every((m) => !m.checked)).toBe(true);
  });

  it("compares emails when one side has no customer id, and wants a fresh look-up", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    for (let i = 0; i < 6; i++) await s.pay({ id: `in_${i}`, day: "2026-02-10", who: `c${i}`, customer: null });
    const data = Array.from({ length: 6 }, (_, i) => invoice(`in_${i}`, "one", "2026-02-10", { customer_email: "one@buyers.example" }));
    vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/invoices") ? data : [], has_more: false }));
    const r = await s.start();
    let check: Json;
    do check = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check;
    while (!check.done);
    expect(check.different).toBe(6);
    const row = (await s.rt.db.first<{ checks: string }>("SELECT checks FROM seller_reports WHERE id = ?", [r.id]))!;
    const old = JSON.parse(row.checks);
    old.i1.started -= 2 * 86_400_000;
    await s.rt.db.run("UPDATE seller_reports SET checks = ? WHERE id = ?", [JSON.stringify(old), r.id]);
    expect((await s.owner(`${s.reports}/${r.id}/freeze`, {})).status).toBe(409);
  });

  it("asks each payment when the key doesn't tell, and calls none real before it knows", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "some-key" });
    for (let i = 0; i < 6; i++) await s.pay({ id: `in_${i}`, day: "2026-02-10", who: `c${i}`, via: "import" });
    const before = (await s.make()).data;
    expect([before.checks[0].mode, before.evidence]).toEqual(["unknown", [{ kind: "unknown", share: 100 }]]);
    for (const [livemode, mode, kind] of [[true, "live", "checked"], [false, "test", "test"]] as const) {
      const data = Array.from({ length: 6 }, (_, i) => invoice(`in_${i}`, `c${i}`, "2026-02-10", { livemode }));
      vi.stubGlobal("fetch", async (url: string | URL | Request) => Response.json({ data: String(url instanceof Request ? url.url : url).includes("/invoices") ? data : [], has_more: false }));
      const r = await s.start();
      for (let done = false; !done; ) done = (await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).json.check.done;
      const report = (await s.freeze(r.id)).data;
      expect([report.checks[0].mode, report.evidence]).toEqual([mode, [{ kind, share: 100 }]]);
    }
  });

  it("shows the provider's error, and checks nothing twice", async () => {
    const s = await setup(make);
    await s.connect("i1", "stripe", { apiKey: "rk_live_x" });
    await s.connect("i2", "gumroad", { token: "tok_1234567890" });
    const r = await s.start();
    expect(r.checks.map((c: Json) => [c.id, c.mode, c.blocked])).toEqual(expect.arrayContaining([["i1", "live", undefined], ["i2", "unknown", "unsupported"]]));
    vi.stubGlobal("fetch", async () => Response.json({ error: { message: "No such key" } }, { status: 401 }));
    expect((await s.owner(`${s.reports}/${r.id}/checks/i1`, {})).status).toBe(400);
    expect((await s.owner(`${s.reports}/${r.id}/checks/i2`, {})).status).toBe(400);
    vi.stubGlobal("fetch", async () => Response.json({ data: [], has_more: false }));
    const both = await Promise.all([1, 2].map(() => s.owner(`${s.reports}/${r.id}/checks/i1`, {})));
    const saved = JSON.parse((await s.rt.db.first<{ checks: string }>("SELECT checks FROM seller_reports WHERE id = ?", [r.id]))!.checks).i1;
    // Each accepted answer moved the check on by exactly one page.
    expect(["sessions:", "invoices:", "charges:"].indexOf(saved.cursor)).toBe(both.filter((b) => b.status === 200).length);
  });

  it("is frozen, and its fingerprint is the one of the data and of the link", async () => {
    const s = await setup(make);
    await shop(s);
    const { id, text, made } = await s.make();
    const hash = createHash("sha256").update(text).digest("hex");
    expect(made.json.report.fingerprint).toBe(hash);
    expect(made.json.report.url).toMatch(new RegExp(`/report/[a-z0-9]{32}#${hash}$`));
    expect(made.json.report.shared).toBe(false);
    await s.rt.db.run("UPDATE payments SET revenue = 5");
    expect((await s.owner(`${s.reports}/${id}`)).json.data).toBe(text);
    expect((await s.owner(`${s.reports}/${id}/freeze`, {})).status).toBe(409);
    expect((await s.owner(`${s.reports}/${id}/checks/i1`, {})).status).toBe(409);
    const list = (await s.owner(s.reports)).json.reports;
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty("data");
  });

  it("opens for a buyer only while it's shared, and counts it", async () => {
    const s = await setup(make);
    await shop(s);
    const { id, text, made } = await s.make();
    const path = `/api${new URL(made.json.report.url).pathname}`;
    const buyer = client(s.app);
    expect((await buyer(path, {})).status).toBe(404);
    const change = (body: unknown) => s.owner(`${s.reports}/${id}`, body, "PATCH");
    await change({ shared: true });
    await Promise.all([change({ password: "open sesame" }), change({ shared: false })]);
    const both = (await s.owner(`${s.reports}/${id}`)).json.report;
    expect([both.shared, both.has_password]).toEqual([false, true]);
    await change({ password: null });
    await change({ shared: true });
    const open = await buyer(path, {});
    expect(open.json).toEqual({ data: text, fingerprint: made.json.report.fingerprint });
    expect(open.headers.get("x-robots-tag")).toContain("noindex");
    expect(open.headers.get("cache-control")).toBe("no-store");
    expect(open.headers.get("set-cookie")).toBeNull();
    expect((await buyer(path)).status).toBe(404); // a preview's GET opens nothing
    expect((await s.owner(`${s.reports}/${id}`)).json.report.opens).toBe(1);

    expect((await change({ expires_at: Date.now() - 1 })).status).toBe(400);
    await change({ expires_at: Date.now() + 60_000 });
    expect((await buyer(path, {})).status).toBe(200);
    await s.rt.db.run("UPDATE seller_reports SET expires_at = 5");
    const ended = await buyer(path, {});
    await change({ shared: false, expires_at: null });
    const off = await buyer(path, {});
    const never = await buyer(`/api/report/${"x".repeat(32)}`, {});
    expect([ended.status, off.status, never.status]).toEqual([404, 404, 404]);
    expect(off.json).toEqual(ended.json);
    expect(never.json).toEqual(ended.json);
    await change({ shared: true });
    expect((await buyer(path, {})).json.data).toBe(text);
    await s.owner(`${s.reports}/${id}`, undefined, "DELETE");
    expect((await buyer(path, {})).status).toBe(404);
  });

  it("asks for the password, and stops guessing", async () => {
    const s = await setup(make);
    await shop(s);
    const { id, made } = await s.make();
    const path = `/api${new URL(made.json.report.url).pathname}`;
    expect((await s.owner(`${s.reports}/${id}`, { password: "short" }, "PATCH")).status).toBe(400);
    const set = await s.owner(`${s.reports}/${id}`, { shared: true, password: "open sesame" }, "PATCH");
    expect(set.json.report.has_password).toBe(true);
    expect(JSON.stringify(set.json)).not.toMatch(/password_hash|pbkdf2/i);
    const buyer = client(s.app);
    expect((await buyer(path, {})).json).toMatchObject({ password: true });
    expect((await buyer(path, { password: "wrong" })).status).toBe(403);
    expect((await buyer(path, { password: "open sesame" })).status).toBe(200);
    for (let i = 0; i < 9; i++) await buyer(path, { password: `wrong${i}` });
    expect((await buyer(path, { password: "open sesame" })).status).toBe(429);
    expect((await client(s.app)(path, { password: "open sesame" })).status).toBe(200);
    expect((await s.owner(`${s.reports}/${id}`)).json.report.opens).toBe(2);
  });

  it("is only for admins who see revenue, on their own website", async () => {
    const s = await setup(make);
    await shop(s);
    const { id } = await s.make();
    const other = client(s.app);
    const user = (await createUser(s.rt.db, { email: "viewer@example.com", password: "password123" })).id;
    expect((await other("/api/auth/login", { email: "viewer@example.com", password: "password123" })).status).toBe(200);
    expect((await other(s.reports)).status).toBeGreaterThanOrEqual(403);
    await s.rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'viewer', 1)", [s.site, user]);
    expect((await other(`${s.reports}/${id}`)).status).toBe(403);
    expect((await other(s.reports, { from: "2026-01", to: "2026-02" })).status).toBe(403);
    expect((await client(s.app)(s.reports)).status).toBe(401);
  });

  it("says what was left out, and refuses a period that makes no sense", async () => {
    const s = await setup(make);
    await shop(s);
    const { data } = await s.make({ sections: ["channels", "traffic", "nonsense"] });
    expect(data.sections).toEqual(["channels", "traffic"]);
    expect(data.left_out).toEqual(["sources", "campaigns", "mrr", "retention", "customers"]);
    expect(data).not.toHaveProperty("customers");
    expect(data.evidence.length).toBeGreaterThan(0);
    for (const body of [{ from: "2026-03", to: "2026-01" }, { from: "2026-13", to: "2026-13" }, { from: "2026-01", to: "2999-01" }, { from: "2001-01", to: "2026-01" }, {}]) expect((await s.owner(s.reports, body)).status, JSON.stringify(body)).toBe(400);
  });

  it("never says that a source set by hand was linked by OpenRev", async () => {
    const s = await setup(make);
    await shop(s);
    // Half of the money: a visit the owner picked, a source they named, and what follows them.
    await s.rt.db.run("UPDATE payments SET match_set_by = 'row-t0-01', match_method = 'chosen', checked_at = 1, checked_as = 'link' WHERE first_session_id IN ('s0','s1','s2')");
    await s.rt.db.run("UPDATE payments SET match_set_by = 'row-t3-01', match_method = 'by_hand' WHERE first_session_id IN ('s3','s4','s5')");
    expect((await s.make()).data.traced).toEqual({ linked: 50, deleted: 0, unlinked: 0, before: 0, elsewhere: 0, by_hand: 50, not_checked: 0, of_traceable: 100, at_provider: null });
    // A row of its own in every table, not the channel, source or campaign the owner chose.
    await s.rt.db.run("UPDATE sessions SET channel = 'Email', source = 'Newsletter', utm_campaign = 'spring' WHERE id IN ('s0','s1','s2')");
    const { data } = await s.make();
    const HAND = "Set by the seller";
    expect(data.channels!.map((c) => [c.name, c.revenue]).sort()).toEqual([["Email", 18_000], [HAND, 18_000]]);
    expect(data.sources!.map((c) => [c.channel, c.name, c.revenue]).sort()).toEqual([["Email", "Newsletter", 18_000], [HAND, HAND, 18_000]]);
    expect(data.campaigns!.map((c) => [c.name, c.revenue]).sort()).toEqual([[HAND, 18_000], ["spring", 18_000]].sort());
    for (const m of data.months) expect(m.channels!.map((c) => [c.name, c.share]).sort()).toEqual([["Email", 50], [HAND, 50]]);
    expect(data.customers!.biggest_channel).toEqual({ name: "Email", share: 50 });
    expect((await s.make({ from: "2026-01", to: "2026-08" })).data.retention!.map((r) => r.name).sort()).toEqual(["All subscriptions", "Email", HAND]);
    // Also once the visit they picked is deleted.
    await s.rt.db.run("DELETE FROM sessions WHERE id IN ('s0','s1','s2')");
    expect((await s.make()).data.traced).toMatchObject({ linked: 50, deleted: 0, by_hand: 50 });
  });

  it("tells a deleted visit from a payment without one", async () => {
    const s = await setup(make);
    await shop(s);
    for (let i = 0; i < 6; i++) await s.pay({ id: `u${i}`, day: "2026-02-10", who: `u${i}`, session: null });
    await s.pay({ id: "old2", day: "2026-03-10", who: "u0", session: null, amount: 6000 });
    for (const [reason, ids] of [["no_visitor_id", "'u0','u1','u2','u3'"], ["outside_website", "'u5'"], ["before_script", "'old2'"]]) await s.rt.db.run(`UPDATE payments SET match_reason = ? WHERE transaction_id IN (${ids})`, [reason]);
    await s.rt.db.run("DELETE FROM sessions WHERE channel = 'Email'");
    const { data } = await s.make();
    // The same share as the dashboard's "Revenue traced".
    expect(data.traced).toMatchObject({ linked: 38, deleted: 38, unlinked: 8, before: 13, elsewhere: 2, not_checked: 2, of_traceable: null });
    await s.rt.db.run("UPDATE payments SET match_reason = 'no_visit' WHERE transaction_id = 'u4'");
    expect((await s.make()).data.traced).toMatchObject({ unlinked: 10, not_checked: 0, of_traceable: 44 });
    expect(data.channels!.map((c) => c.name).sort()).toEqual(["Not linked to a visit", "Organic Search"]);
  });

  it("goes with its website, and stays when only the data is reset", async () => {
    const s = await setup(make);
    await shop(s);
    await s.make();
    const count = async () => Number((await s.rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM seller_reports"))!.n);
    const { deleteSiteStatements } = await import("../src/server/routes/sites");
    await s.rt.db.batch(deleteSiteStatements(s.site, false));
    expect(await count()).toBe(1);
    await s.rt.db.batch(deleteSiteStatements(s.site, true));
    expect(await count()).toBe(0);
  });
});
