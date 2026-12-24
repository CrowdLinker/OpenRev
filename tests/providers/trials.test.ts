import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/server/db/types";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "../helpers";
import { pgliteDb } from "../pglite";
import { replay } from "./replay";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const DAY = 86_400_000;
const START = Date.parse("2026-10-01T12:00:00Z");
const iso = (day: number) => new Date(START + day * DAY).toISOString();
const meta = { openrev_visitor_id: "visitor-1" };

/** A 14-day trial's start, its first charge and the next one, shaped like each provider's documentation. */
const invoice = (id: string, day: number) => ({
  meta: { event_name: "subscription_payment_success", custom_data: meta },
  data: { type: "subscription-invoices", id, attributes: { subscription_id: 9, customer_id: 7, billing_reason: "renewal", status: "paid", total: 2000, currency: "USD", created_at: iso(day) } },
});
const order = (id: string, day: number) => ({
  type: "order.paid",
  timestamp: iso(day),
  data: { id, created_at: iso(day), status: "paid", paid: true, total_amount: 2000, currency: "usd", billing_reason: "subscription_cycle", customer_id: "cus_1", subscription_id: "sub_1", metadata: meta, product: { recurring_interval: "month", recurring_interval_count: 1 } },
});
const paid = (id: string, day: number) => ({
  eventType: "subscription.paid",
  created_at: START + day * DAY,
  object: { id: "sub_1", created_at: iso(0), customer: { id: "cust_1" }, metadata: meta, product: { currency: "USD", price: 2000, billing_period: "every-month" }, last_transaction_id: id, last_transaction_date: iso(day) },
});
const EVENTS = {
  lemonsqueezy: [
    { meta: { event_name: "subscription_created", custom_data: meta }, data: { type: "subscriptions", id: "9", attributes: { order_id: 3, customer_id: 7, status: "on_trial", created_at: iso(0), trial_ends_at: iso(14), renews_at: iso(14) } } },
    invoice("1", 14),
    invoice("2", 44),
  ],
  polar: [
    { type: "subscription.created", timestamp: iso(0), data: { id: "sub_1", status: "trialing", created_at: iso(0), trial_start: iso(0), trial_end: iso(14), customer_id: "cus_1", metadata: meta } },
    order("ord_1", 14),
    order("ord_2", 44),
  ],
  creem: [
    { eventType: "subscription.trialing", created_at: START, object: { id: "sub_1", status: "trialing", created_at: iso(0), customer: { id: "cust_1" }, metadata: meta } },
    paid("tran_1", 14),
    paid("tran_2", 44),
  ],
};

afterEach(() => void vi.useRealTimers());

describe.each(DATABASES)("the first charge after a free trial (%s)", (_name, makeDb) => {
  const providers = Object.keys(EVENTS) as (keyof typeof EVENTS)[];

  it.each(providers.flatMap((p) => [[p, "in order"], [p, "in reverse"]] as const))("is a new customer's: %s, %s", async (provider, order) => {
    const [trial, first, second] = EVENTS[provider];
    const r = await replay(provider, makeDb, { start: START - DAY });
    for (const e of order === "in order" ? [trial, first, second, trial] : [second, first, trial]) await r.deliver(START + 45 * DAY, e);
    expect((await r.payments()).map((p) => [p.type, Number(p.amount)])).toEqual([["new", 2000], ["renewal", 2000]]);
  });

  it.each(providers)("stays a renewal when the trial wasn't seen: %s", async (provider) => {
    const r = await replay(provider, makeDb, { start: START - DAY });
    for (const e of EVENTS[provider].slice(1)) await r.deliver(START + 45 * DAY, e);
    expect((await r.payments()).map((p) => p.type)).toEqual(["renewal", "renewal"]);
  });
});
