import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { importPage, type IntegrationRow } from "../src/server/services/integrations";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { signHex } from "./providers/_helpers";

// A Lemon Squeezy subscription's first payment arrives as an order, which doesn't name the subscription;
// `subscription_created` does. Whatever order the webhooks arrive in, and however often they are replayed, the first
// payment is stored once and counts toward MRR from the day it was paid.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SECRET = "ls-signing-secret-4f8a";
const DAY = 86_400_000;
const paidAt = new Date(Date.now() - 3 * DAY).toISOString();

const events = {
  order: {
    meta: { event_name: "order_created" },
    data: { type: "orders", id: "7001", attributes: { customer_id: 77, user_email: "ada@example.com", currency: "USD", total: 2900, status: "paid", refunded_amount: 0, created_at: paidAt } },
  },
  subscription: {
    meta: { event_name: "subscription_created" },
    data: { type: "subscriptions", id: "42", attributes: { order_id: 7001, customer_id: 77, user_email: "ada@example.com", status: "active", created_at: paidAt, renews_at: new Date(Date.parse(paidAt) + 31 * DAY).toISOString() } },
  },
  invoice: {
    meta: { event_name: "subscription_payment_success" },
    data: {
      type: "subscription-invoices",
      id: "5001",
      attributes: { subscription_id: 42, customer_id: 77, user_email: "ada@example.com", billing_reason: "initial", currency: "USD", status: "paid", total: 2900, refunded_amount: 0, created_at: paidAt },
    },
  },
};
type Name = keyof typeof events;

const ORDERS: Name[][] = [
  ["order", "subscription", "invoice"],
  ["order", "invoice", "subscription"],
  ["subscription", "order", "invoice"],
  ["subscription", "invoice", "order"],
  ["invoice", "order", "subscription"],
  ["invoice", "subscription", "order"],
];

describe.each(DATABASES)("Lemon Squeezy first payment in MRR (%s)", (_name, makeDb) => {
  afterEach(() => vi.unstubAllGlobals());

  // One database for the block (a pool of connections on PostgreSQL), one website per test.
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let sites = 0;
  const call = async (path: string, init: { body?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "User-Agent": UA, ...(init.headers ?? {}) };
    if (cookie) headers.Cookie = cookie;
    let body = init.raw;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["Content-Type"] = "application/json";
    }
    const res = await app.request(`http://openrev.test${path}`, { method: body !== undefined ? "POST" : "GET", headers, body });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    return { status: res.status, json: (await res.json().catch(() => null)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
  });

  async function setUp() {
    const siteId = (await call("/api/sites", { body: { domain: `shop${++sites}.example.com` } })).json.site.id as string;
    const integrationId = (await call(`/api/sites/${siteId}/integrations`, { body: { provider: "lemonsqueezy", config: { webhookSecret: SECRET, apiKey: "ls-api-key" } } })).json.integration.id as string;
    const send = async (event: Name | object) => {
      const raw = JSON.stringify(typeof event === "string" ? events[event] : event);
      const res = await call(`/api/webhooks/${integrationId}`, { raw, headers: { "Content-Type": "application/json", "X-Signature": await signHex("SHA-256", SECRET, raw) } });
      expect(res.status).toBe(200);
    };
    const state = async () => ({
      payments: await rt.db.all<{ transaction_id: string; subscription_id: string | null; amount: number; billing_interval?: string | null }>(
        "SELECT transaction_id, subscription_id, amount FROM payments WHERE site_id = ? ORDER BY transaction_id",
        [siteId],
      ),
      mrr: (await call(`/api/sites/${siteId}/stats/mrr?period=30d`)).json,
    });
    const intervals = () =>
      rt.db.all<{ transaction_id: string; billing_interval: string | null; billing_interval_count: number | null }>(
        "SELECT transaction_id, billing_interval, billing_interval_count FROM payments WHERE site_id = ? ORDER BY transaction_id",
        [siteId],
      );
    /** Runs "Import history" to the end against a stand-in for Lemon Squeezy's API. */
    const importHistory = async (api: Record<"orders" | "subscription-invoices" | "subscriptions", object>) => {
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        asked.push(url);
        const resource = new URL(url).pathname.split("/").pop() as keyof typeof api;
        return new Response(JSON.stringify({ meta: { page: { currentPage: 1, lastPage: 1 } }, ...api[resource] }));
      });
      const row = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [integrationId]))!;
      let cursor: string | null = null;
      do cursor = (await importPage(rt, row, cursor)).nextCursor;
      while (cursor);
      return asked;
    };
    const rows = () =>
      rt.db.all<{ transaction_id: string; subscription_id: string | null; billing_interval: string | null }>(
        "SELECT transaction_id, subscription_id, billing_interval FROM payments WHERE site_id = ? ORDER BY transaction_id",
        [siteId],
      );
    return { send, state, intervals, importHistory, rows };
  }

  /** `subscription_created` as Lemon Squeezy sends it: the first period runs from `created_at` to `renews_at`. */
  const created = (attributes: Record<string, unknown>) => ({
    meta: { event_name: "subscription_created" },
    data: { type: "subscriptions", id: "42", attributes: { ...events.subscription.data.attributes, ...attributes } },
  });
  const after = (days: number) => new Date(Date.parse(paidAt) + days * DAY).toISOString();

  it.each(ORDERS)("counts it once when the webhooks arrive as %s, %s, %s, and again when replayed", async (...order) => {
    const { send, state } = await setUp();
    for (const name of order) await send(name);
    const expected = [{ transaction_id: "order_7001", subscription_id: "42", amount: 2900 }];
    let s = await state();
    expect(s.payments.map((p) => ({ ...p, amount: Number(p.amount) }))).toEqual(expected);
    expect(s.mrr.summary).toMatchObject({ mrr: 2900, subscribers: 1, new_subscribers: 1 });

    for (const name of [...order].reverse()) await send(name);
    s = await state();
    expect(s.payments.map((p) => ({ ...p, amount: Number(p.amount) }))).toEqual(expected);
    expect(s.mrr.summary).toMatchObject({ mrr: 2900, subscribers: 1 });
  });

  it("leaves an order that started no subscription out of MRR", async () => {
    const { send, state } = await setUp();
    await send("order");
    const s = await state();
    expect(s.payments).toHaveLength(1);
    expect(s.payments[0].subscription_id).toBeNull();
    expect(s.mrr.summary).toMatchObject({ mrr: 0, subscribers: 0 });
  });

  it.each([
    ["the order first", ["order", "subscription"]],
    ["the subscription first", ["subscription", "order"]],
  ] as const)("spreads a yearly first payment over twelve months, with %s", async (_label, order) => {
    const { send, state, intervals } = await setUp();
    const yearly = created({ renews_at: after(365) });
    for (const name of order) await send(name === "order" ? "order" : yearly);
    await send(yearly);
    expect((await intervals()).map((p) => ({ ...p, billing_interval_count: Number(p.billing_interval_count) }))).toEqual([
      { transaction_id: "order_7001", billing_interval: "year", billing_interval_count: 1 },
    ]);
    const s = await state();
    // $29 a year is $2.42 a month, not $29.
    expect(s.mrr.summary).toMatchObject({ mrr: 242, subscribers: 1, assumed_interval: 0 });
  });

  it("counts a monthly first payment in full", async () => {
    const { send, state, intervals } = await setUp();
    await send("order");
    await send(created({ renews_at: after(31) }));
    expect((await intervals())[0]).toMatchObject({ billing_interval: "month" });
    expect((await state()).mrr.summary).toMatchObject({ mrr: 2900, subscribers: 1, assumed_interval: 0 });
  });

  it("takes no interval from a trial, whose renewal date is the end of the trial", async () => {
    const { send, state, intervals } = await setUp();
    // A 14-day trial of a yearly plan: the order is free, and `renews_at` says two weeks.
    await send({ ...events.order, data: { ...events.order.data, attributes: { ...events.order.data.attributes, total: 0 } } });
    await send(created({ status: "on_trial", trial_ends_at: after(14), renews_at: after(14) }));
    expect((await state()).payments).toEqual([]);
    // The first charge after the trial arrives as an invoice of the subscription.
    const paid = { ...events.invoice, data: { ...events.invoice.data, attributes: { ...events.invoice.data.attributes, billing_reason: "renewal", created_at: new Date(Date.now() - DAY).toISOString() } } };
    await send(paid);
    expect((await intervals()).map((p) => p.billing_interval)).toEqual([null]);
    expect((await state()).mrr.summary).toMatchObject({ subscribers: 1 });
  });

  it("waits for a renewal before counting a first payment whose interval the webhook didn't tell", async () => {
    const { send, state, rows } = await setUp();
    await send("order");
    await send(created({ renews_at: null }));
    // Counted as revenue, but not as a monthly subscription that would then look churned.
    expect(await rows()).toEqual([{ transaction_id: "order_7001", subscription_id: null, billing_interval: null }]);
    expect((await state()).mrr.summary).toMatchObject({ mrr: 0, subscribers: 0 });

    const renewal = { ...events.invoice, data: { ...events.invoice.data, attributes: { ...events.invoice.data.attributes, billing_reason: "renewal", created_at: new Date().toISOString() } } };
    await send(renewal);
    expect((await rows()).map((r) => r.subscription_id)).toEqual(["42", "42"]);
    expect((await state()).mrr.summary).toMatchObject({ subscribers: 1 });
  });

  it("imports history with each subscription's own interval, and leaves a lone payment of unknown interval out of MRR", async () => {
    const { importHistory, rows, state } = await setUp();
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
    const order = (id: string, total: number, daysAgo: number) => ({
      type: "orders",
      id,
      attributes: { customer_id: Number(id), user_email: `c${id}@example.com`, currency: "USD", total, status: "paid", refunded_amount: 0, created_at: at(daysAgo) },
    });
    const invoice = (id: string, subscription: number, total: number, daysAgo: number, reason = "renewal") => ({
      type: "subscription-invoices",
      id,
      attributes: { subscription_id: subscription, customer_id: subscription, billing_reason: reason, currency: "USD", status: "paid", total, refunded_amount: 0, created_at: at(daysAgo) },
    });
    const subscription = (id: string, orderId: number, variant: number, daysAgo: number) => ({
      type: "subscriptions",
      id,
      // As the API returns an older subscription: `renews_at` is its next renewal, not the end of its first period.
      attributes: { order_id: orderId, variant_id: variant, status: "active", created_at: at(daysAgo), renews_at: at(-20), trial_ends_at: null },
    });
    const asked = await importHistory({
      orders: { data: [order("8001", 12_000, 200), order("8002", 2900, 40), order("8003", 5000, 200), order("8004", 1000, 40), order("8005", 700, 10)] },
      "subscription-invoices": {
        data: [invoice("9001", 101, 12_000, 200, "initial"), invoice("9002", 102, 2900, 9), invoice("9004", 104, 1000, 9)],
      },
      subscriptions: {
        data: [subscription("101", 8001, 1, 200), subscription("102", 8002, 2, 40), subscription("103", 8003, 3, 200), subscription("104", 8004, 3, 40)],
        // Variant 3 came without an interval.
        included: [
          { type: "variants", id: "1", attributes: { interval: "year", interval_count: 1 } },
          { type: "variants", id: "2", attributes: { interval: "month", interval_count: 1 } },
          { type: "variants", id: "3", attributes: { interval: null, interval_count: null } },
        ],
      },
    });
    expect(asked.filter((u) => u.includes("/subscriptions?"))).toEqual([expect.stringContaining("include=variant")]);
    expect(await rows()).toEqual([
      { transaction_id: "invoice_9002", subscription_id: "102", billing_interval: null },
      { transaction_id: "invoice_9004", subscription_id: "104", billing_interval: null },
      // Yearly, paid once 200 days ago: still a subscriber, at a twelfth of the payment a month.
      { transaction_id: "order_8001", subscription_id: "101", billing_interval: "year" },
      { transaction_id: "order_8002", subscription_id: "102", billing_interval: "month" },
      // Interval unknown and no renewal: not counted, as before the import knew about subscriptions.
      { transaction_id: "order_8003", subscription_id: null, billing_interval: null },
      // Interval unknown, but a renewal shows the gap.
      { transaction_id: "order_8004", subscription_id: "104", billing_interval: null },
      { transaction_id: "order_8005", subscription_id: null, billing_interval: null },
    ]);
    expect((await state()).mrr.summary).toMatchObject({ mrr: 1000 + 2900 + 1000, subscribers: 3 });
  });
});
