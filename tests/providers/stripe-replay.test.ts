import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/server/db/types";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "../helpers";
import { pgliteDb } from "../pglite";
import { SESSION, VISITOR } from "./_helpers";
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
    // A renewal delivered before anything names the visitor stays without one.
    const known = events[0] === renewal ? [null, null] : [VISITOR, "producthunt"];
    expect(payments).toEqual([
      ["in_1", "new", 2000, VISITOR, "producthunt"],
      ["in_2", "renewal", 2000, ...known],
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

  it("doesn't count a customer twice when a trial started with a paid setup fee", async () => {
    const r = await replay("stripe", makeDb, { start: (START - 3600) * 1000 });
    await r.deliver(START * 1000, first);
    const ended = {
      id: "evt_ended",
      type: "customer.subscription.updated",
      created: START + 14 * DAY,
      data: { object: { id: "sub_1", status: "active", latest_invoice: "in_2" }, previous_attributes: { status: "trialing", latest_invoice: "in_1" } },
    };
    await r.deliver((START + 14 * DAY) * 1000, ended);
    await r.deliver((START + 14 * DAY + 3600) * 1000, invoice("in_2", "subscription_cycle", START + 14 * DAY + 3600));
    expect((await r.payments()).map((p) => p.type)).toEqual(["new", "renewal"]);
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
