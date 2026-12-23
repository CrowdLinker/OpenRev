import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database, Statement } from "../src/server/db/types";
import { deleteOldHealth, healthReport, ignoreProblem, runHealthChecks, type HealthProblem } from "../src/server/services/health";
import { ingestEvent } from "../src/server/services/ingest";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 20, 12);

let made = 0;
async function site(db: Database, settings: object = {}): Promise<Site> {
  const id = `health-site-${++made}`;
  await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES (?, 'shop.test', 'Shop', 'UTC', 'USD', ?, 0, ?)", [id, JSON.stringify(settings), `healthtoken${made}abcdefg`]);
  invalidateSite(id);
  return (await getSite(db, id))!;
}

let ids = 0;
/** A visit: the pages it viewed a minute apart, each a path or [path, status]. */
function visit(s: Site, ts: number, pages: (string | [string, number | null])[], o: { referrer?: string; source?: string; channel?: string; visitor?: string } = {}): Statement[] {
  const id = `h${++ids}`;
  const visitor = o.visitor ?? id;
  return [
    { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, referrer, source, channel, pageviews) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", params: [id, s.id, visitor, ts, ts, o.referrer ?? null, o.source ?? "Direct", o.channel ?? "Direct", pages.length] },
    ...pages.map((p, i) => {
      const [path, status] = typeof p === "string" ? [p, 200] : p;
      return { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, status) VALUES (?, ?, ?, ?, ?, 'pageview', ?, ?)", params: [`${id}-${i}`, s.id, id, visitor, ts + i * 60_000, path, status] };
    }),
  ];
}
/** Pageviews of a page spread evenly over a period. */
function steady(s: Site, path: string, from: number, to: number, views: number): Statement[] {
  return Array.from({ length: views }, (_, i) => visit(s, from + ((to - from) * i) / views, [path])).flat();
}
async function write(db: Database, statements: Statement[]) {
  for (let i = 0; i < statements.length; i += 300) await db.batch(statements.slice(i, i + 300));
}
type Report = { checked_at: number | null; status_share: number | null; problems: HealthProblem[]; ignored: HealthProblem[]; ended: HealthProblem[] };
const report = async (db: Database, s: Site, now: number, revenue = true) => (await healthReport(db, s, { revenue, now })) as Report;

describe.each([
  ["SQLite", testDb],
  ["PGlite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["PostgreSQL", realPostgresDb] as [string, () => Promise<Database>]] : []),
])("Site Health (%s)", (_name, makeDb) => {
  /** A runtime whose webhooks are caught instead of sent. */
  async function setup() {
    const db = await makeDb();
    const sent: { title: string; text: string; event: string; data: { total: number } }[] = [];
    const rt: Runtime = { ...(await testRuntime(db)), postPublic: async (_url, body) => (sent.push(JSON.parse(body)), { status: 200, body: "" }) };
    const alert = (s: Site) => db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'health', 'webhook', ?, 1, 0)", [`alert-${s.id}`, s.id, JSON.stringify({ url: "https://hooks.example.com/x" })]);
    return { db, rt, sent, alert };
  }

  it("finds broken pages, where visitors came from, and says when they're fixed", async () => {
    const { db, rt, sent, alert } = await setup();
    const s = await site(db);
    await alert(s);
    await write(db, steady(s, "/", NOW - 20 * DAY, NOW + 2 * DAY, 440));
    await runHealthChecks(rt, NOW);
    expect(await report(db, s, NOW)).toMatchObject({ checked_at: NOW, problems: [], status_share: 1 });

    await write(db, [
      ...[1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, ["/blog", ["/gone", 404]])),
      ...visit(s, NOW + 4 * HOUR, [["/gone", 404]], { referrer: "https://news.example/item", source: "news.example", channel: "Referral" }),
      ...[1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, [["/landing", 500]], { source: "Google", channel: "Paid Search" })),
      // One person, three times; and a page that asks to sign in.
      ...[1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, [["/typo", 404]], { visitor: "same" })),
      ...[1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, [["/account", 401]])),
      // Safari doesn't tell the status.
      ...visit(s, NOW + HOUR, [["/", null]]),
    ]);
    // Not its turn yet.
    await runHealthChecks(rt, NOW + 5 * HOUR);
    expect(sent).toEqual([]);
    await runHealthChecks(rt, NOW + 6 * HOUR);
    const r = await report(db, s, NOW + 6 * HOUR);
    expect(r.status_share).toBeLessThan(1);
    expect(r.problems.map((p) => [p.kind, p.target, p.level, p.visits])).toEqual([
      ["page_error", "/landing", "high", 3],
      ["not_found", "/gone", "medium", 4],
    ]);
    expect(r.problems[0].text).toContain("3 visits came from ads you pay for");
    expect(r.problems[1].detail).toMatchObject({ status: 404, paid_visits: 0, from: [{ page: "/blog", visits: 3 }, { address: "https://news.example/item", visits: 1 }] });
    expect(r.problems[1].text).toBe("4 visits ended up there in the last 7 days. Most came from your page /blog.");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ event: "health.problems", title: "🩺 2 new problems on shop.test", data: { total: 2 } });

    // The same problems aren't news.
    await runHealthChecks(rt, NOW + 12 * HOUR);
    expect(sent).toHaveLength(1);
    // Works again.
    await write(db, [...visit(s, NOW + 13 * HOUR, ["/gone"]), ...steady(s, "/landing", NOW + 13 * HOUR, NOW + 14 * HOUR, 40)]);
    await runHealthChecks(rt, NOW + 18 * HOUR);
    const fixed = await report(db, s, NOW + 18 * HOUR);
    expect(fixed.problems).toEqual([]);
    expect(fixed.ended.map((p) => p.target).sort()).toEqual(["/gone", "/landing"]);
    // Broken again a day later: the same problem goes on, without another alert.
    await write(db, visit(s, NOW + 30 * HOUR, [["/gone", 404]]));
    await runHealthChecks(rt, NOW + 31 * HOUR);
    expect((await report(db, s, NOW + 31 * HOUR)).problems).toMatchObject([{ target: "/gone", started_at: NOW + 6 * HOUR }]);
    expect(sent).toHaveLength(1);
    await db.close?.();
  });

  it("notices that pageviews stopped, for the website and for one page", async () => {
    const { db, rt, sent, alert } = await setup();
    const quiet = await site(db);
    const page = await site(db);
    const small = await site(db);
    await alert(quiet);
    await write(db, [
      ...steady(quiet, "/", NOW - 20 * DAY, NOW, 2000),
      ...steady(page, "/", NOW - 20 * DAY, NOW, 1000),
      ...steady(page, "/pricing", NOW - 21 * DAY, NOW - 3.5 * DAY, 200),
      // Five a day: a few hours without any is normal.
      ...steady(small, "/", NOW - 20 * DAY, NOW - 5 * HOUR, 100),
    ]);
    await runHealthChecks(rt, NOW);
    expect((await report(db, quiet, NOW)).problems).toEqual([]);
    expect((await report(db, small, NOW)).problems).toEqual([]);
    // It was so before OpenRev first looked: shown, but not an alert.
    expect((await report(db, page, NOW)).problems).toMatchObject([{ kind: "page_quiet", target: "/pricing", title: "/pricing gets no visits any more" }]);

    await runHealthChecks(rt, NOW + 7 * HOUR);
    const r = await report(db, quiet, NOW + 7 * HOUR);
    expect(r.problems).toMatchObject([{ kind: "script_quiet", level: "high" }]);
    expect(r.problems[0].title).toMatch(/^No pageviews since Nov 20, 11:/);
    expect(sent).toHaveLength(1);
    // Days later only that is said, not that each page stopped.
    await runHealthChecks(rt, NOW + 9 * DAY);
    expect((await report(db, quiet, NOW + 9 * DAY)).problems.map((p) => p.kind)).toEqual(["script_quiet"]);
    await write(db, visit(quiet, NOW + 9 * DAY + HOUR, ["/"]));
    await runHealthChecks(rt, NOW + 9 * DAY + 6 * HOUR);
    expect((await report(db, quiet, NOW + 9 * DAY + 6 * HOUR)).problems).toEqual([]);
    await db.close?.();
  });

  it("tells of payments without a visit only to those who see revenue, and never in an alert", async () => {
    const { db, rt, sent, alert } = await setup();
    const s = await site(db);
    await alert(s);
    await write(db, steady(s, "/", NOW - 5 * DAY, NOW, 50));
    await runHealthChecks(rt, NOW);
    const pay = (id: string, reason: string) => ({
      sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at, match_reason) VALUES (?, ?, 'stripe', ?, ?, 'new', 1000, 'USD', 1000, 'USD', 0, ?)",
      params: [`${s.id}-${id}`, s.id, id, NOW - DAY, reason],
    });
    await write(db, [...[1, 2, 3, 4].map((i) => pay(`a${i}`, "no_visitor_id")), pay("b1", "shared_email"), ...[1, 2, 3].map((i) => pay(`c${i}`, "outside_website"))]);
    await write(db, steady(s, "/", NOW, NOW + 6 * HOUR, 10));
    await runHealthChecks(rt, NOW + 6 * HOUR);
    expect((await report(db, s, NOW + 6 * HOUR)).problems).toMatchObject([{ kind: "payments_untraced", target: "no_visitor_id stripe", revenue: 4000, detail: { payments: 4, all_payments: 5 } }]);
    const hidden = await report(db, s, NOW + 6 * HOUR, false);
    expect(hidden.problems).toEqual([]);
    expect(JSON.stringify(hidden)).not.toContain("stripe");
    expect(sent).toEqual([]);
    await db.close?.();
  });

  it("names slow pages once a day, and weighs problems by revenue", async () => {
    const { db, rt } = await setup();
    const s = await site(db, { speed: true });
    await write(db, [
      ...steady(s, "/shop", NOW - 5 * DAY, NOW, 60),
      ...[1, 2, 3].flatMap((h) => visit(s, NOW - h * HOUR, [["/a", 404]])),
      ...[1, 2, 3].flatMap((h) => visit(s, NOW - h * HOUR, [["/b", 404]], { visitor: `buyer${h}` })),
      { sql: "INSERT INTO speed_stats (site_id, dim, ts, value, device, l10, t0) VALUES (?, 'page', ?, '/shop', 'desktop', 80, 80)", params: [s.id, Date.UTC(2026, 10, 19)] },
      { sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at, visitor_id) VALUES (?, ?, 'stripe', 'x', ?, 'new', 5000, 'USD', 5000, 'USD', 0, 'buyer1')", params: [`pay-${s.id}`, s.id, NOW] },
    ]);
    await runHealthChecks(rt, NOW);
    const r = await report(db, s, NOW);
    expect(r.problems.map((p) => [p.kind, p.target, p.revenue])).toEqual([
      ["not_found", "/b", 5000],
      ["slow_page", "/shop", 0],
      ["not_found", "/a", 0],
    ]);
    expect(r.problems[1].text).toContain("main content time (LCP)");
    // The counters are gone, but speed is only looked at again a day later.
    await db.run("DELETE FROM speed_stats WHERE site_id = ?", [s.id]);
    await runHealthChecks(rt, NOW + 6 * HOUR);
    expect((await report(db, s, NOW + 6 * HOUR)).problems.map((p) => p.kind)).toContain("slow_page");
    await runHealthChecks(rt, NOW + 25 * HOUR);
    expect((await report(db, s, NOW + 25 * HOUR)).problems.map((p) => p.kind)).not.toContain("slow_page");
    // Without revenue, visits decide, and the order tells nothing.
    const hidden = await report(db, s, NOW + 25 * HOUR, false);
    expect(hidden.problems.map((p) => p.target)).toEqual(["/a", "/b"]);
    expect(hidden.problems[0]).not.toHaveProperty("revenue");

    expect(await ignoreProblem(db, s.id, { kind: "not_found", target: "/a", ignored: true })).toBe(true);
    expect(await ignoreProblem(db, s.id, { kind: "not_found", target: "/nope", ignored: true })).toBe(false);
    expect(await report(db, s, NOW + 25 * HOUR)).toMatchObject({ problems: [{ target: "/b" }], ignored: [{ target: "/a" }] });
    await deleteOldHealth(db, NOW + 400 * DAY);
    expect(n(await db.first("SELECT COUNT(*) AS n FROM health_problems WHERE site_id = ? AND ended_at IS NOT NULL", [s.id]))).toBe(0);
    expect(n(await db.first("SELECT COUNT(*) AS n FROM health_problems WHERE site_id = ?", [s.id]))).toBe(2);
    await db.close?.();
  });

  it("checks a few websites per run, those that waited longest first", async () => {
    const { db, rt } = await setup();
    for (let i = 0; i < 11; i++) await site(db);
    const ran = async () => n(await db.first("SELECT COUNT(*) AS n FROM health_runs"));
    await runHealthChecks(rt, NOW);
    expect(await ran()).toBe(8);
    await runHealthChecks(rt, NOW + 600_000);
    expect(await ran()).toBe(11);
    await db.close?.();
  });
});
const n = (r: unknown) => Number((r as { n: number }).n);

describe("the page's status", () => {
  it("is kept with the pageview, when it is one", async () => {
    const rt = await testRuntime();
    const s = await site(rt.db);
    const meta = { ip: "1.2.3.4", userAgent: "Mozilla/5.0 (Macintosh) Chrome/130.0", geo: null };
    for (const [i, status] of [404, "404", 99, 600, 404.5, undefined].entries()) {
      await ingestEvent(rt, { type: "pageview", websiteId: s.id, href: `https://shop.test/p${i}`, status }, meta);
    }
    const rows = await rt.db.all<{ status: number | null }>("SELECT status FROM events WHERE site_id = ? ORDER BY path", [s.id]);
    expect(rows.map((r) => r.status)).toEqual([404, null, null, null, null, null]);
  });
});

describe("who sees Site Health", () => {
  it("isn't on share links", async () => {
    const rt = await testRuntime();
    const s = await site(rt.db);
    const app = createApp(() => rt);
    expect((await app.request(`/api/share/${s.share_token}/stats/health`)).status).toBe(403);
  });
});
