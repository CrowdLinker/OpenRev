import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { startOfLocalDay } from "../src/server/lib/time";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { fixFirst, speedReport, verdict, type SpeedPageRow } from "../src/server/services/speed-report";
import type { StatsQuery } from "../src/server/services/stats";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 20, 12);

let made = 0;
async function site(db: Database, settings: object = { speed: true }, timezone = "UTC"): Promise<Site> {
  const id = `report-site-${++made}`;
  await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES (?, 'shop.test', 'Shop', ?, 'USD', ?, 0, ?)", [id, timezone, JSON.stringify(settings), `sharetoken${made}abcdefg`]);
  invalidateSite(id);
  return (await getSite(db, id))!;
}
const query = (s: Site, from: number, to: number, more: Partial<StatsQuery> = {}): StatsQuery => ({ site: s, range: { period: "custom", from, to, interval: "day" } as StatsQuery["range"], filters: [], ...more });

/** Adds counters to a day: { l3: 10 } is ten loads in LCP's fourth counter. */
async function count(db: Database, s: Site, dim: string, value: string, device: string, ts: number, counters: Record<string, number>) {
  const cols = Object.keys(counters);
  await db.run(`INSERT INTO speed_stats (site_id, dim, ts, value, device, ${cols.join(", ")}) VALUES (?, ?, ?, ?, ?${", ?".repeat(cols.length)})`, [s.id, dim, startOfLocalDay(s.timezone, ts), value, device, ...Object.values(counters)]);
}

/** Visits that saw one page with an LCP, of which the first `buyers` bought afterwards. */
async function visits(db: Database, s: Site, o: { page: string; lcp: number; visits: number; buyers?: number; signups?: number; device?: string; type?: string; before?: boolean; after?: number }) {
  const tag = `${s.id}-${o.page}-${o.lcp}-${o.device ?? "desktop"}-${o.type ?? ""}`;
  const statements = [];
  for (let i = 0; i < o.visits; i++) {
    const [id, ts] = [`${tag}-${i}`, NOW - 3_600_000];
    statements.push(
      { sql: "INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, ?, ?, 1)", params: [s.id, id, ts, ts] },
      { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, device, country, browser, pageviews) VALUES (?, ?, ?, ?, ?, 'Direct', ?, 'NL', 'Chrome', 1)", params: [id, s.id, id, ts, ts, o.device ?? "desktop"] },
      { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, lcp) VALUES (?, ?, ?, ?, ?, 'pageview', ?, ?)", params: [id, s.id, id, id, ts, o.page, o.lcp] },
    );
    if (i < (o.buyers ?? 0)) {
      statements.push({
        sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at, visitor_id, first_session_id, last_session_id, touch_session_id) VALUES (?, ?, 'test', ?, ?, ?, 1000, 'USD', 1000, 'USD', 0, ?, ?, ?, ?)",
        params: [id, s.id, id, o.before ? ts - 1000 : ts + (o.after ?? 1000), o.type ?? "new", id, id, id, id],
      });
    }
    if (i < (o.signups ?? 0)) statements.push({ sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name) VALUES (?, ?, ?, ?, ?, 'goal', 'signup')", params: [`${id}-g`, s.id, id, id, ts + 1000] });
  }
  for (let i = 0; i < statements.length; i += 200) await db.batch(statements.slice(i, i + 200));
}

describe("which converts more often", () => {
  const g = (visits: number, conversions: number) => ({ visits, conversions, conversion_rate: conversions / visits });
  it("only says so when there's enough, and the difference isn't chance", () => {
    expect(verdict(g(1000, 50), g(1000, 20))).toBe("fast");
    expect(verdict(g(1000, 20), g(1000, 50))).toBe("slow");
    expect(verdict(g(1000, 30), g(1000, 25))).toBe("none");
    expect(verdict(g(99, 50), g(1000, 20))).toBe("too_little");
    expect(verdict(g(1000, 9), g(1000, 0))).toBe("too_little");
    // One lucky visit in the small group isn't a winner.
    expect(verdict(g(100, 1), g(10_000, 9))).toBe("too_little");
    expect(verdict(g(0, 0), g(0, 0))).toBe("too_little");
    expect(verdict(g(1000, 10), g(1000, 0))).toBe("fast");
    expect(verdict(g(200, 200), g(200, 200))).toBe("none");
  });
});

describe("what to fix first", () => {
  const stat = (poor: number, few = false) => ({ p75: 5000, rating: poor ? ("poor" as const) : ("good" as const), samples: 100, few, good: 1 - poor, needs_work: 0, poor });
  const page = (page: string, o: Partial<SpeedPageRow>): SpeedPageRow => ({ page, lcp: null, inp: null, cls: null, fcp: null, ttfb: null, visitors: 100, visits: null, ...o });
  it("weighs a page by its revenue and how many of its loads aren't good", () => {
    const pages = [
      page("/blog", { lcp: stat(0.9), visitors: 9000, revenue: 0 }),
      page("/pricing", { lcp: stat(0.5), revenue: 10_000 }),
      page("/checkout", { lcp: stat(0.1), inp: stat(0.3), revenue: 20_000 }),
      page("/good", { lcp: stat(0), revenue: 90_000 }),
      page("/few", { lcp: stat(1, true), revenue: 90_000 }),
      page("/refunded", { lcp: stat(1), visitors: 5, revenue: -500 }),
    ];
    expect(fixFirst(pages).map((f) => [f.page, f.metric])).toEqual([["/checkout", "inp"], ["/pricing", "lcp"], ["/blog", "lcp"], ["/refunded", "lcp"]]);
    expect(fixFirst([page("/a", { lcp: stat(0.5) })])[0]).not.toHaveProperty("revenue");
    // Measured, but without visitors in the range: last, not left out.
    expect(fixFirst([page("/a", { lcp: stat(1), visitors: 0 }), page("/b", { lcp: stat(0.1) })]).map((f) => f.page)).toEqual(["/b", "/a"]);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("page speed report (%s)", (_name, makeDb) => {
  it("reads the 75th percentile and the shares from the counters, per day, page, country, browser and device", async () => {
    const db = await makeDb();
    const s = await site(db, { speed: true }, "Pacific/Auckland");
    const today = startOfLocalDay(s.timezone, NOW);
    for (const [dim, value] of [["page", "/"], ["country", "NZ"], ["browser", "Chrome"]]) {
      // 100 loads between 2.2 and 2.5 s, then 100 between 3.5 and 4 s: three quarters is halfway the second group.
      await count(db, s, dim, value, "desktop", NOW, { l5: 100, l8: 100, c0: 200 });
      await count(db, s, dim, value, "mobile", NOW - DAY, { l11: 10, c11: 10 });
      await count(db, s, dim, value, "mobile", NOW - 5 * DAY, { l0: 1000 });
    }
    const r = await speedReport(db, query(s, today - DAY + 3_600_000, today + 3_600_000), { timezone: s.timezone });
    expect(r.timeseries).toHaveLength(2);
    expect(r.timeseries[1].lcp).toEqual({ p75: 3750, rating: "needs_work", samples: 200, few: false, good: 0.5, needs_work: 0.5, poor: 0 });
    expect(r.timeseries[1].cls).toMatchObject({ rating: "good", good: 1 });
    expect(r.timeseries[0].lcp).toMatchObject({ rating: "poor", samples: 10, few: true, poor: 1 });
    expect(r.timeseries[0].inp).toBeNull();
    expect(r.summary.lcp).toMatchObject({ samples: 210 });
    for (const list of [r.devices.map((x) => x.value), ["desktop", "mobile"]]) expect(list).toEqual(["desktop", "mobile"]);
    expect([r.pages[0].page, r.countries[0].value, r.browsers[0].value]).toEqual(["/", "NZ", "Chrome"]);

    const mobile = await speedReport(db, query(s, today - DAY, today + DAY), { timezone: s.timezone, device: "mobile" });
    expect(mobile.summary.lcp?.samples).toBe(10);
    expect(mobile.devices).toHaveLength(2);
    expect((await speedReport(db, query(s, today, today + DAY), { timezone: s.timezone, device: "'; DROP" })).device).toBeNull();
    await db.close?.();
  });

  it("compares how often fast and slow visits bought", async () => {
    const db = await makeDb();
    const s = await site(db);
    await visits(db, s, { page: "/pricing", lcp: 1000, visits: 200, buyers: 40 });
    await visits(db, s, { page: "/pricing", lcp: 4000, visits: 150, buyers: 5 });
    // Neither a renewal, a refund, a payment weeks later, nor a payment from before the page was seen says anything about the page.
    await visits(db, s, { page: "/account", lcp: 4100, visits: 30, buyers: 30, type: "renewal" });
    await visits(db, s, { page: "/account", lcp: 4200, visits: 20, buyers: 20, before: true });
    await visits(db, s, { page: "/account", lcp: 4300, visits: 5, buyers: 5, type: "refund" });
    await visits(db, s, { page: "/account", lcp: 4400, visits: 5, buyers: 5, after: 20 * DAY });
    await count(db, s, "page", "/pricing", "desktop", NOW, { l2: 200, l9: 150 });
    const q = query(s, NOW - DAY, NOW + DAY);
    const r = await speedReport(db, q, { timezone: "UTC" });
    expect(r.converted_by).toBe("purchase");
    expect(r.pages[0]).toMatchObject({ page: "/pricing", visitors: 350, revenue: 45_000 });
    expect(r.pages[0].visits).toEqual({
      fast: { visits: 200, conversions: 40, conversion_rate: 0.2, revenue: 40_000 },
      slow: { visits: 150, conversions: 5, conversion_rate: 5 / 150, revenue: 5000 },
      verdict: "fast",
    });
    expect(r.visits).toMatchObject({ fast: { visits: 200 }, slow: { visits: 210, conversions: 5, revenue: 5000 } });
    expect(r.fix_first).toEqual([expect.objectContaining({ page: "/pricing", metric: "lcp", rating: "poor", revenue: 45_000 })]);
    expect((await speedReport(db, q, { timezone: "UTC", device: "mobile" })).visits).toBeNull();

    // Without revenue: no amounts, and purchases don't count as conversions either.
    const hidden = await speedReport(db, { ...q, revenue: false }, { timezone: "UTC" });
    expect(hidden.converted_by).toBeNull();
    expect(JSON.stringify(hidden)).not.toContain("revenue");
    await db.close?.();
  });

  it("compares only visits from days that still have them all", async () => {
    const db = await makeDb();
    const s = await site(db);
    // Of the visits that were deleted, the buyers' are still there.
    await visits(db, s, { page: "/old", lcp: 1000, visits: 150, buyers: 150 });
    await db.run("UPDATE sessions SET started_at = started_at - ?, last_seen_at = last_seen_at - ?", [50 * DAY, 50 * DAY]);
    await db.run("UPDATE events SET ts = ts - ?", [50 * DAY]);
    await db.run("UPDATE payments SET ts = ts - ?", [50 * DAY]);
    await visits(db, s, { page: "/pricing", lcp: 1000, visits: 120, buyers: 12 });
    await visits(db, s, { page: "/pricing", lcp: 4000, visits: 120, buyers: 12 });
    const read = async (raw_from?: number) => speedReport(db, query({ ...s, ...(raw_from && { raw_from }) }, NOW - 60 * DAY, NOW + DAY), { timezone: "UTC" });
    expect(await read()).toMatchObject({ visits: { fast: { visits: 270 }, verdict: "fast" }, visits_from: null });
    expect(await read(NOW - 12 * 3_600_000 - 10 * DAY)).toMatchObject({ visits: { fast: { visits: 120, conversions: 12 }, slow: { visits: 120 }, verdict: "none" }, visits_from: "2026-11-10" });
    await db.close?.();
  });

  it("finds a slow page that earns among more than a thousand busier ones", async () => {
    const db = await makeDb();
    const s = await site(db);
    const statements = [];
    for (let i = 0; i < 1100; i++) {
      for (const visitor of ["a", "b"]) statements.push({ sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, 's', ?, ?, 'pageview', ?)", params: [`${s.id}-${visitor}-${i}`, s.id, visitor, NOW - 2 * 3_600_000, `/blog/${i}`] });
      statements.push({ sql: "INSERT INTO speed_stats (site_id, dim, ts, value, device, t0, l0) VALUES (?, 'page', ?, ?, 'desktop', 70, 70)", params: [s.id, startOfLocalDay("UTC", NOW), `/blog/${i}`] });
    }
    for (let i = 0; i < statements.length; i += 300) await db.batch(statements.slice(i, i + 300));
    await visits(db, s, { page: "/checkout", lcp: 7000, visits: 1, buyers: 1 });
    await count(db, s, "page", "/checkout", "desktop", NOW, { l10: 60, t0: 60 });
    const r = await speedReport(db, query(s, NOW - DAY, NOW + DAY), { timezone: "UTC" });
    expect(r.fix_first).toEqual([expect.objectContaining({ page: "/checkout", visitors: 1, revenue: 1000 })]);
    expect((await speedReport(db, query(s, NOW - DAY, NOW + DAY), { timezone: "UTC", device: "desktop" })).fix_first[0]).toMatchObject({ page: "/checkout", visitors: 1 });
    await db.close?.();
  });

  it("uses the KPI goal without purchases", async () => {
    const db = await makeDb();
    const s = await site(db, { speed: true, kpiGoal: "signup" });
    await visits(db, s, { page: "/", lcp: 1000, visits: 120, signups: 30 });
    await visits(db, s, { page: "/", lcp: 4000, visits: 120, signups: 30, device: "mobile" });
    const r = await speedReport(db, query(s, NOW - DAY, NOW + DAY), { timezone: "UTC" });
    expect([r.converted_by, r.goal, r.visits?.verdict]).toEqual(["goal", "signup", "none"]);
    expect(r.visits?.fast).toEqual({ visits: 120, conversions: 30, conversion_rate: 0.25 });
    await db.close?.();
  });

  it("is empty before anything is measured, and refused on share links", async () => {
    const db = await makeDb();
    const s = await site(db, {});
    const r = await speedReport(db, query(s, NOW - DAY, NOW), { timezone: "UTC" });
    expect(r).toMatchObject({ enabled: false, summary: { lcp: null }, pages: [], fix_first: [], visits: null });
    const rt = await testRuntime(db);
    const res = await createApp(() => rt).request(`http://openrev.test/api/share/${s.share_token}/stats/speed`);
    expect(res.status).toBe(403);
    await db.close?.();
  });
});
