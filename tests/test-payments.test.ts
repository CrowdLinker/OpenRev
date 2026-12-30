import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { getProvider, PROVIDERS } from "../src/server/providers";
import { getSecret } from "../src/server/services/instance";
import { encryptString } from "../src/server/lib/crypto";
import { handleWebhook, importPage, type IntegrationRow } from "../src/server/services/integrations";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { deleteOldTestPayments, lastTestPayments } from "../src/server/services/test-payments";
import type { ProviderResult } from "../src/server/providers/types";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

describe.each(DATABASES)("test payments (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let siteId: string;
  let row: IntegrationRow;
  let n = 0;

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
  });
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    siteId = `tests-${++n}`;
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', 1)", [siteId]);
    row = await connect("stripe");
  });

  const connect = async (provider: string, testMode = 0): Promise<IntegrationRow> => {
    const id = `int-${provider}-${n}`;
    const config = await encryptString(await getSecret(rt), JSON.stringify({ webhookSecret: "s", apiKey: "k", token: "t", secretKey: "k" }));
    await rt.db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at, test_mode) VALUES (?, ?, ?, ?, 1, 1, ?)", [id, siteId, provider, config, testMode]);
    return (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [id]))!;
  };
  /** Delivers an event with a valid signature, through the provider's own parser. */
  const deliver = async (event: object, to = row) => {
    const verify = vi.spyOn(getProvider(to.provider)!, "verify").mockResolvedValue(true);
    const out = await handleWebhook(rt, to.id, { rawBody: JSON.stringify(event), headers: new Headers(), url: new URL("https://x.test/"), method: "POST" });
    verify.mockRestore();
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    return out.body;
  };
  const visit = (visitorId: string) =>
    createApp(() => rt).request("http://openrev.test/api/event", {
      method: "POST",
      headers: { "user-agent": UA, "content-type": "application/json" },
      body: JSON.stringify({ type: "pageview", websiteId: siteId, visitorId, href: "https://example.com/?utm_source=newsletter" }),
    });
  const checkout = (id: string, extra: object = {}, livemode: boolean | undefined = false) => ({
    type: "checkout.session.completed",
    livemode,
    data: { object: { id: `cs_${id}`, payment_intent: `pi_${id}`, mode: "payment", status: "complete", payment_status: "paid", amount_total: 2900, currency: "usd", created: Math.floor(Date.now() / 1000), customer: "cus_test", customer_details: { email: "buyer@example.com" }, ...extra } },
  });
  const count = async (table: string) => Number((await rt.db.first<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} WHERE site_id = ?`, [siteId]))!.c);
  const last = async (id = row.id) => (await lastTestPayments(rt, siteId)).get(id);

  it("stay out of the payments, customers and visitors, and show whether they were linked", async () => {
    await visit("visitor-aaaa");
    expect(await deliver(checkout("1", { metadata: { openrev_visitor_id: "visitor-aaaa" } }))).toMatchObject({ payments: 0, test_payments: 1 });
    expect([await count("payments"), await count("customers"), await count("test_payments")]).toEqual([0, 0, 1]);
    expect((await rt.db.first("SELECT email FROM visitors WHERE site_id = ? AND id = 'visitor-aaaa'", [siteId]))!.email).toBeNull();
    expect(await last()).toMatchObject({ source: "Newsletter", match_method: "checkout", match_reason: null });
  });

  it("say why they weren't linked, and are linked once the success page tells", async () => {
    await visit("visitor-bbbb");
    await deliver(checkout("2"));
    expect(await last()).toMatchObject({ source: null, match_reason: "no_visitor_id" });
    await rt.db.run("INSERT INTO checkout_refs (site_id, ref, visitor_id, created_at) VALUES (?, 'cs_2', 'visitor-bbbb', ?)", [siteId, Date.now()]);
    expect(await last()).toMatchObject({ source: "Newsletter", match_method: "success_page", match_reason: null });
    // The same event again changes nothing.
    await deliver(checkout("2"));
    expect(await last()).toMatchObject({ source: "Newsletter", match_method: "success_page" });
    expect(await count("test_payments")).toBe(1);
  });

  it("don't blame a blocked script because real sales carry an id", async () => {
    await visit("visitor-dddd");
    for (const i of ["a", "b", "c", "d"]) await deliver(checkout(`live-${i}`, { customer: null, customer_details: null, metadata: { openrev_visitor_id: "visitor-dddd" } }, true));
    await deliver(checkout("8", { customer: null, customer_details: null }));
    expect(await last()).toMatchObject({ match_reason: "no_visitor_id" });
  });

  it("a live payment, and one that doesn't say, always counts", async () => {
    await deliver(checkout("3", {}, true));
    await deliver({ ...checkout("4"), livemode: undefined });
    expect([await count("payments"), await count("test_payments")]).toEqual([2, 0]);
  });

  it("test trials aren't goals", async () => {
    await visit("visitor-cccc");
    const trial = (livemode: boolean) => ({ type: "customer.subscription.created", livemode, data: { object: { status: "trialing", customer: "cus_1", metadata: { openrev_visitor_id: "visitor-cccc" } } } });
    const goals = async () => Number((await rt.db.first<{ c: number }>("SELECT COUNT(*) AS c FROM events WHERE site_id = ? AND name = 'trial_started'", [siteId]))!.c);
    await deliver(trial(false));
    expect(await goals()).toBe(0);
    await deliver(trial(true));
    expect(await goals()).toBe(1);
  });

  it("count when the website says so, and when they already did", async () => {
    await rt.db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ countTestPayments: true }), siteId]);
    await deliver(checkout("5"));
    // It isn't proof of a sale.
    expect((await rt.db.first("SELECT received_via FROM payments WHERE site_id = ?", [siteId]))!.received_via).toBe("api");
    await rt.db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [siteId]);
    const refund = (pi: string) => ({ type: "charge.refunded", livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { id: `ch_${pi}`, payment_intent: pi, amount_refunded: 2900, currency: "usd" } } });
    // Its refund still undoes it, and a refund of one that never counted doesn't.
    await deliver(refund("pi_5"));
    await deliver(checkout("6"));
    await deliver(refund("pi_6"));
    expect(Number((await rt.db.first<{ r: number }>("SELECT SUM(revenue) AS r FROM payments WHERE site_id = ?", [siteId]))!.r)).toBe(0);
    expect([await count("payments"), await count("test_payments")]).toEqual([2, 2]);
  });

  const settings = (s: object) => rt.db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify(s), siteId]);
  const revenue = async () => Number((await rt.db.first<{ r: number | null }>("SELECT SUM(revenue) AS r FROM payments WHERE site_id = ?", [siteId]))!.r ?? 0);
  const invoice = (id: string, extra: object = {}) => ({
    type: "invoice.paid",
    livemode: false,
    data: { object: { id, billing_reason: "subscription_create", amount_paid: 2900, currency: "usd", created: Math.floor(Date.now() / 1000), customer: "cus_test", subscription: "sub_1", ...extra } },
  });
  const refundOf = (customer: string, amount = 2900) => ({
    type: "charge.refunded",
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: `ch_${customer}_${amount}`, payment_intent: "pi_unknown", customer, amount_refunded: amount, currency: "usd" } },
  });

  it("a refund that names another id than its sale only undoes one that counted", async () => {
    await settings({ countTestPayments: true });
    await deliver(invoice("in_1"));
    await settings({});
    await deliver(invoice("in_2", { customer: "cus_2" }));
    await deliver(refundOf("cus_2"));
    await deliver(refundOf("cus_test", 5000));
    expect(await revenue()).toBe(2900);
    await deliver(refundOf("cus_test"));
    expect(await revenue()).toBe(0);
  });

  it("a refund of a sale that was left out stays out when the website starts to count tests", async () => {
    await deliver(checkout("9"));
    await settings({ countTestPayments: true });
    await deliver({ type: "charge.refunded", livemode: false, created: 1, data: { object: { id: "ch_9", payment_intent: "pi_9", amount_refunded: 2900, currency: "usd" } } });
    expect(await revenue()).toBe(0);
  });

  it("keep the checkout's reason when the subscription's invoice follows, in either order", async () => {
    const session = { mode: "subscription", invoice: "in_3", subscription: "sub_1", payment_intent: null };
    await visit("visitor-eeee");
    await deliver(checkout("10", session));
    await deliver(invoice("in_3"));
    expect(await count("test_payments")).toBe(1);
    expect(await last()).toMatchObject({ match_reason: "no_visitor_id" });
    await deliver(invoice("in_4"));
    await deliver(checkout("11", { ...session, invoice: "in_4", metadata: { openrev_visitor_id: "visitor-never-seen" } }));
    await deliver(invoice("in_4"));
    expect(await last()).toMatchObject({ match_reason: "unknown_visitor_id" });
  });

  it("show a Paystack plan whose checkout doesn't pass the id, but not its later charges", async () => {
    const paystack = await connect("paystack");
    await visit("visitor-ffff");
    const charge = (reference: string, metadata: object = {}, customer = "CUS_1") => ({
      event: "charge.success",
      data: { domain: "test", status: "success", reference, amount: 5000, currency: "NGN", paid_at: new Date().toISOString(), plan: { plan_code: "PLN_1" }, customer: { customer_code: customer }, metadata },
    });
    await deliver(charge("r1", { openrev_visitor_id: "visitor-ffff" }), paystack);
    await deliver(charge("r2"), paystack);
    expect(await last(paystack.id)).toMatchObject({ source: "Newsletter" });
    await deliver(charge("r3", {}, "CUS_2"), paystack);
    expect(await last(paystack.id)).toMatchObject({ source: null, match_reason: "no_visitor_id" });
  });

  it("every payment of a connection that is marked as a test account", async () => {
    const paddle = await connect("paddle", 1);
    const event = { event_type: "transaction.completed", data: { id: "txn_1", status: "completed", currency_code: "USD", details: { totals: { grand_total: "1000", total: "1000" } }, created_at: new Date().toISOString() } };
    expect(await deliver(event, paddle)).toMatchObject({ test_payments: 1 });
    expect(await count("payments")).toBe(0);
    expect(await last(paddle.id)).toMatchObject({ source: null });
  });

  it("imports leave them out and say how many", async () => {
    const payment = { provider: "stripe", type: "new" as const, amount: 100, currency: "USD" };
    const spy = vi.spyOn(getProvider("stripe")!, "importHistory").mockResolvedValue({
      payments: [{ ...payment, transactionId: "live" }, { ...payment, transactionId: "test", test: true }],
      nextCursor: null,
    });
    expect(await importPage(rt, row, null)).toEqual({ imported: 1, tests: 1, nextCursor: null });
    spy.mockRestore();
  });

  it("imports leave no trial or plan of an uncounted test behind", async () => {
    const link = (id: string, test?: boolean) => ({ transactionId: id, subscriptionId: `sub-${id}`, trialEndedAt: 1, ...(test === undefined ? {} : { test }) });
    const spy = vi.spyOn(getProvider("stripe")!, "importHistory").mockResolvedValue({ payments: [], links: [link("live", false), link("test", true), link("untold")], nextCursor: null });
    const stored = async (from: IntegrationRow) => {
      await rt.db.run("DELETE FROM payment_links WHERE site_id = ?", [siteId]);
      await importPage(rt, from, null);
      return (await rt.db.all<{ transaction_id: string }>("SELECT transaction_id FROM payment_links WHERE site_id = ? ORDER BY transaction_id", [siteId])).map((l) => l.transaction_id);
    };
    expect(await stored(row)).toEqual(["live", "untold"]);
    expect(await stored({ ...row, test_mode: 1 })).toEqual([]);
    await rt.db.run(`UPDATE sites SET settings = '{"countTestPayments":true}' WHERE id = ?`, [siteId]);
    expect(await stored({ ...row, test_mode: 1 })).toEqual(["live", "test", "untold"]);
    spy.mockRestore();
  });

  it("are deleted after 30 days, and with the website's data", async () => {
    await deliver(checkout("7"));
    await deleteOldTestPayments(rt.db, Date.now());
    expect(await count("test_payments")).toBe(1);
    await deleteOldTestPayments(rt.db, Date.now() + 31 * 86_400_000);
    expect(await count("test_payments")).toBe(0);
    for (const all of [false, true]) {
      if (all) row = await connect("lemonsqueezy");
      await rt.db.run("INSERT INTO test_payments (site_id, provider, transaction_id, integration_id, type, ts, received_at) VALUES (?, 'stripe', 'x', ?, 'new', 1, 1)", [siteId, row.id]);
      await rt.db.batch(deleteSiteStatements(siteId, all));
      expect(await count("test_payments")).toBe(0);
    }
  });
});

it("Settings sets the marks, and shows the last test to admins", async () => {
  const rt = await testRuntime(await testDb());
  const app = createApp(() => rt);
  let cookie = "";
  const call = async (path: string, method = "GET", body?: object) => {
    const res = await app.request(`http://openrev.test${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    expect(res.status, path).toBeLessThan(300);
    return res.json();
  };
  await call("/api/auth/signup", "POST", { email: "owner@example.com", password: "supersecret", name: "Owner" });
  const { site } = await call("/api/sites", "POST", { domain: "example.com", name: "Example" });
  const { integration } = await call(`/api/sites/${site.id}/integrations`, "POST", { provider: "paddle", config: { webhookSecret: "s" }, test_mode: true });
  expect(integration.test_mode).toBe(true);
  const path = `/api/sites/${site.id}/integrations/${integration.id}`;
  // Changing something else keeps the mark.
  expect((await call(path, "PATCH", { enabled: true })).integration.test_mode).toBe(true);
  expect((await call(path, "PATCH", { test_mode: false })).integration.test_mode).toBe(false);
  await rt.db.run("INSERT INTO test_payments (site_id, provider, transaction_id, integration_id, type, ts, received_at, match_reason) VALUES (?, 'paddle', 'x', ?, 'new', 1, 1, 'no_visitor_id')", [site.id, integration.id]);
  expect((await call(`/api/sites/${site.id}/integrations`)).integrations[0].last_test).toMatchObject({ source: null, match_reason: "no_visitor_id" });
  expect((await call(`/api/sites/${site.id}`, "PATCH", { settings: { countTestPayments: true } })).site.settings.countTestPayments).toBe(true);
});

describe("the provider's test mark", () => {
  const parse = (id: string, event: object): Promise<ProviderResult> =>
    getProvider(id)!.parse({ rawBody: JSON.stringify(event), headers: new Headers(), url: new URL("https://x.test/"), method: "POST" }, {});
  it.each([
    ["stripe", { livemode: false }, { livemode: true }],
    ["lemonsqueezy", { data: { id: "1", attributes: { test_mode: true } } }, { data: { id: "1", attributes: { test_mode: false, first_order_item: { test_mode: true } } } }],
    ["creem", { object: { mode: "test" } }, { object: { mode: "prod" } }],
    ["paystack", { data: { domain: "test" } }, { data: { domain: "live" } }],
  ])("%s", async (id, test, live) => {
    expect((await parse(id, test)).test).toBe(true);
    expect((await parse(id, live)).test).toBe(false);
    expect((await parse(id, {})).test).toBe(false);
  });
  it("is on what is imported from a sandbox, and on no live payment", async () => {
    const page = (status: string) => ({ items: [{ id: "o1", payment_id: "p1", status, paid: true, total_amount: 1000, currency: "usd", created_at: "2026-01-01T00:00:00Z" }], pagination: { max_page: 1 } });
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new Response(JSON.stringify(page(String(url).includes("polar") ? "paid" : "succeeded"))));
    const tests = async (id: string, environment: string) => (await getProvider(id)!.importHistory!({ apiKey: "k", accessToken: "k", environment }, null)).payments.map((p) => p.test);
    expect([await tests("dodo", "test"), await tests("dodo", "live")]).toEqual([[true], [false]]);
    expect([await tests("polar", "sandbox"), await tests("polar", "production")]).toEqual([[true], [false]]);
    fetched.mockRestore();
  });
  it("is known for the providers that say they have one", () => {
    expect(PROVIDERS.filter((p) => p.marksTests).map((p) => p.id).sort()).toEqual(["creem", "gumroad", "lemonsqueezy", "paystack", "revenuecat", "shopify", "stripe"]);
  });
});
