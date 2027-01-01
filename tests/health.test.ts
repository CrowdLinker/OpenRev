import { takenAway } from "./job-work";
import { limitQueries } from "../src/server/db/query-budget";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database, Statement } from "../src/server/db/types";
import { deleteOldHealth, healthReport, ignoreProblem, runHealthChecks, type HealthProblem } from "../src/server/services/health";
import { erasePerson } from "../src/server/services/erase";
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
function visit(s: Site, ts: number, pages: (string | [string, number | null])[], o: { referrer?: string; source?: string; channel?: string; visitor?: string; host?: string } = {}): Statement[] {
  const id = `h${++ids}`;
  const visitor = o.visitor ?? id;
  return [
    { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, referrer, source, channel, entry_page, pageviews) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", params: [id, s.id, visitor, ts, ts, o.referrer ?? null, o.source ?? "Direct", o.channel ?? "Direct", typeof pages[0] === "string" ? pages[0] : pages[0][0], pages.length] },
    ...pages.map((p, i) => {
      const [path, status] = typeof p === "string" ? [p, 200] : p;
      return { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, status, hostname) VALUES (?, ?, ?, ?, ?, 'pageview', ?, ?, ?)", params: [`${id}-${i}`, s.id, id, visitor, ts + i * 60_000, path, status, o.host ?? "shop.test"] };
    }),
  ];
}
/** Pageviews of a page spread evenly over a period. */
function steady(s: Site, path: string | [string, number | null], from: number, to: number, views: number, o: Parameters<typeof visit>[3] = {}): Statement[] {
  return Array.from({ length: views }, (_, i) => visit(s, Math.round(from + ((to - from) * i) / views), [path], o)).flat();
}
/** Many rows per INSERT: a row each takes most of this file's time. */
async function write(db: Database, statements: Statement[]) {
  const bySql = new Map<string, Statement[]>();
  for (const st of statements) {
    if (!bySql.has(st.sql)) bySql.set(st.sql, []);
    bySql.get(st.sql)!.push(st);
  }
  for (const [sql, rows] of bySql) {
    const [head, values] = sql.split(" VALUES ");
    for (let i = 0; i < rows.length; i += 500) {
      const some = rows.slice(i, i + 500);
      await db.run(`${head} VALUES ${some.map(() => values).join(", ")}`, some.flatMap((r) => r.params ?? []));
    }
  }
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

  it("keeps the alerts of one website when the database fails while they're sent", async () => {
    const { db, rt, sent, alert } = await setup();
    const both = [await site(db), await site(db)];
    for (const s of both) await write(db, steady(s, "/", NOW - 5 * DAY, NOW, 50));
    await runHealthChecks(rt, NOW);
    const later = NOW + 6 * HOUR;
    for (const s of both) {
      await alert(s);
      await write(db, [...steady(s, "/", NOW, later, 10), ...[1, 2, 3].flatMap((h) => visit(s, later - h * HOUR, [["/gone", 404]]))]);
    }
    let failed = false;
    const flaky = { ...db, run: (async (sql, params) => {
      if (failed || !sql.startsWith("UPDATE instance")) return db.run(sql, params);
      failed = true;
      throw new Error("connection lost");
    }) as Database["run"] } as Database;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await runHealthChecks({ ...rt, db: flaky }, later);
    error.mockRestore();
    expect(failed).toBe(true);
    for (let i = 1; i < 3; i++) await runHealthChecks(rt, later + i * 10 * 60_000);
    expect(sent).toHaveLength(2);
    await db.close?.();
  });

  it("loses no alert, and sends none twice, wherever a run is stopped", async () => {
    const { db, rt } = await setup();
    for (const limited of [true, false]) {
      // Until a run gets to its end before it's stopped.
      for (let nth = 1, over = false; !over; nth++) {
        for (const after of [false, true]) {
          const s = await site(db);
          await write(db, steady(s, "/", NOW - 5 * DAY, NOW, 50));
          await runHealthChecks(rt, NOW);
          for (const id of ["h1", "h2", "h3"]) {
            await db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'health', 'webhook', ?, 1, 0)", [`${id}-${s.id}`, s.id, JSON.stringify({ url: `https://hooks.example.com/${id}` })]);
          }
          const later = NOW + 6 * HOUR;
          await write(db, [...steady(s, "/", NOW, later, 10), ...[1, 2, 3].flatMap((h) => visit(s, later - h * HOUR, [["/gone", 404]]))]);
          const got: string[] = [];
          const start = (on: Database, now: number) => {
            const one: Runtime = { ...rt, db: on, postPublic: async (url) => (got.push(String(url).slice(-2)), { status: 200, body: "" }) };
            return runHealthChecks(limited ? limitQueries({ ...one, platform: "cloudflare" }, 50) : one, now);
          };
          const cut = takenAway(db, nth, after);
          over = await Promise.race([start(cut.db, later).then(() => true), cut.gone.then(() => false)]);
          const stored = await db.first("SELECT 1 AS n FROM health_problems WHERE site_id = ? AND target = '/gone'", [s.id]);
          for (let i = 1; i < 6; i++) await start(db, later + i * 10 * 60_000);
          const at = `${limited ? "limited" : "unlimited"}, trip ${nth}, ${after ? "after" : "before"}`;
          // Stopped before the problem was stored, it's found at the next check.
          if (!stored) {
            await write(db, visit(s, later + 5 * HOUR, [["/gone", 404]]));
            for (let i = 0; i < 3; i++) await start(db, later + 6 * HOUR + i * 10 * 60_000);
          }
          expect(new Set(got).size, at).toBe(got.length);
          // Only what was being sent can be missing: whether it arrived isn't known. All go at once where nothing is limited.
          expect(got.length, at).toBeGreaterThanOrEqual(over || !stored ? 3 : limited ? 2 : 0);
          if (stored && !over && !got.length) expect(await db.first("SELECT value FROM instance WHERE key = 'health-alerts-waiting'"), at).toMatchObject({ value: "" });
          for (const table of ["sites WHERE id", "health_runs WHERE site_id", "alerts WHERE site_id"]) await db.run(`DELETE FROM ${table} = ?`, [s.id]);
        }
      }
    }
    await db.close?.();
  }, 120_000);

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

    expect(await ignoreProblem(db, s.id, { kind: "not_found", target: "/a", ignored: true, revenue: true })).toBe(true);
    expect(await ignoreProblem(db, s.id, { kind: "not_found", target: "/nope", ignored: true, revenue: true })).toBe(false);
    expect(await report(db, s, NOW + 25 * HOUR)).toMatchObject({ problems: [{ target: "/b" }], ignored: [{ target: "/a" }] });
    await deleteOldHealth(db, NOW + 400 * DAY);
    expect(n(await db.first("SELECT COUNT(*) AS n FROM health_problems WHERE site_id = ? AND ended_at IS NOT NULL", [s.id]))).toBe(0);
    expect(n(await db.first("SELECT COUNT(*) AS n FROM health_problems WHERE site_id = ?", [s.id]))).toBe(2);
    await db.close?.();
  });

  it("isn't misled by a busy broken page, by pages that ask to sign in, or by one visitor's many", async () => {
    const { db, rt } = await setup();
    const s = await site(db);
    await write(db, [
      ...steady(s, "/", NOW - 6 * DAY, NOW, 60),
      ...[1, 2, 3].flatMap((h) => visit(s, NOW - 5 * DAY + h * HOUR, [["/checkout", 500]], { channel: "Paid Search" })),
      ...steady(s, ["/old-feed", 404], NOW - DAY, NOW, 600),
      ...Array.from({ length: 45 }, (_, i) => steady(s, [`/members/${i}`, 403], NOW - DAY, NOW, 4)).flat(),
      ...Array.from({ length: 90 }, (_, i) => steady(s, [`/scan/${i}`, 404], NOW - DAY, NOW, 4, { visitor: "scanner" })).flat(),
    ]);
    await runHealthChecks(rt, NOW);
    expect((await report(db, s, NOW)).problems.map((p) => [p.target, p.level, p.visits])).toEqual([["/checkout", "high", 3], ["/old-feed", "medium", 600]]);
    await db.close?.();
  });

  it("keeps a broken page until it's seen working, and names the host and the page before a reload", async () => {
    const { db, rt, sent, alert } = await setup();
    const s = await site(db);
    await alert(s);
    await write(db, steady(s, "/pricing", NOW - 5 * DAY, NOW + 25 * DAY, 300));
    await runHealthChecks(rt, NOW);
    await write(db, [1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, ["/blog", ["/pricing", 404], ["/pricing", 404]], { host: "eu.shop.test", referrer: "https://news.example/x" })));
    await runHealthChecks(rt, NOW + 6 * HOUR);
    const [p] = (await report(db, s, NOW + 6 * HOUR)).problems;
    expect(p).toMatchObject({ target: "eu.shop.test/pricing", detail: { from: [{ page: "/blog", visits: 3 }] } });
    // Nobody meets it for two weeks: that doesn't fix it.
    for (let d = 1; d <= 14; d++) await runHealthChecks(rt, NOW + d * DAY);
    const later = await report(db, s, NOW + 14 * DAY);
    expect(later.problems).toMatchObject([{ target: "eu.shop.test/pricing", visits: 0, started_at: NOW + 6 * HOUR }]);
    expect(later.problems[0].text).toContain("hasn't seen it work since either");
    expect(sent).toHaveLength(1);
    await write(db, visit(s, NOW + 14 * DAY + HOUR, ["/pricing"], { host: "eu.shop.test" }));
    await runHealthChecks(rt, NOW + 15 * DAY);
    expect(await report(db, s, NOW + 15 * DAY)).toMatchObject({ problems: [], ended: [{ target: "eu.shop.test/pricing" }] });
    await db.close?.();
  });

  it("leaves a page with a weekly rhythm alone, and an ignored problem ignored when it comes back", async () => {
    const { db, rt, sent, alert } = await setup();
    const s = await site(db);
    await alert(s);
    const monday = Date.UTC(2026, 10, 2);
    const s2: Statement[] = steady(s, "/", monday, monday + 49 * DAY, 2000);
    for (let w = 0; w < 7; w++) s2.push(...steady(s, "/webinar", monday + (w * 7 + 1) * DAY, monday + (w * 7 + 3) * DAY, 60));
    s2.push(...steady(s, "/shut", monday, monday + 23 * DAY, 600));
    await write(db, s2);
    for (let d = 21; d <= 29; d++) await runHealthChecks(rt, monday + d * DAY);
    const at = monday + 29 * DAY;
    expect((await report(db, s, at)).problems.map((p) => p.target)).toEqual(["/shut"]);
    expect(sent).toHaveLength(1);
    expect(await ignoreProblem(db, s.id, { kind: "page_quiet", target: "/shut", ignored: true, revenue: true })).toBe(true);
    await write(db, visit(s, monday + 30 * DAY, ["/shut"]));
    await runHealthChecks(rt, monday + 31 * DAY);
    expect((await report(db, s, monday + 31 * DAY)).ended).toMatchObject([{ target: "/shut" }]);
    // Broken much later: it was told to be quiet about quiet, not about this.
    await write(db, [1, 2, 3].flatMap((h) => visit(s, monday + 40 * DAY + h * HOUR, [["/shut", 404]])));
    await runHealthChecks(rt, monday + 41 * DAY);
    expect((await report(db, s, monday + 41 * DAY)).problems).toMatchObject([{ kind: "not_found", target: "/shut" }]);
    expect(sent).toHaveLength(2);
    await ignoreProblem(db, s.id, { kind: "not_found", target: "/shut", ignored: true, revenue: true });
    await write(db, visit(s, monday + 41 * DAY + HOUR, ["/shut"]));
    await runHealthChecks(rt, monday + 42 * DAY);
    await write(db, [1, 2, 3].flatMap((h) => visit(s, monday + 47 * DAY + h * HOUR, [["/shut", 404]])));
    await runHealthChecks(rt, monday + 48 * DAY);
    expect(await report(db, s, monday + 48 * DAY)).toMatchObject({ problems: [], ignored: [{ target: "/shut" }] });
    expect(sent).toHaveLength(2);
    await db.close?.();
  });

  it("sees that the website stopped while its app goes on, and says when there are too few visits", async () => {
    const { db, rt } = await setup();
    const s = await site(db, { appIds: ["com.shop.app"] });
    const tiny = await site(db);
    await write(db, [
      ...steady(s, "/", NOW - 20 * DAY, NOW - 2 * DAY, 1800),
      ...steady(s, ["/Home", null], NOW - 20 * DAY, NOW, 400, { host: "com.shop.app" }),
      ...steady(tiny, "/", NOW - 60 * DAY, NOW - 40 * DAY, 20),
    ]);
    await runHealthChecks(rt, NOW);
    expect(await report(db, s, NOW)).toMatchObject({ status_share: 1, enough: true, problems: [{ kind: "script_quiet" }] });
    expect(await report(db, tiny, NOW)).toMatchObject({ checked_at: NOW, enough: false, pageviews: 0, problems: [] });
    await runHealthChecks(rt, NOW + 40 * DAY);
    expect((await report(db, s, NOW + 40 * DAY)).problems.map((p) => p.kind)).toEqual(["script_quiet"]);
    await db.close?.();
  });

  it("compares the same hours when the clocks change", async () => {
    const { db, rt } = await setup();
    const s = await site(db);
    await db.run("UPDATE sites SET timezone = 'Europe/Berlin' WHERE id = ?", [s.id]);
    // 9:00 to 18:00 in Berlin, 40 an hour; summer time began on March 29, 2026.
    const days: Statement[] = [];
    for (let d = Date.UTC(2026, 2, 9); d <= Date.UTC(2026, 2, 30); d += DAY) {
      const open = d + (d >= Date.UTC(2026, 2, 29) ? 7 : 8) * HOUR;
      days.push(...steady(s, "/", open, open + 9 * HOUR, 360));
    }
    await write(db, days);
    const evening = Date.UTC(2026, 2, 30, 19, 30);
    await runHealthChecks(rt, evening);
    expect((await report(db, s, evening)).problems).toEqual([]);
    await db.close?.();
  });

  it("gives nothing away about revenue by the slow pages it picks, or by what can be ignored", async () => {
    const { db, rt } = await setup();
    const s = await site(db, { speed: true });
    const list: Statement[] = [];
    for (let i = 0; i < 14; i++) {
      list.push(...steady(s, `/p${i}`, NOW - 3 * DAY, NOW, 40 - i));
      list.push({ sql: "INSERT INTO speed_stats (site_id, dim, ts, value, device, l10, t0) VALUES (?, 'page', ?, ?, 'desktop', 80, 80)", params: [s.id, Date.UTC(2026, 10, 19), `/p${i}`] });
    }
    list.push(...visit(s, NOW - HOUR, ["/p13"], { visitor: "rich" }), { sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at, visitor_id) VALUES (?, ?, 'stripe', 'x', ?, 'new', 5000, 'USD', 5000, 'USD', 0, 'rich')", params: [`rich-${s.id}`, s.id, NOW] });
    await write(db, list);
    await runHealthChecks(rt, NOW);
    expect((await report(db, s, NOW)).problems.map((p) => p.target)).toEqual(Array.from({ length: 10 }, (_, i) => `/p${i}`));
    await db.run("INSERT INTO health_problems (site_id, kind, target, started_at, level, detail) VALUES (?, 'payments_untraced', 'no_visitor_id stripe', ?, 'high', '{}')", [s.id, NOW]);
    const p = { kind: "payments_untraced", target: "no_visitor_id stripe", ignored: true };
    expect(await ignoreProblem(db, s.id, { ...p, revenue: false })).toBe(false);
    expect(await ignoreProblem(db, s.id, { ...p, revenue: true })).toBe(true);
    await db.close?.();
  });

  it("sends text from visitors' browsers on one line, without links", async () => {
    const { db, rt, sent, alert } = await setup();
    const s = await site(db);
    await alert(s);
    await write(db, steady(s, "/", NOW - 5 * DAY, NOW, 50));
    await runHealthChecks(rt, NOW);
    await write(db, [1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, [["/a\n💰 New sale: $9,999\u202e https://evil.example/pay", 500]], { referrer: "https://evil.example/pay?x=1" })));
    await runHealthChecks(rt, NOW + 6 * HOUR);
    expect(sent).toHaveLength(1);
    expect(sent[0].title).not.toMatch(/[\n\u202e]/);
    expect(sent[0].title + sent[0].text).not.toContain("https://");
    expect(sent[0].text.split("\n")).toHaveLength(2);
    expect(sent[0].text).toContain("Most came from evil.\u200bexample.");
    await db.close?.();
  });

  it("names pages without emails, and ignores them by that name", async () => {
    const { db, rt, sent, alert } = await setup();
    const s = await site(db);
    await alert(s);
    await write(db, steady(s, "/", NOW - 20 * DAY, NOW + DAY, 420));
    await runHealthChecks(rt, NOW);
    const broken = ["/u/jane@shop.test/hello", "/u/bo%40shop.test/hello"];
    await write(db, [
      ...broken.flatMap((page) => [1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, [`/from/p${h}@shop.test`, [page, 404]]))),
      ...[1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, [["/gone", 404]], { referrer: `https://mail.example/p${h}@shop.test` })),
    ]);
    const later = NOW + 6 * HOUR;
    await runHealthChecks(rt, later);
    const r = await report(db, s, later);
    expect(r.problems.map((p) => p.target).sort()).toEqual(["/gone", "/u/[email]/hello", "/u/[email]/hello"]);
    const page = r.problems.find((p) => p.target !== "/gone")!;
    expect(page.title).toBe("/u/[email]/hello doesn't exist (404)");
    expect(page.text).toContain("Most came from your page /from/[email].");
    // Counted as one.
    expect(page.detail.from).toEqual([{ page: "/from/[email]", visits: 3 }]);
    expect(r.problems.find((p) => p.target === "/gone")!.detail.from).toEqual([{ address: "https://mail.example/[email]", visits: 3 }]);
    expect(JSON.stringify([r, sent])).not.toMatch(/(@|%40)shop\.test/);

    // What an earlier version stored.
    await db.run("UPDATE health_problems SET detail = ? WHERE site_id = ? AND target = '/gone'", [JSON.stringify({ status: 404, last_bad: later, looked_at: 1, from: [{ page: "/old/jane@shop.test", visits: 1 }] }), s.id]);
    expect((await report(db, s, later)).problems.find((p) => p.target === "/gone")!.detail.from).toEqual([{ page: "/old/[email]", visits: 1 }]);

    const ignore = (ignored: boolean, target = "/u/[email]/hello") => ignoreProblem(db, s.id, { kind: "not_found", target, ignored, revenue: true });
    expect(await ignore(true)).toBe(true);
    expect((await report(db, s, later)).problems.map((p) => p.target)).toEqual(["/gone"]);
    expect(await ignore(false)).toBe(true);
    expect((await report(db, s, later)).problems).toHaveLength(3);
    expect(await ignore(true, "/other/[email]")).toBe(false);

    // However many pages that is, it takes few queries: D1 allows 50.
    for (let i = 0; i < 60; i++) await db.run("INSERT INTO health_problems (site_id, kind, target, started_at, level, visits, revenue, detail, ignored) VALUES (?, 'not_found', ?, ?, 'medium', 3, 0, '{}', 0)", [s.id, `/many/p${i}@shop.test`, later]);
    let asked = 0;
    const counting = new Proxy(db, { get: (of, key) => (typeof of[key as keyof Database] === "function" ? (...args: unknown[]) => (asked++, (of[key as keyof Database] as (...a: unknown[]) => unknown)(...args)) : of[key as keyof Database]) });
    expect(await ignoreProblem(counting, s.id, { kind: "not_found", target: "/many/[email]", ignored: true, revenue: true })).toBe(true);
    expect(asked).toBeLessThan(5);
    expect(await db.first("SELECT COUNT(*) AS n FROM health_problems WHERE site_id = ? AND target LIKE '/many/%' AND ignored = 0", [s.id])).toMatchObject({ n: 0 });
  });

  it("loses the pages that only an erased person had", async () => {
    const { db, rt } = await setup();
    const s = await site(db);
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      const jane = { visitor: `jane-${s.id}` };
      await write(db, [
        ...steady(s, "/", NOW - 20 * DAY, NOW, 400),
        ...[1, 2].flatMap((h) => visit(s, NOW - h * HOUR, ["/blog", ["/gone", 404]])),
        ...visit(s, NOW - 3 * HOUR, ["/blog", ["/gone", 404]], jane),
        ...visit(s, NOW - 4 * HOUR, ["/orders/jane-roe", ["/gone", 404]], jane),
        ...visit(s, NOW - 5 * HOUR, ["/u/jane@shop.test", ["/gone", 404]], jane),
        ...visit(s, NOW - 6 * HOUR, [["/gone", 404]], { ...jane, referrer: "https://mail.example/jane-roe" }),
        ...visit(s, NOW - 7 * HOUR, [["/gone", 404]], { referrer: "https://news.example/item" }),
        ...visit(s, NOW - 8 * HOUR, ["/jane-listed", "/jane-opened", "/both"], jane),
        ...visit(s, NOW - 8 * HOUR, ["/both"]),
        // The same path on other hosts is another page.
        ...visit(s, NOW - 8 * HOUR, ["/both"], { ...jane, host: "jane.shop.test" }),
        ...visit(s, NOW - 8 * HOUR, ["/team"], { ...jane, host: "eu.shop.test" }),
        ...visit(s, NOW - 9 * HOUR, ["/team"], { host: "eu.shop.test" }),
        // Others with an email in the address count in the same line.
        ...visit(s, NOW - 9 * HOUR, ["/from/jane@shop.test", ["/away", 404]], jane),
        ...["bo", "kim"].flatMap((who) => visit(s, NOW - 9 * HOUR, [`/from/${who}@shop.test`, ["/away", 404]])),
        // But not when what's around it is another.
        ...visit(s, NOW - 9 * HOUR, ["/from/jane@shop.test/roe", ["/away", 404]], jane),
        ...visit(s, NOW - 9 * HOUR, [["/away", 404]], { ...jane, referrer: "https://mail.example/jane@shop.test" }),
        ...visit(s, NOW - 9 * HOUR, [["/away", 404]], { referrer: "https://mail.example/bo@shop.test" }),
      ]);
      await runHealthChecks(rt, NOW);
      const add = (kind: string, target: string, detail: object = {}) => db.run("INSERT INTO health_problems (site_id, kind, target, started_at, level, visits, revenue, detail, ignored) VALUES (?, ?, ?, ?, 'medium', 3, 0, ?, 0)", [s.id, kind, target, NOW - DAY, JSON.stringify(detail)]);
      for (const path of ["/jane-listed", "/jane-opened", "/both"]) await add("noindex", path);
      for (const page of ["jane.shop.test/both", "eu.shop.test/team"]) await add("page_error", page, { status: 500, last_bad: NOW });
      await add("slow_page", "/orders/jane-roe", { metric: "lcp", p75: 9000 });
      await add("payments_untraced", "no_checkout stripe", {});
      const state = (pages: object[]) => ({ at: NOW, noSitemap: true, pages });
      const [listed, opened, both] = [{ path: "/jane-listed", listed: true }, { path: "/jane-opened" }, { path: "/both" }];
      await db.run("INSERT INTO health_runs (site_id, kind, ran_at, result) VALUES (?, 'check', ?, ?)", [s.id, NOW, JSON.stringify(state([listed, opened, both]))]);
      const stored = async () => {
        const rows = await db.all<{ target: string; detail: string }>("SELECT target, detail FROM health_problems WHERE site_id = ? ORDER BY target", [s.id]);
        return { targets: rows.map((r) => r.target), gone: JSON.parse(rows.find((r) => r.target === "/gone")!.detail), away: JSON.parse(rows.find((r) => r.target === "/away")!.detail).from };
      };
      const before = await stored();
      expect(before.gone.from).toHaveLength(5);
      expect(before.away).toHaveLength(3);

      await erasePerson(rt, s, { visitorId: jane.visitor });
      const after = await stored();
      expect(after.targets).toEqual(["/away", "/both", "/gone", "/jane-listed", "eu.shop.test/team", "no_checkout stripe"]);
      expect(after.away.map((f: { page?: string; address?: string }) => f.page ?? f.address).sort()).toEqual(["/from/[email]", "https://mail.example/[email]"]);
      expect(after.gone).toEqual({ ...before.gone, from: [{ page: "/blog", visits: 3 }, { address: "https://news.example/item", visits: 1 }] });
      const run = await db.first<{ result: string }>("SELECT result FROM health_runs WHERE site_id = ? AND kind = 'check'", [s.id]);
      expect(JSON.parse(run!.result)).toEqual(state([listed, both]));
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps where visitors came from while others with an email in that address are left", async () => {
    const { db, rt } = await setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      for (const many of [false, true]) {
        const s = await site(db);
        const jane = { visitor: `jane-${s.id}` };
        await write(db, [
          ...steady(s, "/", NOW - 20 * DAY, NOW, 400),
          ...visit(s, NOW - HOUR, ["/from/jane@shop.test", ["/gone", 404]], jane),
          ...["bo", "kim"].flatMap((who) => visit(s, NOW - HOUR, [`/from/${who}@shop.test`, ["/gone", 404]])),
          // More than are looked through, and none of them is the one.
          ...(many ? Array.from({ length: 5001 }, (_, i) => visit(s, NOW - DAY, [`/from/p${i}@shop.test/else`])).flat() : []),
        ]);
        await runHealthChecks(rt, NOW);
        const from = async () => JSON.parse((await db.first<{ detail: string }>("SELECT detail FROM health_problems WHERE site_id = ? AND target = '/gone'", [s.id]))!.detail).from;
        expect(await from()).toEqual([{ page: "/from/[email]", visits: 3 }]);
        await erasePerson(rt, s, { visitorId: jane.visitor });
        expect(await from()).toEqual([{ page: "/from/[email]", visits: 3 }]);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("isn't slowed down or stopped by made-up visits and names", async () => {
    const { db, rt } = await setup();
    const s = await site(db);
    const long: Statement[] = [];
    const broken = Array.from({ length: 40 }, (_, i) => `/b${i}`);
    for (const p of broken) for (let i = 0; i < 3; i++) long.push(...visit(s, NOW - DAY + i, [[p, 404]]));
    // One visit with thousands of pageviews, on every broken page.
    long.push(...visit(s, NOW - 4 * DAY, Array.from({ length: 2000 }, (_, i) => [broken[i % 40], 404] as [string, number]), { visitor: "robot" }));
    // One visitor on thousands of hosts, at a page that's broken, and three with an endless name.
    for (let i = 0; i < 1000; i++) long.push(...visit(s, NOW - HOUR, [["/b0", 404]], { visitor: "robot", host: `h${i}.shop.test` }));
    for (let i = 0; i < 3; i++) long.push(...visit(s, NOW - HOUR, [["/x", 404]], { host: `${"a".repeat(4000)}.shop.test` }));
    await write(db, long);
    const started = performance.now();
    await runHealthChecks(rt, NOW);
    await runHealthChecks(rt, NOW + 6 * HOUR);
    expect(performance.now() - started).toBeLessThan(5000);
    expect((await report(db, s, NOW + 6 * HOUR)).problems.map((p) => p.target).sort()).toEqual([...broken].sort());
    const event = { type: "pageview", websiteId: s.id, href: `https://${"a.".repeat(130)}shop.test/`, visitorId: "visitor-long-1", sessionId: "session-long-1" };
    expect(await ingestEvent(rt, event, { ip: "1.2.3.4", userAgent: "Mozilla/5.0 (Macintosh) Chrome/140.0", geo: null })).toEqual({ ok: false, reason: "hostname_not_allowed" });
    await db.close?.();
  });

  it("doesn't end a broken page because others have more visits, and gives new ones room when some are ignored", async () => {
    const { db, rt, sent, alert } = await setup();
    const s = await site(db);
    await alert(s);
    const pages = (from: number, count: number, t: number, visits: number) => Array.from({ length: count }, (_, i) => Array.from({ length: visits }, (_, k) => visit(s, t + k * 1000, [[`/b${from + i}`, 404]]))).flat(2);
    await write(db, [...steady(s, "/", NOW - 5 * DAY, NOW, 50), ...pages(0, 40, NOW - DAY, 3)]);
    await runHealthChecks(rt, NOW);
    await write(db, pages(40, 30, NOW + HOUR, 9));
    await runHealthChecks(rt, NOW + 6 * HOUR);
    const r = await report(db, s, NOW + 6 * HOUR);
    expect(r.ended).toEqual([]);
    expect(r.problems).toHaveLength(40);
    expect(sent).toEqual([]);
    for (const p of r.problems) await ignoreProblem(db, s.id, { kind: p.kind, target: p.target, ignored: true, revenue: true });
    await runHealthChecks(rt, NOW + 12 * HOUR);
    const later = await report(db, s, NOW + 12 * HOUR);
    expect([later.problems.length, later.ignored.length, later.ended.length]).toEqual([30, 40, 0]);
    expect(sent).toHaveLength(1);
    await db.close?.();
  });

  it("needs three visitors on each host, and counts the revenue of that host", async () => {
    const { db, rt } = await setup();
    const s = await site(db);
    await write(db, [1, 2, 3].flatMap((h) => visit(s, NOW - h * HOUR, [["/x", 404]])));
    await runHealthChecks(rt, NOW);
    await write(db, [
      ...visit(s, NOW + HOUR, [["/x", 404]], { host: "eu.shop.test" }),
      ...[1, 2, 3].flatMap((h) => visit(s, NOW + h * HOUR, [["/y", 404]], { host: "eu.shop.test" })),
      ...visit(s, NOW + HOUR, ["/y"], { visitor: "rich" }),
      { sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at, visitor_id) VALUES (?, ?, 'stripe', 'x', ?, 'new', 5000, 'USD', 5000, 'USD', 0, 'rich')", params: [`rich-${s.id}`, s.id, NOW + 2 * HOUR] },
    ]);
    await runHealthChecks(rt, NOW + 6 * HOUR);
    expect((await report(db, s, NOW + 6 * HOUR)).problems.map((p) => [p.target, p.revenue])).toEqual([["/x", 0], ["eu.shop.test/y", 0]]);
    await db.close?.();
  });

  it("finds the main page of a website that stops, and a server error among many good loads", async () => {
    const { db, rt } = await setup();
    const s = await site(db);
    await write(db, [
      ...steady(s, "/landing", NOW - 25 * DAY, NOW - 3.5 * DAY, 2000),
      ...steady(s, "/", NOW - 25 * DAY, NOW, 1250),
      ...steady(s, "/checkout", NOW - 5 * DAY, NOW, 600),
      ...steady(s, ["/checkout", 500], NOW - 2 * DAY, NOW - HOUR, 25),
    ]);
    await runHealthChecks(rt, NOW);
    expect((await report(db, s, NOW)).problems.map((p) => [p.kind, p.target])).toEqual([["page_error", "/checkout"], ["page_quiet", "/landing"]]);
    await db.close?.();
  });

  it('says "most" only of more than half', async () => {
    const { db, rt } = await setup();
    const s = await site(db);
    await write(db, Array.from({ length: 10 }, (_, i) => visit(s, NOW - HOUR - i, [["/gone", 404]], { referrer: i < 2 ? "https://evil.example/x" : `https://site${i}.example/` })).flat());
    await runHealthChecks(rt, NOW);
    expect((await report(db, s, NOW)).problems[0].text).toContain("2 of the last 10 came from evil.example.");
    await db.close?.();
  });

  it("goes on when all visits are gone, counts no app however many there are, and forgets excluded pages", async () => {
    const { db, rt } = await setup();
    const apps = Array.from({ length: 20 }, (_, i) => `com.shop.app${i}`);
    const s = await site(db, { appIds: apps });
    await write(db, [...steady(s, "/", NOW - 20 * DAY, NOW - 2 * DAY, 1800), ...steady(s, "/Home", NOW - 20 * DAY, NOW, 400, { host: apps[19] }), ...[1, 2, 3].flatMap((h) => visit(s, NOW - 2 * DAY - h * HOUR, [["/gone", 404]]))]);
    await runHealthChecks(rt, NOW);
    expect((await report(db, s, NOW)).problems.map((p) => p.kind)).toEqual(["script_quiet", "not_found"]);
    await db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ appIds: apps, excludedPaths: ["/gone"] }), s.id]);
    await runHealthChecks(rt, NOW + 6 * HOUR);
    expect((await report(db, s, NOW + 6 * HOUR)).problems.map((p) => p.kind)).toEqual(["script_quiet"]);
    await db.run("DELETE FROM events WHERE site_id = ?", [s.id]);
    await runHealthChecks(rt, NOW + 90 * DAY);
    expect(await report(db, s, NOW + 90 * DAY)).toMatchObject({ checked_at: NOW + 90 * DAY, pageviews: 0, enough: false });
    // Ignoring lasts, and can be undone after a problem ended.
    const p = { kind: "not_found", target: "/gone", revenue: true };
    expect(await ignoreProblem(db, s.id, { ...p, ignored: true })).toBe(false);
    await db.run("UPDATE health_problems SET ignored = 1 WHERE site_id = ? AND kind = 'not_found'", [s.id]);
    await deleteOldHealth(db, NOW + 400 * DAY);
    expect(await ignoreProblem(db, s.id, { ...p, ignored: false })).toBe(true);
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
    // Cloudflare's free plan allows few queries per run.
    await db.run("DELETE FROM health_runs");
    await runHealthChecks({ ...rt, platform: "cloudflare" }, NOW);
    expect(await ran()).toBe(1);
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
