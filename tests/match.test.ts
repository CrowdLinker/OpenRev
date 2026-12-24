import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { getProvider } from "../src/server/providers";
import type { ImportPage } from "../src/server/providers/types";
import { parseShopifyEvent } from "../src/server/providers/shopify";
import { parseStripeEvent } from "../src/server/providers/stripe";
import { parseWooOrder } from "../src/server/providers/woocommerce";
import { encryptString } from "../src/server/lib/crypto";
import { identifyVisitor, ingestEvent, type IncomingEvent } from "../src/server/services/ingest";
import { getSecret } from "../src/server/services/instance";
import { importPage, type IntegrationRow } from "../src/server/services/integrations";
import { explainOldPayments } from "../src/server/services/match";
import { clearDay } from "../src/server/services/raw-rows";
import { recordPayment, type NormalizedPayment, type PaymentRow } from "../src/server/services/payments";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

describe.each(DATABASES)("why a payment has a source, or none (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let site: Site;
  let n = 0;
  const now = Date.now();

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
  });
  afterAll(async () => rt.db.close?.());

  /** Each test has its own website, added 100 days ago. */
  beforeEach(async () => {
    vi.restoreAllMocks();
    delete rt.config.retentionDays;
    const id = `match-site-${++n}`;
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', ?)", [id, now - 100 * DAY]);
    site = (await getSite(rt.db, id))!;
  });

  const set = async (settings: Site["settings"]) => {
    await rt.db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify(settings), site.id]);
    invalidateSite(site.id);
    site = (await getSite(rt.db, site.id))!;
  };
  const event = (visitorId: string, extra: Partial<IncomingEvent> = {}) =>
    ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/", visitorId, referrer: "https://news.ycombinator.com/", ...extra }, { ip: "1.2.3.4", userAgent: CHROME, geo: null });
  /** A visit `ago` ms before now. */
  const visit = async (visitorId: string, ago = DAY) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - ago);
    await event(visitorId);
    clock.mockRestore();
  };
  const pay = async (transactionId: string, p: Partial<NormalizedPayment> = {}): Promise<PaymentRow> =>
    (await recordPayment(rt, site, { provider: "stripe", transactionId, type: "new", amount: 1000, currency: "USD", timestamp: now, ...p })).payment;
  const stored = async (transactionId: string) =>
    (await rt.db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND transaction_id = ?", [site.id, transactionId]))!;
  const why = async (transactionId: string) => {
    const p = await stored(transactionId);
    return [p.match_method, p.match_reason];
  };

  describe("how it found the visitor", () => {
    it("keeps what led there, one way after the other", async () => {
      await visit("visitor-aaaa");
      await event("visitor-aaaa", { type: "payment", ref: "cs_early" });
      await pay("id", { visitorId: "visitor-aaaa", customerId: "cus_1", email: "a@example.com" });
      await pay("page", { ref: "cs_early" });
      await pay("again", { customerId: "cus_1", type: "renewal" });
      await pay("refund", { type: "refund", relatedTransactionId: "id" });
      await pay("mail", { email: "A@example.com" });
      await event("visitor-aaaa", { type: "identify", email: "b@example.com" });
      await pay("identified", { email: "b@example.com" });
      expect(await why("id")).toEqual(["checkout", null]);
      expect(await why("page")).toEqual(["success_page", null]);
      expect(await why("again")).toEqual(["customer", null]);
      expect(await why("refund")).toEqual(["refund", null]);
      expect(await why("mail")).toEqual(["earlier_sale", null]);
      expect(await why("identified")).toEqual(["email", null]);
    });

    it("replaces the reason once the success page or an email tells", async () => {
      await visit("visitor-bbbb");
      await visit("visitor-cccc");
      await pay("page", { ref: "cs_late", visitorId: "app-user-1234" });
      await pay("mail", { email: "late@example.com" });
      await pay("customer", { customerId: "cus_late" });
      expect(await why("page")).toEqual([null, "unknown_visitor_id"]);
      expect(await why("mail")).toEqual([null, "no_visitor_id"]);
      await event("visitor-bbbb", { type: "payment", ref: "cs_late" });
      await event("visitor-cccc", { type: "identify", email: "late@example.com" });
      expect(await why("page")).toEqual(["success_page", null]);
      expect(await why("mail")).toEqual(["email", null]);
    });

    it("explains again when a payment is delivered again", async () => {
      await visit("visitor-dddd");
      await pay("sub", { subscriptionId: "sub_1", origin: "no_checkout" });
      expect(await why("sub")).toEqual([null, "no_checkout"]);
      await pay("sub", { subscriptionId: "sub_1", origin: "checkout", visitorId: "visitor-dddd" });
      expect(await why("sub")).toEqual(["checkout", null]);
      expect((await stored("sub")).origin).toBe("checkout");
      await pay("sub", { subscriptionId: "sub_1", origin: "no_checkout" });
      expect((await stored("sub")).origin).toBe("checkout");
    });
  });

  describe("why there's no source", () => {
    it("before the script", async () => {
      expect((await pay("nothing")).match_reason).toBe("before_script");
      await visit("visitor-eeee", 2 * DAY);
      expect((await pay("old", { timestamp: now - 3 * DAY, visitorId: "app-user-1234" })).match_reason).toBe("before_script");
      // Its customer's renewals can't be traced either, and there's nothing to repair on the first sale.
      await pay("first", { timestamp: now - 3 * DAY, customerId: "cus_old", subscriptionId: "sub_old" });
      expect((await pay("renewal", { type: "renewal", customerId: "cus_old", subscriptionId: "sub_old" })).match_reason).toBe("before_script");
    });

    it("no id, an unknown id, or an email several visitors have", async () => {
      await visit("visitor-ffff");
      await visit("visitor-gggg");
      expect((await pay("none")).match_reason).toBe("no_visitor_id");
      expect((await pay("unknown", { visitorId: "app-user-1234" })).match_reason).toBe("unknown_visitor_id");
      await event("visitor-ffff", { type: "identify", email: "shared@example.com" });
      await event("visitor-gggg", { type: "identify", email: "shared@example.com" });
      expect((await pay("shared", { email: "Shared@example.com" })).match_reason).toBe("shared_email");
    });

    it("probably blocked: only when most of the provider's recent sales carry an id", async () => {
      await visit("visitor-hhhh");
      await pay("a", { visitorId: "visitor-hhhh", timestamp: now - 4 * HOUR });
      await pay("b", { visitorId: "visitor-hhhh", timestamp: now - 3 * HOUR });
      expect((await pay("two", { timestamp: now - 2.5 * HOUR })).match_reason).toBe("no_visitor_id");
      await pay("c", { visitorId: "visitor-hhhh", timestamp: now - 2 * HOUR });
      expect((await pay("three")).match_reason).toBe("script_blocked");
      expect((await pay("elsewhere", { provider: "paddle" })).match_reason).toBe("no_visitor_id");
    });

    it("cookieless, no checkout, and sold elsewhere", async () => {
      await visit("visitor-iiii");
      expect((await pay("api", { origin: "no_checkout" })).match_reason).toBe("no_checkout");
      expect((await pay("pos", { origin: "pos" })).match_reason).toBe("outside_website");
      await set({ cookieless: true });
      expect((await pay("cookieless")).match_reason).toBe("cookieless");
    });

    it("a known visitor without a visit before the sale", async () => {
      await visit("visitor-jjjj", 5 * DAY);
      await visit("visitor-kkkk", HOUR);
      expect((await pay("later", { visitorId: "visitor-kkkk", timestamp: now - 3 * DAY })).match_reason).toBe("no_visit");
      await identifyVisitor(rt, site, { visitorId: "visitor-server", email: "server@example.com" });
      expect((await pay("server", { email: "server@example.com" })).match_reason).toBe("no_visit");
      await pay("waiting", { email: "waiting@example.com" });
      await identifyVisitor(rt, site, { visitorId: "visitor-server2", email: "waiting@example.com" });
      expect(await why("waiting")).toEqual(["email", "no_visit"]);
    });

    it("renewals and refunds point to the first sale", async () => {
      await visit("visitor-llll");
      await pay("first", { customerId: "cus_2", subscriptionId: "sub_2", timestamp: now - HOUR });
      expect((await pay("renewal", { type: "renewal", customerId: "cus_2", subscriptionId: "sub_2" })).match_reason).toBe("earlier_sale_untraced");
      expect((await pay("refund", { type: "refund", relatedTransactionId: "first" })).match_reason).toBe("earlier_sale_untraced");
      // Charged within a month of the first visit, so the charge before it was made before that.
      expect((await pay("older customer", { type: "renewal", customerId: "cus_4" })).match_reason).toBe("before_script");
      expect((await pay("a week in", { type: "renewal", customerId: "cus_5", interval: { unit: "day", count: 1 }, timestamp: now + 7 * DAY })).match_reason).toBe("earlier_sale_missing");
      await visit("visitor-early", 40 * DAY);
      expect((await pay("older customer 2", { type: "renewal", customerId: "cus_4", timestamp: now + HOUR })).match_reason).toBe("before_script");
      expect((await pay("lone renewal", { type: "renewal", customerId: "cus_3" })).match_reason).toBe("earlier_sale_missing");
      // The one after it doesn't point at a sale that can't be repaired either.
      expect((await pay("next renewal", { type: "renewal", customerId: "cus_3", timestamp: now + HOUR })).match_reason).toBe("earlier_sale_missing");
      expect((await pay("lone refund", { type: "refund", relatedTransactionId: "gone" })).match_reason).toBe("earlier_sale_missing");
      expect((await pay("bare refund", { type: "refund" })).match_reason).toBe("unknown");
    });

    it("visits that RETENTION_DAYS deleted", async () => {
      await visit("visitor-mmmm", 3 * DAY);
      await visit("visitor-nnnn", HOUR);
      await rt.db.run("DELETE FROM sessions WHERE site_id = ? AND visitor_id = 'visitor-mmmm'", [site.id]);
      rt.config.retentionDays = 2;
      expect((await pay("deleted", { visitorId: "visitor-mmmm" })).match_reason).toBe("visit_deleted");
      // Whether the script was there then can't be told any more...
      expect((await pay("old", { timestamp: now - 3 * DAY })).match_reason).toBe("unknown");
      // ...except for a sale from before the website was added.
      expect((await pay("older", { timestamp: now - 200 * DAY })).match_reason).toBe("before_script");
    });

    it("keeps the payment when the reason can't be found", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const first = rt.db.first.bind(rt.db);
      const broken = vi.spyOn(rt.db, "first").mockImplementation((sql, params) => (sql.includes("first_visit") ? Promise.reject(new Error("too slow")) : first(sql, params)));
      expect((await pay("broken")).match_reason).toBeNull();
      broken.mockRestore();
      await explainOldPayments(rt);
      expect(await why("broken")).toEqual([null, "before_script"]);
    });
  });

  it("fills in payments stored before, a few at a time and first sales first", async () => {
    await visit("visitor-oooo", 10 * DAY);
    await event("visitor-oooo", { type: "payment", ref: "cs_1" });
    await pay("page", { ref: "cs_1", timestamp: now - 5 * DAY });
    await pay("id", { visitorId: "visitor-oooo", timestamp: now - 4 * DAY });
    await pay("before", { timestamp: now - 20 * DAY, customerId: "cus_4" });
    await pay("none", { timestamp: now - 3 * DAY, customerId: "cus_5" });
    await pay("r1", { type: "renewal", customerId: "cus_4", timestamp: now - 2 * DAY });
    await pay("r2", { type: "renewal", customerId: "cus_5", timestamp: now - DAY });
    await rt.db.run("UPDATE payments SET match_method = NULL, match_reason = NULL, origin = NULL WHERE site_id = ?", [site.id]);
    let runs = 0;
    while (await explainOldPayments(rt, { payments: 3, untraced: 1 })) runs++;
    expect(runs).toBeGreaterThan(1);
    expect(await why("page")).toEqual(["success_page", null]);
    expect(await why("id")).toEqual(["unknown", null]);
    expect(await why("before")).toEqual([null, "before_script"]);
    expect(await why("none")).toEqual([null, "no_visitor_id"]);
    expect(await why("r1")).toEqual([null, "before_script"]);
    expect(await why("r2")).toEqual([null, "earlier_sale_untraced"]);
  });

  it("explains imported payments once their first sale is there too", async () => {
    await visit("visitor-qqqq", 20 * DAY);
    // Newest first, as Stripe lists them.
    const page = (payments: Partial<NormalizedPayment>[], nextCursor: string | null): ImportPage => ({
      payments: payments.map((p) => ({ transactionId: "", type: "renewal", amount: 1000, currency: "USD", customerId: "cus_6", ...p })) as ImportPage["payments"],
      nextCursor,
    });
    const provider = vi
      .spyOn(getProvider("stripe")!, "importHistory")
      .mockResolvedValueOnce(page([{ transactionId: "i3", timestamp: now - DAY }], "next"))
      .mockResolvedValueOnce(page([{ transactionId: "i2", timestamp: now - 5 * DAY }, { transactionId: "i1", type: "new", timestamp: now - 10 * DAY }], null));
    const row = { id: `int-${n}`, site_id: site.id, provider: "stripe", config: await encryptString(await getSecret(rt), "{}") } as IntegrationRow;
    await importPage(rt, row, null);
    expect(await why("i3")).toEqual([null, null]);
    // The job can come between two pages.
    await explainOldPayments(rt);
    expect(await why("i3")).toEqual([null, "before_script"]);
    await importPage(rt, row, "next");
    await explainOldPayments(rt);
    expect(await why("i1")).toEqual([null, "no_visitor_id"]);
    expect(await why("i2")).toEqual([null, "earlier_sale_untraced"]);
    expect(await why("i3")).toEqual([null, "earlier_sale_untraced"]);
    provider.mockRestore();
  });

  it("knows the checkout told when the visitor's first visit came in after the payment", async () => {
    await pay("early", { visitorId: "visitor-rrrr" });
    await visit("visitor-rrrr", HOUR);
    await pay("early", { visitorId: "visitor-rrrr" });
    expect(await why("early")).toEqual(["checkout", null]);
  });

  it("is in the API's payments, but not on share links", async () => {
    const app = createApp(() => rt);
    let cookie = "";
    const call = async (path: string, body?: unknown) => {
      const res = await app.request("http://openrev.test" + path, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", "User-Agent": CHROME, "X-Forwarded-For": `10.9.0.${n}`, Cookie: cookie },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.headers.get("set-cookie")) cookie = res.headers.get("set-cookie")!.split(";")[0];
      return res.json() as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
    await call("/api/auth/signup", { email: `owner${n}@example.com`, password: "supersecret" });
    const id = (await call("/api/sites", { domain: "example.com", timezone: "UTC" })).site.id;
    site = (await getSite(rt.db, id))!;
    await visit("visitor-pppp", HOUR);
    await pay("traced", { visitorId: "visitor-pppp", origin: "checkout" });
    await pay("untraced", { origin: "checkout" });
    const rows = async (base: string) =>
      Object.fromEntries((await call(`${base}/stats/payments?period=7d`)).payments.map((p: PaymentRow) => [p.transaction_id ?? p.id, [p.match_method, p.match_reason, p.origin]]));
    expect(await rows(`/api/sites/${id}`)).toEqual({ traced: ["checkout", null, "checkout"], untraced: [null, "no_visitor_id", "checkout"] });
    // Once the visit it's credited to is deleted, reports show it as unattributed: the list says why.
    await rt.db.run("DELETE FROM sessions WHERE site_id = ?", [id]);
    expect((await rows(`/api/sites/${id}`)).traced).toEqual(["checkout", "visit_deleted", "checkout"]);
    const { share_token } = await call(`/api/sites/${id}/share`, { enabled: true });
    for (const values of Object.values(await rows(`/api/share/${share_token}`))) expect(values).toEqual([null, null, null]);
  });

  it.each([undefined, 20])("knows from the totals that there were visits which are deleted by now (RETENTION_DAYS %s)", async (days) => {
    rt.config.retentionDays = days;
    await visit("visitor-back", 2 * DAY);
    for (const [ago, visits] of [[60, 0], [50, 3]])
      await rt.db.run("INSERT INTO rollup_hours (site_id, ts, visits) VALUES (?, ?, ?)", [site.id, now - ago * DAY, visits]);
    // As long as every visit is kept, the first one says it to the minute.
    if (!days) expect((await pay("all kept", { timestamp: now - 40 * DAY })).match_reason).toBe("before_script");
    await rt.db.run("UPDATE sites SET raw_from = ? WHERE id = ?", [now - 20 * DAY, site.id]);
    invalidateSite(site.id);
    site = (await getSite(rt.db, site.id))!;
    // With RETENTION_DAYS, days may also have gone without totals.
    expect((await pay("before the first visits", { timestamp: now - 50 * DAY - 2 * HOUR })).match_reason).toBe(days ? "unknown" : "before_script");
    expect((await pay("no id", { timestamp: now - 40 * DAY })).match_reason).toBe("no_visitor_id");
    expect((await pay("not a visitor", { timestamp: now - 40 * DAY, visitorId: "app-user-1234" })).match_reason).toBe("unknown_visitor_id");
    // Their visit before the sale may be deleted; without old visits deleted there was none.
    expect((await pay("came back", { timestamp: now - 40 * DAY, visitorId: "visitor-back" })).match_reason).toBe("unknown");
    expect((await pay("came later", { timestamp: now - 10 * DAY, visitorId: "visitor-back" })).match_reason).toBe("no_visit");
  });

  it("doesn't call an old visitor id unknown when RAW_MAX_GB may have deleted the visitor", async () => {
    const start = now - 60 * DAY;
    await visit("visitor-gone", 60 * DAY - HOUR);
    await visit("visitor-new1", DAY);
    await rt.db.run("INSERT INTO rollup_hours (site_id, ts, visits) VALUES (?, ?, 1)", [site.id, start]);
    await rt.db.run("INSERT INTO rollup_days (site_id, ts, ts_end, visitors, new_visitors, visits, pageviews, bounces, duration, views, goals, outbounds, created_at) VALUES (?, ?, ?, 1, 1, 1, 1, 1, 0, 1, 0, 0, 1)", [site.id, start, start + DAY]);
    await rt.db.run("UPDATE sites SET raw_from = ? WHERE id = ?", [now - 40 * DAY, site.id]);
    invalidateSite(site.id);
    site = (await getSite(rt.db, site.id))!;
    // Days with totals alone don't say so: RETENTION_DAYS keeps the visitors.
    expect((await pay("nothing deleted", { timestamp: now - 58 * DAY, visitorId: "app-user-1234" })).match_reason).toBe("unknown_visitor_id");
    expect(await clearDay(rt.db, site.id, start, start + DAY, now, { batches: 100, until: Infinity })).toBe(true);
    expect(await rt.db.first("SELECT id FROM visitors WHERE site_id = ? AND id = 'visitor-gone'", [site.id])).toBeNull();
    expect((await pay("imported later", { timestamp: now - 58 * DAY, visitorId: "visitor-gone" })).match_reason).toBe("unknown");
    expect((await pay("past midnight", { timestamp: now - 40 * DAY + HOUR, visitorId: "visitor-gone" })).match_reason).toBe("unknown");
    expect((await pay("since then", { timestamp: now, visitorId: "app-user-1234" })).match_reason).toBe("unknown_visitor_id");
  });
});

describe("where the provider says a sale was made", () => {
  const stripe = (type: string, object: Record<string, unknown>) => parseStripeEvent({ type, data: { object } }).payments[0].origin;
  it("Stripe", () => {
    expect(stripe("checkout.session.completed", { id: "cs_1", payment_status: "paid", amount_total: 100, mode: "payment" })).toBe("checkout");
    const invoice = { id: "in_1", subscription: "sub_1", amount_paid: 100 };
    expect(stripe("invoice.paid", { ...invoice, billing_reason: "subscription_create" })).toBe("no_checkout");
    expect(stripe("invoice.paid", { ...invoice, billing_reason: "manual" })).toBe("invoice");
    expect(stripe("invoice.paid", { ...invoice, billing_reason: "subscription_cycle" })).toBeUndefined();
  });
  it("Shopify and WooCommerce", () => {
    const shopify = (source_name: string) => parseShopifyEvent("orders/paid", { id: 1, financial_status: "paid", total_price: "10.00", currency: "USD", source_name }).payments[0].origin;
    expect(["web", "pos", "shopify_draft_order", "1234567"].map(shopify)).toEqual(["checkout", "pos", "admin", null]);
    const woo = (created_via: string) => parseWooOrder({ id: 1, status: "completed", total: "10.00", currency: "USD", created_via }).payments[0].origin;
    expect(["checkout", "store-api", "admin", "rest-api"].map(woo)).toEqual(["checkout", "checkout", "admin", null]);
  });
});
