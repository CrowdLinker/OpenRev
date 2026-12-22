import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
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
    data: { type: "subscriptions", id: "42", attributes: { order_id: 7001, customer_id: 77, user_email: "ada@example.com", status: "active", created_at: paidAt } },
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
    const integrationId = (await call(`/api/sites/${siteId}/integrations`, { body: { provider: "lemonsqueezy", config: { webhookSecret: SECRET } } })).json.integration.id as string;
    const send = async (name: Name) => {
      const raw = JSON.stringify(events[name]);
      const res = await call(`/api/webhooks/${integrationId}`, { raw, headers: { "Content-Type": "application/json", "X-Signature": await signHex("SHA-256", SECRET, raw) } });
      expect(res.status).toBe(200);
    };
    const state = async () => ({
      payments: await rt.db.all<{ transaction_id: string; subscription_id: string | null; amount: number }>(
        "SELECT transaction_id, subscription_id, amount FROM payments WHERE site_id = ? ORDER BY transaction_id",
        [siteId],
      ),
      mrr: (await call(`/api/sites/${siteId}/stats/mrr?period=30d`)).json,
    });
    return { send, state };
  }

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
});
