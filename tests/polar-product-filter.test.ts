import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { decryptConfig, type IntegrationRow } from "../src/server/services/integrations";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { standardWebhookHeaders, VISITOR } from "./providers/_helpers";

// "Products to count" on a Polar integration, end to end: saved through the settings API, then applied to webhooks
// that land in the payments table. One Polar organization sells two apps here; this website counts app A only.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SECRET = "whsec_polar_9aG2kLmP0qRsT4uVwX8yZ";
const APP_A = "0a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d";
const APP_A_YEARLY = "1b7c6d5e-4f3a-4b2c-9d0e-1f2a3b4c5d6e";
const APP_B = "2c8d7e6f-5a4b-4c3d-8e1f-2a3b4c5d6e7f";

const order = (id: string, productId: string, extra: Record<string, unknown> = {}) => ({
  id,
  created_at: new Date(Date.now() - 60_000).toISOString(),
  status: "paid",
  paid: true,
  total_amount: 2400,
  refunded_amount: 0,
  refunded_tax_amount: 0,
  currency: "usd",
  billing_reason: "purchase",
  customer_id: "cus_1",
  product_id: productId,
  product: { id: productId, name: "Pro" },
  metadata: { openrev_visitor_id: VISITOR },
  customer: { id: "cus_1", email: "ada@example.com", metadata: {} },
  ...extra,
});

describe.each(DATABASES)("Polar products to count (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";
  let integrationId = "";
  let n = 0;

  async function call(path: string, init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { "User-Agent": UA, ...(init.headers ?? {}) };
    if (cookie) headers.Cookie = cookie;
    let body = init.raw;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["Content-Type"] = "application/json";
    }
    const res = await app.request(`http://openrev.test${path}`, { method: init.method ?? (body !== undefined ? "POST" : "GET"), headers, body });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  const savedConfig = async () => decryptConfig(rt, (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [integrationId]))!);

  async function webhook(type: string, data: Record<string, unknown>) {
    const raw = JSON.stringify({ type, timestamp: new Date().toISOString(), data });
    const headers = await standardWebhookHeaders(raw, new TextEncoder().encode(SECRET), { id: `msg_${++n}` });
    return call(`/api/webhooks/${integrationId}`, { raw, headers: { ...headers, "Content-Type": "application/json" } });
  }

  const payments = () =>
    rt.db.all<{ transaction_id: string; type: string; amount: number }>(
      "SELECT transaction_id, type, amount FROM payments WHERE site_id = ? ORDER BY transaction_id",
      [siteId],
    );

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    siteId = (await call("/api/sites", { body: { domain: "app-a.example.com" } })).json.site.id;
  });

  it("rejects anything but product ids, and saves the list trimmed, lowercased and without duplicates", async () => {
    const bad = await call(`/api/sites/${siteId}/integrations`, { body: { provider: "polar", config: { webhookSecret: SECRET, productIds: "Pro plan" } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/^Products to count: "pro" is not a Polar product id/);
    expect(await rt.db.first("SELECT id FROM integrations WHERE site_id = ?", [siteId])).toBeNull();

    const created = await call(`/api/sites/${siteId}/integrations`, {
      body: { provider: "polar", config: { webhookSecret: SECRET, productIds: ` ${APP_A.toUpperCase()}, ${APP_A_YEARLY}\n${APP_A}\n` } },
    });
    expect(created.status).toBe(200);
    integrationId = created.json.integration.id;
    expect(created.json.integration.config.productIds).toBe(`${APP_A}\n${APP_A_YEARLY}`);
    expect(await savedConfig()).toMatchObject({ webhookSecret: SECRET, productIds: `${APP_A}\n${APP_A_YEARLY}` });
  });

  it("records orders, renewals and refunds of the listed products and ignores the other app's", async () => {
    expect((await webhook("order.paid", order("ord_a1", APP_A))).json).toMatchObject({ received: true, payments: 1 });
    expect((await webhook("order.paid", order("ord_a2", APP_A_YEARLY, { billing_reason: "subscription_cycle", subscription_id: "sub_a" }))).json).toMatchObject({ payments: 1 });
    const other = await webhook("order.paid", order("ord_b1", APP_B));
    expect(other.status).toBe(200);
    expect(other.json).toMatchObject({ received: true, payments: 0, ignored: `order for product ${APP_B}, which isn't in Products to count` });
    const refundB = await webhook("order.refunded", order("ord_b1", APP_B, { status: "refunded", refunded_amount: 2400 }));
    expect(refundB.json).toMatchObject({ payments: 0, ignored: expect.stringContaining(APP_B) });
    await webhook("order.refunded", order("ord_a1", APP_A, { status: "partially_refunded", refunded_amount: 400 }));

    expect(await payments()).toEqual([
      { transaction_id: "ord_a1", type: "new", amount: 2400 },
      { transaction_id: "ord_a2", type: "renewal", amount: 2400 },
      { transaction_id: "refund_ord_a1", type: "refund", amount: -400 },
    ]);
    // An ignored delivery is still a healthy one.
    const listed = (await call(`/api/sites/${siteId}/integrations`)).json.integrations[0];
    expect(listed).toMatchObject({ last_error: null, missing: [] });
  });

  it("shows the last sale left out, by name, and lets a refund follow its sale after the list changed", async () => {
    const shown = async () => (await call(`/api/sites/${siteId}/integrations`)).json.integrations[0];
    expect((await shown()).left_out).toMatchObject({ products: [{ id: APP_B, name: "Pro" }] });
    const only = (productIds: string) => call(`/api/sites/${siteId}/integrations/${integrationId}`, { method: "PATCH", body: { config: { productIds } } });
    expect(await only(APP_A_YEARLY)).toMatchObject({ status: 200, json: { integration: { config: { productIds: APP_A_YEARLY } } } });
    expect((await webhook("order.refunded", order("ord_a1", APP_A, { status: "refunded", refunded_amount: 2400 }))).json).toMatchObject({ payments: 1 });
    expect((await payments()).find((p) => p.type === "refund")).toMatchObject({ amount: -2400 });
    await only(`${APP_A}\n${APP_A_YEARLY}`);
  });

  it("imports a refund of a stored sale after the list changed", async () => {
    await webhook("order.paid", order("ord_old", APP_A));
    const before = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [integrationId]))!.config;
    const edit = (config: object) => call(`/api/sites/${siteId}/integrations/${integrationId}`, { method: "PATCH", body: { config } });
    expect((await edit({ productIds: APP_B, accessToken: "polar_oat_x" })).status).toBe(200);
    const items = [order("ord_old", APP_A, { status: "refunded", refunded_amount: 2400 }), order("ord_other", APP_A_YEARLY, { status: "refunded", refunded_amount: 2400 })];
    vi.stubGlobal("fetch", async (url: string) => {
      const wanted = new URL(url).searchParams.getAll("product_id");
      return Response.json({ items: items.filter((o) => !wanted.length || wanted.includes(o.product_id)), pagination: { max_page: 1 } });
    });
    try {
      expect((await call(`/api/sites/${siteId}/integrations/${integrationId}/import`, { body: {} })).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
    const ids = (await payments()).map((p) => p.transaction_id);
    expect(ids).toContain("refund_ord_old");
    expect(ids.filter((id) => id.includes("ord_other"))).toEqual([]);
    await rt.db.run("DELETE FROM payments WHERE transaction_id IN ('ord_old', 'refund_ord_old')");
    await rt.db.run("UPDATE integrations SET config = ? WHERE id = ?", [before, integrationId]);
  });

  it("ends a subscription here with its first order for another app's product", async () => {
    const subscribed = async () => (await call(`/api/sites/${siteId}/stats/mrr?period=30d`)).json.summary.subscribers;
    const monthly = (id: string, product: string, days: number, reason: string) =>
      webhook("order.paid", order(id, product, { billing_reason: reason, subscription_id: "sub_move", created_at: new Date(Date.now() - days * 86_400_000).toISOString(), subscription: { recurring_interval: "month" } }));
    const before = await subscribed();
    await monthly("ord_m1", APP_A, 10, "subscription_create");
    expect(await subscribed()).toBe(before + 1);
    expect((await monthly("ord_m2", APP_B, 5, "subscription_update")).json).toMatchObject({ payments: 0 });
    expect(await subscribed()).toBe(before);
    await rt.db.run("DELETE FROM payments WHERE subscription_id = 'sub_move'");
  });

  it("rejects an invalid edit without touching the saved list, and counts every product again once it's cleared", async () => {
    const tooMany = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`).join(",");
    const bad = await call(`/api/sites/${siteId}/integrations/${integrationId}`, { method: "PATCH", body: { config: { productIds: tooMany } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("Products to count: At most 50 products (51 given).");
    expect((await savedConfig())?.productIds).toBe(`${APP_A}\n${APP_A_YEARLY}`);

    const cleared = await call(`/api/sites/${siteId}/integrations/${integrationId}`, { method: "PATCH", body: { config: { productIds: " \n " } } });
    expect(cleared.status).toBe(200);
    expect(cleared.json.integration.config.productIds).toBeNull();
    expect(await savedConfig()).toEqual({ webhookSecret: SECRET });

    expect((await webhook("order.paid", order("ord_b2", APP_B))).json).toMatchObject({ payments: 1 });
    expect((await payments()).map((p) => p.transaction_id)).toContain("ord_b2");
  });
});
