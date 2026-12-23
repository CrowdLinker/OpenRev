import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { getProvider, PROVIDERS } from "../src/server/providers";
import { getSecret } from "../src/server/services/instance";
import { encryptString } from "../src/server/lib/crypto";
import { handleWebhook, importPage, type IntegrationRow } from "../src/server/services/integrations";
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
    const config = await encryptString(await getSecret(rt), JSON.stringify({ webhookSecret: "s", apiKey: "k", token: "t" }));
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
    await rt.db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [siteId]);
    const refund = (pi: string) => ({ type: "charge.refunded", livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { id: `ch_${pi}`, payment_intent: pi, amount_refunded: 2900, currency: "usd" } } });
    // Its refund still undoes it, and a refund of one that never counted doesn't.
    await deliver(refund("pi_5"));
    await deliver(checkout("6"));
    await deliver(refund("pi_6"));
    expect(Number((await rt.db.first<{ r: number }>("SELECT SUM(revenue) AS r FROM payments WHERE site_id = ?", [siteId]))!.r)).toBe(0);
    expect([await count("payments"), await count("test_payments")]).toEqual([2, 2]);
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

  it("are deleted after 30 days, and with the website's data", async () => {
    await deliver(checkout("7"));
    await deleteOldTestPayments(rt.db, Date.now());
    expect(await count("test_payments")).toBe(1);
    await deleteOldTestPayments(rt.db, Date.now() + 31 * 86_400_000);
    expect(await count("test_payments")).toBe(0);
  });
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
  it("is known for the providers that say they have one", () => {
    expect(PROVIDERS.filter((p) => p.marksTests).map((p) => p.id).sort()).toEqual(["creem", "gumroad", "lemonsqueezy", "paystack", "shopify", "stripe"]);
  });
});
