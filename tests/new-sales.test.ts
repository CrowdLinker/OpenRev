import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/server/db/types";
import { withoutRevenue } from "../src/server/lib/revenue";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { breakdown, overview, timeseries, type StatsQuery } from "../src/server/services/stats";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "./helpers";
import { pgliteDb } from "./pglite";

// New sales next to all payments: on a website with subscriptions, renewals alone make `payments` look fine.

const DAY = 86_400_000;
const FROM = Date.UTC(2026, 9, 1);

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("new sales in the reports (%s)", (_name, makeDb) => {
  let db: Database;
  let site: Site;

  const query = (more: Partial<StatsQuery> = {}): StatsQuery => ({
    site,
    range: { period: "custom", from: FROM, to: FROM + 3 * DAY, interval: "day", previous: { from: FROM - 3 * DAY, to: FROM } } as unknown as StatsQuery["range"],
    filters: [],
    ...more,
  });
  const visit = async (who: string, channel: string, at: number) => {
    await db.run(
      "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, entry_page, exit_page, channel, country, is_new) VALUES (?, 'shop', ?, ?, ?, 1, '/pricing', '/pricing', ?, 'DE', 1)",
      [`s-${who}`, who, at, at, channel],
    );
    for (const [type, name] of [["pageview", null], ["goal", "signup"]]) {
      await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, 'shop', ?, ?, ?, ?, ?, '/pricing')", [`${type}-${who}`, `s-${who}`, who, at, type, name]);
    }
  };
  const pay = async (id: string, type: string, revenue: number, at: number, who: string | null) =>
    db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, customer_id, first_session_id, last_session_id, touch_session_id, created_at)
       VALUES (?, 'shop', 'api', ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?, ?, ?, ?, 0)`,
      [id, id, type, revenue, revenue, at, who, `c-${who ?? id}`, ...Array<string | null>(3).fill(who && `s-${who}`)],
    );

  beforeEach(async () => {
    await db?.close?.();
    db = await makeDb();
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('shop', 'shop.example', 'Shop', 'UTC', 'USD', '{}', 0)");
    invalidateSite("shop");
    site = (await getSite(db, "shop"))!;
    await visit("ann", "Direct", FROM + 1000);
    await visit("bob", "Referral", FROM + 1000);
    // Ann buys, gets a part back, and Bob's subscription renews. Someone buys whom nobody saw on the website.
    await pay("p1", "new", 5000, FROM + 2000, "ann");
    await pay("p2", "refund", -1000, FROM + DAY, "ann");
    await pay("p3", "renewal", 900, FROM + 3000, "bob");
    await pay("p4", "renewal", 900, FROM + DAY + 3000, "bob");
    await pay("p5", "new", 2000, FROM + DAY + 4000, null);
  });
  afterAll(async () => db?.close?.());

  it("are next to all payments in the overview, and nothing else changes", async () => {
    const { current, previous } = await overview(db, query());
    expect(current).toMatchObject({ revenue: 7800, refunds: 1000, new_revenue: 7000, renewal_revenue: 1800, payments: 4, new_payments: 2 });
    // Everyone who paid, but the conversion rate only counts Ann.
    expect(current).toMatchObject({ customers: 3, conversion_rate: 0.5 });
    expect(previous).toMatchObject({ payments: 0, new_payments: 0, new_revenue: 0 });
  });

  it("add up over time and by group", async () => {
    const days = await timeseries(db, query());
    expect(days.map((d) => [d.payments, d.new_payments, d.revenue, d.new_revenue, d.customers])).toEqual([[2, 1, 5900, 5000, 1], [2, 1, 1900, 2000, 0], [0, 0, 0, 0, 0]]);
    const rows = async (dim: Parameters<typeof breakdown>[2], more = {}) =>
      Object.fromEntries((await breakdown(db, query(more), dim)).map((r) => [r.value, [r.payments, r.new_payments, r.revenue, r.new_revenue, r.customers]]));
    expect(await rows("channel")).toEqual({ Direct: [1, 1, 4000, 5000, 1], Referral: [2, 0, 1800, 0, 0], __unattributed__: [1, 1, 2000, 2000, 0] });
    // A page and a goal have only the payments of visitors who were there.
    for (const [dim, name] of [["page", "/pricing"], ["goal", "signup"]] as const) expect(await rows(dim), dim).toEqual({ [name]: [3, 1, 5800, 5000, 1] });
    expect(await rows("channel", { filters: [{ dim: "channel", op: "is", values: ["Referral"] }] })).toEqual({ Referral: [2, 0, 1800, 0, 0] });
  });

  it("aren't shown to whoever can't see revenue", async () => {
    for (const report of [await overview(db, query()), await timeseries(db, query()), await breakdown(db, query(), "channel")]) {
      expect(JSON.stringify(report)).toContain("new_payments");
      expect(JSON.stringify(withoutRevenue(report))).not.toMatch(/new_payments|new_revenue/);
    }
  });
});
