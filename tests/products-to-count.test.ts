import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { countsHere, normalizeProducts } from "../src/server/providers/products";
import type { IntegrationRow } from "../src/server/services/integrations";
import { checkPage, countNotFound, newCheck } from "../src/server/services/seller-report-check";
import { getSite } from "../src/server/services/sites";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { ALL, FakeStripe, signed, type Line } from "./providers/fake-stripe";

// "Products to count" with Stripe, end to end: one account sells two apps, and this website counts app A only. The rule
// itself is the same for every provider (services/products.ts).

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

const BASE = "https://stats.example.com";
const KEY = "rk_live_AbCdEfGh1234KeyEnd";
const WEAK = "rk_live_Weak1234Weak1234";
const A = "prod_AppA";
const A_YEARLY = "prod_AppAYearly";
const B = "prod_AppB";
const VISITOR = "3f1c2a9e-1b2c-4d5e-8f90-123456789abc";
const STRANGER = "4f1c2a9e-1b2c-4d5e-8f90-123456789abc";
const DAY = 86_400_000;
const seconds = (ms = Date.now()) => Math.floor(ms / 1000);

/* eslint-disable @typescript-eslint/no-explicit-any */
describe.each(DATABASES)("products to count with Stripe (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let owner = "";
  let siteId = "";
  let id = "";
  let secret = "";
  let stripe: FakeStripe;
  let n = 0;

  const call = async (path: string, init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string>; cookie?: string } = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await app.request(BASE + path, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json", Cookie: init.cookie ?? owner, ...init.headers }, body });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const at = (path = "") => `/api/sites/${siteId}/integrations${path}`;
  const connect = async (productIds: string) => {
    const r = await call(at("/one-key"), { body: { provider: "stripe", key: KEY, config: { productIds } } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    id = r.json.integration.id;
    secret = stripe.webhooks.find((w) => w.url.endsWith(id))!.secret;
    stripe.calls = [];
  };
  const patch = (body: object) => call(at(`/${id}`), { method: "PATCH", body });
  const shown = async () => (await call(at())).json.integrations.find((i: any) => i.id === id);
  const send = async (type: string, object: object, extra: { at?: number; previous?: object } = {}) => {
    const { raw, headers } = await signed(secret, { id: `evt_${++n}`, type, created: seconds(extra.at), livemode: true, data: { object, previous_attributes: extra.previous } });
    return call(`/api/webhooks/${id}`, { raw, headers });
  };
  const checkout = (name: string, lines: Line[], extra: object = {}) => {
    stripe.sessions[`cs_${name}`] = { payment_intent: `pi_${name}`, lines };
    return send("checkout.session.completed", { id: `cs_${name}`, mode: "payment", status: "complete", payment_status: "paid", amount_total: 2900, currency: "usd", payment_intent: `pi_${name}`, created: seconds(), ...extra });
  };
  /** As before API version 2025-03-31, or since then, when the lines have no price. */
  const invoice = (name: string, lines: Line[], extra: { at?: number; reason?: string; more?: boolean; sub?: string; basil?: boolean; meta?: object } = {}) => {
    const { at: when = Date.now(), reason = "subscription_cycle", sub = "sub_1", basil = true } = extra;
    stripe.invoices[`in_${name}`] = { lines };
    const data = lines.slice(0, 10).map((l) => ({
      amount: l.amount ?? 1000,
      description: "1 × Pro",
      period: { start: seconds(when), end: seconds(when + 30 * DAY) },
      ...(basil ? { pricing: { price_details: { product: l.product } } } : { price: { product: l.product, recurring: { interval: "month", interval_count: 1 } } }),
    }));
    return send(
      "invoice.paid",
      {
        id: `in_${name}`, amount_paid: 1000, currency: "usd", billing_reason: reason, customer: "cus_1", created: seconds(when), status_transitions: { paid_at: seconds(when) },
        ...(basil ? { parent: { subscription_details: { subscription: sub, metadata: extra.meta } } } : { subscription: sub, subscription_details: { metadata: extra.meta } }),
        lines: { data, has_more: lines.length > 10 },
      },
      { at: when },
    );
  };
  const subscription = (product: string, when: number, extra: object = {}, previous: object = { items: {} }) =>
    send("customer.subscription.updated", { id: "sub_1", status: "active", customer: "cus_1", created: seconds(when - 60 * DAY), items: { data: [{ price: { product } }] }, ...extra }, { at: when, previous });
  const sales = async () => (await rt.db.all<{ transaction_id: string; amount: number }>("SELECT transaction_id, amount FROM payments WHERE site_id = ? ORDER BY transaction_id", [siteId])).map((p) => `${p.transaction_id} ${Number(p.amount)}`);
  const mrr = async () => {
    const r = await call(`/api/sites/${siteId}/stats/mrr?period=90d`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return r.json.summary as { mrr: number; subscribers: number; churned_subscribers: number };
  };
  const visitor = (visitorId: string) => rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen) VALUES (?, ?, ?, ?)", [siteId, visitorId, Date.now(), Date.now()]);
  const outside = (product: string, what = "payment") => `${what} for product ${product}, which isn't in Products to count`;

  beforeAll(async () => {
    rt = { ...(await testRuntime(await makeDb())), waitUntil: (p) => void p.catch(() => {}) };
    app = createApp(() => rt);
    owner = (await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } })).cookie;
  }, 60_000);
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    siteId = (await call("/api/sites", { body: { domain: `shop${++n}.example.com`, timezone: "UTC", currency: "USD" } })).json.site.id;
    stripe = new FakeStripe();
    stripe.keys = { [KEY]: [...ALL, "product_read"], [WEAK]: ["webhook_write", "invoice_read", "charge_read"] };
    stripe.products = [{ id: A, name: "App A" }, { id: A_YEARLY, name: "App A yearly", active: false }, { id: B, name: "App B" }, { id: "gold-plan", name: "Gold" }];
    vi.stubGlobal("fetch", stripe.fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("lists the products by name for a key that isn't saved yet, and for a saved one", async () => {
    const listed = { more: false, products: [{ id: A, name: "App A", archived: false }, { id: A_YEARLY, name: "App A yearly", archived: true }, { id: B, name: "App B", archived: false }, { id: "gold-plan", name: "Gold", archived: false }] };
    expect((await call(at("/products"), { body: { provider: "stripe", key: KEY } })).json).toEqual(listed);
    const weak = await call(at("/products"), { body: { provider: "stripe", key: WEAK } });
    expect(weak).toMatchObject({ status: 400, json: { error: expect.stringContaining("Products: Read") } });
    expect(JSON.stringify(weak.json)).not.toContain(WEAK);
    expect((await call(at("/products"), { body: { provider: "stripe" } })).json.error).toMatch(/needs a key/);
    expect((await call(at("/products"), { body: { provider: "creem", key: KEY } })).json.error).toMatch(/Paste their ids/);
    await connect(A);
    expect((await call(at("/products"), { body: { provider: "stripe", integration_id: id } })).json).toEqual(listed);
    // By hand: the key next to the field, before it's saved.
    expect((await call(at("/products"), { body: { provider: "stripe", config: { apiKey: KEY } } })).json).toEqual(listed);
    const other = (await call("/api/sites", { body: { domain: `other${++n}.example.com` } })).json.site.id;
    expect((await call(`/api/sites/${other}/integrations/products`, { body: { provider: "stripe", integration_id: id } })).status).toBe(404);
  });

  it("refuses a list that couldn't work, and names the permission as Stripe does", async () => {
    const hand = (config: object) => call(at(), { body: { provider: "stripe", config: { webhookSecret: "whsec_x", ...config } } });
    expect((await hand({ productIds: A })).json.error).toMatch(/don't say what was sold.*Checkout Sessions: Read, Invoices: Read, Charges and Refunds: Read\.$/);
    const weak = await hand({ productIds: A, apiKey: WEAK });
    expect(weak.json.error).toMatch(/this permission in Stripe: Checkout Sessions: Read\. Edit the key in Stripe to add it/);
    expect((await hand({ productIds: "price_123", apiKey: KEY })).json.error).toBe(`Products to count: "price_123" is not a Stripe product id. Ids look like prod_NWjs8kKbJWmuuc.`);
    expect((await hand({ productIds: "Gold plan", apiKey: KEY })).json.error).toContain(`"Gold" is not a Stripe product id`);
    expect((await call(at("/one-key"), { body: { provider: "stripe", key: WEAK, config: { productIds: A } } })).json.error).toContain("Checkout Sessions: Read");
    expect((await call(at())).json.integrations).toEqual([]);
    expect(stripe.webhooks).toEqual([]);
    // Without a list, no key is needed. An id of the account's own making is fine.
    expect((await hand({})).status).toBe(200);
    expect((await hand({ productIds: `gold-plan, ${A}`, apiKey: KEY })).json.integration.config.productIds).toBe(`gold-plan\n${A}`);

    await connect(A);
    expect((await call(at(`/${id}/key`), { method: "DELETE" })).json.error).toMatch(/Products to count needs this key/);
    expect((await call(at("/one-key"), { body: { provider: "stripe", key: WEAK, integration_id: id } })).json.error).toContain("Checkout Sessions: Read");
    expect((await patch({ config: { productIds: "" } })).status).toBe(200);
    expect((await call(at(`/${id}/key`), { method: "DELETE" })).status).toBe(200);
  });

  it("asks Stripe nothing and counts everything without a list", async () => {
    await connect("");
    expect((await checkout("b", [{ product: B }])).json).toEqual({ received: true, payments: 1, goals: 0 });
    await invoice("b", [{ product: B }]);
    expect(stripe.calls).toEqual([]);
    expect(await sales()).toEqual(["in_b 1000", "pi_b 2900"]);
    expect((await shown()).left_out).toBeNull();
  });

  it("counts checkouts of listed products, a mixed cart in full, and says why it leaves out others", async () => {
    await connect(`${A}\n${A_YEARLY}`);
    expect((await checkout("a", [{ product: A }])).json).toMatchObject({ payments: 1 });
    expect((await checkout("mixed", [{ product: B }, { product: A_YEARLY }])).json).toMatchObject({ payments: 1 });
    const other = await checkout("b", [{ product: B, name: "App B" }]);
    expect(other).toMatchObject({ status: 200, json: { received: true, payments: 0, ignored: outside(B) } });
    expect(await sales()).toEqual(["pi_a 2900", "pi_mixed 2900"]);
    expect(await shown()).toMatchObject({ last_error: null, left_out: { products: [{ id: B, name: "App B" }] } });

    // More lines than fit on one page.
    stripe.page = 1;
    expect((await checkout("long", [{ product: B }, { product: B }, { product: A }])).json).toMatchObject({ payments: 1 });
  });

  it("adds the product of a left-out sale to the list as it is now, and shows it only to who may see revenue", async () => {
    await connect(A);
    await checkout("b", [{ product: B, name: "App B" }]);
    expect((await shown()).left_out).toMatchObject({ products: [{ id: B, name: "App B" }] });
    await rt.db.run("UPDATE site_members SET role = 'admin', can_see_revenue = 0 WHERE site_id = ?", [siteId]);
    expect((await shown()).left_out).toBeNull();
    await rt.db.run("UPDATE site_members SET role = 'owner', can_see_revenue = 1 WHERE site_id = ?", [siteId]);
    // Somebody else changed the list since this page was loaded.
    await patch({ config: { productIds: `${A}\n${A_YEARLY}` } });
    expect((await patch({ add_product: B })).json.integration.config.productIds).toBe(`${A}\n${A_YEARLY}\n${B}`);
    expect((await patch({ add_product: B })).json.integration.config.productIds).toBe(`${A}\n${A_YEARLY}\n${B}`);
    expect((await shown()).left_out).toBeNull();
    expect((await checkout("b2", [{ product: B }])).json).toMatchObject({ payments: 1 });
    // With an empty list everything counts already. Adding one would leave out the rest.
    await patch({ config: { productIds: "" } });
    expect((await patch({ add_product: B })).json.integration.config.productIds).toBeNull();
  });

  it("goes by an invoice's own products, in the shape of either API version", async () => {
    await connect(A);
    for (const basil of [true, false]) {
      await invoice(`a_${basil}`, [{ product: A }], { basil });
      expect((await invoice(`b_${basil}`, [{ product: B }], { basil, sub: "sub_b" })).json.ignored).toBe(outside(B));
    }
    // A change of plan takes the old one back: the money is for the new one.
    expect((await invoice("switch", [{ product: A, amount: -500 }, { product: B, amount: 1500 }], { sub: "sub_c", reason: "subscription_update" })).json.ignored).toBe(outside(B));
    // The event only has the first ten lines.
    expect((await invoice("long", [...Array.from({ length: 10 }, () => ({ product: B })), { product: A }], { sub: "sub_d" })).json).toMatchObject({ payments: 1 });
    expect(await sales()).toEqual(["in_a_false 1000", "in_a_true 1000", "in_long 1000"]);
    // A subscription's first sale comes twice, and is stored once.
    stripe.sessions.cs_sub = { lines: [{ product: A }] };
    await send("checkout.session.completed", { id: "cs_sub", mode: "subscription", status: "complete", payment_status: "paid", amount_total: 1000, currency: "usd", invoice: "in_first", subscription: "sub_e", created: seconds() });
    await invoice("first", [{ product: A }], { sub: "sub_e", reason: "subscription_create" });
    expect((await sales()).filter((s) => s.startsWith("in_first"))).toEqual(["in_first 1000"]);
  });

  it("counts a sale without a product only for a visitor of this website, or a subscription it has", async () => {
    await connect(A);
    await visitor(VISITOR);
    const intent = (name: string, visitorId: string) => send("payment_intent.succeeded", { id: `pi_${name}`, amount_received: 500, currency: "usd", created: seconds(), metadata: { openrev_visitor_id: visitorId } });
    expect((await intent("mine", VISITOR)).json).toMatchObject({ payments: 1 });
    // It looks like a visitor id, but nobody here has it.
    expect((await intent("stranger", STRANGER)).json.ignored).toBe("payment has no product, and Products to count is set");
    expect((await shown()).left_out).toMatchObject({ products: [] });
    expect((await checkout("none", [{ product: null }])).json).toMatchObject({ payments: 0 });
    expect((await checkout("none2", [{ product: null }], { client_reference_id: VISITOR })).json).toMatchObject({ payments: 1 });
    // Its checkout has a product after all, and the list has the last word on that.
    stripe.sessions.cs_b = { payment_intent: "pi_b", lines: [{ product: B }] };
    expect((await intent("b", VISITOR)).json.ignored).toBe(outside(B));
    // An invoice line that an app made up, on a subscription that's counted here.
    await invoice("a", [{ product: A }]);
    expect((await invoice("extra", [{ product: null }])).json).toMatchObject({ payments: 1 });
    expect((await invoice("extra2", [{ product: null }], { sub: "sub_other" })).json).toMatchObject({ payments: 0 });
    expect(await sales()).toEqual(["in_a 1000", "in_extra 1000", "pi_mine 500", "pi_none2 2900"]);
  });

  it("lets a refund follow its sale, also after the list changed", async () => {
    await connect(`${A}\n${B}`);
    await checkout("a", [{ product: A }]);
    await checkout("b", [{ product: B }]);
    await invoice("a", [{ product: A }]);
    await send("invoice_payment.paid", { invoice: "in_a", payment: { payment_intent: "pi_in_a" } });
    await patch({ config: { productIds: A_YEARLY } });
    stripe.calls = [];
    const refund = (name: string, extra: object) => send("charge.refunded", { id: `ch_${name}`, amount_refunded: 400, currency: "usd", created: seconds(), ...extra });
    await refund("a", { payment_intent: "pi_a" });
    await refund("b", { payment_intent: "pi_b" });
    await refund("in", { payment_intent: "pi_in_a" });
    // They're stored here, so nobody has to ask.
    expect(stripe.calls).toEqual([]);
    expect((await sales()).filter((s) => s.startsWith("refund"))).toEqual(["refund_ch_a -400", "refund_ch_b -400", "refund_ch_in -400"]);

    // Sales that aren't here: a refund then goes by the product.
    stripe.sessions.cs_old = { payment_intent: "pi_old", lines: [{ product: A_YEARLY }] };
    stripe.sessions.cs_oldb = { payment_intent: "pi_oldb", lines: [{ product: B }] };
    stripe.invoices = { in_x: { lines: [{ product: A_YEARLY }] }, in_y: { lines: [{ product: B }] } };
    stripe.charges = { ch_old: { invoice: null }, ch_oldb: { invoice: null }, ch_x: { invoice: "in_x" }, ch_y: { invoice: "in_y" }, ch_plain: { invoice: null } };
    expect((await refund("old", { payment_intent: "pi_old" })).json).toMatchObject({ payments: 1 });
    expect((await refund("x", { payment_intent: "pi_x" })).json).toMatchObject({ payments: 1 });
    expect((await refund("oldb", { payment_intent: "pi_oldb" })).json.ignored).toBe(outside(B, "refund"));
    expect((await refund("y", { payment_intent: "pi_y" })).json.ignored).toBe(outside(B, "refund"));
    expect((await refund("plain", { payment_intent: "pi_plain" })).json.ignored).toBe("refund of a payment that isn't counted here");
    // Only sales are worth a note.
    expect((await shown()).left_out).toBeNull();
  });

  it("fails when Stripe doesn't answer, so that the sale comes again", async () => {
    await connect(A);
    stripe.before = (what) => {
      if (what.includes("line_items")) throw new Error("reset");
    };
    expect((await checkout("a", [{ product: A }])).status).toBe(500);
    expect((await shown()).last_error).toMatch(/^Products to count: OpenRev couldn't find out what was sold\. Stripe didn't answer/);
    expect(await sales()).toEqual([]);
    stripe.before = () => {};
    stripe.keys[KEY] = ["webhook_write"];
    expect((await checkout("a", [{ product: A }])).json.error).toMatch(/lacks a permission: Checkout Sessions: Read/);
    stripe.keys[KEY] = ALL;
    expect((await checkout("a", [{ product: A }])).status).toBe(200);
    expect((await shown()).last_error).toBeNull();
    expect(await sales()).toEqual(["pi_a 2900"]);
  });

  it("ends a subscription that moves to another website's product, once, and starts it again when it comes back", async () => {
    await connect(A);
    const now = Date.now();
    // Paid for a month, so it would go on for ten more days.
    await invoice("a", [{ product: A }], { at: now - 20 * DAY, basil: false });
    expect(await mrr()).toMatchObject({ mrr: 1000, subscribers: 1 });
    expect((await subscription(A, now - 11 * DAY)).json.ignored).toBeUndefined();
    expect(await mrr()).toMatchObject({ mrr: 1000 });
    expect((await subscription(B, now - 10 * DAY)).json.ignored).toBe(outside(B, "subscription"));
    await subscription(B, now - 9 * DAY);
    expect(await mrr()).toMatchObject({ mrr: 0, subscribers: 0, churned_subscribers: 1 });
    const ends = () => rt.db.all("SELECT 1 AS x FROM payment_links WHERE site_id = ? AND billed_at = paid_until", [siteId]);
    expect(await ends()).toHaveLength(1);
    // Another website's subscription leaves nothing behind.
    await subscription(B, now, { id: "sub_other" });
    expect(await ends()).toHaveLength(1);
    // An event that comes late changes nothing either.
    await subscription(B, now - 30 * DAY);
    expect(await ends()).toHaveLength(1);

    await subscription(A, now - 5 * DAY);
    await invoice("back", [{ product: A }], { at: now - 5 * DAY, basil: false });
    expect(await mrr()).toMatchObject({ mrr: 1000, subscribers: 1 });
    // And away again.
    await subscription(B, now - DAY);
    expect(await ends()).toHaveLength(2);
    expect(await mrr()).toMatchObject({ mrr: 0, subscribers: 0 });
  });

  it("starts a subscription that moves here", async () => {
    await connect(A);
    const now = Date.now();
    await invoice("b", [{ product: B }], { at: now - 20 * DAY, basil: false });
    expect(await mrr()).toMatchObject({ mrr: 0 });
    await subscription(A, now - 10 * DAY);
    await invoice("a", [{ product: B, amount: -300 }, { product: A }], { at: now - 10 * DAY, basil: false });
    expect(await mrr()).toMatchObject({ mrr: 1000, subscribers: 1 });
  });

  it("leaves the goals of other products out", async () => {
    await connect(A);
    await visitor(VISITOR);
    const ended = (product: string) => send("customer.subscription.deleted", { id: "sub_g", customer: "cus_g", metadata: { openrev_visitor_id: VISITOR }, items: { data: [{ price: { product } }] } });
    expect((await ended(A)).json).toMatchObject({ goals: 1 });
    expect((await ended(B)).json).toMatchObject({ goals: 0, ignored: outside(B, "subscription") });
    const trial = (name: string, product: string) => {
      stripe.sessions[`cs_${name}`] = { lines: [{ product }] };
      return send("checkout.session.completed", { id: `cs_${name}`, mode: "subscription", status: "complete", payment_status: "no_payment_required", amount_total: 0, client_reference_id: VISITOR });
    };
    expect((await trial("ta", A)).json).toMatchObject({ goals: 1 });
    expect((await trial("tb", B)).json).toMatchObject({ goals: 0 });
  });

  it("imports by the same rule and says how many it left out", async () => {
    await connect(A);
    await visitor(VISITOR);
    const session = (name: string, lines: Line[], extra: object = {}) => ({ [`cs_${name}`]: { mode: "payment", status: "complete", payment_status: "paid", amount_total: 700, currency: "usd", payment_intent: `pi_${name}`, created: seconds(), lines, ...extra } });
    const eleven = [...Array.from({ length: 10 }, () => ({ product: B })), { product: A }];
    stripe.sessions = { ...session("a", [{ product: A }]), ...session("b", [{ product: B }]), ...session("long", eleven), ...session("none", [{ product: null }]), ...session("mine", [{ product: null }], { client_reference_id: VISITOR }) } as typeof stripe.sessions;
    const inv = (lines: Line[], sub: string) => ({ amount_paid: 1000, currency: "usd", billing_reason: "subscription_cycle", subscription: sub, created: seconds(), lines });
    stripe.invoices = { in_a: inv([{ product: A }], "sub_1"), in_b: inv([{ product: B }], "sub_2"), in_long: inv(eleven, "sub_3") };
    stripe.charges = { ch_a: { amount_refunded: 100, currency: "usd", payment_intent: "pi_a", created: seconds() }, ch_b: { amount_refunded: 100, currency: "usd", payment_intent: "pi_b", created: seconds() }, ch_in: { amount_refunded: 100, currency: "usd", invoice: "in_a", created: seconds() } };
    let cursor: string | null = null;
    let left = 0;
    do {
      const r: any = await call(at(`/${id}/import`), { body: { cursor } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      left += r.json.left_out ?? 0;
      cursor = r.json.nextCursor;
    } while (cursor);
    expect(await sales()).toEqual(["in_a 1000", "in_long 1000", "pi_a 700", "pi_long 700", "pi_mine 700", "refund_ch_a -100", "refund_ch_in -100"]);
    expect(left).toBe(4);
    // Adding the product later brings its past sales in, with their refunds.
    await patch({ add_product: B });
    cursor = null;
    do cursor = (await call(at(`/${id}/import`), { body: { cursor } })).json.nextCursor;
    while (cursor);
    expect(await sales()).toEqual(expect.arrayContaining(["pi_b 700", "in_b 1000", "refund_ch_b -100"]));
  });

  it("reads a long invoice in full when it starts with what it takes back", async () => {
    await connect(A);
    const back = Array.from({ length: 10 }, () => ({ product: A, amount: -100 }));
    expect((await invoice("back_b", [...back, { product: B }])).json).toMatchObject({ payments: 0, ignored: outside(B) });
    expect((await invoice("back_a", [...back, { product: A_YEARLY }, { product: A }])).json).toMatchObject({ payments: 1 });
  });

  it("imports a renewal without a product when its subscription has a listed payment in the same page", async () => {
    await connect(A);
    const inv = (product: string | null, sub: string) => ({ amount_paid: 1000, currency: "usd", billing_reason: "subscription_cycle", subscription: sub, created: seconds(), lines: [{ product }] });
    stripe.invoices = { in_1: inv(null, "sub_1"), in_2: inv(A, "sub_1"), in_3: inv(null, "sub_2"), in_4: inv(B, "sub_2") };
    let cursor: string | null = null;
    do cursor = (await call(at(`/${id}/import`), { body: { cursor } })).json.nextCursor;
    while (cursor);
    expect(await sales()).toEqual(["in_1 1000", "in_2 1000"]);
  });

  it("lets a test event that isn't counted end nothing", async () => {
    await connect(A);
    await invoice("t1", [{ product: A }], { at: Date.now() - 10 * DAY });
    await rt.db.run("UPDATE integrations SET test_mode = 1 WHERE id = ?", [id]);
    await subscription(B, Date.now() - DAY);
    expect((await mrr()).subscribers).toBe(1);
    await rt.db.run("UPDATE integrations SET test_mode = 0 WHERE id = ?", [id]);
    await subscription(B, Date.now() - DAY);
    expect((await mrr()).subscribers).toBe(0);
  });

  it("still finds a stored sale for the seller's report after the list changed, and misses none of another product", async () => {
    await connect(A);
    const session = (name: string, product: string) => ({ [`cs_${name}`]: { mode: "payment", status: "complete", payment_status: "paid", amount_total: 2900, currency: "usd", payment_intent: `pi_${name}`, created: seconds(), lines: [{ product }] } });
    await checkout("old", [{ product: A }]);
    await patch({ config: { productIds: A_YEARLY } });
    stripe.sessions = { ...session("old", A), ...session("other", B), ...session("missed", A_YEARLY) } as typeof stripe.sessions;
    const row = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [id]))!;
    const site = (await getSite(rt.db, siteId))!;
    const [from, to] = [Date.now() - DAY, Date.now() + DAY];
    let state = await newCheck(rt, row);
    do state = await checkPage(rt, site, row, state, from, to);
    while (!state.done);
    const checks = { [id]: state };
    await countNotFound(rt.db, siteId, checks, id, from, to);
    expect(checks[id]).toMatchObject({ read: 2, missing: 1, different: 0, notFound: 0 });
  });

  it("forgets the last left-out sale with its connection", async () => {
    await connect(A);
    await checkout("b", [{ product: B }]);
    const kept = () => rt.db.first("SELECT key FROM instance WHERE key = ?", [`left-out:${id}`]);
    expect(await kept()).not.toBeNull();
    await call(at(`/${id}`), { method: "DELETE" });
    expect(await kept()).toBeNull();
  });
});

it("answers for a list of products: yes, no with the reason, or unknown", () => {
  const config = { productIds: "prod_A" };
  const [a, b] = [{ id: "prod_A" }, { id: "prod_B" }];
  expect(countsHere({}, { what: "payment", products: [] })).toEqual({ counts: true });
  expect(countsHere(config, { what: "payment", products: [b, a] })).toEqual({ counts: true });
  expect(countsHere(config, { what: "payment", products: [b] })).toEqual({ counts: false, reason: "payment for product prod_B, which isn't in Products to count" });
  expect(countsHere(config, { what: "payment", products: [] })).toEqual({ counts: "unknown", reason: "payment has no product, and Products to count is set" });
  // Stripe's ids can differ in capitals only.
  expect(countsHere(config, { what: "payment", products: [{ id: "prod_a" }] })).toMatchObject({ counts: false });
  expect(normalizeProducts("prod_A, prod_a, prod_A", "Stripe", "prod_x", /./)).toBe("prod_A\nprod_a");
  expect(countsHere(config, { what: "payment", products: [b], more: true })).toMatchObject({ counts: "unknown" });
});
