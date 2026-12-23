import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/server/db/types";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "../helpers";
import { pgliteDb } from "../pglite";
import { SESSION, VISITOR } from "./_helpers";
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
const invoice = (id: string, reason: string, at: number) => ({
  id: `evt_${id}`,
  type: "invoice.paid",
  created: at,
  data: {
    object: {
      id,
      customer: "cus_1",
      billing_reason: reason,
      amount_paid: 2000,
      currency: "usd",
      status_transitions: { paid_at: at },
      parent: { subscription_details: { subscription: "sub_1", metadata: {} } },
      lines: { data: [{ amount: 2000, period: { start: at, end: at + 30 * DAY }, pricing: { price_details: { price: "price_1" } } }] },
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
});
