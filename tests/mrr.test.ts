import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { intervalFromDays, intervalFromPeriod, monthlyFactor, parseInterval } from "../src/server/lib/billing";
import { buildSubscription, movements, mrrAt } from "../src/server/services/mrr";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const month = { unit: "month", count: 1 } as const;
const charge = (day: number, revenue: number, interval: { unit: "day" | "week" | "month" | "year"; count: number } | null = month) => ({
  ts: T0 + day * DAY,
  revenue,
  interval,
  session: null,
});

describe("billing intervals", () => {
  it("parses the words providers use", () => {
    expect(parseInterval("month")).toEqual({ unit: "month", count: 1 });
    expect(parseInterval("Monthly")).toEqual({ unit: "month", count: 1 });
    expect(parseInterval("every-month")).toEqual({ unit: "month", count: 1 });
    expect(parseInterval("every-three-months")).toEqual({ unit: "month", count: 3 });
    expect(parseInterval("quarterly")).toEqual({ unit: "month", count: 3 });
    expect(parseInterval("biannually")).toEqual({ unit: "month", count: 6 });
    expect(parseInterval("annually")).toEqual({ unit: "year", count: 1 });
    expect(parseInterval("every_two_years")).toEqual({ unit: "year", count: 2 });
    expect(parseInterval("year", 2)).toEqual({ unit: "year", count: 2 });
    expect(parseInterval("week", "0")).toEqual({ unit: "week", count: 1 });
    expect(parseInterval("month", 36)).toEqual({ unit: "month", count: 36 });
    expect(parseInterval("year", 50)).toBeNull();
    expect(parseInterval("year", 1001)).toBeNull();
    expect(parseInterval("day", 1099)).toBeNull();
    expect(parseInterval("day", 1095)).toEqual({ unit: "day", count: 1095 });
    expect(parseInterval("hourly")).toBeNull();
    expect(parseInterval(42)).toBeNull();
  });

  it("snaps period lengths to an interval", () => {
    expect(intervalFromDays(31)).toEqual({ unit: "month", count: 1 });
    expect(intervalFromDays(28)).toEqual({ unit: "month", count: 1 });
    expect(intervalFromDays(7)).toEqual({ unit: "week", count: 1 });
    expect(intervalFromDays(92)).toEqual({ unit: "month", count: 3 });
    expect(intervalFromDays(366)).toEqual({ unit: "year", count: 1 });
    expect(intervalFromDays(50)).toBeNull();
    expect(intervalFromPeriod(1735689600, 1738368000)).toEqual({ unit: "month", count: 1 });
    expect(intervalFromPeriod("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z")).toEqual({ unit: "year", count: 1 });
    expect(intervalFromPeriod(null, 5)).toBeNull();
  });

  it("spreads a charge over its interval", () => {
    expect(monthlyFactor({ unit: "year", count: 1 })).toBeCloseTo(1 / 12);
    expect(monthlyFactor({ unit: "month", count: 3 })).toBeCloseTo(1 / 3);
    expect(monthlyFactor({ unit: "week", count: 1 })).toBeCloseTo(4.348, 2);
  });
});

describe("a charge without an interval", () => {
  it("bills like the plan the subscription was on, not the one it started with", () => {
    // Monthly, then yearly from day 31, then a mid-year charge for an extra seat that doesn't say its interval.
    const s = buildSubscription("stripe:sub_1", [charge(0, 2000), charge(31, 24_000, { unit: "year", count: 1 }), charge(200, 6000, null)], T0 + 300 * DAY);
    expect(mrrAt(s, T0 + 100 * DAY)).toBe(2000);
    expect(mrrAt(s, T0 + 299 * DAY)).toBe(500);
    expect(s.assumedInterval).toBe(false);
  });

  it("doesn't extend the period that's already paid", () => {
    const yearly = buildSubscription("stripe:sub_1", [charge(0, 24_000, { unit: "year", count: 1 }), charge(200, 6000, null)], T0 + 600 * DAY);
    expect(mrrAt(yearly, T0 + 360 * DAY)).toBe(500);
    expect(mrrAt(yearly, T0 + 370 * DAY)).toBe(0);
    // A renewal that doesn't say its interval, on time or a little early, still pays for a whole period.
    const renewed = buildSubscription("stripe:sub_1", [charge(0, 2000), charge(28, 2000, null)], T0 + 100 * DAY);
    expect(mrrAt(renewed, T0 + 57 * DAY)).toBe(2000);
    expect(mrrAt(renewed, T0 + 60 * DAY)).toBe(0);
  });
});

describe("subscription coverage", () => {
  const now = T0 + 400 * DAY;

  it("keeps a subscription active while renewals keep coming, late ones included", () => {
    const sub = buildSubscription("s", [charge(0, 1000), charge(31, 1000), charge(65, 1000)], T0 + 70 * DAY);
    expect(mrrAt(sub, T0 + 10 * DAY)).toBe(1000);
    expect(mrrAt(sub, T0 + 63 * DAY)).toBe(1000); // renewal 3 days late: still active
    expect(mrrAt(sub, T0 + 69 * DAY)).toBe(1000); // current period, open
    expect(mrrAt(sub, T0 - 1)).toBe(0);
  });

  it("churns at the end of the paid period when no renewal comes, and reactivates later", () => {
    const sub = buildSubscription("s", [charge(0, 1000), charge(120, 1500)], now);
    expect(mrrAt(sub, T0 + 29 * DAY)).toBe(1000);
    expect(mrrAt(sub, T0 + 40 * DAY)).toBe(0); // lapsed after ~30 days
    expect(mrrAt(sub, T0 + 121 * DAY)).toBe(1500);
    expect(mrrAt(sub, T0 + 200 * DAY)).toBe(0); // last period over, grace passed
  });

  it("spreads yearly charges and infers the interval from renewals when none is reported", () => {
    expect(mrrAt(buildSubscription("y", [charge(0, 12000, { unit: "year", count: 1 })], T0 + 100 * DAY), T0 + 100 * DAY)).toBe(1000);
    const inferred = buildSubscription("i", [charge(0, 12000, null), charge(365, 12000, null)], T0 + 400 * DAY);
    expect(inferred.assumedInterval).toBe(false);
    expect(mrrAt(inferred, T0 + 380 * DAY)).toBe(1000);
    const single = buildSubscription("one", [charge(0, 900, null)], T0 + 5 * DAY);
    expect(single.assumedInterval).toBe(true);
    expect(mrrAt(single, T0 + 5 * DAY)).toBe(900);
  });

  it("classifies movements between two instants", () => {
    const a = T0 + 45 * DAY;
    const b = T0 + 75 * DAY;
    const subs = [
      buildSubscription("new", [charge(50, 1000), charge(80, 1000)], now),
      buildSubscription("up", [charge(0, 1000), charge(30, 1000), charge(60, 3000), charge(90, 3000)], now),
      buildSubscription("down", [charge(0, 2000), charge(30, 2000), charge(60, 500), charge(90, 500)], now),
      buildSubscription("gone", [charge(0, 700), charge(30, 700)], now),
      buildSubscription("back", [charge(0, 400), charge(70, 400), charge(100, 400)], now),
      buildSubscription("same", [charge(0, 100), charge(30, 100), charge(60, 100), charge(90, 100)], now),
    ];
    expect(movements(subs, a, b)).toEqual({
      new: 1000,
      expansion: 2000,
      reactivation: 400,
      contraction: -1500,
      churn: -700,
      new_subscribers: 1,
      churned_subscribers: 1,
    });
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("MRR report (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";
  let apiKey = "";
  const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

  const call = async (path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "User-Agent": UA, ...(init.headers ?? {}) };
    if (cookie) headers.Cookie = cookie;
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    if (body) headers["Content-Type"] = "application/json";
    const res = await app.request("http://openrev.test" + path, { method: body ? "POST" : "GET", headers, body });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    return { status: res.status, json: await res.json() };
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    siteId = (await call("/api/sites", { body: { domain: "example.com", timezone: "UTC", currency: "USD" } })).json.site.id;
    apiKey = (await call(`/api/sites/${siteId}/keys`, { body: { name: "test" } })).json.key;
    const now = Date.now();
    const pay = (transaction_id: string, subscription_id: string, amount: number, daysAgo: number, extra: Record<string, unknown> = {}) =>
      call("/api/v1/payments", {
        body: { transaction_id, subscription_id, amount, currency: "USD", timestamp: now - daysAgo * DAY, ...extra },
        headers: { Authorization: `Bearer ${apiKey}` },
      });
    // A: monthly $30, active throughout. B: yearly $240 ($20 MRR), active. C: monthly $10, churned ~45 days ago.
    for (const d of [70, 40, 10]) await pay(`a${d}`, "sub_a", 30, d, { interval: "month" });
    await pay("b1", "sub_b", 240, 100, { interval: "year" });
    await pay("c1", "sub_c", 10, 80, { interval: "month" });
    // A one-off sale doesn't count.
    await pay("x1", "", 99, 5);
  });

  it("reports MRR, ARR, subscribers and churn for the period", async () => {
    const r = await call(`/api/sites/${siteId}/stats/mrr?period=90d`);
    expect(r.status).toBe(200);
    const s = r.json.summary;
    expect(s.mrr).toBe(5000); // $30 + $20, in cents
    expect(s.arr).toBe(60000);
    expect(s.subscribers).toBe(2);
    expect(s.arpu).toBe(2500);
    expect(s.churned_subscribers).toBe(1);
    expect(s.churn).toBe(-1000);
    expect(s.assumed_interval).toBe(0);
    expect(r.json.timeseries.length).toBeGreaterThan(10);
    expect(r.json.timeseries.at(-1).mrr).toBe(5000);
  });

  it("serves the same report through the REST API and breaks MRR down", async () => {
    const v1 = await call("/api/v1/analytics/mrr?period=30d", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(v1.status).toBe(200);
    expect(v1.json.data.summary).toMatchObject({ mrr: 5000, subscribers: 2, mrr_start: 5000, churn_rate: 0, net_revenue_retention: 1 });
    const breakdown = await call(`/api/sites/${siteId}/stats/mrr/breakdown?period=30d&group=channel`);
    expect(breakdown.json.group).toBe("channel");
    expect(breakdown.json.rows).toEqual([expect.objectContaining({ value: "__unattributed__", mrr: 5000, subscribers: 2 })]);
  });

  it("breaks MRR down by many subscribers' visits in one query that looks each visit up", async () => {
    const site = (await call("/api/sites", { body: { domain: "many.example", timezone: "UTC", currency: "USD" } })).json.site.id;
    const now = Date.now();
    const visit = (id: string, source: string, siteOf = site) =>
      rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
        id, siteOf, `v-${id}`, now - 5 * DAY, now - 5 * DAY, source, "Referral", source === "X" ? "CA" : "US",
      ]);
    const pay = (id: string, session: string | null) =>
      rt.db.run(
        `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, touch_session_id, subscription_id,
           billing_interval, billing_interval_count, created_at) VALUES (?, ?, 'stripe', ?, 'new', 1000, 'USD', 1000, 'USD', ?, ?, ?, 'month', 1, ?)`,
        [`p-${id}`, site, `t-${id}`, now - 5 * DAY, session, `sub-${id}`, now],
      );
    for (let i = 0; i < 100; i++) {
      await visit(`m${i}`, i % 4 ? "Google" : "X");
      await pay(`m${i}`, `m${i}`);
    }
    // A source set by hand, a visit that's gone, and one of another website.
    await visit("by-hand:p-hand", "My podcast", `by-hand:${site}`);
    await pay("hand", "by-hand:p-hand");
    await pay("gone", "nowhere");
    await visit("foreign", "Secret", siteId);
    await pay("foreign", "foreign");

    const seen: { sql: string; params: unknown[] }[] = [];
    const all = rt.db.all;
    rt.db.all = (async (sql: string, params: unknown[] = []) => {
      if (/FROM sessions/.test(sql)) seen.push({ sql, params });
      return all.call(rt.db, sql, params as never);
    }) as typeof rt.db.all;
    const rows = async (query: string) =>
      (await call(`/api/sites/${site}/stats/mrr/breakdown?period=30d&${query}`)).json.rows.map((r: { value: string; mrr: number; subscribers: number }) => [r.value, r.mrr, r.subscribers]);
    try {
      expect(await rows("group=source")).toEqual([["Google", 75000, 75], ["X", 25000, 25], ["__unattributed__", 2000, 2], ["My podcast", 1000, 1]]);
      expect(seen).toHaveLength(1);
      expect(await rows(`group=source&filters=${encodeURIComponent(JSON.stringify([{ dim: "country", op: "is", values: ["CA"] }]))}`)).toEqual([["X", 25000, 25]]);
      expect(seen).toHaveLength(3);
    } finally {
      rt.db.all = all;
    }
    if (_name === "sqlite") {
      for (const { sql, params } of seen) {
        const plan = (await rt.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, params as never)).map((r) => r.detail).join("\n");
        expect(plan).toContain("SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)");
        expect(plan).toMatch(/SEARCH payments USING INDEX payments_\w+ \(site_id=\?/);
      }
    }
  });

  it("counts a renewal up to 7 days after a past range's end as continuing, not churn", async () => {
    const other = (await call("/api/sites", { body: { domain: "late.example", timezone: "UTC", currency: "USD" } })).json.site.id;
    const key = (await call(`/api/sites/${other}/keys`, { body: { name: "test" } })).json.key;
    const at = (transaction_id: string, timestamp: number) =>
      call("/api/v1/payments", {
        body: { transaction_id, subscription_id: "sub_late", amount: 50, currency: "USD", timestamp, interval: "month" },
        headers: { Authorization: `Bearer ${key}` },
      });
    await at("l1", Date.UTC(2026, 2, 1, 12));
    await at("l2", Date.UTC(2026, 3, 4, 12)); // the March period ends around Mar 31; this renewal is ~3.5 days late
    const r = await call(`/api/sites/${other}/stats/mrr?from=2026-03-01&to=2026-03-31`);
    expect(r.json.summary).toMatchObject({ mrr: 5000, subscribers: 1, churned_subscribers: 0, churn: 0, assumed_interval: 0 });
  });

  it("stores the interval sent with a payment", async () => {
    const row = await rt.db.first<{ billing_interval: string; billing_interval_count: number }>(
      "SELECT billing_interval, billing_interval_count FROM payments WHERE site_id = ? AND transaction_id = 'b1'",
      [siteId],
    );
    expect(row).toMatchObject({ billing_interval: "year", billing_interval_count: 1 });
  });
});
