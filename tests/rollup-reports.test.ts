import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/server/db/types";
import { resolveRange, type Interval } from "../src/server/lib/time";
import { crawlerReport } from "../src/server/services/crawlers";
import { firstNativeDate } from "../src/server/services/imports";
import { rangeNotes, splitRange } from "../src/server/services/rollup-reports";
import { getSite, type Site } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { pageviewUsage } from "../src/server/services/usage";
import { DAY, fillSite, fullRuntime, rollUpAll, SITE } from "./rollup-data";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "./helpers";
import { pgliteDb } from "./pglite";

vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const TZ = "Europe/Ljubljana";
const END = Date.UTC(2026, 10, 20, 23);
const NOW = END - 3_600_000;

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("reports from daily totals (%s)", (_name, makeDb) => {
  let db: Database;
  /** The website as it is with every raw row there, and as it is once the raw rows of old days are gone. */
  let raw: Site;
  let rolled: Site;

  beforeAll(async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 75, timezone: TZ, perDay: 14, seed: 7 });
    await rollUpAll(await fullRuntime(db), NOW);
    const site = (await getSite(db, SITE))!;
    raw = { ...site, rolled_until: undefined, raw_from: undefined };
    rolled = { ...site, raw_from: site.rolled_until };
  }, 60_000);
  afterAll(async () => db?.close?.());

  const query = (site: Site, from: string, to: string, interval?: Interval, timezone = TZ): stats.StatsQuery => ({
    site: { ...site, timezone },
    range: resolveRange(timezone, { from, to, interval }, NOW),
    filters: [],
  });
  /** Visitors over several days are an estimate. */
  const about = (got: number, want: number) => expect(Math.abs(got - want), `${got} instead of ${want}`).toBeLessThanOrEqual(Math.max(2, want * 0.05));
  type Any = Record<string, never>;
  /** Everything but visitors, and what follows from them, is the same. */
  const VISITORS = ["visitors", "returning_visitors", "conversion_rate", "revenue_per_visitor", "conversions", "kpi"];
  const exact = (row: object) =>
    Object.fromEntries(Object.entries(row).filter(([k]) => !VISITORS.includes(k)).map(([k, v]) => [k, typeof v === "number" ? Number(v.toFixed(6)) : v]));

  it.each([
    ["everything, up to today", "2026-09-07", "2026-11-20"],
    ["the last month", "2026-10-22", "2026-11-20"],
    ["weeks in the past", "2026-09-20", "2026-10-28"],
    ["one day in the past", "2026-10-25", "2026-10-25"],
  ])("has the same totals: %s", async (_what, from, to) => {
    const oneDay = from === to;
    const a = await stats.overview(db, query(raw, from, to));
    const b = await stats.overview(db, query(rolled, from, to));
    expect(splitRange(rolled, query(rolled, from, to).range.from, query(rolled, from, to).range.to)).not.toBeNull();
    for (const period of ["current", "previous"] as const) {
      expect(exact(b[period]!)).toEqual(exact(a[period]!));
      about(b[period]!.visitors, a[period]!.visitors);
      expect(b[period]!.kpi!.conversions).toBe(a[period]!.kpi!.conversions);
      about(b[period]!.kpi!.visitors, a[period]!.kpi!.visitors);
      if (oneDay) expect(b[period]).toEqual(a[period]);
    }
    expect(a.current.sessions).toBeGreaterThan(5);

    for (const interval of ["hour", "day", "week", "month"] as const) {
      const [x, y] = await Promise.all([stats.timeseries(db, query(raw, from, to, interval)), stats.timeseries(db, query(rolled, from, to, interval))]);
      expect(y.map(exact)).toEqual(x.map(exact));
      // Hours and days count their visitors; longer buckets estimate them.
      if (interval === "hour" || interval === "day") expect(y).toEqual(x);
      else y.forEach((p, i) => (about(p.visitors, x[i].visitors), about(p.conversions ?? 0, x[i].conversions ?? 0)));
    }

    for (const dim of stats.ALL_DIMENSIONS) {
      const key = (r: stats.BreakdownRow) => `${r.value}|${dim === "source" ? "" : (r.meta ?? "")}`;
      const [x, y] = await Promise.all([stats.breakdown(db, query(raw, from, to), dim, { limit: 1000 }), stats.breakdown(db, query(rolled, from, to), dim, { limit: 1000 })]);
      expect(y.length, dim).toBe(x.length);
      const want = new Map(x.map((r) => [key(r), r]));
      for (const r of y) {
        const w = want.get(key(r))!;
        // A source shows the icon of any one of its domains.
        expect(exact({ ...r, meta: null }), `${dim} ${r.value}`).toEqual(exact({ ...w, meta: null }));
        about(r.visitors, w.visitors);
        if (oneDay) expect(r.visitors).toBe(w.visitors);
      }
    }

    const sorted = (list: { key: string; values: { value: string; completions: number; visitors: number }[] }[]) =>
      list.flatMap((p) => p.values.map((v) => ({ id: `${p.key}=${v.value}`, ...v }))).sort((p, q) => p.id.localeCompare(q.id));
    const [x, y] = [sorted(await stats.goalProperties(db, query(raw, from, to), "signup")), sorted(await stats.goalProperties(db, query(rolled, from, to), "signup"))];
    expect(y.map((v) => [v.id, v.completions])).toEqual(x.map((v) => [v.id, v.completions]));
    y.forEach((v, i) => about(v.visitors, x[i].visitors));
  });

  it("counts visits by the hour in another timezone", async () => {
    for (const timezone of ["America/New_York", "UTC"]) {
      const [a, b] = await Promise.all([stats.timeseries(db, query(raw, "2026-10-20", "2026-10-30", "day", timezone)), stats.timeseries(db, query(rolled, "2026-10-20", "2026-10-30", "day", timezone))]);
      expect(b.map((p) => [p.sessions, p.pageviews, p.revenue])).toEqual(a.map((p) => [p.sessions, p.pageviews, p.revenue]));
    }
  });

  it("has the visits and revenue of each channel over time", async () => {
    for (const interval of ["day", "week", "month"] as const) {
      const [a, b] = [query(raw, "2026-09-07", "2026-11-20", interval), query(rolled, "2026-09-07", "2026-11-20", interval)];
      const points = await stats.channelTimeseries(db, b, interval);
      expect(points).toEqual(await stats.channelTimeseries(db, a, interval));
      // Together, what the breakdown says for the whole range.
      const sums: Record<string, number[]> = {};
      for (const p of points) sums[p.channel] = [p.sessions, p.pageviews, p.revenue, p.payments].map((x, i) => x + (sums[p.channel]?.[i] ?? 0));
      const whole = await stats.breakdown(db, b, "channel", { limit: 100 });
      expect(sums).toEqual(Object.fromEntries(whole.map((r) => [r.value, [r.sessions ?? 0, r.pageviews ?? 0, r.revenue, r.payments]])));
      const chart = await stats.timeseries(db, b, interval);
      for (const c of chart) expect(points.filter((p) => p.date === c.date).reduce((t, p) => t + p.sessions, 0)).toBe(c.sessions);
    }
    expect((await stats.channelTimeseries(db, { ...query(rolled, "2026-09-07", "2026-11-20"), revenue: false })).every((p) => p.revenue === 0 && p.payments === 0)).toBe(true);
  });

  it("compares with a part of a day in the past, from its raw rows", async () => {
    // Until 10:20 on a day whose raw rows are there, though the days before it have only totals left.
    const q = query(raw, "2026-09-20", "2026-10-28");
    const to = q.range.to - DAY + 10.33 * 3_600_000;
    const site = { ...rolled, raw_from: q.range.to - 5 * DAY };
    const of = async (s: Site) => (await stats.overview(db, { ...q, site: s, range: { ...q.range, previous: { from: q.range.from, to } } })).previous!;
    expect(splitRange(site, q.range.from, to)?.cut).toBe(q.range.to - DAY);
    const [a, b] = [await of(raw), await of(site)];
    expect(exact(b)).toEqual(exact(a));
    about(b.visitors, a.visitors);
  });

  it("covers only the days with raw rows under filters, and says so", async () => {
    const window = { ...rolled, raw_from: rolled.rolled_until! - 20 * DAY };
    const filters = [{ dim: "country" as const, op: "is" as const, values: ["US"] }];
    const q = { ...query(window, "2026-09-07", "2026-11-20"), filters };
    const inWindow = { ...query(raw, "2026-09-07", "2026-11-20"), filters };
    inWindow.range = { ...inWindow.range, from: window.raw_from };
    expect((await stats.overview(db, q)).previous).toBeNull();
    expect((await stats.overview(db, q)).current).toEqual((await stats.overview(db, inWindow)).current);
    expect(await stats.breakdown(db, q, "source")).toEqual(await stats.breakdown(db, inWindow, "source"));
    const steps = [{ type: "page" as const, value: "/" }, { type: "goal" as const, value: "signup" }];
    expect(await stats.funnelResults(db, { ...q, filters: [] }, steps)).toEqual(await stats.funnelResults(db, { ...inWindow, filters: [] }, steps));
    expect(await stats.listVisitors(db, q, { limit: 200 })).toEqual(await stats.listVisitors(db, inWindow, { limit: 200 }));
    const points = await stats.timeseries(db, q, "day");
    expect(points[0].start).toBe(window.raw_from);
    expect(points).toEqual(await stats.timeseries(db, inWindow, "day"));

    expect(rangeNotes(q)).toEqual({ limitedFrom: "2026-10-29" });
    expect(rangeNotes({ ...q, filters: [] })).toEqual({ estimated: true });
    expect(rangeNotes({ ...q, filters: [] }, "visits")).toEqual({ limitedFrom: "2026-10-29" });
    expect(rangeNotes(q, "payments")).toEqual({});
    expect(rangeNotes(query(window, "2026-10-01", "2026-10-01"))).toEqual({});
    expect(rangeNotes(query(window, "2026-11-10", "2026-11-20"))).toEqual({});
    expect(rangeNotes({ ...query(raw, "2026-09-07", "2026-11-20"), filters }, "visits")).toEqual({});
  });

  it("finds the first day, the goals and the pageviews of a month in the totals", async () => {
    const goals = await stats.goalNames(db, raw, NOW);
    expect(goals).toEqual(["download", "signup"]);
    expect(await stats.goalNames(db, rolled, NOW)).toEqual(goals);
    const usage = await pageviewUsage(db, { now: NOW });
    const ai = (await crawlerReport(db, query(raw, "2026-09-07", "2026-11-20"), { timezone: TZ })).summary;
    const aiRolled = (await crawlerReport(db, query(rolled, "2026-09-07", "2026-11-20"), { timezone: TZ })).summary;
    expect([aiRolled.ai_sessions, aiRolled.ai_revenue]).toEqual([ai.ai_sessions, ai.ai_revenue]);
    about(aiRolled.ai_visitors, ai.ai_visitors);
    const first = await firstNativeDate(db, raw);
    await db.run("UPDATE sites SET raw_from = rolled_until WHERE id = ?", [SITE]);
    await db.run("DELETE FROM events WHERE ts < (SELECT raw_from FROM sites)");
    await db.run("DELETE FROM sessions WHERE started_at < (SELECT raw_from FROM sites)");
    expect(await pageviewUsage(db, { now: NOW })).toEqual(usage);
    expect(await firstNativeDate(db, rolled)).toBe(first);
    expect(await stats.goalNames(db, rolled, NOW)).toEqual(goals);
    expect(await stats.firstDataTimestamp(db, SITE)).toBeLessThan(END - 74 * DAY);
  });
});

it("uses the totals for long ranges even while the raw rows are there, and never without totals", () => {
  const site = { rolled_until: 1000 * DAY } as Site;
  expect(splitRange(site, 990 * DAY, 1002 * DAY)).toBeNull();
  expect(splitRange(site, 900 * DAY, 1002 * DAY)).toEqual({ from: 900 * DAY, to: 1002 * DAY, cut: 1000 * DAY });
  expect(splitRange(site, 900 * DAY, 1200 * DAY)).toBeNull();
  expect(splitRange({} as Site, 0, 1002 * DAY)).toBeNull();
  expect(splitRange({ ...site, raw_from: 995 * DAY } as Site, 990 * DAY, 993 * DAY)).toEqual({ from: 990 * DAY, to: 993 * DAY, cut: 993 * DAY });
});

it("uses them sooner on a website that is too busy for D1", () => {
  const site = { rolled_until: 1000 * DAY, raw_days: 9 } as Site;
  expect(splitRange(site, 996 * DAY, 1003 * DAY)).toBeNull();
  // The last days have no totals yet. That doesn't matter as long as they're few.
  expect(splitRange(site, 993 * DAY, 1003 * DAY)).toEqual({ from: 993 * DAY, to: 1003 * DAY, cut: 1000 * DAY });
  expect(splitRange(site, 973 * DAY, 1003 * DAY)).toEqual({ from: 973 * DAY, to: 1003 * DAY, cut: 1000 * DAY });
  // Still adding up the older days: most of the range would have to be read anyway.
  expect(splitRange(site, 990 * DAY, 1020 * DAY)).toBeNull();
  // A quiet one has no limit of its own.
  expect(splitRange({ ...site, raw_days: 3000 }, 973 * DAY, 1003 * DAY)).toBeNull();
  expect(splitRange({ ...site, raw_days: null }, 973 * DAY, 1003 * DAY)).toBeNull();
});
