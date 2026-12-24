import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database, Statement } from "../../src/server/db/types";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "../helpers";
import { pgliteDb } from "../pglite";
import { SESSION, VISITOR } from "./_helpers";
import { installReport } from "../../src/server/services/installs";
import { settleTrials } from "../../src/server/services/payments";
import { getSiteCached } from "../../src/server/services/sites";
import managed from "./fixtures/stripe-managed-payments.json";
import realEvents from "./fixtures/stripe-subscriptions.json";
import { replay } from "./replay";

// A Stripe subscription through the whole app: signed webhooks in, payments, channel and MRR out.
// These events are written by hand in the shape Stripe documents for API version 2025-03-31 and later.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

const DAY = 86_400;
const START = Date.UTC(2026, 8, 1, 12) / 1000;

const checkout = {
  id: "evt_checkout",
  type: "checkout.session.completed",
  created: START,
  data: {
    object: {
      id: "cs_test_1",
      mode: "subscription",
      status: "complete",
      payment_status: "paid",
      amount_total: 2000,
      currency: "usd",
      created: START,
      customer: "cus_1",
      invoice: "in_1",
      subscription: "sub_1",
      metadata: { openrev_visitor_id: VISITOR, openrev_session_id: SESSION },
    },
  },
};
const line = (amount: number, start: number, days: number, proration = false) => ({
  amount,
  period: { start, end: start + days * DAY },
  pricing: { price_details: { price: "price_1" } },
  parent: { type: "subscription_item_details", subscription_item_details: { proration } },
});
const invoice = (id: string, reason: string, at: number, lines = [line(2000, at, 30)]) => ({
  id: `evt_${id}`,
  type: "invoice.paid",
  created: at,
  data: {
    object: {
      id,
      customer: "cus_1",
      billing_reason: reason,
      amount_paid: lines.reduce((n, l) => n + l.amount, 0),
      currency: "usd",
      status_transitions: { paid_at: at },
      parent: { subscription_details: { subscription: "sub_1", metadata: {} } },
      lines: { data: lines },
    },
  },
});
const first = invoice("in_1", "subscription_create", START);
const renewal = invoice("in_2", "subscription_cycle", START + 30 * DAY);

describe.each(DATABASES)("Stripe subscription, webhooks to MRR (%s)", (_name, makeDb) => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["in order", [checkout, first, renewal]],
    ["invoice before checkout", [first, checkout, renewal]],
    ["each event twice", [checkout, first, checkout, first, renewal, renewal]],
    ["renewal first", [renewal, first, checkout]],
  ])("counts a first payment and a renewal once: %s", async (_label, events) => {
    const r = await replay("stripe", makeDb, { start: (START - 3600) * 1000 });
    await r.visit((START - 600) * 1000, VISITOR, SESSION, "producthunt");
    let now = START;
    for (const e of events) await r.deliver((now = Math.max(now + 1, e.created)) * 1000, e);

    const payments = (await r.payments()).map((p) => [p.transaction_id, p.type, Number(p.amount), p.visitor_id, p.source]);
    expect(payments).toEqual([
      ["in_1", "new", 2000, VISITOR, "producthunt"],
      ["in_2", "renewal", 2000, VISITOR, "producthunt"],
    ]);
    expect(await r.mrr((START + 20 * DAY) * 1000)).toMatchObject({ mrr: 2000, subscribers: 1, new_subscribers: 1, churned_subscribers: 0 });
    expect(await r.mrr((START + 40 * DAY) * 1000)).toMatchObject({ mrr: 2000, subscribers: 1, churned_subscribers: 0 });
    // No further payment: lost once the paid period and the 7 days' grace are over.
    expect(await r.mrr((START + 70 * DAY) * 1000)).toMatchObject({ mrr: 0, subscribers: 0, churned_subscribers: 1 });
  });

  /** A $20 monthly plan paid on day 0, then one more invoice; returns the MRR on a later day. */
  const change = async (day: number, reason: string, lines: ReturnType<typeof line>[], mrrDay: number) => {
    const r = await replay("stripe", makeDb, { start: (START - 3600) * 1000 });
    await r.deliver(START * 1000, first);
    await r.deliver((START + day * DAY) * 1000, invoice("in_2", reason, START + day * DAY, lines));
    return r.mrr((START + mrrDay * DAY) * 1000);
  };
  const mid = START + 15 * DAY;
  const next = START + 30 * DAY;

  it("counts an upgrade to $50 as monthly when its partial lines come with the next invoice", async () => {
    // $50 for the new month plus $15 for the rest of the old one: off by the $15 until the next renewal, as documented.
    expect(await change(30, "subscription_cycle", [line(-1000, mid, 15, true), line(2500, mid, 15, true), line(5000, next, 30)], 31)).toMatchObject({ mrr: 6500, subscribers: 1 });
  });

  it("counts a partial charge invoiced at once by the plan's interval", async () => {
    expect(await change(15, "subscription_update", [line(-1000, mid, 15, true), line(2500, mid, 15, true)], 29)).toMatchObject({ mrr: 1500, subscribers: 1 });
  });

  it("spreads a change from monthly to $240 a year over twelve months", async () => {
    // $240 less $10 for the unused half month.
    expect(await change(30, "subscription_cycle", [line(-1000, mid, 15, true), line(24_000, next, 365)], 90)).toMatchObject({ mrr: 1917, subscribers: 1 });
  });

  // Hand-written events, for what the recorded ones don't have: older API versions, tax, and unusual orders.
  const bill = (amount: number, from: number, days: number, proration = false, old?: string) => ({
    amount,
    period: { start: from, end: from + days * DAY },
    ...(old
      ? { type: "subscription", proration, price: { recurring: { interval: old, interval_count: 1 } } }
      : { parent: { type: "subscription_item_details", subscription_item_details: { proration } } }),
  });
  const paid = (id: string, billing_reason: string, at: number, lines: { amount: number; [k: string]: unknown }[], tax = 0) => {
    const total = lines.reduce((n, l) => n + l.amount, 0) + tax;
    const total_taxes = tax ? [{ amount: tax, tax_behavior: "exclusive" }] : [];
    const object = { id, customer: "cus_1", currency: "usd", billing_reason, amount_paid: total, total, total_taxes, status_transitions: { paid_at: at }, subscription: "sub_1", lines: { data: lines } };
    return { id: `evt_${id}`, type: "invoice.paid", created: at, data: { object } };
  };
  const updated = (at: number, latest_invoice: string, unit_amount: number, interval: string, previous: object = {}) => {
    const items = { data: [{ quantity: 1, price: { currency: "usd", unit_amount, recurring: { interval, interval_count: 1, usage_type: "licensed" } } }] };
    const object = { id: "sub_1", status: "active", currency: "usd", trial_end: at, latest_invoice, items };
    return { id: `evt_u_${latest_invoice}`, type: "customer.subscription.updated", created: at, data: { object, previous_attributes: { latest_invoice: "in_0", ...previous } } };
  };
  const run = async (events: { created: number }[]) => {
    const r = await replay("stripe", makeDb, { start: (START - 3600) * 1000 });
    let now = START;
    for (const e of events) await r.deliver((now = Math.max(now + 1, e.created)) * 1000, e);
    return { types: async () => Object.fromEntries((await r.payments()).map((p) => [p.transaction_id, p.type])), mrr: async (day: number) => (await r.mrr((START + day * DAY) * 1000)).mrr };
  };

  const END = START + 14 * DAY;
  const trialEnd = updated(END, "in_2", 2000, "month", { status: "trialing" });
  const charge = paid("in_2", "subscription_cycle", END + 3600, [bill(2000, END, 30)]);
  const fee = paid("in_1", "subscription_create", START, [bill(500, START, 14)]);
  it.each([
    ["a paid setup fee first", [fee, trialEnd, charge], { in_1: "new", in_2: "renewal" }],
    ["the setup fee's event last", [trialEnd, charge, fee], { in_1: "new", in_2: "renewal" }],
    ["a free first month", [trialEnd, paid("in_2", "subscription_cycle", END, [bill(0, END, 30)]), paid("in_3", "subscription_cycle", END + 30 * DAY, [bill(2000, END + 30 * DAY, 30)])], { in_3: "new" }],
    ["a trial that only moved the billing date", [paid("in_1", "subscription_cycle", START, [bill(2000, START, 30)]), trialEnd, charge], { in_1: "renewal", in_2: "renewal" }],
    ["the trial's end told last", [charge, trialEnd], { in_2: "new" }],
  ])("counts one new customer after a trial: %s", async (_label, events, types) => {
    expect(await (await run(events)).types()).toEqual(types);
  });

  const MID = START + 15 * DAY;
  const HALF = START + 182 * DAY;
  const LATE = START + 320 * DAY;
  const upgrade = (at: number, days: number, credit: number, price: number, tax = 0, old?: string) =>
    paid("in_2", "subscription_update", at, [bill(-credit, at, days, true, old), bill(price, at, days, true, old)], tax);
  it.each([
    ["older API, monthly", [paid("in_1", "subscription_create", START, [bill(2000, START, 30, false, "month")]), updated(MID, "in_2", 5000, "month"), upgrade(MID, 15, 1000, 2500, 0, "month")], { 14: 2000, 16: 5000 }],
    ["older API, yearly", [paid("in_1", "subscription_create", START, [bill(24000, START, 365, false, "year")]), updated(HALF, "in_2", 48000, "year"), upgrade(HALF, 183, 12000, 24000, 0, "year")], { 100: 2000, 190: 4000 }],
    ["older API, without the subscription's event", [upgrade(HALF, 183, 60000, 120000, 0, "year")], { 190: 5000 }],
    ["yearly, nothing seen before", [updated(HALF, "in_2", 240000, "year"), upgrade(HALF, 183, 60000, 120000)], { 183: 20000, 240: 20000 }],
    ["20% tax on top", [paid("in_1", "subscription_create", START, [bill(2000, START, 30)], 400), updated(MID, "in_2", 2200, "month"), upgrade(MID, 15, 1000, 1100, 20)], { 14: 2400, 16: 2640 }],
    ["with a one-off item", [paid("in_1", "subscription_create", START, [bill(2000, START, 30)]), updated(MID, "in_2", 5000, "month"), paid("in_2", "subscription_update", MID, [bill(-1000, MID, 15, true), bill(2500, MID, 15, true), { amount: 500, period: { start: MID, end: MID }, parent: { type: "invoice_item_details", invoice_item_details: { proration: false } } }])], { 14: 2000, 16: 5000 }],
    ["near the end of a year, not renewed", [paid("in_1", "subscription_create", START, [bill(24000, START, 365)]), updated(LATE, "in_2", 48000, "year"), upgrade(LATE, 45, 3000, 6000)], { 300: 2000, 330: 4000, 400: 0 }],
  ])("shows an upgrade invoiced at once in full: %s", async (_label, events, expected) => {
    const r = await run(events);
    for (const [day, mrr] of Object.entries(expected)) expect([day, await r.mrr(Number(day))]).toEqual([day, mrr]);
  });

  it("keeps a renewal whose first lines are all small changes", async () => {
    const cycle = START + 30 * DAY;
    const changes = Array.from({ length: 5 }, () => [bill(-1000, cycle - DAY, 1, true), bill(1100, cycle - DAY, 1, true)]).flat();
    const renewal = paid("in_2", "subscription_cycle", cycle, changes);
    Object.assign(renewal.data.object, { amount_paid: 4000, total: 4000, lines: { data: changes, has_more: true } });
    const r = await run([paid("in_1", "subscription_create", START, [bill(2000, START, 30)]), updated(cycle, "in_2", 4000, "month"), renewal]);
    expect([await r.mrr(31), await r.mrr(50)]).toEqual([4000, 4000]);
  });

  it("looks up a subscription's payments by its index", async () => {
    const r = await replay("stripe", makeDb, { start: START * 1000 });
    if (_name !== "sqlite") return;
    const sql: string[] = [];
    const spy = { ...r.rt.db, batch: async (all: Statement[]) => void sql.push(...all.map((s) => s.sql)) } as unknown as Database;
    await settleTrials(spy, r.siteId, "stripe", "sub_1");
    const plan = await r.rt.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql[0]}`, [r.siteId, "stripe", "sub_1"]);
    const onPayments = plan.map((p) => p.detail).filter((d) => /^(SEARCH|SCAN) (f|payments)\b/.test(d));
    expect(onPayments.length).toBeGreaterThan(1);
    for (const d of onPayments) expect(d).toContain("payments_subscription");
  });

  // A real sale through Managed Payments, where Stripe is the seller and adds the tax: $20 plus $2.60. Its next cycle was
  // brought forward with a trial, which must not make the renewal a second sale.
  it("counts a Managed Payments subscription, its renewal and a partial refund", async () => {
    const at = managed[0].created;
    const r = await replay("stripe", makeDb, { start: (at - 3600) * 1000 });
    await r.visit((at - 600) * 1000, "visitor-gus", "session-gus", "newsletter");
    let now = at;
    for (const e of managed) await r.deliver((now = Math.max(now + 1, e.created)) * 1000, { ...e, livemode: true });
    expect((await r.payments()).map((p) => [p.type, p.amount, p.currency, p.visitor_id, p.source])).toEqual([
      ["new", 2260, "USD", "visitor-gus", "newsletter"],
      ["renewal", 2260, "USD", "visitor-gus", "newsletter"],
      ["refund", -500, "USD", "visitor-gus", "newsletter"],
    ]);
    expect(await r.mrr((now + DAY) * 1000)).toMatchObject({ mrr: 2260, subscribers: 1, new_subscribers: 1 });
  });

  it.each([
    ["the visit of the sale, with invoice_payment.paid", managed, "newsletter"],
    ["the customer's latest visit, without it", managed.filter((e) => e.type !== "invoice_payment.paid"), "google"],
  ])("credits a subscription's refund to %s", async (_label, events, source) => {
    const at = managed[0].created;
    const r = await replay("stripe", makeDb, { start: (at - 3600) * 1000 });
    await r.visit((at - 600) * 1000, "visitor-gus", "session-gus", "newsletter");
    let now = at;
    for (const e of events) {
      if (e.type === "charge.refunded") await r.visit((now - 60) * 1000, "visitor-gus", "session-gus-2", "google");
      await r.deliver((now = Math.max(now + 1, e.created)) * 1000, { ...e, livemode: true });
    }
    const refunds = (await r.payments()).filter((p) => p.type === "refund");
    expect(refunds.map((p) => [p.amount, p.visitor_id, p.source])).toEqual([[-500, "visitor-gus", source]]);
  });

  const refund = managed.find((e) => e.type === "charge.refunded")!;
  const early = managed.flatMap((e) => (e === refund ? [] : e === managed.find((x) => x.type === "invoice_payment.paid") ? [refund, e] : [e]));
  it.each([
    ["is taken off an app install from before the sale", managed, -600, 2 * 2260 - 500],
    ["is taken off too when it comes before the id it names", early, -600, 2 * 2260 - 500],
    ["isn't taken off an install from after the sale", managed, 120, 2260],
  ])("a subscription's refund %s", async (_label, events, installed, revenue) => {
    const at = managed[0].created;
    const r = await replay("stripe", makeDb, { start: (at - 3600) * 1000 });
    await r.visit((at - 600) * 1000, "visitor-gus", "session-gus", "newsletter");
    const ts = (at + installed) * 1000;
    await r.rt.db.run("INSERT INTO installs (site_id, id, visitor_id, ts, app_id, kind, basis) VALUES (?, 'install-gus', 'visitor-gus', ?, 'com.example', 'install', 'none')", [r.siteId, ts]);
    let now = at;
    for (const e of events) await r.deliver((now = Math.max(now + 1, e.created)) * 1000, { ...e, livemode: true });
    const site = (await getSiteCached(r.rt.db, r.siteId))!;
    const range = { from: ts - 1, to: ts + 1 } as Parameters<typeof installReport>[1]["range"];
    expect(await installReport(r.rt.db, { site, range, filters: [], revenue: true }, "campaign")).toMatchObject({ installs: 1, revenue, customers: 1 });
  });

  // Events a Stripe test account really sent (API version 2026-12-16.endive), with ids and links replaced. The
  // renewals follow the first payments by minutes: those subscriptions were started a month back.
  it.each([
    ["in order", realEvents],
    ["the subscription's updates last", [...realEvents].sort((a, b) => Number(a.type === "customer.subscription.updated") - Number(b.type === "customer.subscription.updated"))],
    ["the subscription's updates first", [...realEvents].sort((a, b) => Number(b.type === "customer.subscription.updated") - Number(a.type === "customer.subscription.updated"))],
  ])("reads real invoices, a trial and an upgrade: %s", async (_label, events) => {
    const start = realEvents[0].created;
    const r = await replay("stripe", makeDb, { start: (start - 3600) * 1000 });
    const buyers = ["ann", "bob", "cat", "dan", "eve", "fay"];
    for (const b of buyers) await r.visit((start - 600) * 1000, `visitor-${b}`, `session-${b}`, `src-${b}`);
    let now = start;
    // Delivered as live events: this is about how real revenue is read.
    for (const e of events) await r.deliver((now = Math.max(now + 1, e.created)) * 1000, { ...e, livemode: true });

    const paid = (await r.payments()).filter((p) => p.type !== "refund");
    expect(paid.map((p) => [p.type, p.visitor_id, p.source, Number(p.amount), p.billing_interval, p.billing_interval_count])).toEqual([
      ["new", "visitor-ann", "src-ann", 2000, "month", 1],
      ["new", "visitor-cat", "src-cat", 2000, "month", 1],
      ["new", "visitor-dan", "src-dan", 3000, "month", 1],
      ["new", "visitor-eve", "src-eve", 2000, "month", 1],
      // An upgrade invoiced at once: only partial lines, so the interval and MRR ($50) are the plan's.
      ["renewal", "visitor-eve", "src-eve", 3000, null, null],
      ["renewal", "visitor-ann", "src-ann", 5000, "month", 1],
      ["new", "visitor-bob", "src-bob", 2000, "month", 1],
      ["renewal", "visitor-cat", "src-cat", 2000, "month", 1],
      ["renewal", "visitor-dan", "src-dan", 3000, "month", 1],
      ["new", "visitor-fay", "src-fay", 2000, "month", 1],
    ]);
    // dan pays in euros; the website reports in dollars.
    const euros = Number(paid.filter((p) => p.currency === "EUR")[1].revenue);
    expect(euros).toBeGreaterThan(0);
    expect(await r.mrr((start + 10 * DAY) * 1000)).toMatchObject({ mrr: 16_000 + euros, subscribers: 6, new_subscribers: 6, assumed_interval: 0 });
  });
});
