import { describe, expect, it } from "vitest";
import { fromBase64 } from "../../src/server/lib/crypto";
import { polar } from "../../src/server/providers/polar";
import { MAX_PRODUCTS } from "../../src/server/providers/products";
import { leftOutOf } from "../../src/server/services/products";
import { testDb } from "../helpers";
import { SESSION, VISITOR, json, makeRequest, standardWebhookHeaders } from "./_helpers";

// Polar secrets look like `whsec_…` but legacy ones are signed with the UTF-8 bytes of the whole string.
const LEGACY_SECRET = "whsec_polar_9aG2kLmP0qRsT4uVwX8yZ";
const STANDARD_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";

function order(overrides: Record<string, unknown> = {}) {
  return {
    type: "order.paid",
    timestamp: "2026-10-20T12:00:01Z",
    data: {
      id: "b6c3a5c4-6f37-4a1e-9b3e-6a0d3f4b7a11",
      created_at: "2026-10-20T12:00:00Z",
      status: "paid",
      paid: true,
      subtotal_amount: 2000,
      discount_amount: 0,
      net_amount: 2000,
      tax_amount: 400,
      total_amount: 2400,
      refunded_amount: 0,
      refunded_tax_amount: 0,
      currency: "usd",
      billing_reason: "purchase",
      customer_id: "cus_polar_1",
      subscription_id: null,
      checkout_id: "chk_polar_1",
      metadata: { openrev_visitor_id: VISITOR, openrev_session_id: SESSION },
      customer: { id: "cus_polar_1", email: "ada@example.com", name: "Ada", metadata: {} },
      product: { name: "Lifetime" },
      description: "Lifetime deal",
      ...overrides,
    },
  };
}

describe("polar.verify", () => {
  it("accepts legacy Polar HMAC secrets (UTF-8 key, as @polar-sh/sdk validateEvent does)", async () => {
    const body = json(order());
    const headers = await standardWebhookHeaders(body, new TextEncoder().encode(LEGACY_SECRET));
    expect(await polar.verify(makeRequest(body, headers), { webhookSecret: LEGACY_SECRET })).toBe(true);
  });

  it("accepts Standard Webhooks secrets (base64 key after whsec_)", async () => {
    const body = json(order());
    const headers = await standardWebhookHeaders(body, fromBase64(STANDARD_SECRET.slice(6)));
    expect(await polar.verify(makeRequest(body, headers), { webhookSecret: STANDARD_SECRET })).toBe(true);
  });

  it("rejects tampered bodies, wrong secrets and missing headers", async () => {
    const body = json(order());
    const headers = await standardWebhookHeaders(body, new TextEncoder().encode(LEGACY_SECRET));
    expect(await polar.verify(makeRequest(body.replace("2400", "1"), headers), { webhookSecret: LEGACY_SECRET })).toBe(false);
    expect(await polar.verify(makeRequest(body, headers), { webhookSecret: "whsec_wrong" })).toBe(false);
    expect(await polar.verify(makeRequest(body), { webhookSecret: LEGACY_SECRET })).toBe(false);
  });
});

describe("polar.parse", () => {
  it("maps order.paid (purchase) to a new payment with the checkout id as ref", async () => {
    const r = await polar.parse(makeRequest(json(order())), {});
    expect(r.payments[0]).toMatchObject({
      provider: "polar",
      transactionId: "b6c3a5c4-6f37-4a1e-9b3e-6a0d3f4b7a11",
      type: "new",
      amount: 2400,
      currency: "USD",
      visitorId: VISITOR,
      sessionId: SESSION,
      ref: "chk_polar_1",
      customerId: "cus_polar_1",
      email: "ada@example.com",
      description: "Lifetime deal",
    });
  });

  it("classifies billing reasons", async () => {
    for (const [reason, type] of [
      ["subscription_create", "new"],
      ["subscription_cycle", "renewal"],
      ["subscription_update", "renewal"],
    ] as const) {
      const r = await polar.parse(makeRequest(json(order({ billing_reason: reason, subscription_id: "sub_1" }))), {});
      expect(r.payments[0].type).toBe(type);
    }
  });

  it("falls back to customer metadata for the visitor id", async () => {
    const r = await polar.parse(makeRequest(json(order({ metadata: {}, customer: { id: "c", metadata: { openrev_visitor_id: VISITOR } } }))), {});
    expect(r.payments[0].visitorId).toBe(VISITOR);
  });

  it("records order.refunded as a cumulative refund including refunded tax", async () => {
    const r = await polar.parse(
      makeRequest(json({ ...order({ status: "partially_refunded", refunded_amount: 1000, refunded_tax_amount: 200 }), type: "order.refunded" })),
      {},
    );
    expect(r.payments[0]).toMatchObject({
      transactionId: "refund_b6c3a5c4-6f37-4a1e-9b3e-6a0d3f4b7a11",
      type: "refund",
      amount: 1200,
      relatedTransactionId: "b6c3a5c4-6f37-4a1e-9b3e-6a0d3f4b7a11",
      cumulative: true,
    });
  });

  it("emits free_trial for zero-amount subscription orders and subscription goals", async () => {
    const trial = await polar.parse(makeRequest(json(order({ billing_reason: "subscription_create", total_amount: 0, net_amount: 0, tax_amount: 0 }))), {});
    expect(trial.payments).toHaveLength(0);
    expect(trial.goals?.[0]).toMatchObject({ name: "free_trial", visitorId: VISITOR });
    const sub = (type: string, data: Record<string, unknown>) =>
      makeRequest(json({ type, data: { id: "sub_1", customer_id: "cus_polar_1", metadata: { openrev_visitor_id: VISITOR }, ...data } }));
    expect((await polar.parse(sub("subscription.created", { status: "trialing" }), {})).goals?.[0].name).toBe("trial_started");
    expect((await polar.parse(sub("subscription.canceled", { cancel_at_period_end: true }), {})).goals?.[0].name).toBe("subscription_cancel_scheduled");
    expect((await polar.parse(sub("subscription.revoked", {}), {})).goals?.[0].name).toBe("subscription_ended");
  });
});

describe("polar product filter (Products to count)", () => {
  const APP_A = "0a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d";
  const APP_A_YEARLY = "1b7c6d5e-4f3a-4b2c-9d0e-1f2a3b4c5d6e";
  const APP_B = "2c8d7e6f-5a4b-4c3d-8e1f-2a3b4c5d6e7f";
  const onlyA = { productIds: `${APP_A}\n${APP_A_YEARLY}` };

  const orderFor = (productId: string | null, type = "order.paid", overrides: Record<string, unknown> = {}) => ({
    ...order({ product_id: productId, product: productId ? { id: productId, name: "Pro" } : null, ...overrides }),
    type,
  });
  const subscriptionFor = (productId: string, type: string, data: Record<string, unknown> = {}) => ({
    type,
    data: { id: "sub_1", customer_id: "cus_polar_1", product_id: productId, product: { id: productId }, metadata: { openrev_visitor_id: VISITOR }, ...data },
  });
  const normalizeProductIds = polar.fields.find((f) => f.key === "productIds")!.normalize!;
  /** What a website without any sale or visitor counts of an event. */
  const parse = async (event: unknown, config: Record<string, string> = onlyA) => {
    const result = await polar.parse(makeRequest(json(event)), config);
    const out = await leftOutOf(await testDb(), "site", "polar", config, result);
    return out ? { payments: [], goals: [], ignored: out.reason } : result;
  };

  it("cleans the setting: one per line or comma-separated, trimmed, lowercased, without duplicates", () => {
    expect(normalizeProductIds(` ${APP_A.toUpperCase()} , ${APP_B}\n\n${APP_A}\r\n`)).toBe(`${APP_A}\n${APP_B}`);
    expect(normalizeProductIds(" , \n")).toBe("");
  });

  it("rejects values that aren't product ids, and more than the maximum", () => {
    expect(() => normalizeProductIds(`${APP_A}, Pro plan`)).toThrow(/"pro" is not a Polar product id/);
    expect(() => normalizeProductIds("prod_123")).toThrow(/not a Polar product id/);
    const many = Array.from({ length: MAX_PRODUCTS + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(() => normalizeProductIds(many.join("\n"))).toThrow(`At most ${MAX_PRODUCTS} products`);
    expect(normalizeProductIds(many.slice(1).join(","))).toBe(many.slice(1).join("\n"));
  });

  it("counts every product when the setting is empty, as before", async () => {
    for (const config of [{}, { productIds: "" }] as Record<string, string>[]) {
      expect((await parse(orderFor(APP_B), config)).payments).toHaveLength(1);
      expect((await parse(orderFor(null), config)).payments).toHaveLength(1);
      expect((await parse(subscriptionFor(APP_B, "subscription.revoked"), config)).goals?.[0].name).toBe("subscription_ended");
    }
  });

  it("counts orders of the listed products: purchases, first subscription payments and renewals", async () => {
    for (const [productId, reason, type] of [
      [APP_A, "purchase", "new"],
      [APP_A_YEARLY, "subscription_create", "new"],
      [APP_A, "subscription_cycle", "renewal"],
      [APP_A_YEARLY, "subscription_update", "renewal"],
    ] as const) {
      const r = await parse(orderFor(productId, "order.paid", { billing_reason: reason, subscription_id: "sub_1" }));
      expect(r.ignored).toBeUndefined();
      expect(r.payments[0]).toMatchObject({ type, amount: 2400 });
    }
  });

  it("ignores orders and renewals of other products, with the reason", async () => {
    for (const reason of ["purchase", "subscription_create", "subscription_cycle"]) {
      const r = await parse(orderFor(APP_B, "order.paid", { billing_reason: reason }));
      expect(r.payments).toHaveLength(0);
      expect(r.ignored).toBe(`order for product ${APP_B}, which isn't in Products to count`);
    }
  });

  it("matches a refund to its order's product", async () => {
    const refunded = { status: "partially_refunded", refunded_amount: 1000, refunded_tax_amount: 200 };
    const counted = await parse(orderFor(APP_A, "order.refunded", refunded));
    expect(counted.payments[0]).toMatchObject({ type: "refund", amount: 1200 });
    const other = await parse(orderFor(APP_B, "order.refunded", refunded));
    expect(other.payments).toHaveLength(0);
    expect(other.ignored).toMatch(/^order for product .*, which isn't in Products to count$/);
  });

  it("filters the free_trial goal of zero-amount orders and the subscription goals", async () => {
    const trial = { billing_reason: "subscription_create", total_amount: 0, net_amount: 0, tax_amount: 0 };
    expect((await parse(orderFor(APP_A, "order.paid", trial))).goals?.[0].name).toBe("free_trial");
    const otherTrial = await parse(orderFor(APP_B, "order.paid", trial));
    expect(otherTrial.goals ?? []).toHaveLength(0);
    expect(otherTrial.ignored).toMatch(/isn't in Products to count/);

    for (const [type, data, goal] of [
      ["subscription.created", { status: "trialing" }, "trial_started"],
      ["subscription.canceled", { cancel_at_period_end: true }, "subscription_cancel_scheduled"],
      ["subscription.revoked", {}, "subscription_ended"],
    ] as const) {
      expect((await parse(subscriptionFor(APP_A, type, data))).goals?.[0].name).toBe(goal);
      const other = await parse(subscriptionFor(APP_B, type, data));
      expect(other.goals ?? []).toHaveLength(0);
      expect(other.ignored).toBe(`subscription for product ${APP_B}, which isn't in Products to count`);
    }
  });

  it("counts the whole order when it has several items and one of them is a listed product", async () => {
    // A subscription change: a proration credit for the old price and a charge for the new one, plus metered usage.
    const items = [
      { id: "i1", label: "Unused time on Pro monthly", amount: -1000, tax_amount: -200, proration: true, product_price_id: "price_old" },
      { id: "i2", label: "Pro yearly", amount: 2500, tax_amount: 500, proration: true, product_price_id: "price_new" },
      { id: "i3", label: "API calls", amount: 500, tax_amount: 100, proration: false, product_price_id: "price_metered" },
    ];
    const r = await parse(orderFor(APP_A_YEARLY, "order.paid", { billing_reason: "subscription_update", items }));
    expect(r.payments[0]).toMatchObject({ transactionId: "b6c3a5c4-6f37-4a1e-9b3e-6a0d3f4b7a11", amount: 2400 });

    // Items only carry price ids today; an item that names a listed product counts the order too.
    const named = items.map((i, n) => ({ ...i, product_id: n === 1 ? APP_A : APP_B }));
    expect((await parse(orderFor(APP_B, "order.paid", { items: named }))).payments[0]).toMatchObject({ amount: 2400 });
    expect((await parse(orderFor(APP_B, "order.paid", { items }))).payments).toHaveLength(0);
  });

  it("ignores an order without a product while the setting is set", async () => {
    const r = await parse(orderFor(null));
    expect(r.payments).toHaveLength(0);
    expect(r.ignored).toBe("order has no product, and Products to count is set");
  });

  it("reads ids saved comma-separated or in capitals", async () => {
    expect((await parse(orderFor(APP_A), { productIds: `${APP_B}, ${APP_A.toUpperCase()}` })).payments).toHaveLength(1);
  });
});
