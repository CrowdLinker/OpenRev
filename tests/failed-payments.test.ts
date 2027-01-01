import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { erasePerson } from "../src/server/services/erase";
import { failedAlertsWaiting } from "../src/server/services/failed-alerts";
import { ASKS_PER_RUN, failedDue, FIRST_PER_DAY, FORGET_MS, lookAtFailedPayments } from "../src/server/services/failed-payments";
import { recomputeRevenue } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { ALL, FakeStripe, signed } from "./providers/fake-stripe";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

const BASE = "https://stats.example.com";
const KEY = "rk_live_AbCdEfGh1234KeyEnd";
const ANNA = "3f1c2a9e-1b2c-4d5e-8f90-123456789abc";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const seconds = (ms: number) => Math.floor(ms / 1000);

/* eslint-disable @typescript-eslint/no-explicit-any */
describe.each(DATABASES)("failed payments with Stripe (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let owner = "";
  let siteId = "";
  let id = "";
  let secret = "";
  let stripe: FakeStripe;
  let n = 0;
  /** When the story begins: three hours ago, so that everything in it has happened. */
  let T = 0;

  const call = async (path: string, init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await app.request(BASE + path, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json", Cookie: owner, ...init.headers }, body });
    return { status: res.status, json: JSON.parse(await res.text()) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const connect = async (productIds = "") => {
    const r = await call(`/api/sites/${siteId}/integrations/one-key`, { body: { provider: "stripe", key: KEY, config: { productIds } } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    id = r.json.integration.id;
    secret = stripe.webhooks.find((w) => w.url.endsWith(id))!.secret;
    stripe.calls = [];
  };
  /** Connected by hand, without a key. */
  const byHand = async () => {
    secret = "whsec_hand";
    const r = await call(`/api/sites/${siteId}/integrations`, { body: { provider: "stripe", config: { webhookSecret: secret } } });
    expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
    id = r.json.integration.id;
  };
  const send = async (type: string, object: object, at: number, extra: object = {}) => {
    const { raw, headers } = await signed(secret, { id: `evt_${++n}`, type, created: seconds(at), livemode: true, data: { object }, ...extra });
    const r = await call(`/api/webhooks/${id}`, { raw, headers });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return r.json;
  };
  const bill = (name: string, extra: any = {}) => ({
    id: `in_${name}`, amount_due: 2900, amount_remaining: 2900, currency: "usd", customer: "cus_1", customer_email: "anna@example.com", billing_reason: "subscription_cycle", attempt_count: 1, next_payment_attempt: null,
    parent: { subscription_details: { subscription: "sub_1", metadata: {} } }, lines: { data: [{ amount: 2900, pricing: { price_details: { product: "prod_A" } } }], has_more: false }, ...extra,
  });
  const billFailed = (name: string, at: number, extra: object = {}) => send("invoice.payment_failed", bill(name, extra), at);
  const billPaid = (name: string, at: number, extra: object = {}) => send("invoice.paid", bill(name, { amount_paid: 2900, status_transitions: { paid_at: seconds(at) }, ...extra }), at);
  const intent = (name: string, code: string, extra: object = {}) => ({ id: `pi_${name}`, amount: 4900, currency: "usd", metadata: {}, last_payment_error: { code: "card_declined", decline_code: code }, ...extra });
  const checkout = (name: string, extra: object = {}) => ({ id: `cs_${name}`, mode: "payment", status: "complete", payment_status: "paid", amount_total: 4900, currency: "usd", payment_intent: `pi_${name}`, client_reference_id: ANNA, created: seconds(T), ...extra });
  const rows = () => rt.db.all<any>("SELECT * FROM failed_payments WHERE site_id = ? ORDER BY payment_id", [siteId]);
  const one = async () => {
    const all = await rows();
    expect(all).toHaveLength(1);
    return all[0];
  };
  const look = (at = Date.now()) => lookAtFailedPayments(rt, at);
  const visit = async (visitorId = ANNA, at = T - HOUR) => {
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen) VALUES (?, ?, ?, ?)", [siteId, visitorId, at, at]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, utm_campaign) VALUES (?, ?, ?, ?, ?, 'Paid search', 'google', 'spring')", [`s-${siteId}-${visitorId}`, siteId, visitorId, at, at]);
  };
  /** Runs `first`, and right before its statement that matches, all of `second`. */
  const meanwhile = async (statement: RegExp, second: () => Promise<unknown>, first: () => Promise<unknown>) => {
    const real = rt.db;
    let ran = false;
    const on = (call: (sql: string, params?: any) => Promise<any>) => async (sql: string, params?: any) => {
      if (!ran && statement.test(sql)) {
        ran = true;
        rt.db = real;
        await second();
      }
      return call.call(real, sql, params);
    };
    rt.db = Object.assign(Object.create(real), { run: on(real.run), first: on(real.first) }) as Database;
    try {
      await first();
    } finally {
      rt.db = real;
    }
    expect(ran).toBe(true);
  };
  /** Anna has paid before, a month ago. */
  const customer = async () => {
    await visit(ANNA, T - 31 * DAY);
    await billPaid("first", T - 30 * DAY, { billing_reason: "subscription_create", parent: { subscription_details: { subscription: "sub_1", metadata: { openrev_visitor_id: ANNA } } } });
  };
  const revenue = async () => Number((await rt.db.first<{ n: number }>("SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE site_id = ?", [siteId]))!.n);

  beforeAll(async () => {
    rt = { ...(await testRuntime(await makeDb())), waitUntil: (p) => void p.catch(() => {}) };
    app = createApp(() => rt);
    owner = (await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } })).cookie;
  }, 60_000);
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    T = Date.now() - 3 * HOUR;
    await rt.db.run("DELETE FROM failed_payments");
    siteId = (await call("/api/sites", { body: { domain: `shop${++n}.example.com`, timezone: "UTC", currency: "USD" } })).json.site.id;
    stripe = new FakeStripe();
    stripe.keys = { [KEY]: [...ALL, "product_read"] };
    stripe.products = [{ id: "prod_A", name: "App A" }, { id: "prod_B", name: "App B" }];
    vi.stubGlobal("fetch", stripe.fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps one row for a bill that fails again and again, then says it was paid later", async () => {
    await connect();
    await customer();
    const before = await revenue();
    const next = T + 2 * DAY;
    await billFailed("renewal", T, { next_payment_attempt: seconds(next) });
    expect(stripe.calls).toEqual([]);
    expect(await one()).toMatchObject({ kind: "renewal", status: "open", customer_id: "cus_1", subscription_id: "sub_1", visitor_id: ANNA, channel: "Paid search", source: "google", campaign: "spring", forget_at: null });
    const second = T + 90 * MINUTE;
    await billFailed("renewal", second, { attempt_count: 2 });
    // The first event again, late.
    await billFailed("renewal", T, { next_payment_attempt: seconds(next) });
    const row = await one();
    expect([row.attempts, row.next_try_at, row.first_failed_at, row.last_failed_at].map((x) => (x === null ? null : Number(x)))).toEqual([2, null, seconds(T) * 1000, seconds(second) * 1000]);
    expect(await revenue()).toBe(before);
    await billPaid("renewal", T + 2 * HOUR);
    expect(await one()).toMatchObject({ status: "paid", customer_id: "cus_1" });
    expect(await revenue()).toBe(before + 2900);
  });

  it("says a bill is paid when it was marked as paid by hand, and not because a newer bill was", async () => {
    await connect();
    await customer();
    await billFailed("may", T);
    await billPaid("june", T + 2 * HOUR);
    expect(await one()).toMatchObject({ payment_id: "in_may", status: "open" });
    await billPaid("may", T + 2 * HOUR, { amount_paid: 0 });
    expect((await one()).status).toBe("paid");
  });

  it("tells bills that were canceled from those that were given up, and a late payment still counts", async () => {
    await connect();
    await customer();
    for (const name of ["a", "b"]) await billFailed(name, T);
    await send("invoice.voided", bill("a"), T + 2 * HOUR);
    await send("invoice.marked_uncollectible", bill("b"), T + 2 * HOUR);
    expect((await rows()).map((r) => r.status)).toEqual(["voided", "given_up"]);
    await billPaid("b", Date.now());
    expect((await rows()).map((r) => r.status)).toEqual(["voided", "paid"]);
  });

  it("is no problem when it's paid within the hour, in whatever order the events come", async () => {
    await connect();
    await visit();
    await send("payment_intent.payment_failed", intent("quick", "insufficient_funds"), T);
    await send("checkout.session.completed", checkout("quick"), T + 2 * MINUTE);
    expect(await rows()).toEqual([]);
    await send("payment_intent.payment_failed", intent("quick", "insufficient_funds"), T);
    expect(await rows()).toEqual([]);
  });

  it("is no problem either when the buyer opens a new checkout", async () => {
    await connect();
    await visit();
    await send("payment_intent.payment_failed", intent("one", "incorrect_cvc", { metadata: { openrev_visitor_id: ANNA } }), T);
    expect(await rows()).toHaveLength(1);
    await send("checkout.session.completed", checkout("two", { created: seconds(T + 2 * MINUTE) }), T + 2 * MINUTE);
    expect(await rows()).toEqual([]);
  });

  it("asks an hour later who it was, and stores nothing that names someone who never paid", async () => {
    await connect();
    await visit();
    stripe.sessions.cs_x = { ...checkout("x", { payment_status: "unpaid", status: "open" }), lines: [{ product: "prod_A" }] };
    await send("payment_intent.payment_failed", intent("x", "expired_card", { customer: "cus_new", receipt_email: "ben@example.com" }), T);
    expect(stripe.calls).toEqual([]);
    expect(await one()).toMatchObject({ counts: 0, visitor_id: null });
    await look(T + 30 * MINUTE);
    expect(stripe.calls).toEqual([]);
    await look();
    const row = await one();
    expect(row).toMatchObject({ counts: 1, kind: "first", reason: "expired", visitor_id: ANNA, source: "google", look_at: null, customer_id: null, subscription_id: null });
    expect(JSON.stringify(row)).not.toMatch(/ben@|cus_new/);
    // And 30 days after the last try, not who it was either.
    await look(T + FORGET_MS + MINUTE);
    expect(await one()).toMatchObject({ payment_id: null, visitor_id: null, first_session_id: null, last_session_id: null, touch_session_id: null, forget_at: null, status: "given_up", source: "google", channel: "Paid search", campaign: "spring" });
  });

  it("leaves out payments that wouldn't be sales here", async () => {
    await connect();
    // A subscription's own, or one of another system in the same account.
    await send("payment_intent.payment_failed", intent("other", "do_not_honor"), T);
    await look();
    expect(await rows()).toEqual([]);
    await send("invoice.payment_failed", bill("oneoff", { parent: null }), T);
    await send("payment_intent.payment_failed", intent("old", "do_not_honor", { invoice: "in_1", metadata: { openrev_visitor_id: ANNA } }), T);
    expect(await rows()).toEqual([]);
  });

  it("keeps one from your own form that Stripe gives an unknown reason for", async () => {
    await connect();
    await visit();
    await send("payment_intent.payment_failed", intent("form", "something_new", { metadata: { openrev_visitor_id: ANNA }, last_payment_error: { code: "something_new" } }), T);
    await look();
    expect(await one()).toMatchObject({ counts: 1, reason: null, visitor_id: ANNA, look_at: null });
  });

  it("takes the visitor from whichever event of a bank debit has it", async () => {
    await connect();
    await visit();
    await send("payment_intent.payment_failed", intent("debit", "insufficient_funds"), T);
    await send("checkout.session.async_payment_failed", checkout("debit", { payment_status: "unpaid" }), T);
    expect(await one()).toMatchObject({ payment_id: "pi_debit", counts: 1, attempts: 1, reason: "insufficient_funds", visitor_id: ANNA });
  });

  it("asks for the reason of a bill, and for the checkout of a subscription's first one", async () => {
    await connect();
    await visit();
    stripe.invoices.in_start = { ...bill("start", { billing_reason: "subscription_create", status: "open", charge: "ch_1", subscription: "sub_new" }), lines: [{ product: "prod_A" }] };
    stripe.charges.ch_1 = { status: "failed", failure_code: "card_declined", outcome: { reason: "insufficient_funds" } };
    stripe.sessions.cs_start = { subscription: "sub_new", client_reference_id: ANNA, lines: [] };
    await billFailed("start", T, { billing_reason: "subscription_create" });
    await look();
    expect(await one()).toMatchObject({ kind: "first", reason: "insufficient_funds", visitor_id: ANNA, customer_id: null });
  });

  it("believes Stripe when the event of the payment never came", async () => {
    await connect();
    await customer();
    for (const [name, paid] of [["soon", T + MINUTE], ["late", T + 2 * HOUR]] as const) {
      stripe.invoices[`in_${name}`] = { ...bill(name, { status: "paid", status_transitions: { paid_at: seconds(paid) } }), lines: [] };
      await billFailed(name, T);
    }
    await look();
    expect(await one()).toMatchObject({ payment_id: "in_late", status: "paid" });
  });

  it("goes by when a checkout was paid, not by when that was found out", async () => {
    await connect();
    await visit();
    for (const [name, paid] of [["soon", T + 10 * MINUTE], ["later", T + 100 * MINUTE]] as const) {
      stripe.sessions[`cs_${name}`] = { ...checkout(name), lines: [] };
      stripe.charges[`ch_${name}`] = { payment_intent: `pi_${name}`, status: "succeeded", created: seconds(paid) };
      await send("payment_intent.payment_failed", intent(name, "do_not_honor"), T);
    }
    await look();
    const row = await one();
    expect([row.payment_id, row.status, Number(row.closed_at)]).toEqual(["pi_later", "paid", seconds(T + 100 * MINUTE) * 1000]);
  });

  it("keeps a bill as paid later when the event of the failed try comes last", async () => {
    await connect();
    await customer();
    await billPaid("soon", T + 10 * MINUTE);
    await billFailed("soon", T);
    await billPaid("later", T + 2 * HOUR);
    await billFailed("later", T);
    const row = await one();
    expect([row.payment_id, row.status, row.counts, Number(row.first_failed_at), Number(row.closed_at)]).toEqual(["in_later", "paid", 1, seconds(T) * 1000, seconds(T + 2 * HOUR) * 1000]);
    // The same for someone who has bought with another checkout.
    await send("checkout.session.completed", checkout("new"), T + 90 * MINUTE);
    await send("checkout.session.async_payment_failed", checkout("old", { payment_status: "unpaid" }), T);
    expect((await rows()).find((r) => r.payment_id === "pi_old")).toBeUndefined();
  });

  it("closes a failed first purchase when the event of the sale comes again after an error", async () => {
    await connect();
    await visit();
    await send("checkout.session.async_payment_failed", checkout("old", { payment_status: "unpaid" }), T);
    await send("checkout.session.completed", checkout("new", { created: seconds(T + 2 * HOUR) }), T + 2 * HOUR);
    await rt.db.run("UPDATE failed_payments SET status = 'open', closed_at = NULL");
    await send("checkout.session.completed", checkout("new", { created: seconds(T + 2 * HOUR) }), T + 2 * HOUR);
    expect(await one()).toMatchObject({ payment_id: "pi_old", status: "paid" });
  });

  it("keeps the later of two tries also when the other one took the last place of the day", async () => {
    await connect();
    await rt.db.run("INSERT INTO failed_payment_days (site_id, day, seen) VALUES (?, ?, 199)", [siteId, new Date(T).toISOString().slice(0, 10)]);
    const tried = (code: string, at: number) => send("payment_intent.payment_failed", intent("last", code), at);
    await meanwhile(/^INSERT INTO failed_payment_days/, () => tried("do_not_honor", T), () => tried("insufficient_funds", T + 1000));
    expect(await one()).toMatchObject({ reason: "insufficient_funds" });
    expect(Number((await one()).last_failed_at)).toBe(seconds(T + 1000) * 1000);
  });

  it("keeps the later of two tries that are stored at the same moment", async () => {
    await connect();
    await customer();
    // Before the first one's row is written, the other event comes in and is stored.
    await meanwhile(/^INSERT INTO failed_payments/, () => billFailed("renewal", T), () => billFailed("renewal", T + MINUTE, { attempt_count: 2, amount_due: 3900, amount_remaining: 3900 }));
    const row = await one();
    expect([row.attempts, row.amount, row.first_failed_at, row.last_failed_at].map(Number)).toEqual([2, 3900, seconds(T) * 1000, seconds(T + MINUTE) * 1000]);
  });

  it("drops a payment that no checkout made, also when its email is a visitor's", async () => {
    await connect();
    await visit();
    await rt.db.run("UPDATE visitors SET email = 'anna@example.com' WHERE site_id = ?", [siteId]);
    await send("payment_intent.payment_failed", intent("elsewhere", "do_not_honor", { receipt_email: "anna@example.com" }), T);
    await send("payment_intent.payment_failed", intent("checkout", "do_not_honor", { receipt_email: "anna@example.com" }), T);
    stripe.sessions.cs_checkout = { ...checkout("checkout", { payment_status: "unpaid", status: "open", client_reference_id: null, customer_details: { email: "anna@example.com" } }), lines: [] };
    await look();
    expect(await one()).toMatchObject({ payment_id: "pi_checkout", counts: 1, visitor_id: ANNA });
  });

  it("works without a key: bills are kept without a reason, and checkouts only with a visitor id", async () => {
    await byHand();
    await customer();
    await send("payment_intent.payment_failed", intent("nobody", "insufficient_funds"), T);
    await billFailed("renewal", T);
    await look();
    expect(await one()).toMatchObject({ payment_id: "in_renewal", counts: 1, reason: null, look_at: null });
    expect(stripe.calls).toEqual([]);
  });

  it("goes by Products to count, and never shows one before that's known", async () => {
    await connect("prod_A");
    await visit();
    const lines = (product: string) => ({ lines: { data: [{ amount: 2900, pricing: { price_details: { product } } }], has_more: false } });
    expect((await billFailed("b", T, lines("prod_B"))).ignored).toContain("prod_B");
    expect(await rows()).toEqual([]);
    await billFailed("a", T, lines("prod_A"));
    expect((await one()).counts).toBe(1);
    await rt.db.run("DELETE FROM failed_payments");
    for (const [name, product] of [["mine", "prod_A"], ["theirs", "prod_B"]]) {
      stripe.sessions[`cs_${name}`] = { ...checkout(name, { payment_status: "unpaid" }), lines: [{ product }] };
      await send("payment_intent.payment_failed", intent(name, "do_not_honor"), T);
    }
    expect((await rows()).map((r) => Number(r.counts))).toEqual([0, 0]);
    expect(stripe.calls).toEqual([]);
    await look();
    expect(await one()).toMatchObject({ payment_id: "pi_mine", counts: 1, reason: "declined" });
  });

  it("asks again when Stripe doesn't answer, and in the end keeps only what it knows is a sale", async () => {
    await connect();
    await customer();
    await billFailed("renewal", T);
    await send("payment_intent.payment_failed", intent("x", "do_not_honor"), T);
    stripe.before = () => new Response("{}", { status: 500 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await look();
    expect((await rows()).map((r) => [r.payment_id, r.looks, r.look_at !== null])).toEqual([["in_renewal", 1, true], ["pi_x", 1, true]]);
    for (let i = 2; i <= 5; i++) await look(Date.now() + i * HOUR);
    // The bill is asked about once a day from now on, as nobody knows whether that was the last try.
    const row = await one();
    expect(row).toMatchObject({ payment_id: "in_renewal", counts: 1, status: "open", alerted_at: null });
    expect(Number(row.look_at)).toBeGreaterThan(Date.now() + DAY);
    vi.restoreAllMocks();
  });

  it("stores a limited number of failed first purchases a day, and asks about a few at a time", async () => {
    await connect();
    await visit();
    const day = new Date(T).toISOString().slice(0, 10);
    await rt.db.run("INSERT INTO failed_payment_days (site_id, day, seen) VALUES (?, ?, ?)", [siteId, day, FIRST_PER_DAY - ASKS_PER_RUN - 5]);
    for (let i = 0; i < ASKS_PER_RUN + 8; i++) await send("payment_intent.payment_failed", intent(`card${i}`, "do_not_honor"), T);
    expect(await rows()).toHaveLength(ASKS_PER_RUN + 5);
    // Bills of customers have no limit.
    await billFailed("renewal", T + MINUTE);
    expect(await rows()).toHaveLength(ASKS_PER_RUN + 6);
    expect(Number((await rt.db.first<any>("SELECT seen FROM failed_payment_days WHERE site_id = ? AND day = ?", [siteId, day])).seen)).toBe(FIRST_PER_DAY + 3);
    await look();
    expect(stripe.calls.length).toBe(ASKS_PER_RUN);
  });

  it("leaves test payments out where sales do", async () => {
    await connect();
    await customer();
    await send("invoice.payment_failed", bill("test"), T, { livemode: false });
    expect(await rows()).toEqual([]);
    await call(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { countTestPayments: true } } });
    await send("invoice.payment_failed", bill("test"), T, { livemode: false });
    expect(await rows()).toHaveLength(1);
  });

  it("follows the website's currency, like sales", async () => {
    await connect();
    await customer();
    await billFailed("renewal", T, { currency: "eur" });
    const before = await one();
    expect(before).toMatchObject({ currency: "EUR", value_currency: "USD" });
    expect(Number(before.value)).not.toBe(2900);
    await call(`/api/sites/${siteId}`, { method: "PATCH", body: { currency: "EUR" } });
    await vi.waitFor(async () => expect(await one()).toMatchObject({ value_currency: "EUR" }));
    expect(Number((await one()).value)).toBe(2900);
  });

  it("converts the amount of a try that comes in while the currency changes", async () => {
    await connect();
    await customer();
    await billFailed("renewal", T, { currency: "eur" });
    const site = { ...(await getSite(rt.db, siteId))!, currency: "EUR" };
    let once = true;
    const batch: Database["batch"] = async (statements) => {
      if (once && /UPDATE failed_payments SET value/.test(statements[0]?.sql ?? "")) {
        once = false;
        await rt.db.run("UPDATE failed_payments SET amount = 5900, value = 6300 WHERE site_id = ?", [siteId]);
      }
      return rt.db.batch(statements);
    };
    await recomputeRevenue({ ...rt, db: Object.assign(Object.create(rt.db), { batch }) }, site);
    expect(once).toBe(false);
    const row = await one();
    expect([row.value_currency, Number(row.amount), Number(row.value)]).toEqual(["EUR", 5900, 5900]);
  });

  it("goes with an erased person, and doesn't come back", async () => {
    await connect();
    await visit();
    const fails = () => send("payment_intent.payment_failed", intent("form", "expired_card", { metadata: { openrev_visitor_id: ANNA } }), T);
    await fails();
    // Also when nothing else about them is left.
    for (const t of ["sessions", "visitors"]) await rt.db.run(`DELETE FROM ${t} WHERE site_id = ?`, [siteId]);
    expect(await erasePerson(rt, (await getSite(rt.db, siteId))!, { visitorId: ANNA })).not.toBeNull();
    expect(await rows()).toEqual([]);
    await fails();
    expect(await rows()).toEqual([]);
  });

  it("stays away after an erase, also when another event of it doesn't say whose it is", async () => {
    await connect();
    await visit();
    await send("payment_intent.payment_failed", intent("debit", "insufficient_funds"), T);
    await send("checkout.session.async_payment_failed", checkout("debit", { payment_status: "unpaid" }), T);
    expect(await one()).toMatchObject({ visitor_id: ANNA });
    await erasePerson(rt, (await getSite(rt.db, siteId))!, { visitorId: ANNA });
    await send("payment_intent.payment_failed", intent("debit", "insufficient_funds"), T);
    expect(await rows()).toEqual([]);
  });

  it("goes with an erased customer", async () => {
    await connect();
    await customer();
    await billFailed("renewal", T);
    await erasePerson(rt, (await getSite(rt.db, siteId))!, { email: "anna@example.com" });
    expect(await rows()).toEqual([]);
    await billFailed("renewal", T + MINUTE);
    expect(await rows()).toEqual([]);
  });

  it("goes with RETENTION_DAYS, a reset and the website", async () => {
    await connect();
    await customer();
    await billFailed("old", T);
    const old = { ...rt, config: { ...rt.config, retentionDays: 10 } };
    const due = async (r: Runtime, now: number) => { const q = failedDue(r, now); return !!(await rt.db.first(q.sql, q.params)); };
    await look();
    expect(await due(old, Date.now())).toBe(false);
    expect(await due(old, T + 11 * DAY)).toBe(true);
    await lookAtFailedPayments(old, T + 11 * DAY);
    expect(await rows()).toEqual([]);
    await billFailed("new", T);
    await rt.db.run("INSERT INTO failed_payment_days (site_id, day, seen) VALUES (?, '2026-01-01', 1)", [siteId]);
    expect((await call(`/api/sites/${siteId}/reset`, { method: "POST", body: {} })).status).toBe(200);
    expect(await rows()).toEqual([]);
    expect(await rt.db.first("SELECT 1 AS yes FROM failed_payment_days WHERE site_id = ?", [siteId])).toBeNull();
  });

  describe("the report", () => {
    const DAY_BACK = 20 * DAY;
    let k = 0;
    /** A failed payment as it's stored, 20 days ago unless said otherwise. */
    const failed = async (who: string | null, channel: string | null, o: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = {
        id: `f-${siteId}-${++k}`, site_id: siteId, integration_id: "i", provider: "stripe", payment_id: `in_${siteId}_${k}`, kind: "renewal", status: "open", counts: 1, amount: 2900, currency: "USD", value: 2900, value_currency: "USD",
        reason: "insufficient_funds", attempts: 1, first_failed_at: Date.now() - DAY_BACK, last_failed_at: Date.now() - DAY_BACK, visitor_id: who, channel, source: channel && "google", campaign: null, ...o,
      };
      await rt.db.run(`INSERT INTO failed_payments (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row) as never[]);
    };
    const sale = async (visitorId: string, amount: number, type = "new") => {
      k++;
      await rt.db.run(
        `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, touch_session_id, first_session_id, last_session_id, created_at)
         VALUES (?, ?, 'stripe', ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?, ?, ?, 0)`,
        [`p-${siteId}-${k}`, siteId, `t${k}`, type, amount, amount, Date.now() - DAY_BACK, visitorId, ...Array(3).fill(`s-${siteId}-${visitorId}`)],
      );
    };
    const report = async (query = "", period = "30d") => {
      const r = await call(`/api/sites/${siteId}/stats/failed-payments?period=${period}${query}`);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      return r.json;
    };

    it("counts people and not tries, and only bills as open", async () => {
      // Two open bills of one person, a paid one of another, and a first purchase that nobody finished.
      for (let i = 0; i < 2; i++) await failed("ann", "Paid Search");
      await failed("bob", "Paid Search", { status: "paid", reason: "expired" });
      await failed(null, "Email", { kind: "first", reason: null, amount: 9900, value: 9900 });
      await failed("eve", null, { status: "given_up" });
      // One paid and one open: not everything was paid.
      await failed("joe", "Email", { status: "paid" });
      await failed("joe", "Email");
      // Not known to be of this website, or failed just now.
      await failed("dan", "Email", { counts: 0 });
      await failed("fay", "Email", { first_failed_at: Date.now() - 10 * MINUTE });
      const r = await report();
      expect(r.total).toMatchObject({ bill_people: 4, bill_paid_later: 1, open_people: 2, open_amount: 8700, first_people: 1, first_paid_later: 0 });
      expect(r.rows.map((x: any) => [x.value, x.bill_people, x.bill_paid_later, x.open_people, x.open_amount, x.bill_reason, x.first_people, x.first_reason])).toEqual([
        ["Paid Search", 2, 1, 1, 5800, "expired", 0, null],
        ["Email", 1, 0, 1, 2900, "insufficient_funds", 1, null],
        ["__unattributed__", 1, 0, 0, 0, "insufficient_funds", 0, null],
      ]);
      expect(r.reasons).toEqual([
        { reason: "insufficient_funds", text: "Not enough money on the card or account", bill_people: 3, first_people: 0 },
        { reason: "expired", text: "The card has expired", bill_people: 1, first_people: 0 },
        { reason: null, text: "Not known", bill_people: 0, first_people: 1 },
      ]);
      expect((await call(`/api/sites/${siteId}/stats/overview?period=30d`)).json.current).toMatchObject({ revenue: 0, payments: 0, customers: 0 });
      expect((await report("", "7d")).rows).toEqual([]);
    });

    it("says who paid within 14 days, of those who have had that long", async () => {
      const ago = (days: number) => Date.now() - days * DAY;
      const bill = (who: string, channel: string, failedAt: number, paidAfter?: number) => failed(who, channel, { first_failed_at: failedAt, last_failed_at: failedAt, ...(paidAfter === undefined ? {} : { status: "paid", closed_at: failedAt + paidAfter }) });
      await bill("ann", "Email", ago(20), 3 * DAY);
      await bill("bob", "Email", ago(20), 14 * DAY);
      await bill("cid", "Email", ago(20), 14 * DAY + 1);
      await bill("dee", "Direct", ago(25));
      // Gave up or was canceled before: not paid either.
      await failed("eve", "Direct", { status: "voided", closed_at: ago(19) });
      // Just long enough ago, and not quite. Fay paid at once, but would have had less time than the others if she hadn't.
      await bill("gus", "Direct", ago(14) - MINUTE, 2 * HOUR);
      await bill("fay", "Direct", ago(14) + 10 * MINUTE, 2 * HOUR);
      // Of several bills, those that are old enough count, and all of them.
      await bill("hal", "Referral", ago(21), DAY);
      await bill("hal", "Referral", ago(2));
      await bill("ida", "Referral", ago(21), DAY);
      await bill("ida", "Referral", ago(16));
      // A first purchase isn't a bill.
      await failed("joe", "Referral", { kind: "first", status: "paid", closed_at: ago(19) });
      const r = await report();
      const of = (x: any) => [x.bill_people, x.bill_paid_later, x.bill_people_14d, x.bill_paid_14d];
      expect(Object.fromEntries(r.rows.map((x: any) => [x.value, of(x)]))).toEqual({ Email: [3, 3, 3, 2], Direct: [4, 2, 3, 1], Referral: [2, 0, 2, 1] });
      expect(of(r.total)).toEqual([9, 5, 8, 4]);
      // Nobody in the last week has had the time.
      expect(of((await report("", "7d")).total)).toEqual([1, 0, 0, 0]);
      // The API has the same.
      const { key } = (await call(`/api/sites/${siteId}/keys`, { body: { name: "app" } })).json;
      const v1 = await call("/api/v1/analytics/failed-payments?period=30d", { headers: { Authorization: `Bearer ${key}` } });
      expect(of(v1.json.total)).toEqual([9, 5, 8, 4]);
      const mcp = await call("/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_failed_payments", arguments: { period: "30d" } } }, headers: { Authorization: `Bearer ${key}` } });
      expect(of(JSON.parse(mcp.json.result.content[0].text).total)).toEqual([9, 5, 8, 4]);
    });

    it("goes by when the provider says a bill was paid", async () => {
      await connect();
      await customer();
      const at = Date.now() - 20 * DAY;
      await billFailed("renewal", at);
      await billPaid("renewal", at + 5 * DAY);
      expect((await report()).total).toMatchObject({ bill_people: 1, bill_people_14d: 1, bill_paid_14d: 1 });
    });

    it("never adds up bills and first purchases, also of one person", async () => {
      await failed("ann", "Email", { reason: "expired" });
      await failed("ann", "Email", { kind: "first", status: "paid", reason: "declined" });
      const r = await report();
      expect(r.rows).toMatchObject([{ bill_people: 1, bill_paid_later: 0, open_amount: 2900, first_people: 1, first_paid_later: 1, bill_reason: "expired", first_reason: "declined" }]);
    });

    it("has the share of refunds next to it, and leaves out sources without either", async () => {
      await visit(ANNA, Date.now() - 21 * DAY);
      await visit("visitor-email-1", Date.now() - 21 * DAY);
      await rt.db.run("UPDATE sessions SET channel = 'Email', source = 'news', utm_campaign = NULL WHERE id = ?", [`s-${siteId}-visitor-email-1`]);
      await sale(ANNA, 8000);
      await sale(ANNA, -2000, "refund");
      await sale("visitor-email-1", 2000);
      const r = await report();
      expect(r.rows.map((x: any) => [x.value, x.bill_people, x.sales, x.refunds, x.refunded_share])).toEqual([["Paid search", 0, 8000, 2000, 0.25]]);
      expect(r.total).toMatchObject({ sales: 10000, refunds: 2000, refunded_share: 0.2 });
      expect((await report("&group=utm_campaign")).rows[0].value).toBe("spring");
      // One large refund, or many: the amount alone doesn't say. One that was taken back is none.
      await sale(ANNA, -1000, "refund");
      await sale(ANNA, 0, "refund");
      await sale("visitor-email-1", -500, "refund");
      const more = await report();
      expect(more.rows.map((x: any) => [x.value, x.refunds, x.refund_count])).toEqual([["Paid search", 3000, 2], ["Email", 500, 1]]);
      expect(more.total).toMatchObject({ refunds: 3500, refund_count: 3 });
    });

    it("follows filters, and the visit's own source while the visit is there", async () => {
      await visit(ANNA, Date.now() - 21 * DAY);
      await failed(ANNA, "Direct", { touch_session_id: `s-${siteId}-${ANNA}` });
      // Their visits were deleted since. The rows still say where they came from.
      await failed("gone", "Email", { source: "newsletter" });
      await failed("lost", "Organic search", { campaign: "summer" });
      const by = async (...filters: object[]) => (await report(`&filters=${encodeURIComponent(JSON.stringify(filters))}`)).rows.map((x: any) => x.value).sort();
      expect(await by()).toEqual(["Email", "Organic search", "Paid search"]);
      expect(await by({ dim: "source", op: "is", value: "google" })).toEqual(["Organic search", "Paid search"]);
      expect(await by({ dim: "source", op: "is_not", value: "google" })).toEqual(["Email"]);
      expect(await by({ dim: "utm_campaign", op: "contains", value: "summ" })).toEqual(["Organic search"]);
      // By the visit where it's there: the row says "Direct".
      expect(await by({ dim: "channel", op: "is", value: "Direct" })).toEqual([]);
      // Only a visit knows the page.
      expect(await by({ dim: "source", op: "is", value: "google" }, { dim: "page", op: "is", value: "/pricing" })).toEqual([]);
    });

    it("counts someone once per reason for everyone, also when they came from two sources", async () => {
      await failed("ann", "Email");
      await failed("ann", "Direct");
      const r = await report();
      expect(r.total.bill_people).toBe(1);
      expect(r.reasons).toMatchObject([{ reason: "insufficient_funds", bill_people: 1 }]);
      expect(r.rows.map((x: any) => [x.value, x.bill_people, x.bill_reason])).toEqual([["Direct", 1, "insufficient_funds"], ["Email", 1, "insufficient_funds"]]);
    });

    it("says how many were only counted", async () => {
      const day = new Date(Date.now() - DAY_BACK).toISOString().slice(0, 10);
      await rt.db.run("INSERT INTO failed_payment_days (site_id, day, seen) VALUES (?, ?, ?)", [siteId, day, FIRST_PER_DAY + 340]);
      expect((await report()).above_limit).toBe(340);
      // Nobody knows where those came from, so filters don't hide them.
      expect((await report(`&filters=${encodeURIComponent(JSON.stringify([{ dim: "source", op: "is", value: "google" }]))}`)).above_limit).toBe(340);
    });

    it("asks for the events of a webhook made by hand until one has come, and never of its own", async () => {
      await byHand();
      const shown = async () => (await call(`/api/sites/${siteId}/integrations`)).json.integrations.find((i: any) => i.id === id).add_events;
      expect(await shown()).toBeNull();
      await customer();
      expect(await shown()).toContain("invoice.payment_failed");
      await billFailed("renewal", T);
      expect(await shown()).toBeNull();
      await call(`/api/sites/${siteId}/integrations/${id}`, { method: "DELETE" });
      expect(await rt.db.first("SELECT 1 AS yes FROM instance WHERE key = ?", [`failed-seen:${id}`])).toBeNull();
      await connect();
      await billPaid("other", T);
      expect(await shown()).toBeNull();
    });
  });

  describe("the alert", () => {
    const HOOK = "https://hooks.slack.com/services/T0/B0/xyz";
    let posts: { url: string; body: any }[];
    const alert = async (channel = "slack", config: object = { url: HOOK }) => {
      const r = await call(`/api/sites/${siteId}/alerts`, { body: { type: "failed_payment", channel, config } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      return r.json.alert.id as string;
    };
    /** What Stripe says about the bill when it's asked. */
    const inStripe = (name: string, extra: object = {}) =>
      (stripe.invoices[`in_${name}`] = { ...bill(name, { status: "open", charge: "ch_1", subscription: "sub_1", ...extra }), lines: [{ product: "prod_A" }] });
    beforeEach(() => {
      posts = [];
      stripe.charges.ch_1 = { status: "failed", failure_code: "card_declined", outcome: { reason: "insufficient_funds" } };
      vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
        if (String(input).startsWith("https://api.stripe.com/")) return stripe.fetch(input, init);
        posts.push({ url: String(input), body: JSON.parse(String(init.body)) });
        return new Response("ok");
      });
    });

    it("comes once, after the last try, and not while Stripe still tries", async () => {
      await connect();
      await customer();
      await alert();
      await alert("webhook", { url: "https://example.com/hook" });
      const next = Date.now() + 2 * DAY;
      // With automations, the event doesn't say that there's another try. Asked, Stripe does.
      await billFailed("renewal", T);
      inStripe("renewal", { next_payment_attempt: seconds(next) });
      await look();
      expect(posts).toEqual([]);
      expect(Number((await one()).look_at)).toBe(seconds(next) * 1000 + HOUR);
      await look(next);
      expect(posts).toEqual([]);

      // The second try was the last.
      inStripe("renewal");
      await billFailed("renewal", T + 90 * MINUTE, { attempt_count: 2 });
      await look();
      expect(posts.map((p) => p.url).sort()).toEqual(["https://example.com/hook", HOOK]);
      const slack = JSON.stringify(posts.find((p) => p.url === HOOK)!.body);
      for (const text of ["Bill still unpaid: $29.00", "Not enough money on the card or account", "Tried 2 times since", "google (Paid search)", "spring", "anna@example.com"]) expect(slack).toContain(text);
      expect(posts.find((p) => p.url !== HOOK)!.body).toMatchObject({ event: "payment.failed", data: { amount: 29, currency: "USD", reason: "insufficient_funds", attempts: 2, transaction_id: "in_renewal", visitor_id: ANNA } });

      // Tried by hand, it fails again: the same problem.
      await billFailed("renewal", T + 100 * MINUTE, { attempt_count: 3 });
      await look();
      await look();
      expect(posts).toHaveLength(2);
      expect(await rt.db.all("SELECT key FROM instance WHERE key LIKE 'failed-alert:%'")).toEqual([]);
    });

    it("isn't sent for a bill that was paid or voided meanwhile, a first purchase, or another website's", async () => {
      await connect("prod_A");
      await customer();
      await alert();
      await billFailed("paid", T);
      inStripe("paid", { status: "paid", status_transitions: { paid_at: seconds(T + 2 * HOUR) } });
      await billFailed("void", T);
      inStripe("void", { status: "void", status_transitions: { voided_at: seconds(T + 2 * HOUR) } });
      await billFailed("first2", T, { billing_reason: "subscription_create" });
      inStripe("first2", { billing_reason: "subscription_create" });
      await billFailed("other", T, { lines: { data: [], has_more: true } });
      stripe.invoices.in_other = { ...inStripe("other"), lines: [{ product: "prod_B" }] };
      await look();
      expect(posts).toEqual([]);
      expect((await rows()).map((r) => [r.payment_id, r.status])).toEqual([["in_first2", "open"], ["in_paid", "paid"], ["in_void", "voided"]]);
    });

    it("says nothing while Stripe doesn't answer, and asks once a day after the fifth time", async () => {
      await connect();
      await customer();
      await alert();
      await billFailed("renewal", T);
      // Stripe knows no such bill: an error every time.
      let now = Date.now();
      for (let i = 0; i < 6; i++) {
        await look(now);
        now = Number((await one()).look_at);
      }
      expect(posts).toEqual([]);
      const row = await one();
      expect(row).toMatchObject({ status: "open", counts: 1, alerted_at: null });
      expect(now - Date.now()).toBeGreaterThan(DAY + 4 * HOUR);
      inStripe("renewal");
      await look(now);
      expect(posts).toHaveLength(1);
    });

    it("withdraws one that waits when the bill failed once more, and sends it after the last try", async () => {
      await connect();
      await customer();
      const alertId = await alert();
      await billFailed("renewal", T);
      inStripe("renewal");
      // The run before had no time left to send it.
      const { id: bill } = await one();
      await rt.db.run("UPDATE failed_payments SET alerted_at = 1, look_at = NULL WHERE id = ?", [bill]);
      await rt.db.run("INSERT INTO instance (key, value) VALUES (?, ?)", [`failed-alert:${bill}`, JSON.stringify({ siteId, ids: [alertId], at: Date.now() })]);
      const waiting = () => rt.db.all("SELECT key FROM instance WHERE key LIKE 'failed-alert:%'");
      const next = Date.now() + 2 * DAY;
      await billFailed("renewal", Date.now(), { attempt_count: 2, next_payment_attempt: seconds(next) });
      inStripe("renewal", { next_payment_attempt: seconds(next) });
      await look();
      expect([posts, await waiting()]).toEqual([[], []]);
      expect(await one()).toMatchObject({ alerted_at: null });
      inStripe("renewal");
      await billFailed("renewal", next, { attempt_count: 3 });
      await look(next + 2 * HOUR);
      expect(posts).toHaveLength(1);
      expect(JSON.stringify(posts[0].body)).toContain("Tried 3 times");
    });

    it("goes by the event when there's no key to ask with", async () => {
      await byHand();
      await customer();
      await alert();
      await billFailed("tried", T, { next_payment_attempt: seconds(Date.now() + DAY) });
      await billFailed("over", T);
      await look();
      expect(posts).toHaveLength(1);
      expect(JSON.stringify(posts[0].body)).toContain("Why: Not known");
    });

    it("isn't sent late for what failed before there was an alert", async () => {
      await byHand();
      await customer();
      await billFailed("over", T);
      await look();
      await alert();
      await billFailed("over", T + 90 * MINUTE, { attempt_count: 2 });
      await look();
      expect(posts).toEqual([]);
    });

    it("sends 30 an hour, and the 30th says that no more come", async () => {
      await byHand();
      await customer();
      await alert();
      for (let i = 0; i < 33; i++) await billFailed(`b${i}`, T);
      await look();
      expect(posts).toHaveLength(30);
      expect(posts.filter((p) => JSON.stringify(p.body).includes("no more are sent"))).toEqual([posts[29]]);
      expect(await rt.db.all("SELECT key FROM instance WHERE key LIKE 'failed-alert:%'")).toEqual([]);
    });

    it("goes on in the next run when this one has no queries left, and nobody gets it twice", async () => {
      await byHand();
      await customer();
      await alert();
      await alert("discord", { url: "https://discord.com/api/webhooks/1/abc" });
      await billFailed("over", T);
      let left = 40;
      const db = new Proxy(rt.db, { get: (o, k) => { const v = (o as any)[k]; return typeof v === "function" ? (...a: unknown[]) => (left--, v.apply(o, a)) : v; } });
      const short = { ...rt, db, queriesLeft: () => left } as Runtime;
      left = 26;
      await lookAtFailedPayments(short, Date.now());
      expect(posts.length).toBeLessThan(2);
      const due = failedAlertsWaiting;
      expect(await rt.db.first(due.sql, due.params)).toBeTruthy();
      await look();
      await look();
      expect(posts.map((p) => new URL(p.url).host).sort()).toEqual(["discord.com", "hooks.slack.com"]);
      expect(await rt.db.first(due.sql, due.params)).toBeNull();
    });

    it("needs the right to see revenue, and its log is hidden without it", async () => {
      await byHand();
      await customer();
      const alertId = await alert();
      await billFailed("over", T);
      await look();
      expect((await call(`/api/sites/${siteId}/alerts`)).json.history[0].message).toContain("$29.00");
      await rt.db.run("UPDATE site_members SET role = 'admin', can_see_revenue = 0 WHERE site_id = ?", [siteId]);
      expect((await call(`/api/sites/${siteId}/alerts`, { body: { type: "failed_payment", channel: "slack", config: { url: HOOK } } })).status).toBe(403);
      expect((await call(`/api/sites/${siteId}/alerts/${alertId}/test`, { body: {} })).status).toBe(403);
      expect((await call(`/api/sites/${siteId}/alerts`)).json).toMatchObject({ alerts: [{ id: alertId }], history: [] });
    });
  });

  it("with Paddle: two tries are one problem, then paid later, and never an alert, as Paddle doesn't say when it stops", async () => {
    await call(`/api/sites/${siteId}/alerts`, { body: { type: "failed_payment", channel: "slack", config: { url: "https://hooks.slack.com/services/T0/B0/xyz" } } });
    const r = await call(`/api/sites/${siteId}/integrations`, { body: { provider: "paddle", config: { webhookSecret: "pdl_ntfset_x" } } });
    const hook = r.json.integration.id;
    const event = async (type: string, at: number, data: object) => {
      const raw = JSON.stringify({ event_id: `evt_${++n}`, event_type: type, occurred_at: new Date(at).toISOString(), data: { id: "txn_1", origin: "subscription_recurring", customer_id: "ctm_1", subscription_id: "sub_1", currency_code: "USD", items: [], details: { totals: { grand_total: "2900" } }, billed_at: new Date(at).toISOString(), ...data } });
      const ts = seconds(Date.now());
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("pdl_ntfset_x"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const h1 = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${raw}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
      expect((await call(`/api/webhooks/${hook}`, { raw, headers: { "Paddle-Signature": `ts=${ts};h1=${h1}` } })).status).toBe(200);
    };
    const tries = (k: number) => ({ status: "past_due", payments: Array.from({ length: k }, (_, i) => ({ status: "error", error_code: "not_enough_balance", created_at: new Date(T + i * MINUTE).toISOString() })) });
    // Canceled before the event of the failed try got here: nobody owes it, and it's in no report.
    await event("transaction.canceled", T + HOUR, { id: "txn_0", status: "canceled" });
    await event("transaction.payment_failed", T, { ...tries(1), id: "txn_0" });
    expect(await one()).toMatchObject({ payment_id: "txn_0", status: "voided", counts: 0, visitor_id: null, customer_id: null });
    await look(T + HOUR + FORGET_MS + MINUTE);
    expect(await rows()).toEqual([]);
    // Both at the same moment, whichever is stored first.
    const canceled = () => event("transaction.canceled", T + HOUR, { id: "txn_0", status: "canceled" });
    const failed = () => event("transaction.payment_failed", T, { ...tries(1), id: "txn_0" });
    for (const [first, second, counts] of [[canceled, failed, 1], [failed, canceled, 0]] as const) {
      await meanwhile(/^INSERT INTO failed_payments/, second, first);
      expect(await one()).toMatchObject({ status: "voided", counts });
      await rt.db.run("DELETE FROM failed_payments");
    }
    await event("transaction.payment_failed", T, tries(1));
    await event("transaction.payment_failed", T + 80 * MINUTE, tries(2));
    expect(await one()).toMatchObject({ provider: "paddle", status: "open", attempts: 2, reason: "insufficient_funds", counts: 1 });
    // A request to Slack would throw here, and be in the log.
    await look();
    expect(await one()).toMatchObject({ look_at: null, alerted_at: null });
    expect((await call(`/api/sites/${siteId}/alerts`)).json.history).toEqual([]);
    expect(await revenue()).toBe(0);
    await event("transaction.completed", T + 2 * HOUR, { status: "completed" });
    expect(await one()).toMatchObject({ status: "paid" });
    expect(await revenue()).toBe(2900);
  });
});
