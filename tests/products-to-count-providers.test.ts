import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { hmacHex } from "../src/server/lib/crypto";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { standardWebhookHeaders } from "./providers/_helpers";

// "Products to count" with Paddle, Dodo Payments and Creem: each says what was sold in its own way, and what counts
// follows the one rule. tests/products-to-count.test.ts has the rule in depth, with Stripe.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Kind {
  id: string;
  /** Two products of this website, one of another, and what isn't one. */
  a: string;
  yearly: string;
  b: string;
  wrong: string;
  secret: string;
  key?: string;
  /** Needs a key, and refuses a list without one. */
  asks?: RegExp;
  sign(secret: string, body: string): Promise<Record<string, string>>;
  sale(id: string, products: (string | null)[], extra?: { visitor?: string }): object;
  /** A monthly payment of the subscription, `days` ago. */
  renewal(id: string, product: string, days: number): object;
  refund(id: string, sale: string, product: string): object;
  /** An event that tells of a new plan, if there's one before the next bill. */
  moved?(from: string, to: string, days: number): object;
  /** What the sale and the refund are stored as. */
  stored: (id: string) => string;
}

const PRO = (n: number) => `pro_01h1vjes1y163xfj1rh1tkfb0${n}`;
const VISITOR = "3f1c2a9e-1b2c-4d5e-8f90-123456789abc";
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const standard = (secret: string, body: string) => standardWebhookHeaders(body, Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0)));
/** What the made-up Dodo Payments answers, by path. */
let api: Record<string, unknown> = {};
let calls: string[] = [];

const paddleLines = (products: (string | null)[]) => ({
  items: products.map((p, n) => ({ price: { id: `pri_${p}_${n}`, product_id: p, billing_cycle: null } })),
  details: { totals: { grand_total: "2900" }, line_items: products.map((p, n) => ({ price_id: `pri_${p}_${n}`, quantity: 1, totals: { total: "1000" }, product: p ? { id: p, name: `Name of ${p}` } : undefined })) },
});
const monthly = (product: string, quantity = 1) => ({ price: { id: `pri_${product}`, product_id: product, unit_price: { amount: "1000" }, billing_cycle: { interval: "month", frequency: 1 } }, quantity });

const KINDS: Kind[] = [
  {
    id: "paddle",
    a: PRO(1),
    yearly: PRO(2),
    b: PRO(3),
    wrong: "pri_01h1vjes1y163xfj1rh1tkfb01",
    secret: "pdl_ntfset_AbCdEfGh",
    key: "pdl_live_apikey_AbCdEfGhLive",
    sign: async (secret, body) => {
      const ts = Math.floor(Date.now() / 1000);
      return { "paddle-signature": `ts=${ts};h1=${await hmacHex("SHA-256", secret, `${ts}:${body}`)}` };
    },
    sale: (id, products, extra) => ({ event_type: "transaction.completed", occurred_at: ago(0), data: { id: `txn_${id}`, status: "completed", origin: "web", currency_code: "USD", billed_at: ago(0), custom_data: { openrev_visitor_id: extra?.visitor }, ...paddleLines(products) } }),
    renewal: (id, product, days) => ({
      event_type: "transaction.completed",
      occurred_at: ago(days),
      data: { id: `txn_${id}`, status: "completed", origin: "subscription_recurring", currency_code: "USD", billed_at: ago(days), subscription_id: "sub_1", items: [monthly(product)], details: { totals: { grand_total: "1000" }, line_items: [{ price_id: `pri_${product}`, quantity: 1, totals: { total: "1000" }, product: { id: product } }] } },
    }),
    refund: (id, sale) => ({ event_type: "adjustment.created", occurred_at: ago(0), data: { id: `adj_${id}`, action: "refund", status: "approved", transaction_id: `txn_${sale}`, currency_code: "USD", totals: { total: "400" }, created_at: ago(0) } }),
    moved: (from, to, days) => ({
      event_type: "transaction.completed",
      occurred_at: ago(days),
      data: {
        id: "txn_move", status: "completed", origin: "subscription_update", currency_code: "USD", billed_at: ago(days), subscription_id: "sub_1", items: [monthly(from, -1), monthly(to)],
        details: { totals: { grand_total: "500" }, line_items: [{ price_id: `pri_${from}`, quantity: -1, totals: { total: "-500" }, product: { id: from } }, { price_id: `pri_${to}`, quantity: 1, totals: { total: "1000" }, product: { id: to } }] },
      },
    }),
    stored: (id) => (id.startsWith("r") ? `adj_${id}` : `txn_${id}`),
  },
  {
    id: "dodo",
    a: "pdt_AppA",
    yearly: "pdt_AppAYearly",
    b: "pdt_AppB",
    wrong: "Pro",
    secret: "whsec_c2VjcmV0LW51bWJlci1vbmU=",
    key: "dodo_live_AbCdEfGh.live12",
    asks: /needs a key with this access in Dodo Payments: Payments: Read, Subscriptions: Read\.$/,
    sign: standard,
    sale: (id, products, extra) => {
      const sold = products.filter((p) => p !== null).map((product_id) => ({ product_id, quantity: 1 }));
      const data = { payment_id: `pay_${id}`, status: "succeeded", total_amount: 2900, currency: "USD", charge_type: "new", created_at: ago(0), product_cart: sold, metadata: extra?.visitor ? { openrev_visitor_id: extra.visitor } : {} };
      api[`/payments/pay_${id}`] = data;
      return { type: "payment.succeeded", timestamp: ago(0), data };
    },
    renewal: (id, product, days) => {
      // The payment doesn't say it. Only the subscription does.
      api["/subscriptions/sub_1"] = { subscription_id: "sub_1", product_id: product, payment_frequency_interval: "Month", payment_frequency_count: 1 };
      return { type: "payment.succeeded", timestamp: ago(days), data: { payment_id: `pay_${id}`, status: "succeeded", total_amount: 1000, currency: "USD", charge_type: "renewal", subscription_id: "sub_1", product_cart: null, created_at: ago(days), payment_frequency_interval: "Month", payment_frequency_count: 1 } };
    },
    refund: (id, sale) => ({ type: "refund.succeeded", timestamp: ago(0), data: { refund_id: `ref_${id}`, payment_id: `pay_${sale}`, status: "succeeded", amount: 400, currency: "USD", created_at: ago(0) } }),
    stored: (id) => (id.startsWith("r") ? `ref_${id}` : `pay_${id}`),
  },
  {
    id: "creem",
    a: "prod_AppA",
    yearly: "prod_AppAYearly",
    b: "prod_AppB",
    wrong: "tran_123",
    secret: "whsec_creem",
    sign: async (secret, body) => ({ "creem-signature": await hmacHex("SHA-256", secret, body) }),
    sale: (id, products, extra) => ({ eventType: "checkout.completed", created_at: Date.now(), object: { id: `ch_${id}`, status: "completed", order: { id: `ord_${id}`, transaction: `tran_${id}`, amount_paid: 2900, currency: "USD", status: "paid", product: products[0], created_at: ago(0) }, product: products[0] ? { id: products[0], name: "Pro" } : null, metadata: { openrev_visitor_id: extra?.visitor } } }),
    renewal: (id, product, days) => ({
      eventType: "subscription.paid",
      created_at: Date.parse(ago(days)),
      object: { id: "sub_1", created_at: ago(60), last_transaction_id: `tran_${id}`, last_transaction_date: ago(days), product: { id: product, name: "Pro", price: 1000, currency: "USD", billing_period: "every-month" }, items: [{ product_id: product, units: 1 }], customer: { id: "cust_1" } },
    }),
    refund: (id, sale, product) => ({ eventType: "refund.created", created_at: Date.now(), object: { id: `ref_${id}`, status: "succeeded", refund_amount: 400, refund_currency: "USD", transaction: { id: `tran_${sale}` }, order: { product }, created_at: ago(0) } }),
    moved: (_from, to, days) => ({ eventType: "subscription.update", created_at: Date.parse(ago(days)), object: { id: "sub_1", product: { id: to, name: "Other" }, status: "active" } }),
    stored: (id) => (id.startsWith("r") ? `ref_${id}` : `tran_${id}`),
  },
];

describe.each(DATABASES)("products to count (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let n = 0;
  const call = async (path: string, init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await app.request(`https://stats.example.com${path}`, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json", Cookie: cookie, ...init.headers }, body });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, json: (await res.json()) as any };
  };

  beforeAll(async () => {
    rt = { ...(await testRuntime(await makeDb())), waitUntil: (p) => void p.catch(() => {}) };
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
  }, 60_000);
  afterAll(async () => rt.db.close?.());
  beforeEach(() => {
    api = {};
    calls = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = new URL(String(input));
      calls.push(url.pathname + url.search);
      if (!["api.paddle.com", "live.dodopayments.com"].includes(url.host)) throw new Error(`A test tried to reach ${url.host}`);
      const answer = api[url.pathname + url.search] ?? api[url.pathname];
      return answer instanceof Response ? answer.clone() : answer ? Response.json(answer) : Response.json({ code: "NOT_FOUND" }, { status: 404 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  describe.each(KINDS)("$id", (k) => {
    let siteId = "";
    let id = "";
    const at = (path = "") => `/api/sites/${siteId}/integrations${path}`;
    const connect = async (productIds: string) => {
      siteId = (await call("/api/sites", { body: { domain: `shop${++n}.example.com`, timezone: "UTC", currency: "USD" } })).json.site.id;
      if (k.asks) Object.assign(api, { "/payments?page_size=1": { items: [] }, "/subscriptions?page_size=1": { items: [] } });
      const r = await call(at(), { body: { provider: k.id, config: { webhookSecret: k.secret, productIds, ...(k.key ? { apiKey: k.key } : {}) } } });
      if (r.status === 200) id = r.json.integration.id;
      calls = [];
      return r;
    };
    const send = async (event: object) => {
      const raw = JSON.stringify(event);
      return call(`/api/webhooks/${id}`, { raw, headers: await k.sign(k.secret, raw) });
    };
    const list = (productIds: string) => call(at(`/${id}`), { method: "PATCH", body: { config: { productIds } } });
    const sales = async () => (await rt.db.all<{ transaction_id: string }>("SELECT transaction_id FROM payments WHERE site_id = ? ORDER BY transaction_id", [siteId])).map((p) => p.transaction_id);
    const subscribers = async () => (await call(`/api/sites/${siteId}/stats/mrr?period=30d`)).json.summary.subscribers;

    it("counts what's listed, says why the rest is left out, and takes the product into the list", async () => {
      expect((await connect(k.wrong)).json.error).toMatch(/is not a .* product id/);
      expect((await connect(`${k.a}, ${k.yearly}, ${k.a}`)).json.integration.config.productIds).toBe(`${k.a}\n${k.yearly}`);
      expect((await send(k.sale("a", [k.a]))).json).toMatchObject({ payments: 1 });
      expect((await send(k.sale("b", [k.b]))).json).toMatchObject({ payments: 0, ignored: `payment for product ${k.b}, which isn't in Products to count` });
      const shown = (await call(at())).json.integrations[0];
      expect(shown).toMatchObject({ last_error: null, left_out: { products: [{ id: k.b }] } });
      await call(at(`/${id}`), { method: "PATCH", body: { add_product: k.b } });
      expect((await send(k.sale("c", [k.b]))).json).toMatchObject({ payments: 1 });
      expect(await sales()).toEqual([k.stored("a"), k.stored("c")]);
    });

    it("counts everything without a list, and asks nobody", async () => {
      await connect("");
      await send(k.sale("b", [k.b]));
      await send(k.renewal("ren", k.b, 1));
      expect(calls).toEqual([]);
      expect(await sales()).toHaveLength(2);
    });

    it("counts a sale without a product only for a visitor of this website", async () => {
      await connect(k.a);
      expect((await send(k.sale("none", [null], { visitor: VISITOR }))).json.ignored).toBe("payment has no product, and Products to count is set");
      await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen) VALUES (?, ?, ?, ?)", [siteId, VISITOR, Date.now(), Date.now()]);
      expect((await send(k.sale("none", [null], { visitor: VISITOR }))).json).toMatchObject({ payments: 1 });
    });

    it.skipIf(k.id === "creem")("counts a mixed cart in full", async () => {
      await connect(k.yearly);
      expect((await send(k.sale("mixed", [k.b, k.yearly]))).json).toMatchObject({ payments: 1 });
    });

    it("lets a refund follow its sale, also after the list changed", async () => {
      await connect(k.a);
      await send(k.sale("a", [k.a]));
      await send(k.sale("b", [k.b]));
      await list(k.b);
      calls = [];
      expect((await send(k.refund("ra", "a", k.a))).json).toMatchObject({ payments: 1 });
      expect(calls).toEqual([]);
      await list(k.a);
      expect((await send(k.refund("rb", "b", k.b))).json).toMatchObject({ payments: 0, ignored: expect.stringContaining("refund") });
      expect(await sales()).toEqual([k.stored("a"), k.stored("ra")].sort());
    });

    it("goes by a renewal's own product, and ends a subscription that moves away", async () => {
      await connect(k.a);
      await send(k.renewal("ren1", k.a, 20));
      expect(await subscribers()).toBe(1);
      if (k.moved) {
        expect((await send(k.moved(k.a, k.b, 10))).json).toMatchObject({ payments: 0 });
        expect(await subscribers()).toBe(0);
        await send(k.renewal("ren2", k.a, 5));
        expect(await subscribers()).toBe(1);
      }
      expect((await send(k.renewal("ren3", k.b, 1))).json).toMatchObject({ payments: 0 });
      expect(await subscribers()).toBe(0);
      // And where the new product is listed, it starts.
      await connect(k.b);
      await send(k.renewal("ren3", k.b, 1));
      expect(await subscribers()).toBe(1);
    });
  });

  describe("what's special", () => {
    const [paddle, dodo] = KINDS;
    let siteId = "";
    const at = (path = "") => `/api/sites/${siteId}/integrations${path}`;
    const connect = async (k: Kind, productIds: string, key = k.key) => {
      siteId = (await call("/api/sites", { body: { domain: `shop${++n}.example.com` } })).json.site.id;
      return call(at(), { body: { provider: k.id, config: { webhookSecret: k.secret, productIds, ...(key ? { apiKey: key } : {}) } } });
    };
    const send = async (k: Kind, id: string, event: object) => {
      const raw = JSON.stringify(event);
      return call(`/api/webhooks/${id}`, { raw, headers: await k.sign(k.secret, raw) });
    };
    const importAll = async (id: string) => {
      let left = 0;
      let cursor: string | null = null;
      do {
        const r: any = await call(at(`/${id}/import`), { body: { cursor } });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        left += r.json.left_out ?? 0;
        cursor = r.json.nextCursor;
      } while (cursor);
      return { left, sales: (await rt.db.all<{ transaction_id: string }>("SELECT transaction_id FROM payments WHERE site_id = ? ORDER BY transaction_id", [siteId])).map((p) => p.transaction_id) };
    };

    it("Paddle: an extra on a subscription doesn't end it, and a refund of an older sale is looked up with a key", async () => {
      const id = (await connect(paddle, paddle.a)).json.integration.id;
      await send(paddle, id, paddle.renewal("ren1", paddle.a, 20));
      const extra = paddle.renewal("extra", paddle.b, 5) as any;
      extra.data.origin = "subscription_charge";
      expect((await send(paddle, id, extra)).json).toMatchObject({ payments: 0 });
      extra.data.origin = "subscription_update";
      await send(paddle, id, extra);
      expect((await call(`/api/sites/${siteId}/stats/mrr?period=30d`)).json.summary.subscribers).toBe(1);

      api["/transactions/txn_old"] = { data: (paddle.sale("old", [paddle.a]) as any).data };
      expect((await send(paddle, id, paddle.refund("r1", "old", ""))).json).toMatchObject({ payments: 1 });
      expect((await send(paddle, id, paddle.refund("r2", "unknown", ""))).json.ignored).toBe("refund of a payment that isn't counted here");
      // A key that may not read them is like none. No answer is worth another try.
      api["/transactions/txn_x"] = Response.json({ error: { code: "forbidden" } }, { status: 403 });
      expect((await send(paddle, id, paddle.refund("r3", "x", ""))).status).toBe(200);
      api["/transactions/txn_x"] = Response.json({}, { status: 503 });
      expect((await send(paddle, id, paddle.refund("r3", "x", ""))).status).toBe(500);
    });

    it("Paddle: keeps failed payments of listed products only, and a change that wasn't paid ends nothing", async () => {
      const hook = (await connect(paddle, paddle.a)).json.integration.id;
      await send(paddle, hook, paddle.renewal("1", paddle.a, 20));
      const unpaid = (event: any, id: string, type = "transaction.payment_failed") => ({ ...event, event_type: type, data: { ...event.data, id, status: type.endsWith("canceled") ? "canceled" : "past_due", payments: [{ status: "error", error_code: "declined", created_at: event.occurred_at }] } });
      await send(paddle, hook, unpaid(paddle.renewal("x", paddle.a, 2), "txn_mine"));
      expect((await send(paddle, hook, unpaid(paddle.renewal("x", paddle.b, 2), "txn_theirs"))).json.ignored).toContain(paddle.b);
      await send(paddle, hook, unpaid(paddle.moved!(paddle.a, paddle.b, 1), "txn_change"));
      await send(paddle, hook, unpaid(paddle.moved!(paddle.a, paddle.b, 1), "txn_change", "transaction.canceled"));
      expect((await rt.db.all<any>("SELECT payment_id, reason FROM failed_payments WHERE site_id = ? AND counts = 1", [siteId])).map((r) => [r.payment_id, r.reason])).toEqual([["txn_mine", "declined"]]);
      expect(await rt.db.all("SELECT transaction_id FROM payment_links WHERE site_id = ? AND transaction_id LIKE 'moved_%'", [siteId])).toEqual([]);
    });

    it("Paddle: takes ids in capitals, which mean the same there", async () => {
      expect((await connect(paddle, paddle.a.toUpperCase())).json.integration.config.productIds).toBe(paddle.a);
    });

    it("Paddle: imports by the same rule, and lists products with archived ones", async () => {
      const id = (await connect(paddle, paddle.a)).json.integration.id;
      const [a, b] = [paddle.sale("a", [paddle.a]), paddle.sale("b", [paddle.b])].map((e: any) => e.data);
      api["/transactions"] = { data: [a, b, (paddle.renewal("ren", paddle.a, 3) as any).data] };
      api["/adjustments"] = { data: [paddle.refund("ra", "a", ""), paddle.refund("rb", "b", "")].map((e: any) => e.data) };
      expect(await importAll(id)).toEqual({ left: 2, sales: ["adj_ra", "txn_a", "txn_ren"] });
      api["/products"] = { data: [{ id: paddle.a, name: "A", status: "active" }, { id: paddle.b, name: "B", status: "archived" }], meta: { pagination: { has_more: false } } };
      expect((await call(at("/products"), { body: { provider: "paddle", integration_id: id } })).json.products).toEqual([{ id: paddle.a, name: "A", archived: false }, { id: paddle.b, name: "B", archived: true }]);
    });

    it("Dodo Payments: refuses a list without a key that can tell what was sold", async () => {
      expect((await connect(dodo, dodo.a, "")).json.error).toMatch(dodo.asks!);
      Object.assign(api, { "/payments?page_size=1": { items: [] }, "/subscriptions?page_size=1": Response.json({ code: "INSUFFICIENT_PERMISSION" }, { status: 403 }) });
      expect((await connect(dodo, dodo.a)).json.error).toMatch(/Dodo Payments: Subscriptions: Read\. Edit the key/);
      expect((await call(at())).json.integrations).toEqual([]);
    });

    it("Dodo Payments: waits for a changed plan, and fails when nobody answers", async () => {
      Object.assign(api, { "/payments?page_size=1": { items: [] }, "/subscriptions?page_size=1": { items: [] } });
      const id = (await connect(dodo, dodo.a)).json.integration.id;
      const event = dodo.renewal("change", dodo.a, 0) as any;
      event.data.charge_type = "plan_change";
      // The plan changes just after its payment.
      setTimeout(() => dodo.renewal("x", dodo.b, 0), 500);
      expect((await send(dodo, id, event)).json.ignored).toContain(dodo.b);
      delete api["/subscriptions/sub_1"];
      event.data.charge_type = "renewal";
      expect((await send(dodo, id, event)).status).toBe(500);
      expect((await call(at())).json.integrations[0].last_error).toMatch(/^Products to count: OpenRev couldn't find out what was sold/);
    }, 20_000);

    it.each([
      ["with a list, asking for each payment", true, 45],
      ["without a list, with a subscription each", false, 90],
    ])("Dodo Payments: an import stays within 50 requests a page and misses nothing, %s", async (_case, list, expected) => {
      Object.assign(api, { "/payments?page_size=1": { items: [] }, "/subscriptions?page_size=1": { items: [] }, "/refunds": { items: [] } });
      const id = (await connect(dodo, list ? dodo.a : "")).json.integration.id;
      const listed = Array.from({ length: 90 }, (_, n) => {
        if (list) return { ...(dodo.sale(`p${n}`, [n % 2 ? dodo.b : dodo.a]) as any).data, product_cart: undefined };
        api[`/subscriptions/sub_${n}`] = { subscription_id: `sub_${n}`, product_id: dodo.a, payment_frequency_interval: "Month", payment_frequency_count: 1 };
        return { ...(dodo.renewal(`p${n}`, dodo.a, 3) as any).data, subscription_id: `sub_${n}`, payment_frequency_interval: undefined };
      });
      for (const page of [0, 1, 2]) api[`/payments?page_size=40&page_number=${page}&status=succeeded`] = { items: listed.slice(page * 40, page * 40 + 40) };
      let cursor: string | null = null;
      let imported = 0;
      let most = 0;
      do {
        calls = [];
        const r: any = await call(at(`/${id}/import`), { body: { cursor } });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        most = Math.max(most, calls.length);
        imported += r.json.imported;
        cursor = r.json.nextCursor;
      } while (cursor);
      expect({ most, imported }).toEqual({ most: 41, imported: expected });
    }, 30_000);

    it("Dodo Payments: imports by the same rule, and lists products", async () => {
      Object.assign(api, { "/payments?page_size=1": { items: [] }, "/subscriptions?page_size=1": { items: [] } });
      const id = (await connect(dodo, dodo.a)).json.integration.id;
      const listed = [dodo.sale("a", [dodo.a]), dodo.sale("b", [dodo.b]), dodo.renewal("ren", dodo.a, 3)].map((e: any) => ({ ...e.data, product_cart: undefined, payment_frequency_interval: undefined }));
      api["/payments"] = { items: listed };
      api["/refunds"] = { items: [dodo.refund("ra", "a", ""), dodo.refund("rb", "b", "")].map((e: any) => e.data) };
      expect(await importAll(id)).toEqual({ left: 2, sales: ["pay_a", "pay_ren", "ref_ra"] });
      // One payment for several subscriptions counts if any of them is listed.
      const several = (n: string, ids: string[]) => ({ ...listed[2], payment_id: `pay_${n}`, subscription_id: null, subscription_ids: ids });
      for (const [sub, product] of [["sub_b", dodo.b], ["sub_b2", dodo.b], ["sub_a", dodo.a]]) api[`/subscriptions/${sub}`] = { subscription_id: sub, product_id: product };
      Object.assign(api, { "/payments": { items: [several("mixed", ["sub_b", "sub_a"]), several("theirs", ["sub_b", "sub_b2"]), several("ours", ["sub_a", "sub_b2"])] }, "/refunds": { items: [] } });
      expect(await importAll(id)).toEqual({ left: 1, sales: ["pay_a", "pay_mixed", "pay_ours", "pay_ren", "ref_ra"] });
      api["/products?page_size=100&page_number=0&archived=false"] = { items: [{ product_id: dodo.a, name: "A" }] };
      api["/products?page_size=100&page_number=0&archived=true"] = { items: [{ product_id: dodo.b, name: "B" }] };
      expect((await call(at("/products"), { body: { provider: "dodo", integration_id: id } })).json).toEqual({ products: [{ id: dodo.a, name: "A", archived: false }, { id: dodo.b, name: "B", archived: true }], more: false });
    });
  });
});
