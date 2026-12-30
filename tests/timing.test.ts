import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/server/db/types";
import { localParts, resolveRange } from "../src/server/lib/time";
import { withoutRevenue } from "../src/server/lib/revenue";
import { splitRange } from "../src/server/services/rollup-reports";
import { getSite, type Site } from "../src/server/services/sites";
import type { Filter, StatsQuery } from "../src/server/services/stats";
import { overview } from "../src/server/services/stats";
import { hoursOfWeek, MIN_PURCHASES, MIN_VISITORS, timingReport, WEEKDAYS, type Week } from "../src/server/services/timing";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "./helpers";
import { pgliteDb } from "./pglite";
import { DAY, fillSite, fullRuntime, rollUpAll, SITE } from "./rollup-data";

vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const HOUR = 3_600_000;
const TZ = "Europe/Ljubljana";
// Clocks went back on October 25.
const END = Date.UTC(2026, 10, 20, 23);
const NOW = END - HOUR;

/** The cell of a time, worked out with the clock itself instead of offsets. */
function cellOf(tz: string, t: number): [(typeof WEEKDAYS)[number], number] {
  const p = localParts(tz, t);
  return [WEEKDAYS[(new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7], p.hour];
}
const empty = (): Week => Object.fromEntries(WEEKDAYS.map((d) => [d, new Array<number>(24).fill(0)])) as Week;
const total = (week: Week) => Object.values(week).flat().reduce((a, b) => a + b, 0);

describe("how often an hour of the week was there", () => {
  const at = (week: number[], day: number, hour: number) => week[day * 24 + hour];
  const range = (tz: string, from: string, to: string) => resolveRange(tz, { from, to }, NOW);

  it("counts each hour once a week", () => {
    const r = range("UTC", "2026-06-01", "2026-06-28");
    expect(hoursOfWeek("UTC", r.from, r.to)).toEqual(new Array(168).fill(4));
  });

  it("has no hour that clocks skip, and the one they repeat twice", () => {
    const spring = range("America/New_York", "2026-03-08", "2026-03-08");
    const skipped = hoursOfWeek("America/New_York", spring.from, spring.to);
    expect([1, 2, 3].map((h) => at(skipped, 6, h))).toEqual([1, 0, 1]);
    expect(skipped.reduce((a, b) => a + b)).toBe(23);
    const fall = range(TZ, "2026-10-25", "2026-10-25");
    const repeated = hoursOfWeek(TZ, fall.from, fall.to);
    expect([1, 2, 3].map((h) => at(repeated, 6, h))).toEqual([1, 2, 1]);
    expect(repeated.reduce((a, b) => a + b)).toBe(25);
  });

  it("follows the clock where it's half an hour off", () => {
    const r = range("Asia/Kolkata", "2026-06-01", "2026-06-07");
    expect(hoursOfWeek("Asia/Kolkata", r.from, r.to)).toEqual(new Array(168).fill(1));
  });

  it("is empty for a range that hasn't begun", () => {
    expect(hoursOfWeek("UTC", 100, 100).every((n) => n === 0)).toBe(true);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("when people come and buy (%s)", (_name, makeDb) => {
  let db: Database;
  let raw: Site;
  let rolled: Site;
  let sessions: { visitor_id: string; started_at: number; is_new: number; country: string; id: string }[];
  let payments: { id: string; visitor_id: string | null; type: string; ts: number; revenue: number; touch_session_id: string | null }[];

  beforeAll(async () => {
    db = await makeDb();
    await fillSite(db, { end: END, days: 75, timezone: TZ, perDay: 14, seed: 7 });
    // One sale nobody is known for.
    await db.run("UPDATE payments SET visitor_id = NULL, touch_session_id = NULL WHERE id = (SELECT MIN(id) FROM payments WHERE type = 'new')");
    await rollUpAll(await fullRuntime(db), NOW);
    const site = (await getSite(db, SITE))!;
    raw = { ...site, rolled_until: undefined, raw_from: undefined };
    rolled = { ...site, raw_from: site.rolled_until };
    sessions = (await db.all("SELECT id, visitor_id, started_at, is_new, country FROM sessions")).map((s) => ({ ...s, started_at: Number(s.started_at), is_new: Number(s.is_new) })) as never;
    payments = (await db.all("SELECT id, visitor_id, type, ts, revenue, touch_session_id FROM payments")).map((p) => ({ ...p, ts: Number(p.ts), revenue: Number(p.revenue) })) as never;
  }, 120_000);
  afterAll(async () => db?.close?.());

  const query = (site: Site, from: string, to: string, opts: { timezone?: string; filters?: Filter[]; revenue?: boolean } = {}): StatsQuery => ({
    site: { ...site, timezone: opts.timezone ?? TZ },
    range: resolveRange(opts.timezone ?? TZ, { from, to }, NOW),
    filters: opts.filters ?? [],
    revenue: opts.revenue,
  });

  /** The grids, counted one row at a time. */
  function counted(q: StatsQuery, keep: (s: (typeof sessions)[number]) => boolean = () => true) {
    const tz = q.site.timezone;
    const inRange = (t: number) => t >= q.range.from && t < q.range.to;
    const visitors = empty();
    const seen = new Set<string>();
    for (const s of sessions.filter((x) => inRange(x.started_at) && keep(x))) {
      // The hour itself, so that the one clocks repeat is two.
      const hour = Math.floor((s.started_at + (tz === "Asia/Kolkata" ? HOUR / 2 : 0)) / HOUR);
      if (seen.has(`${s.visitor_id} ${hour}`)) continue;
      seen.add(`${s.visitor_id} ${hour}`);
      const [day, h] = cellOf(tz, s.started_at);
      visitors[day][h]++;
    }
    const [count, revenue] = [empty(), empty()];
    const kept = new Set(sessions.filter(keep).map((s) => s.id));
    for (const p of payments.filter((x) => x.type === "new" && inRange(x.ts) && (keep.length === 0 || kept.has(x.touch_session_id ?? "")))) {
      const [day, h] = cellOf(tz, p.ts);
      count[day][h]++;
      revenue[day][h] += p.revenue;
    }
    return { visitors, count, revenue };
  }

  it.each([
    [TZ, "2026-09-07", "2026-11-20"],
    [TZ, "2026-10-25", "2026-10-25"],
    ["America/New_York", "2026-10-20", "2026-11-05"],
    ["Asia/Kolkata", "2026-10-20", "2026-11-05"],
  ])("puts every visit and sale in its weekday and hour: %s, %s to %s", async (timezone, from, to) => {
    const q = query(raw, from, to, { timezone });
    const report = await timingReport(db, q, NOW);
    const want = counted(q);
    expect(report.hours.visitors.visitors).toEqual(want.visitors);
    expect(report.hours.payments!.payments).toEqual(want.count);
    expect(report.hours.payments!.revenue).toEqual(want.revenue);
    expect(report.hours.visitors.total).toBe(total(want.visitors));
    expect(report.hours.visitors.total).toBeGreaterThan(5);
  });

  it("reads old days from the hourly totals, with the same numbers", async () => {
    for (const [from, to] of [["2026-09-07", "2026-11-20"], ["2026-09-20", "2026-10-28"], ["2026-10-25", "2026-10-25"]]) {
      const [a, b] = [query(raw, from, to), query(rolled, from, to)];
      expect(splitRange(b.site, b.range.from, b.range.to)).not.toBeNull();
      const [x, y] = [await timingReport(db, a, NOW), await timingReport(db, b, NOW)];
      expect({ ...y.hours, visitors: { ...y.hours.visitors, people: 0 } }).toEqual({ ...x.hours, visitors: { ...x.hours.visitors, people: 0 } });
      expect(Math.abs(y.hours.visitors.people - x.hours.visitors.people)).toBeLessThanOrEqual(Math.max(2, x.hours.visitors.people * 0.05));
      expect(y.new).toEqual(x.new);
      // All visitors are an estimate over many days, and the returning ones are what's left without the new ones.
      const visitors = x.new!.visitors + x.returning!.visitors;
      expect(Math.abs(y.returning!.visitors - x.returning!.visitors)).toBeLessThanOrEqual(Math.max(2, visitors * 0.05));
      expect(y.returning!.revenue).toBe(x.returning!.revenue);
    }
  });

  it("doesn't read visits of days that have hourly totals", async () => {
    const reads: { sql: string; params?: unknown[] }[] = [];
    const watched = { ...db, all: ((sql, params) => (reads.push({ sql, params }), db.all(sql, params))) as Database["all"] };
    const q = query(rolled, "2026-09-07", "2026-11-20");
    await timingReport(watched, q, NOW);
    const visits = reads.filter((r) => /FROM sessions s\b/.test(r.sql));
    expect(visits).toHaveLength(1);
    expect(visits[0].params![1]).toBe(rolled.rolled_until);
  });

  it("splits visitors and what they bought into new and returning", async () => {
    const q = query(raw, "2026-10-10", "2026-11-20");
    const report = await timingReport(db, q, NOW);
    const { current } = await overview(db, q, false);
    expect(report.new!.visitors).toBe(current.new_visitors);
    expect(report.returning!.visitors).toBe(current.returning_visitors);
    const first = new Map<string, number>();
    for (const s of sessions) first.set(s.visitor_id, Math.min(s.started_at, first.get(s.visitor_id) ?? Infinity));
    const sales = payments.filter((p) => p.type === "new" && p.ts >= q.range.from && p.ts < q.range.to && p.visitor_id);
    const byNew = sales.filter((p) => first.get(p.visitor_id!)! >= q.range.from);
    expect(byNew.length).toBeGreaterThan(0);
    expect(sales.length).toBeGreaterThan(byNew.length);
    expect(report.new).toMatchObject({ payments: byNew.length, revenue: byNew.reduce((n, p) => n + p.revenue, 0), customers: byNew.length });
    expect(report.returning!.payments).toBe(sales.length - byNew.length);
    expect(report.new!.conversion_rate).toBeCloseTo(byNew.length / report.new!.visitors);
  });

  it("adds up to the revenue of the overview", async () => {
    for (const filters of [[], [{ dim: "country", op: "is", values: ["US"] }]] as Filter[][]) {
      const q = query(raw, "2026-09-07", "2026-11-20", { filters });
      const r = await timingReport(db, q, NOW);
      const { current } = await overview(db, q, false);
      expect(r.new!.revenue + r.returning!.revenue + r.unknown!.revenue + r.renewal_revenue - r.refunds).toBe(current.revenue);
      expect(r.refunds).toBe(current.refunds);
      expect(r.unknown!.payments).toBe(filters.length ? 0 : 1);
      expect(total(r.hours.payments!.revenue)).toBe(current.new_revenue);
    }
  });

  it("follows filters", async () => {
    const q = query(raw, "2026-09-20", "2026-11-20", { filters: [{ dim: "country", op: "is", values: ["SI"] }] });
    const report = await timingReport(db, q, NOW);
    const want = counted(q, (s) => s.country === "SI");
    expect(report.hours.visitors.visitors).toEqual(want.visitors);
    expect(report.hours.payments!.payments).toEqual(want.count);
    const { current } = await overview(db, q, false);
    expect(report.new!.visitors + report.returning!.visitors).toBe(current.visitors);
  });

  it("calls someone new whose first visit in the range came from somewhere else", async () => {
    const first = sessions.filter((s) => s.is_new && s.started_at > END - 40 * DAY);
    const twice = first.find((s) => sessions.some((o) => o.visitor_id === s.visitor_id && o.id !== s.id))!;
    const second = sessions.find((o) => o.visitor_id === twice.visitor_id && o.id !== twice.id)!;
    await db.run("UPDATE sessions SET ref = 'only-this-one' WHERE id = ?", [second.id]);
    const report = await timingReport(db, query(raw, "2026-10-01", "2026-11-20", { filters: [{ dim: "ref", op: "is", values: ["only-this-one"] }] }), NOW);
    expect([report.new!.visitors, report.returning!.visitors]).toEqual([1, 0]);
  });

  it("with filters, counts from the first day whose visits are there", async () => {
    const window = { ...rolled, raw_from: rolled.rolled_until! - 20 * DAY };
    const report = await timingReport(db, query(window, "2026-09-07", "2026-11-20", { filters: [{ dim: "device", op: "is", values: ["mobile"] }] }), NOW);
    expect(report.hours.visitors.from).toBe(window.raw_from);
    expect(report.hours.payments!.from).toBe(window.raw_from);
  });

  it("counts from the first visit, not from imported days, which have no hours", async () => {
    const q = query(raw, "2026-01-01", "2026-11-20");
    const hour = (t: number) => Math.floor(t / HOUR) * HOUR;
    const start = hour(Math.min(...sessions.map((s) => s.started_at)));
    await db.run("INSERT INTO imports (id, site_id, source, status, date_from, date_to, created_at, updated_at) VALUES ('imp', ?, 'plausible', 'done', '2026-01-01', '2026-09-01', 0, 0)", [SITE]);
    await db.run("INSERT INTO imported_stats (site_id, import_id, dim, ts, value, meta, visitors, visits, pageviews, bounces, duration, events) VALUES (?, 'imp', '', ?, '', '', 1000, 1000, 1000, 0, 0, 0)", [SITE, Date.UTC(2026, 4, 1)]);
    const report = await timingReport(db, q, NOW);
    expect(report.hours.visitors.from).toBe(start);
    expect(report.new!.visitors + report.returning!.visitors).toBe(new Set(sessions.map((s) => s.visitor_id)).size);
    // The purchases begin at the first one, since it can be from before the first visit.
    expect(report.hours.payments!.from).toBe(hour(Math.min(...payments.filter((p) => p.type === "new").map((p) => p.ts))));
    expect(total(report.hours.visitors.times)).toBe((NOW - start) / HOUR);
  });

  it("says when it's too early to read a pattern", async () => {
    const whole = (await timingReport(db, query(raw, "2026-09-07", "2026-11-20"), NOW)).hours;
    expect(whole.visitors.people).toBeGreaterThanOrEqual(MIN_VISITORS);
    expect([whole.visitors.enough, whole.visitors.missing]).toEqual([true, null]);
    expect(whole.payments!.total).toBeLessThan(MIN_PURCHASES);
    expect([whole.payments!.enough, whole.payments!.missing]).toEqual([false, "amount"]);
    const week = (await timingReport(db, query(raw, "2026-11-01", "2026-11-07"), NOW)).hours;
    expect(week.visitors.enough).toBe(false);
    // Plenty of visitors in one week still is one week.
    const busy = { ...db, all: (async (sql: string, params?: never[]) => (await db.all(sql, params)).map((r) => ("cell" in r && "visitors" in r ? { ...r, visitors: Number(r.visitors) * 100 } : r))) as Database["all"], first: (async (sql: string, params?: never[]) => {
      const r = await db.first<Record<string, unknown>>(sql, params);
      return r && "new_visitors" in r ? { ...r, visitors: Number(r.visitors) * 100 } : r;
    }) as Database["first"] };
    expect((await timingReport(busy, query(raw, "2026-11-01", "2026-11-07"), NOW)).hours.visitors.missing).toBe("days");
    expect((await timingReport(busy, query(raw, "2026-11-01", "2026-11-14"), NOW)).hours.visitors.enough).toBe(true);
  });

  it("counts regulars once when it says whether there's enough, also in cookieless mode", async () => {
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('regulars', 'r.com', 'R', 'Asia/Kolkata', 'USD', '{}', 0)");
    // 40 people who come at the same hour on each of 20 days. The first is there at 06:15 in Kolkata.
    const first = Date.UTC(2026, 9, 1, 0, 45);
    for (let d = 0; d < 20; d++)
      await db.run(
        `INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, is_new) VALUES ${Array.from({ length: 40 }, (_, i) => `('r${d}-${i}', 'regulars', 'r${i}', ${first + d * DAY}, ${first + d * DAY}, 'Direct', ${d ? 0 : 1})`).join(", ")}`,
      );
    const site = (await getSite(db, "regulars"))!;
    for (const cookieless of [false, true]) {
      const q = query({ ...site, settings: { ...site.settings, cookieless } }, "2026-10-01", "2026-10-20", { timezone: "Asia/Kolkata" });
      const { visitors } = (await timingReport(db, q, NOW)).hours;
      expect(visitors).toMatchObject({ total: 800, people: 40, enough: false, missing: "amount" });
      // The hour on their clock: from 06:00, so the hour from 5 on that Thursday isn't in it.
      expect(visitors.from).toBe(Date.UTC(2026, 9, 1, 0, 30));
      expect(visitors.times.thursday.slice(4, 8)).toEqual([2, 2, 3, 3]);
    }
  });

  it("doesn't count hours that are still to come", async () => {
    const now = END - 5 * DAY;
    const report = await timingReport(db, query(raw, "2026-10-10", "2026-11-20"), now);
    const from = query(raw, "2026-10-10", "2026-11-20").range.from;
    expect(total(report.hours.visitors.times)).toBe((now - from) / HOUR);
  });

  it("can't tell who comes back in cookieless mode", async () => {
    const site = { ...raw, settings: { ...raw.settings, cookieless: true } };
    const report = await timingReport(db, query(site, "2026-09-07", "2026-11-20"), NOW);
    expect([report.new, report.returning]).toEqual([null, null]);
    expect(report.unknown!.payments).toBe(report.hours.payments!.total);
  });

  it("has no money in it for those who can't see revenue", async () => {
    const reads: string[] = [];
    const watched = {
      ...db,
      all: ((sql, params) => (reads.push(sql), db.all(sql, params))) as Database["all"],
      first: ((sql, params) => (reads.push(sql), db.first(sql, params))) as Database["first"],
    };
    const report = withoutRevenue(await timingReport(watched, query(raw, "2026-09-07", "2026-11-20", { revenue: false }), NOW), { purchaseConversion: true });
    expect(reads.some((sql) => /payments/.test(sql))).toBe(false);
    expect(Object.keys(report).sort()).toEqual(["hours", "new", "returning", "unknown"]);
    expect(report.unknown).toBeNull();
    expect(Object.keys(report.hours)).toEqual(["visitors"]);
    expect(Object.keys(report.new!)).toEqual(["visitors"]);
  });

  it("is empty for a website without visits", async () => {
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('empty-site', 'e.com', 'E', 'UTC', 'USD', '{}', 0)");
    const report = await timingReport(db, query((await getSite(db, "empty-site"))!, "2026-09-07", "2026-11-20"), NOW);
    expect(report.hours.visitors).toMatchObject({ from: null, from_date: null, total: 0, enough: false });
    expect(report.new).toMatchObject({ visitors: 0, revenue: 0, conversion_rate: 0 });
    expect(report.refunds).toBe(0);
  });
});
