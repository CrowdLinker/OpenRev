import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/server/db/types";
import { revenuecat } from "../../src/server/providers/revenuecat";
import { sharedD1 } from "../d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "../helpers";
import { pgliteDb } from "../pglite";
import { json, makeRequest, signHex, VISITOR } from "./_helpers";
import { replay } from "./replay";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const DAY = 86_400_000;
const START = Date.parse("2026-10-01T12:00:00Z");
const ANONYMOUS = "$RCAnonymousID:87c6049c58069238dce29853916d624c";

/** An event shaped like https://www.revenuecat.com/docs/integrations/webhooks/sample-events: a monthly plan of $9.99. */
const event = (type: string, over: Json = {}) => {
  const bought = over.purchased_at_ms ?? START;
  return {
    api_version: "1.0",
    event: {
      type,
      id: `evt-${type}-${over.transaction_id ?? "1000"}`,
      app_id: "app1",
      event_timestamp_ms: bought + 5000,
      product_id: "pro_monthly",
      period_type: "NORMAL",
      purchased_at_ms: bought,
      expiration_at_ms: bought + 30 * DAY,
      environment: "PRODUCTION",
      transaction_id: "1000",
      original_transaction_id: "1000",
      is_family_share: false,
      app_user_id: ANONYMOUS,
      original_app_user_id: ANONYMOUS,
      aliases: [ANONYMOUS],
      currency: "USD",
      price: 9.99,
      price_in_purchased_currency: 9.99,
      subscriber_attributes: { openrev_visitor_id: { value: VISITOR, updated_at_ms: START } },
      store: "APP_STORE",
      takehome_percentage: 0.7,
      tax_percentage: 0.1,
      commission_percentage: 0.27,
      ...over,
    } as Json,
  };
};
const parse = (type: string, over: Json = {}, config = {}) => revenuecat.parse(makeRequest(json(event(type, over))), config);
const unpaid = { price: 0, price_in_purchased_currency: 0 };

describe("RevenueCat signature", () => {
  const raw = json(event("INITIAL_PURCHASE"));
  const secret = "rc-signing-secret";
  const now = () => Math.floor(Date.now() / 1000);
  const verify = (header: string | null, body = raw, config: Json = { webhookSecret: secret }) =>
    revenuecat.verify(makeRequest(body, header === null ? { authorization: "Bearer right" } : { "x-revenuecat-webhook-signature": header }), config);
  const signed = async (t: number, body = raw, key = secret) => `t=${t},v1=${await signHex("SHA-256", key, `${t}.${body}`)}`;

  it("accepts what RevenueCat signed", async () => {
    expect(await verify(await signed(now()))).toBe(true);
    expect(await verify((await signed(now())).replace(",", ", "))).toBe(true);
  });

  it("refuses everything else", async () => {
    const good = await signed(now());
    expect(await verify(null), "only an Authorization header").toBe(false);
    expect(await verify("")).toBe(false);
    expect(await verify("nonsense")).toBe(false);
    expect(await verify(good.split(",")[0]), "no signature").toBe(false);
    expect(await verify(good.split(",")[1]), "no time").toBe(false);
    expect(await verify(good, raw.replace("9.99", "999.99")), "changed body").toBe(false);
    expect(await verify(await signed(now(), raw, "other")), "other secret").toBe(false);
    expect(await verify(await signed(now() - 3600)), "old").toBe(false);
    expect(await verify(await signed(now() + 3600)), "from the future").toBe(false);
    expect(await verify(good.replace(/t=\d+/, `t=${now() + 1}`)), "changed time").toBe(false);
    expect(await verify(good, raw, {}), "no secret saved").toBe(false);
  });
});

describe("RevenueCat events", () => {
  it("INITIAL_PURCHASE is a new sale, at the price the customer paid", async () => {
    const { payments, goals, test } = await parse("INITIAL_PURCHASE", { currency: "EUR", price: 8.14, price_in_purchased_currency: 7.99 });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      transactionId: "1000",
      type: "new",
      amount: 799,
      currency: "EUR",
      timestamp: START,
      visitorId: VISITOR,
      customerId: ANONYMOUS,
      userIds: [],
      subscriptionId: "1000",
      interval: { unit: "month", count: 1 },
      description: "pro_monthly",
    });
    expect(goals).toBeUndefined();
    expect(test).toBe(false);
  });

  it.each([
    [7, { unit: "week", count: 1 }],
    [31, { unit: "month", count: 1 }],
    [365, { unit: "year", count: 1 }],
  ])("reads the billing interval from a period of %i days", async (days, interval) => {
    expect((await parse("INITIAL_PURCHASE", { expiration_at_ms: START + days * DAY })).payments[0].interval).toEqual(interval);
  });

  it("converts currencies without decimals, and falls back to US dollars", async () => {
    expect((await parse("INITIAL_PURCHASE", { currency: "JPY", price_in_purchased_currency: 1500 })).payments[0]).toMatchObject({ amount: 1500, currency: "JPY" });
    for (const over of [{ currency: null }, { currency: "EUR", price_in_purchased_currency: null }]) expect((await parse("INITIAL_PURCHASE", over)).payments[0]).toMatchObject({ amount: 999, currency: "USD" });
    expect(await parse("INITIAL_PURCHASE", { price: null, price_in_purchased_currency: null })).toMatchObject({ payments: [], ignored: expect.stringContaining("no price") });
  });

  it("takes off the store's share and taxes only when asked, for sales and refunds alike", async () => {
    for (const config of [{}, { revenue: "gross" }]) expect((await parse("RENEWAL", {}, config)).payments[0]).toMatchObject({ amount: 999, share: 1 });
    const { share } = (await parse("RENEWAL", {}, { revenue: "proceeds" })).payments[0];
    expect(share).toBeCloseTo(0.63);
    expect((await parse("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99 }, { revenue: "proceeds" })).payments[0].share).toBeCloseTo(0.63);
    expect((await parse("RENEWAL", { tax_percentage: null, commission_percentage: null }, { revenue: "proceeds" })).payments[0].share).toBe(1);
  });

  it("a trial is a goal and no sale", async () => {
    const r = await parse("INITIAL_PURCHASE", { period_type: "TRIAL", ...unpaid });
    expect(r).toMatchObject({ payments: [], goals: [{ name: "trial_started", visitorId: VISITOR, eventId: "evt-INITIAL_PURCHASE-1000" }], links: [{ subscriptionId: "1000", trialEndedAt: START }] });
    // A free first period that isn't a trial, such as an offer code.
    expect(await parse("INITIAL_PURCHASE", unpaid)).toMatchObject({ payments: [], goals: [], links: [{ subscriptionId: "1000" }] });
  });

  it("RENEWAL is a renewal, or a new sale after a trial", async () => {
    expect((await parse("RENEWAL", { is_trial_conversion: false })).payments[0]).toMatchObject({ type: "renewal", subscriptionFirst: true });
    expect((await parse("RENEWAL", { is_trial_conversion: true })).payments[0]).toMatchObject({ type: "new" });
    expect(await parse("RENEWAL", unpaid)).toMatchObject({ payments: [], links: [{ billedAt: START, partialTax: 1 }], ignored: expect.any(String) });
  });

  it("dates an App Store renewal that is charged a day early when it was charged", async () => {
    expect((await parse("RENEWAL", { purchased_at_ms: START + DAY, event_timestamp_ms: START })).payments[0].timestamp).toBe(START);
  });

  it("NON_RENEWING_PURCHASE is a new sale outside MRR", async () => {
    expect((await parse("NON_RENEWING_PURCHASE", { expiration_at_ms: null })).payments[0]).toMatchObject({ type: "new", amount: 999, subscriptionId: null, interval: null });
  });

  it("CANCELLATION with money back is a refund", async () => {
    const { payments, goals } = await parse("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99 });
    expect(payments).toMatchObject([{ type: "refund", transactionId: "refund_1000", relatedTransactionId: "1000", amount: 999, timestamp: START + 5000, cumulative: true, latestWins: true }]);
    expect(goals).toBeUndefined();
    // A seat or purchase taken back without money.
    expect(await parse("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT", ...unpaid })).toMatchObject({ payments: [], ignored: expect.any(String) });
  });

  it.each(["UNSUBSCRIBE", "DEVELOPER_INITIATED", "PRICE_INCREASE", "COMMITMENT_UNSUBSCRIBE", "UNKNOWN"])("CANCELLATION (%s) is a goal", async (cancel_reason) => {
    expect(await parse("CANCELLATION", { cancel_reason, ...unpaid })).toMatchObject({ payments: [], goals: [{ name: "subscription_cancel_scheduled" }] });
  });

  it("a failed payment isn't a cancellation", async () => {
    const r = await parse("CANCELLATION", { cancel_reason: "BILLING_ERROR", ...unpaid });
    expect(r.payments).toEqual([]);
    expect(r.goals).toBeUndefined();
    expect(r.ignored).toBeTruthy();
  });

  it("REFUND_REVERSED takes the refund back", async () => {
    expect((await parse("REFUND_REVERSED")).payments).toMatchObject([{ type: "refund", transactionId: "refund_1000", amount: 0, currency: "USD" }]);
  });

  it("EXPIRATION is a goal, unless the subscription is paused", async () => {
    expect(await parse("EXPIRATION", { expiration_reason: "UNSUBSCRIBE", ...unpaid })).toMatchObject({ payments: [], goals: [{ name: "subscription_ended" }] });
    expect((await parse("EXPIRATION", { expiration_reason: "SUBSCRIPTION_PAUSED", ...unpaid })).goals).toBeUndefined();
  });

  it("SUBSCRIPTION_EXTENDED moves the end of the paid period", async () => {
    expect(await parse("SUBSCRIPTION_EXTENDED", { ...unpaid, expiration_at_ms: START + 60 * DAY })).toMatchObject({ payments: [], links: [{ transactionId: "1000", subscriptionId: "1000", paidUntil: START + 60 * DAY }] });
    expect((await parse("SUBSCRIPTION_EXTENDED", { ...unpaid, store: "RC_BILLING" })).links).toBeUndefined();
  });

  it.each([
    "TEST",
    "UNCANCELLATION",
    "SUBSCRIPTION_PAUSED",
    "BILLING_ISSUE",
    "PRODUCT_CHANGE",
    "INVOICE_ISSUANCE",
    "TRANSFER",
    "TEMPORARY_ENTITLEMENT_GRANT",
    "VIRTUAL_CURRENCY_TRANSACTION",
    "EXPERIMENT_ENROLLMENT",
    "EXPERIMENT_EXPOSURE",
    "PURCHASE_REDEEMED",
    "SUBSCRIBER_ALIAS",
    "PRICE_INCREASE_CONSENT_REQUIRED",
    "PRICE_INCREASE_CONSENT_APPROVED",
    "SOMETHING_NEW",
  ])("%s changes nothing, even with a price", async (type) => {
    expect(await parse(type)).toEqual({ payments: [], ignored: expect.stringContaining(type) });
  });

  it("never counts family sharing, free grants or broken requests", async () => {
    for (const over of [{ is_family_share: true }, { store: "PROMOTIONAL" }, { period_type: "PROMOTIONAL" }, { transaction_id: null, id: null }]) expect(await parse("INITIAL_PURCHASE", over)).toMatchObject({ payments: [], ignored: expect.any(String) });
    for (const raw of ["", "null", "[]", "{}", '{"event":1}', '{"event":{}}']) expect(await revenuecat.parse(makeRequest(raw), {})).toMatchObject({ payments: [], ignored: expect.any(String) });
  });

  it("marks sandbox and Test Store purchases as tests", async () => {
    expect(await parse("INITIAL_PURCHASE", { environment: "SANDBOX" })).toMatchObject({ test: true, payments: [{ test: true }] });
    expect(await parse("INITIAL_PURCHASE", { store: "TEST_STORE" })).toMatchObject({ test: true });
    expect(await parse("INITIAL_PURCHASE", { environment: "SANDBOX", period_type: "TRIAL", ...unpaid })).toMatchObject({ test: true });
  });

  it("can leave out what another connection counts", async () => {
    for (const store of ["STRIPE", "PADDLE", "RC_BILLING"]) {
      expect((await parse("INITIAL_PURCHASE", { store })).payments).toHaveLength(1);
      expect(await parse("INITIAL_PURCHASE", { store }, { stores: "apps" })).toMatchObject({ payments: [], ignored: expect.stringContaining(store) });
    }
    for (const store of ["APP_STORE", "MAC_APP_STORE", "PLAY_STORE", "AMAZON", "ROKU"]) expect((await parse("INITIAL_PURCHASE", { store }, { stores: "apps" })).payments).toHaveLength(1);
  });

  it("tells Stripe payments apart by the event, because they can share a transaction id", async () => {
    const [change, renewal] = [await parse("RENEWAL", { store: "STRIPE", id: "evt-a" }), await parse("RENEWAL", { store: "STRIPE", id: "evt-b" })];
    expect([change, renewal].map((r) => [r.payments[0].transactionId, r.payments[0].ref])).toEqual([["evt-a", "1000"], ["evt-b", "1000"]]);
  });

  it("knows the customer by every id and attribute", async () => {
    const { payments } = await parse("INITIAL_PURCHASE", {
      app_user_id: "usr_1",
      aliases: [ANONYMOUS, "usr_1", "usr_old"],
      subscriber_attributes: { $email: { value: "jane@example.com" }, $displayName: { value: "Jane" }, openrev_visitor_id: { value: "no" }, broken: null },
    });
    expect(payments[0]).toMatchObject({ visitorId: null, customerId: ANONYMOUS, userIds: ["usr_1", "usr_old"], email: "jane@example.com", name: "Jane" });
  });
});

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

afterEach(() => void vi.useRealTimers());

describe.each(DATABASES)("RevenueCat through the app (%s)", (_name, makeDb) => {
  const setUp = async () => {
    const r = await replay("revenuecat", makeDb, { start: START - DAY });
    await r.visit(START - 3_600_000, VISITOR, "session-1", "newsletter");
    /** Sends an event when it was made, or at `at`. */
    const send = (e: ReturnType<typeof event>, at = e.event.event_timestamp_ms as number) => r.deliver(at, e);
    const goals = async () => (await r.rt.db.all<{ name: string }>("SELECT name FROM events WHERE site_id = ? AND type = 'goal' ORDER BY ts, name", [r.siteId])).map((g) => g.name);
    const list = async () => (await r.payments()).map((p) => [p.type, Number(p.amount), p.source]);
    return { ...r, send, goals, list };
  };
  const at = (day: number, transaction_id: string, over: Json = {}) => ({ purchased_at_ms: START + day * DAY, transaction_id, ...over });

  it.each([
    ["in order, some sent twice", ["trial", "first", "first", "second", "trial"]],
    ["the other way around", ["second", "first", "trial"]],
  ] as const)("credits a trial's first charge as a new sale, and renewals after it, %s", async (_order, order) => {
    const events = {
      trial: event("INITIAL_PURCHASE", { period_type: "TRIAL", expiration_at_ms: START + 7 * DAY, ...unpaid }),
      first: event("RENEWAL", at(7, "1001", { is_trial_conversion: true })),
      second: event("RENEWAL", at(37, "1002", { is_trial_conversion: false })),
    };
    const r = await setUp();
    for (const e of order) await r.send(events[e], START + 37 * DAY + 10_000);
    expect(await r.list()).toEqual([["new", 999, "newsletter"], ["renewal", 999, "newsletter"]]);
    expect(await r.goals()).toEqual(["trial_started"]);
    expect(await r.mrr(START + 38 * DAY)).toMatchObject({ mrr: 999, subscribers: 1 });
  });

  it("counts someone who pays long after the trial as a new customer", async () => {
    const r = await setUp();
    await r.send(event("INITIAL_PURCHASE", { period_type: "TRIAL", ...unpaid }));
    await r.send(event("RENEWAL", at(90, "1001", { is_trial_conversion: false })));
    expect(await r.list()).toEqual([["new", 999, "newsletter"]]);
  });

  it("takes a refund off, and back when it's reversed, in any order", async () => {
    const sale = event("INITIAL_PURCHASE");
    const refund = event("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99, event_timestamp_ms: START + DAY });
    const reversed = event("REFUND_REVERSED", { event_timestamp_ms: START + 2 * DAY });
    const r = await setUp();
    await r.send(sale);
    await r.send(refund);
    expect(await r.list()).toEqual([["new", 999, "newsletter"], ["refund", -999, "newsletter"]]);
    await r.send(reversed);
    await r.send(refund, START + 2 * DAY + 1000);
    expect((await r.payments()).reduce((n, p) => n + Number(p.revenue), 0)).toBe(999);

    const other = await setUp();
    for (const e of [sale, reversed, refund]) await other.send(e, START + 3 * DAY);
    expect((await other.payments()).reduce((n, p) => n + Number(p.revenue), 0)).toBe(999);
  });

  /** The store, the setting at the first event and at the second, and the amount that both then count. */
  const SHARES = ["APP_STORE", "STRIPE"].flatMap((store) => [[store, "proceeds", "gross", 629] as const, [store, "gross", "proceeds", 999] as const]);

  it.each(SHARES)("refunds the share that the sale was counted with, whatever the setting says by then (%s, first %s)", async (store, before, after, amount) => {
    const r = await setUp();
    await r.configure({ revenue: before });
    await r.send(event("INITIAL_PURCHASE", { store }));
    await r.configure({ revenue: after });
    // RevenueCat's estimate can change too.
    await r.send(event("CANCELLATION", { store, cancel_reason: "CUSTOMER_SUPPORT", commission_percentage: 0.12, price: -9.99, price_in_purchased_currency: -9.99, event_timestamp_ms: START + DAY }));
    expect((await r.payments()).map((p) => Number(p.amount))).toEqual([amount, -amount]);
    await r.send(event("RENEWAL", at(30, "1001", { store })));
    expect(Number((await r.payments()).at(-1)!.amount)).toBe(after === "gross" ? 999 : 629);
  });

  it.each(SHARES)("counts the same share of a sale that arrives after its refund (%s, first %s)", async (store, before, after, amount) => {
    const r = await setUp();
    const late = START + 40 * DAY;
    await r.configure({ revenue: before });
    await r.send(event("CANCELLATION", { store, cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99, event_timestamp_ms: START + DAY }), START + DAY);
    await r.configure({ revenue: after });
    await r.send(event("INITIAL_PURCHASE", { store }), late);
    // A later payment has nothing to do with that refund, also when Stripe's id is the same.
    await r.send(event("RENEWAL", { store, purchased_at_ms: START + 30 * DAY, ...(store === "STRIPE" ? {} : { transaction_id: "1001" }) }), late);
    expect((await r.payments()).map((p) => Number(p.amount))).toEqual([amount, -amount, after === "gross" ? 999 : 629]);
  });

  describe("refunds and reversals", () => {
    const refund = (hours: number) => event("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99, event_timestamp_ms: START + hours * 3_600_000 });
    const reversed = (hours: number) => event("REFUND_REVERSED", { event_timestamp_ms: START + hours * 3_600_000 });
    const late = START + 2 * DAY;

    it("keeps the latest, in any order", async () => {
      const again = await setUp();
      await again.send(event("INITIAL_PURCHASE"));
      for (const e of [refund(1), refund(3), reversed(2)]) await again.send(e, late);
      expect((await again.payments()).map((p) => Number(p.amount))).toEqual([999, -999]);
      // Only another amount has to be looked up at the provider again.
      const checked = async () => (await again.rt.db.first<{ checked_as: string }>("SELECT checked_as FROM payments WHERE site_id = ? AND type = 'refund'", [again.siteId]))?.checked_as;
      await again.rt.db.run("UPDATE payments SET checked_as = 'plain' WHERE site_id = ?", [again.siteId]);
      await again.send(refund(4), late);
      expect(await checked()).toBe("plain");
      await again.send(reversed(5), late);
      expect(await checked()).toBe("different");
    });

    it.each([
      ["the refund first", [refund(1), reversed(2)]],
      ["the reversal first", [reversed(2), refund(1)]],
    ])("keeps the latest of two at the same time, %s", async (_order, both) => {
      const r = await setUp();
      await r.send(event("INITIAL_PURCHASE"));
      // Both read before either is stored.
      const db = r.rt.db;
      const batch = db.batch.bind(db);
      const waiting: (() => void)[] = [];
      db.batch = async (statements) => {
        if (statements.some((s) => s.sql.startsWith("INSERT INTO payments ")) && waiting.length < 2) {
          await new Promise<void>((go) => {
            waiting.push(go);
            if (waiting.length === 2) waiting.forEach((g) => g());
          });
        }
        return batch(statements);
      };
      await Promise.all(both.map((e) => r.send(e, late)));
      expect(waiting).toHaveLength(2);
      expect((await r.payments()).map((p) => Number(p.amount)).sort()).toEqual([0, 999]);
    });
  });

  it("spreads yearly and weekly plans over months", async () => {
    const r = await setUp();
    await r.send(event("INITIAL_PURCHASE", { expiration_at_ms: START + 365 * DAY, price: 120, price_in_purchased_currency: 120 }));
    expect(await r.mrr(START + DAY)).toMatchObject({ mrr: 1000, subscribers: 1 });
    await r.send(event("INITIAL_PURCHASE", { transaction_id: "2000", original_transaction_id: "2000", expiration_at_ms: START + 7 * DAY, price: 2, price_in_purchased_currency: 2 }));
    const { mrr } = await r.mrr(START + DAY);
    expect(mrr).toBeGreaterThan(1860);
    expect(mrr).toBeLessThan(1875);
  });

  it("keeps an extended subscriber, and one whose period was free", async () => {
    const extended = await setUp();
    await extended.send(event("INITIAL_PURCHASE"));
    await extended.send(event("SUBSCRIPTION_EXTENDED", { ...unpaid, event_timestamp_ms: START + 29 * DAY, expiration_at_ms: START + 60 * DAY }));
    expect(await extended.mrr(START + 50 * DAY)).toMatchObject({ mrr: 999, churned_subscribers: 0 });
    await extended.send(event("RENEWAL", at(60, "1001")));
    expect(await extended.mrr(START + 61 * DAY)).toMatchObject({ mrr: 999, reactivation: 0, churned_subscribers: 0 });

    const free = await setUp();
    await free.send(event("INITIAL_PURCHASE"));
    await free.send(event("RENEWAL", at(30, "1001", unpaid)));
    expect(await free.mrr(START + 50 * DAY)).toMatchObject({ mrr: 999, churned_subscribers: 0 });
  });

  it("corrects MRR when a payment works again within the store's grace period", async () => {
    const r = await setUp();
    await r.send(event("INITIAL_PURCHASE"));
    await r.send(event("BILLING_ISSUE", { ...unpaid, event_timestamp_ms: START + 30 * DAY }));
    expect(await r.mrr(START + 36 * DAY)).toMatchObject({ mrr: 999 });
    // The App Store dates it to the start of the period that it's for.
    await r.send(event("RENEWAL", at(30, "1001", { event_timestamp_ms: START + 44 * DAY })));
    expect(await r.mrr(START + 45 * DAY)).toMatchObject({ mrr: 999, churned_subscribers: 0, reactivation: 0 });
  });

  it("moves MRR to a new plan", async () => {
    const r = await setUp();
    await r.send(event("INITIAL_PURCHASE"));
    await r.send(event("PRODUCT_CHANGE", { new_product_id: "max", event_timestamp_ms: START + 10 * DAY }));
    await r.send(event("RENEWAL", at(10, "1001", { product_id: "max", price: 19.99, price_in_purchased_currency: 19.99 })));
    expect(await r.mrr(START + 11 * DAY)).toMatchObject({ mrr: 1999, subscribers: 1 });
  });

  it("keeps a renewal with the first purchase when the app was installed again", async () => {
    const r = await setUp();
    await r.send(event("INITIAL_PURCHASE"));
    await r.visit(START + 20 * DAY, "visitor-reinstalled", "session-2", "google");
    const reinstalled = { subscriber_attributes: { openrev_visitor_id: { value: "visitor-reinstalled" } } };
    await r.send(event("RENEWAL", at(30, "1001", reinstalled)));
    expect(await r.list()).toEqual([["new", 999, "newsletter"], ["renewal", 999, "newsletter"]]);
  });

  it("moves a renewal and its refund to the first purchase when that arrives after them", async () => {
    const r = await setUp();
    await r.visit(START + 20 * DAY, "visitor-reinstalled", "session-2", "google");
    const reinstalled = { subscriber_attributes: { openrev_visitor_id: { value: "visitor-reinstalled" } } };
    const late = START + 40 * DAY;
    await r.send(event("RENEWAL", at(30, "1001", reinstalled)), late);
    await r.send(event("CANCELLATION", at(30, "1001", { ...reinstalled, cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99, event_timestamp_ms: START + 31 * DAY })), late);
    expect(await r.list()).toEqual([["renewal", 999, "google"], ["refund", -999, "google"]]);
    await r.send(event("INITIAL_PURCHASE"), late);
    expect(await r.list()).toEqual([["new", 999, "newsletter"], ["renewal", 999, "newsletter"], ["refund", -999, "newsletter"]]);

    // What the owner set by hand stays.
    const hand = await setUp();
    await hand.visit(START + 20 * DAY, "visitor-reinstalled", "session-2", "google");
    await hand.send(event("RENEWAL", at(30, "1001", reinstalled)), late);
    await hand.rt.db.run("UPDATE payments SET match_set_by = id WHERE site_id = ?", [hand.siteId]);
    await hand.send(event("INITIAL_PURCHASE"), late);
    expect(await hand.list()).toEqual([["new", 999, "newsletter"], ["renewal", 999, "google"]]);
  });

  it("finds someone by the user id of identify, if one visitor alone has it", async () => {
    const r = await setUp();
    await r.identify(VISITOR, "session-1", "usr_1");
    // The person was anonymous when they bought, and signed in later.
    const known = { subscriber_attributes: {}, app_user_id: "usr_1", aliases: [ANONYMOUS, "usr_1"] };
    await r.send(event("INITIAL_PURCHASE", known));
    expect((await r.payments())[0]).toMatchObject({ source: "newsletter", match_method: "user_id" });
    await r.send(event("EXPIRATION", { ...known, ...unpaid, event_timestamp_ms: START + 30 * DAY }));
    expect(await r.goals()).toEqual(["subscription_ended"]);

    const two = await setUp();
    await two.visit(START - 1000, "visitor-other", "session-2", "google");
    await two.identify(VISITOR, "session-1", "usr_1");
    await two.identify("visitor-other", "session-2", "usr_1");
    await two.send(event("INITIAL_PURCHASE", known));
    expect((await two.payments())[0]).toMatchObject({ source: null, match_reason: "no_visitor_id" });
  });

  describe("with Products to count", () => {
    const refund = { cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99 };
    const only = async (productIds: string) => {
      const r = await setUp();
      await r.configure({ productIds });
      return r;
    };

    it("counts the listed products only, and says what was left out", async () => {
      const r = await only("pro_monthly, premium:monthly");
      await r.send(event("INITIAL_PURCHASE"));
      await r.send(event("NON_RENEWING_PURCHASE", { transaction_id: "2000", product_id: "premium:monthly", store: "PLAY_STORE" }));
      expect((await r.settings()).left_out).toBeNull();
      for (const type of ["INITIAL_PURCHASE", "RENEWAL", "NON_RENEWING_PURCHASE"]) {
        const answer = await r.send(event(type, { transaction_id: `other-${type}`, original_transaction_id: "3000", product_id: "other_app" }));
        expect(answer.ignored).toBe("purchase for product other_app, which isn't in Products to count");
      }
      const other = { transaction_id: "4000", original_transaction_id: "4000", product_id: "other_app" };
      await r.send(event("INITIAL_PURCHASE", { ...other, period_type: "TRIAL", ...unpaid }));
      await r.send(event("CANCELLATION", { ...other, cancel_reason: "UNSUBSCRIBE" }));
      await r.send(event("EXPIRATION", { ...other, ...unpaid }));
      expect((await r.payments()).map((p) => p.transaction_id)).toEqual(["1000", "2000"]);
      expect(await r.goals()).toEqual([]);
      expect(await r.rt.db.all("SELECT 1 FROM payment_links WHERE site_id = ?", [r.siteId])).toEqual([]);
      expect((await r.settings()).left_out).toMatchObject({ products: [{ id: "other_app" }] });
    });

    it("lets a refund follow its sale, whatever the list says by then", async () => {
      const r = await only("pro_monthly");
      await r.send(event("INITIAL_PURCHASE"));
      await r.configure({ productIds: "something_else" });
      await r.send(event("CANCELLATION", { ...refund, event_timestamp_ms: START + DAY }));
      await r.send(event("CANCELLATION", { ...refund, transaction_id: "5000", event_timestamp_ms: START + DAY }));
      expect((await r.payments()).map((p) => Number(p.amount))).toEqual([999, -999]);
      await r.send(event("REFUND_REVERSED", { event_timestamp_ms: START + 2 * DAY }));
      expect((await r.payments()).map((p) => Number(p.amount)).sort()).toEqual([0, 999]);
    });

    it("ends a subscription that moves to another website's product, and not for an event that's ignored anyway", async () => {
      const r = await only("pro_monthly");
      await r.send(event("INITIAL_PURCHASE"));
      await r.send(event("RENEWAL", at(5, "1001", { product_id: "other_app", is_family_share: true })));
      expect(await r.mrr(START + 9 * DAY)).toMatchObject({ mrr: 999, subscribers: 1 });
      await r.send(event("RENEWAL", at(10, "1002", { product_id: "other_app" })));
      expect(await r.mrr(START + 11 * DAY)).toMatchObject({ mrr: 0, subscribers: 0 });
      expect(await r.list()).toEqual([["new", 999, "newsletter"]]);
    });
  });

  it("keeps sandbox purchases out of revenue", async () => {
    const r = await setUp();
    expect(await r.send(event("INITIAL_PURCHASE", { environment: "SANDBOX" }))).toMatchObject({ payments: 0, test_payments: 1 });
    await r.send(event("CANCELLATION", { environment: "SANDBOX", cancel_reason: "CUSTOMER_SUPPORT", price: -9.99, price_in_purchased_currency: -9.99 }));
    await r.send(event("EXPIRATION", { environment: "SANDBOX", ...unpaid }));
    expect(await r.payments()).toEqual([]);
    expect(await r.goals()).toEqual([]);
  });

  // Each try has its own time and signature, and the same event.
  it.each([
    ["80 minutes", 80 * 60_000],
    ["three days", 3 * DAY],
  ])("counts a sale whose first tries failed, once and on the day it was made, %s later", async (_later, late) => {
    const r = await setUp();
    const sale = event("INITIAL_PURCHASE");
    const raw = json(sale);
    const first = Math.floor(START / 1000);
    const old = { "x-revenuecat-webhook-signature": `t=${first},v1=${await signHex("SHA-256", "replay-signing-secret", `${first}.${raw}`)}` };
    // The first try's own signature is too old by then.
    await expect(r.raw(START + late, raw, old)).rejects.toThrow("401");
    expect(await r.payments()).toEqual([]);
    for (let i = 0; i < 2; i++) await r.send(sale, START + late + i * 60_000);
    const payments = await r.payments();
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].ts)).toBe(START);
  });

  it("stores nothing from a request that isn't signed right", async () => {
    const r = await setUp();
    const raw = json(event("INITIAL_PURCHASE"));
    for (const headers of [{}, { authorization: "Bearer replay-signing-secret" }, { "x-revenuecat-webhook-signature": `t=${Math.floor(START / 1000)},v1=${"0".repeat(64)}` }]) {
      await expect(r.raw(START, raw, headers as Record<string, string>)).rejects.toThrow("401");
    }
    expect(await r.payments()).toEqual([]);
  });
});
