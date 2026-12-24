import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/server/db/types";
import { paddle } from "../../src/server/providers/paddle";
import { buildSubscription } from "../../src/server/services/mrr";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "../helpers";
import { pgliteDb } from "../pglite";
import { json, makeRequest } from "./_helpers";
import realEvents from "./fixtures/paddle-subscriptions.json";
import { replay } from "./replay";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const DAY = 86_400_000;
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const at = (e: { occurred_at: string }) => Date.parse(e.occurred_at);
const isTrialStart = (e: Obj) => e.event_type === "transaction.completed" && e.data.details.totals.grand_total === "0";

/** Each buyer's payments: type, amount and billing interval. */
const EXPECTED = {
  ann: [["new", 2177, "month"], ["renewal", 2177, "month"]],
  // A free trial that ended by itself, and one that was ended by hand and later billed a one-time $30 as well.
  bob: [["new", 2177, "month"]],
  ivy: [["new", 2177, "month"], ["renewal", 3266, null]],
  // Tax is part of the price, and $5 was refunded. The subscription is set to end with its period.
  cat: [["new", 2000, "month"], ["refund", -500, null]],
  dan: [["new", 2000, "month"], ["renewal", 2000, "month"]],
  // $20 to $50 on the first day, then a second product for $20.
  eve: [["new", 2177, "month"], ["renewal", 3267, "month"], ["renewal", 2176, null]],
  // $20 a month to $240 a year.
  fay: [["new", 2177, "month"], ["renewal", 23953, "year"]],
  // Cancelled at once and refunded: a subscriber until the paid month is over.
  hal: [["new", 2177, "month"], ["refund", -2177, null]],
  // $20 to $50 with half a month left.
  jon: [["new", 2177, "month"], ["renewal", 2633, null]],
  // $20 to $50, prorated on the renewal.
  lee: [["new", 2177, "month"], ["renewal", 5447, "month"]],
  // $50 to $20, whose credit pays for a part of the renewal.
  mia: [["new", 5444, "month"], ["renewal", 2174, "month"]],
  // The renewal was declined, and paid hours later with another card.
  nia: [["new", 2177, "month"], ["renewal", 2177, "month"]],
  // $20 to $50, billed in full at once. Then the billing date was moved later, and earlier again for credit.
  kim: [["new", 2177, "month"], ["renewal", 5444, "month"], ["renewal", 2637, null]],
  // $20 to $50, billed in full on the renewal.
  leo: [["new", 2177, "month"], ["renewal", 5448, "month"]],
  // $50 to $20, back to $50 on the credit that left, and to $20 again: nothing to pay each time.
  // Then a second product for $50, which was removed a minute later.
  ron: [["new", 5444, "month"], ["renewal", 1051, null]],
  // The billing date moved by half a month, then $20 to $50.
  pam: [["new", 2177, "month"], ["renewal", 1054, null], ["renewal", 4847, null]],
  // The billing date moved by a whole month.
  sam: [["new", 2177, "month"], ["renewal", 2177, "month"]],
  // A $30 set-up fee with a free trial, which was ended by hand. The fee made the customer.
  zoe: [["new", 3266, null], ["renewal", 2177, "month"]],
};
/** ann, bob, ivy, hal, nia, mia, ron, zoe and sam at $20 plus tax, cat at $20, fay at a twelfth of $240, jon, lee, kim, leo and pam at $50, eve at $70. */
const MRR = 9 * 2177 + 2000 + 2178 + 5 * 5444 + 7621;

afterEach(() => void vi.useRealTimers());

// Events a Paddle sandbox account really sent for subscriptions bought through Paddle.js, with ids and links replaced.
// The renewals follow the first payments by minutes: their billing dates were brought forward.
describe.each(DATABASES)("Paddle subscriptions (%s)", (_name, makeDb) => {
  it.each([
    ["in order", realEvents as Obj[]],
    ["every event twice", (realEvents as Obj[]).flatMap((e) => [e, e])],
    ["the trials' starts last", [...(realEvents as Obj[])].sort((a, b) => Number(isTrialStart(a)) - Number(isTrialStart(b)))],
  ])("reads real transactions: %s", async (_label, events) => {
    const start = at(realEvents[0]);
    const r = await replay("paddle", makeDb, { start: start - DAY });
    const buyers = [...new Set((realEvents as Obj[]).map((e) => e.data.custom_data?.openrev_visitor_id?.slice(8)).filter(Boolean))] as string[];
    for (const b of buyers) await r.visit(start - 600_000, `visitor-${b}`, `session-${b}`, `src-${b}`);
    let now = start;
    for (const e of events) await r.deliver((now = Math.max(now, at(e as { occurred_at: string }))), e);

    const paid = await r.payments();
    const of = (b: string) => paid.filter((p) => p.visitor_id === `visitor-${b}`).map((p) => [p.type, Number(p.amount), p.billing_interval]);
    expect(Object.fromEntries(buyers.map((b) => [b, of(b)]))).toEqual(EXPECTED);
    expect(paid.every((p) => p.source === `src-${p.visitor_id?.slice(8)}`)).toBe(true);
    // dan pays in euros; the website reports in dollars.
    const euros = Number(paid.filter((p) => p.currency === "EUR").at(-1)!.revenue);
    expect(await r.mrr(now + DAY)).toMatchObject({ subscribers: 18, new_subscribers: 18, assumed_interval: 0 });
    // Prices are worked out from rounded parts of them.
    expect(Math.abs((await r.mrr(now + DAY)).mrr - MRR - euros)).toBeLessThanOrEqual(5);
    // Paid until a month later than usual, so still there when the others would have to renew.
    const sam = (await r.rt.db.first<{ until: number }>("SELECT MAX(paid_until) AS until FROM payment_links WHERE subscription_id = (SELECT subscription_id FROM payments WHERE visitor_id = 'visitor-sam' LIMIT 1)"))!;
    expect(new Date(Number(sam.until)).toISOString()).toMatch(/^2027-02-24/);
  });
});

describe("Paddle transactions that aren't just the plan's price", () => {
  const month = { interval: "month", frequency: 1 };
  const price = (id: string, amount: number, billing_cycle: object | null, extra: object = {}) => ({ id, billing_cycle, trial_period: null, unit_price: { amount: String(amount), currency_code: "USD" }, ...extra });
  /** `days`: the days in January that a prorated line is for. */
  type Item = [price: Obj, quantity: number, total: number, rate?: string, days?: [number, number]];
  const prorate = (rate?: string, days: [number, number] = [10, 25]) =>
    rate ? { rate, billing_period: { starts_at: `2026-01-${days[0]}T00:00:01Z`, ends_at: `2026-01-${days[1]}T00:00:00Z` } } : null;
  const read = async (origin: string, items: Item[], extra: Obj = {}) => {
    const total = items.reduce((n, i) => n + i[2], 0);
    const window = extra.window && { billing_period: { starts_at: extra.window[0], ends_at: extra.window[1] } };
    const data = {
      id: "txn_1", status: "completed", origin, subscription_id: "sub_1", currency_code: "USD", billed_at: extra.window?.[0] ?? "2026-01-10T00:00:00Z",
      billing_period: extra.billing_period ?? { starts_at: "2026-01-10T00:00:00Z", ends_at: "2026-02-10T00:00:00Z" },
      items: items.map(([p, quantity, , rate, days]) => ({ price: p, quantity, proration: prorate(rate, days) })),
      details: {
        totals: { total: String(total), grand_total: String(total), credit: "0", ...extra.totals },
        line_items: items.map(([p, quantity, t, rate, days]) => ({ price_id: p.id, quantity, totals: { total: String(t) }, proration: window ? { rate, ...window } : prorate(rate, days) })),
      },
    };
    return paddle.parse(makeRequest(json({ event_type: "transaction.completed", occurred_at: "2026-01-10T00:00:01Z", data }), {}), {});
  };
  const [p20, p50, fee] = [price("pri_20", 2000, month), price("pri_50", 5000, month), price("pri_fee", 9900, null)];

  it("needs no link for a normal payment", async () => {
    const r = await read("web", [[p20, 3, 6600]]);
    expect(r.payments[0]).toMatchObject({ type: "new", amount: 6600, subscriptionId: "sub_1", interval: { unit: "month", count: 1 } });
    expect(r.links).toEqual([]);
  });

  it("leaves a set-up fee out of the plan's price, in any order", async () => {
    for (const items of [[[fee, 1, 9900], [p20, 1, 2200]], [[p20, 1, 2200], [fee, 1, 9900]]] as Item[][]) {
      const r = await read("web", items);
      expect(r.payments[0]).toMatchObject({ amount: 12_100, interval: { unit: "month", count: 1 } });
      expect(r.links).toMatchObject([{ planAmount: 2200, partialTax: 1, planChange: null }]);
    }
  });

  it("tells by how much a change of seats moves the monthly price", async () => {
    const r = await read("subscription_update", [[p20, 5, 5500, "0.5"], [p20, -2, -2200, "0.5"]]);
    expect(r.payments[0].interval).toBeNull();
    expect(r.links).toMatchObject([{ planAmount: 11_000, planChange: 6600, planInterval: { unit: "month", count: 1 } }]);
  });

  it("uses what was billed when the price has another currency's amount for the buyer", async () => {
    // $50 is sold for 45 euros, half a month of it.
    const r = await read("subscription_update", [[p50, 1, 2250, "0.5"]]);
    expect(r.links![0].planAmount).toBe(4500);
  });

  it("reads each line's own tax and discount", async () => {
    // Half off the $50 product only, and three cents of credit.
    const bill = await read("subscription_recurring", [[p50, 1, 2500], [p20, 1, 2000]], { totals: { credit: "3", grand_total: "4497" } });
    expect(bill.links).toMatchObject([{ planAmount: 4500, planChange: null }]);
    // Sold for 19 before, and 25 now.
    const update = await read("subscription_update", [[p50, 1, 1250, "0.5"], [p20, -1, -950, "0.5"]]);
    expect(update.links).toMatchObject([{ planAmount: 2500, planChange: 600 }]);
  });

  it("follows a change that costs nothing", async () => {
    const r = await read("subscription_update", [[p20, 1, 1100, "0.5"], [p50, -1, -2750, "0.5"]], { totals: { grand_total: "0" } });
    expect(r.payments).toEqual([]);
    expect(r.links).toMatchObject([{ planAmount: 2200, planChange: -3300, billedAt: Date.parse("2026-01-10T00:00:00Z") }]);
  });

  it("sees a product that was removed", async () => {
    // Added in the middle of the period, so its rate counts from then.
    const r = await read("subscription_update", [[p50, -1, -2661, "0.99995"]], { totals: { grand_total: "0" } });
    expect(r.links).toMatchObject([{ planAmount: 0, planInterval: { unit: "month", count: 1 }, paidUntil: Date.parse("2026-02-10T00:00:00Z") }]);
    expect(r.links![0].planChange! / -5500).toBeCloseTo(1, 2);
  });

  it("knows how long the period was at the end of a month", async () => {
    // January 31 to February 28: half of it is left.
    const extra = { billing_period: { starts_at: "2026-01-31T00:00:00Z", ends_at: "2026-02-28T00:00:00Z" } };
    const line = [p50, -1, -2500, "0.99995"] as Item;
    const r = await read("subscription_update", [line], { totals: { grand_total: "0" }, ...extra, window: ["2026-02-14T00:00:00Z", "2026-02-28T00:00:00Z"] });
    expect(r.links![0].planChange).toBe(-5000);
  });

  it("takes the last day of a shorter month when a moved date hides how long the period was", async () => {
    // The bill's period is longer than a month, so the month before March 31 is counted back: from February 28, 31 days.
    const extra = { billing_period: { starts_at: "2026-02-10T00:00:00Z", ends_at: "2026-03-31T00:00:00Z" } };
    const line = [p50, -1, -Math.round((5000 * 15) / 31), "0.99995"] as Item;
    const r = await read("subscription_update", [line], { totals: { grand_total: "0" }, ...extra, window: ["2026-03-16T00:00:00Z", "2026-03-31T00:00:00Z"] });
    expect(r.links![0].planChange! / -5000).toBeCloseTo(1, 3);
  });

  it("keeps the subscriber when more is taken away than MRR knew of", () => {
    const month = { unit: "month", count: 1 } as const;
    const removed = { ts: 5 * DAY, revenue: 0, interval: null, partial: { plan: null, change: -5000, interval: month }, session: null };
    const s = buildSubscription("s", [{ ts: DAY, revenue: 2000, interval: month, session: null }, removed], 6 * DAY);
    expect(s.segments.map((x) => x.mrr)).toEqual([2000, 2000]);
  });

  it("keeps the price when the billing date moves", async () => {
    const later = await read("subscription_update", [[p50, 1, 2661, "0.48387", [15, 30]]]);
    const earlier = await read("subscription_update", [[p50, -1, -2661, "0.48387", [15, 30]], [p50, -1, -900]], { totals: { grand_total: "0" } });
    for (const r of [later, earlier]) expect(r.links).toMatchObject([{ planAmount: 5499, planChange: null, paidUntil: Date.parse("2026-02-10T00:00:00Z") }]);
  });

  it("isn't misled by the rounding of a few cents", async () => {
    const r = await read("subscription_update", [[p50, 1, 7, "0.00137"], [p20, -1, -3, "0.00137"]]);
    expect(Math.abs(r.links![0].planChange! - 3270)).toBeLessThan(250);
  });

  it("takes a new price in full for the plan when no old one is listed", async () => {
    const r = await read("subscription_update", [[p50, 1, 5500]]);
    expect(r.payments[0]).toMatchObject({ type: "renewal", amount: 5500, interval: { unit: "month", count: 1 } });
    expect(r.links).toEqual([]);
  });

  it("keeps a set-up fee out of MRR when the plan is still free", async () => {
    const r = await read("web", [[p20, 1, 0], [fee, 1, 9900]]);
    expect(r.payments[0]).toMatchObject({ type: "new", amount: 9900, subscriptionId: null, interval: null });
    expect(r.links).toEqual([]);
  });

  it("sees a trial only in a zero transaction with a trial price", async () => {
    const trial = price("pri_20", 2000, month, { trial_period: { interval: "day", frequency: 14 } });
    expect((await read("web", [[trial, 1, 0]])).links).toEqual([{ transactionId: "txn_1", subscriptionId: "sub_1", trialEndedAt: Date.parse("2026-01-10T00:00:00Z") }]);
    for (const [origin, p] of [["web", p20], ["subscription_payment_method_change", trial]] as [string, Obj][]) expect((await read(origin, [[p, 1, 0]])).links ?? []).toEqual([]);
  });
});
