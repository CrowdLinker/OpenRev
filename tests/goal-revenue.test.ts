import { describe, expect, it } from "vitest";
import type { Database } from "../src/server/db/types";
import { resolveRange } from "../src/server/lib/time";
import { ingestEvent, type RequestMeta } from "../src/server/services/ingest";
import { invalidateSite, type Site } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Revenue per goal: the payments in the range by visitors who completed the goal in the range, each payment counted
// once per goal however often the goal was completed. The query starts from payments (see stats.breakdown); these
// numbers were worked out by hand so a rewrite of it can't change what the report says.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

const meta = (country: string): RequestMeta => ({
  ip: "1.2.3.4",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  geo: { country, city: "", region: "" },
});

describe.each(DATABASES)("revenue per goal (%s)", (_name, makeDb) => {
  it("counts each payment once per goal, with refunds, renewals and filters", async () => {
    const rt = await testRuntime(await makeDb());
    const now = Date.now();
    const site: Site = {
      id: "site_goalrev", domain: "example.com", name: "Example", timezone: "UTC", currency: "USD",
      settings: {}, share_token: null, created_by: null, created_at: now,
    };
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [site.id, site.domain, site.name, site.timezone, site.currency, "{}", site.created_at]);
    invalidateSite(site.id);

    const goal = (visitor: string, name: string, country: string) =>
      ingestEvent(rt, { type: "goal", name, websiteId: site.id, href: "https://example.com/pricing", visitorId: `visitor-${visitor}-0000`, sessionId: `session-${visitor}-0000` }, meta(country));
    let n = 0;
    const pay = (visitor: string | null, type: "new" | "renewal" | "refund", revenue: number, ago = 60_000) =>
      rt.db.run(
        `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at)
         VALUES (?, ?, 'api', ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?)`,
        [`pay_${++n}`, site.id, `tx_${n}`, type, revenue, revenue, now - ago, visitor && `visitor-${visitor}-0000`, now],
      );

    // a (US): signup twice and trial; pays 100 new, 50 renewal, refunds 30.
    await goal("aaaa", "signup", "US");
    await goal("aaaa", "signup", "US");
    await goal("aaaa", "trial", "US");
    await pay("aaaa", "new", 100);
    await pay("aaaa", "renewal", 50);
    await pay("aaaa", "refund", -30);
    // b (GB): signup; pays 200 new, plus a payment from before the range that doesn't count.
    await goal("bbbb", "signup", "GB");
    await pay("bbbb", "new", 200);
    await pay("bbbb", "new", 999, 30 * 86_400_000);
    // c (US): trial only, never pays. d: pays without a goal. An unattributed payment.
    await goal("cccc", "trial", "US");
    await pay("dddd", "new", 400);
    await pay(null, "new", 800);

    const range = resolveRange(site.timezone, { period: "7d" });
    const byGoal = async (filters: stats.StatsQuery["filters"] = []) =>
      Object.fromEntries((await stats.breakdown(rt.db, { site, range, filters }, "goal")).map((r) => [r.value, r]));

    const all = await byGoal();
    expect(all.signup).toMatchObject({ visitors: 2, completions: 3, revenue: 320, payments: 3, customers: 2 });
    expect(all.trial).toMatchObject({ visitors: 2, completions: 2, revenue: 120, payments: 2, customers: 1 });

    const us = await byGoal([{ dim: "country", op: "is", values: ["US"] }]);
    expect(us.signup).toMatchObject({ visitors: 1, completions: 2, revenue: 120, payments: 2, customers: 1 });
    expect(us.trial).toMatchObject({ visitors: 2, revenue: 120, customers: 1 });
    const gb = await byGoal([{ dim: "country", op: "is", values: ["GB"] }]);
    expect(gb.signup).toMatchObject({ visitors: 1, revenue: 200, payments: 1, customers: 1 });
    expect(gb.trial).toBeUndefined();
  });
});
