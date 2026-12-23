import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { hmacHex } from "../src/server/lib/crypto";
import { PROVIDERS } from "../src/server/providers";
import { createApiKey, createUser } from "../src/server/services/auth";
import { encryptConfig, importPage, type IntegrationRow } from "../src/server/services/integrations";
import { recordPayment, type NormalizedPayment } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

afterEach(() => vi.unstubAllGlobals());

it("knows every provider whose webhooks have only a secret address", () => {
  for (const p of PROVIDERS) {
    const code = readFileSync(new URL(`../src/server/providers/${p.id}.ts`, import.meta.url), "utf8");
    if (/urlTokenMatches\(/.test(code)) expect(p.signsWebhooks, p.id).toBeDefined();
  }
  const custom = PROVIDERS.find((p) => p.id === "custom")!;
  expect(PROVIDERS.filter((p) => p.ownerRun).map((p) => p.id)).toEqual(["woocommerce", "custom"]);
  expect([custom.signsWebhooks!({ signatureAlgorithm: "none" }), custom.signsWebhooks!({})]).toEqual([false, true]);
});

describe.each(DATABASES)("how a payment came in (%s)", (_name, make) => {
  async function setup() {
    const rt: Runtime = await testRuntime(await make());
    const user = await createUser(rt.db, { email: "owner@example.com", password: "password123" });
    await rt.db.run("INSERT INTO sites (id, domain, name, created_at) VALUES (?, ?, ?, ?)", ["s1", "example.com", "Example", 1]);
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", ["s1", user.id, 1]);
    const connect = async (id: string, provider: string, config: Record<string, string>) =>
      rt.db.run("INSERT INTO integrations (id, site_id, provider, config, created_at) VALUES (?, 's1', ?, ?, 1)", [id, provider, await encryptConfig(rt, config)]);
    const via = async (tx: string) => (await rt.db.first<{ received_via: string | null }>("SELECT received_via FROM payments WHERE transaction_id = ?", [tx]))?.received_via;
    return { rt, user, app: createApp(() => rt), site: (await getSite(rt.db, "s1"))!, connect, via };
  }
  const invoice = { id: "in_1", subscription: "sub_1", billing_reason: "subscription_create", amount_paid: 2900, currency: "usd", customer: "cus_1", created: 1_760_000_000 };

  it("tells a signed webhook, a webhook with a secret address and the API apart", async () => {
    const { app, rt, user, connect, via } = await setup();
    await connect("i1", "stripe", { webhookSecret: "whsec_x" });
    await connect("i2", "gumroad", { token: "tok_1234567890" });
    const raw = JSON.stringify({ type: "invoice.paid", created: 1_760_000_000, data: { object: invoice } });
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${await hmacHex("SHA-256", "whsec_x", `${t}.${raw}`)}`;
    expect((await app.request("/api/webhooks/i1", { method: "POST", body: raw, headers: { "stripe-signature": signature } })).status).toBe(200);
    expect(await via("in_1")).toBe("webhook");

    const ping = new URLSearchParams({ sale_id: "g1", price: "500", currency: "usd" }).toString();
    const res = await app.request("/api/webhooks/i2?token=tok_1234567890", { method: "POST", body: ping, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(await res.json()).toMatchObject({ payments: 1 });
    expect(await via("g1")).toBe("webhook_token");

    const { key } = await createApiKey(rt.db, { userId: user.id, siteId: "s1", name: "server" });
    // The API can name any provider; it still says the owner sent it.
    const api = await app.request("/api/v1/payments", {
      method: "POST",
      body: JSON.stringify({ amount: 10, currency: "USD", transaction_id: "a1", provider: "stripe" }),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    expect(api.status).toBeLessThan(300);
    expect(await via("a1")).toBe("api");
  });

  it("lets a later import confirm a payment, only when it's the same one", async () => {
    const { rt, site, connect, via } = await setup();
    await connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    const base: NormalizedPayment = { provider: "stripe", transactionId: "in_1", type: "new", amount: 2900, currency: "USD", timestamp: 1_760_000_000_000 };
    await recordPayment(rt, site, base);
    await recordPayment(rt, site, { ...base, transactionId: "in_2" });
    expect(await via("in_1")).toBeNull();
    await rt.db.run("UPDATE payments SET amount = 990000 WHERE transaction_id = 'in_2'");
    vi.stubGlobal("fetch", async () => Response.json({ data: [invoice, { ...invoice, id: "in_2" }], has_more: false }));
    const row = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = 'i1'"))!;
    await importPage(rt, row, "invoices:");
    expect(await via("in_1")).toBe("import");
    expect(await via("in_2")).toBeNull();
  });

  it("keeps the strongest evidence, and follows a refund whose amount grows", async () => {
    const { rt, site, via } = await setup();
    const base: NormalizedPayment = { provider: "stripe", transactionId: "in_1", type: "new", amount: 2900, currency: "USD", timestamp: 1_760_000_000_000 };
    const order = ["api", "webhook_token", "webhook", "import"] as const;
    for (const [i, receivedVia] of order.entries()) {
      await recordPayment(rt, site, { ...base, receivedVia });
      for (const weaker of order.slice(0, i)) await recordPayment(rt, site, { ...base, receivedVia: weaker });
      expect(await via("in_1")).toBe(receivedVia);
    }
    const refund: NormalizedPayment = { ...base, transactionId: "refund_1", type: "refund", amount: 100, cumulative: true };
    await recordPayment(rt, site, { ...refund, receivedVia: "webhook" });
    await recordPayment(rt, site, { ...refund, amount: 200, receivedVia: "import" });
    expect(await via("refund_1")).toBe("import");
  });

  const sale: NormalizedPayment = { provider: "stripe", transactionId: "in_1", type: "new", amount: 2900, currency: "USD", timestamp: 1_760_000_000_000 };

  it("doesn't confirm what the provider says otherwise", async () => {
    const { rt, site, via } = await setup();
    const other: [string, Partial<NormalizedPayment>][] = [
      ["same", {}],
      ["hours", { timestamp: sale.timestamp! + 5 * 3_600_000 }],
      ["date", { timestamp: sale.timestamp! + 40 * 86_400_000 }],
      ["type", { type: "renewal" }],
      ["currency", { currency: "EUR" }],
      ["subscription", { subscriptionId: "sub_mine" }],
      ["interval", { interval: { unit: "year", count: 1 } }],
    ];
    for (const [transactionId, claim] of other) {
      await recordPayment(rt, site, { ...sale, ...claim, transactionId, receivedVia: "api" });
      await recordPayment(rt, site, { ...sale, transactionId, receivedVia: "import" });
    }
    const got = Object.fromEntries(await Promise.all(other.map(async ([tx]) => [tx, await via(tx)])));
    expect(got).toEqual({ same: "import", hours: "import", date: "api", type: "api", currency: "api", subscription: "api", interval: "api" });
  });

  it("goes down to the API's when the API adds a subscription", async () => {
    const { rt, site, via } = await setup();
    await recordPayment(rt, site, { ...sale, receivedVia: "webhook" });
    await recordPayment(rt, site, { ...sale, receivedVia: "api", subscriptionId: "sub_mine", interval: { unit: "month", count: 1 } });
    expect(await via("in_1")).toBe("api");
  });

  it("doesn't confirm a sale with a refund of the same id", async () => {
    const { rt, site, via } = await setup();
    await recordPayment(rt, site, { ...sale, amount: 1, currency: "JPY", receivedVia: "api" });
    await recordPayment(rt, site, { ...sale, type: "refund", cumulative: true, receivedVia: "webhook" });
    expect(await via("in_1")).toBe("api");
  });
});
