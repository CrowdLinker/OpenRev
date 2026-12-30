import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { explainOldPayments } from "../src/server/services/match";
import { limitQueries, paidPlanFromEnv, queriesPerRunFromEnv, queriesLeft, writeTogether } from "../src/server/db/query-budget";
import type { Database, Statement } from "../src/server/db/types";
import { runScheduledAlerts } from "../src/server/services/alerts";
import { runScheduled } from "../src/server/services/scheduler";
import { testDb, testRuntime } from "./helpers";
import { giveWork } from "./job-work";
import { makeWeeks, MONDAY } from "./weekly-data";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Five past eight, when the digests go out. */
const T = Date.UTC(2026, 3, 13, 8, 5);

/** Counts what D1 would count, apart from the code under test. */
function counted(db: Database) {
  const seen = { n: 0 };
  const spy = <K extends "all" | "first" | "run" | "batch">(k: K) =>
    ((...args: unknown[]) => {
      seen.n++;
      return (db[k] as (...a: unknown[]) => unknown)(...args);
    }) as Database[K];
  // As on D1: what's read at once is one query.
  const reads = async (list: Statement[]) => {
    seen.n++;
    const rows = [];
    for (const { sql, params } of list) rows.push(await db.all(sql, params));
    return rows;
  };
  return { seen, db: { ...db, all: spy("all"), first: spy("first"), run: spy("run"), batch: spy("batch"), reads } as Database };
}

async function fill(db: Database, websites: number) {
  const settings = JSON.stringify({ speed: true, replay: { enabled: true }, siteCheck: true, uptime: true, errors: true });
  for (let i = 0; i < websites; i++) {
    const s = `s${i}`;
    const rows: Statement[] = [
      { sql: "INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES (?, ?, 'Shop', 'UTC', 'USD', ?, 0, ?)", params: [s, `shop${i}.test`, settings, `share-token-${i}`] },
      { sql: "INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'digest', 'webhook', ?, 1, 0)", params: [`d${i}`, s, JSON.stringify({ url: "https://hooks.test/x", hour: 8 })] },
      { sql: "INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'health', 'webhook', ?, 1, 0)", params: [`h${i}`, s, JSON.stringify({ url: "https://hooks.test/x" })] },
    ];
    for (let k = 0; k < 30; k++) {
      // Half of the visits are older than RETENTION_DAYS below.
      const at = k % 2 ? T - 3 * HOUR : T - 40 * DAY;
      const id = `${s}-${k}`;
      rows.push(
        { sql: "INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, ?, ?, 1)", params: [s, `v${k}`, at, at] },
        { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, entry_page, hostname, pageviews) VALUES (?, ?, ?, ?, ?, 'x', 'Direct', '/', ?, 1)", params: [id, s, `v${k}`, at, at, `shop${i}.test`] },
        { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, status, hostname) VALUES (?, ?, ?, ?, ?, 'pageview', ?, ?, ?)", params: [id, s, id, `v${k}`, at, `/p${k % 6}`, k % 6 < 2 ? 404 : 200, `shop${i}.test`] },
        { sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at) VALUES (?, ?, 'stripe', ?, ?, 'new', 100, 'USD', 100, 'USD', 0)", params: [id, s, id, T - HOUR] },
      );
      // An error that all of them had lately: then there are enough for Site Health to compare who bought.
      rows.push({ sql: "INSERT INTO error_visits (site_id, error, session_id, page, visitor_id, ts) VALUES (?, 'e', ?, '/p1', ?, ?)", params: [s, id, `v${k}`, T - 3 * HOUR] });
      rows.push({ sql: "INSERT INTO heat_views (session_id, view_id, site_id, visitor_id, path, device, day, ts, data) VALUES (?, 'view-1', ?, ?, ?, 'desktop', ?, ?, '{\"depth\":3}')", params: [id, s, `v${k}`, `/p${k}`, Math.floor(at / DAY) * DAY, at] });
      // A success page that said who paid, after the payment came in.
      if (k % 10 === 1) {
        rows.push({ sql: "INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)", params: [s, `ref-${id}`, `v${k}`, id, T - HOUR] });
        rows.push({ sql: "UPDATE payments SET ref = ? WHERE id = ?", params: [`ref-${id}`, id] });
      }
    }
    rows.push({ sql: "INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, loads, left_out, different, shared) VALUES (?, ?, 'e', '/p1', '', 'error', 'x', '', 15, 0, 0, 1)", params: [s, new Date(T).toISOString().slice(0, 10)] });
    await db.batch(rows);
  }
}

describe("the scheduled jobs within D1's limit of queries", () => {
  afterEach(() => vi.restoreAllMocks());

  const offline = () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).startsWith("https://hooks.test/")) return new Response("ok");
      // The daily look: health-check.test.ts has what it does, and how many queries that takes.
      if (String(url).endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow: /");
      if (String(url).startsWith("https://api.resend.com/")) return Response.json({ id: "x" });
      throw new Error("no network in tests");
    });
    return vi.spyOn(console, "error").mockImplementation(() => {});
  };
  const cloudflare = async (db: Database, limit: number, config: Partial<Runtime["config"]> = {}) => {
    const rt = await testRuntime({ ...db, limitedQueries: true });
    return limitQueries({ ...rt, platform: "cloudflare", config: { ...rt.config, ...config } }, limit);
  };

  for (const websites of [1, 10]) {
    it(`does everything within 50 queries a run, with ${websites} ${websites === 1 ? "website" : "websites"}`, async () => {
      const errors = offline();
      const base = await testDb();
      await fill(base, websites);
      await giveWork(base);
      // Not so old that the clean-up takes it first.
      await base.run("INSERT INTO heat_views (session_id, view_id, site_id, visitor_id, path, device, day, ts, data) VALUES ('y', 'v', 's0', 'v', '/', 'desktop', 0, ?, '{}')", [T - 10 * DAY]);
      const { db, seen } = counted(base);
      const ran = new Set<string>();
      const counts: number[] = [];
      const start = async (at: number) => {
        seen.n = 0;
        for (const name of await runScheduled(await cloudflare(db, 50, { retentionDays: 30 }), at)) ran.add(name.replace(/:.*/, ""));
        counts.push(seen.n);
      };
      // In a new database everything is due at once. None starves: each had its turn within a few hours.
      const hours = websites === 1 ? 2 : 5;
      for (let i = 0; i < hours * 6; i++) await start(T + i * 10 * MIN);
      expect([...ran].sort()).toEqual(
        ["ads", "alert-secrets", "alerts", "checkout-hints", "cleanup", "crawler-lists", "errors", "explain-payments", "fx-rates", "health", "heatmaps", "installs", "replay", "retention", "search-console", "site-check", "social", "speed-rates", "uptime"].sort(),
      );
      for (let i = hours * 6; i < 144; i++) await start(T + i * 10 * MIN);
      expect(Math.max(...counts)).toBeLessThanOrEqual(50);
      // And what was cut short was finished.
      const left = async (sql: string) => Number((await base.first<{ n: number }>(sql))!.n);
      expect(await left("SELECT COUNT(*) AS n FROM payments WHERE last_session_id IS NULL AND match_reason IS NULL")).toBe(0);
      expect(await left("SELECT COUNT(*) AS n FROM payments WHERE match_method = 'success_page'")).toBe(3 * websites);
      expect(await left(`SELECT COUNT(*) AS n FROM sessions WHERE started_at < ${T - 30 * DAY}`)).toBe(0);
      expect(await left(`SELECT COUNT(*) AS n FROM events WHERE ts < ${T - 30 * DAY}`)).toBe(0);
      expect(await left(`SELECT COUNT(*) AS n FROM heat_views WHERE ts < ${T - 30 * DAY}`)).toBe(0);
      expect(await left("SELECT COUNT(*) AS n FROM health_runs WHERE result IS NOT NULL")).toBe(3 * websites + 3);
      // The one with the most queries of Site Health is among them: `with` is there once visitors were compared.
      expect(await left(`SELECT COUNT(*) AS n FROM health_problems WHERE kind = 'script_error' AND detail LIKE '%"with":%'`)).toBe(websites);
      expect(errors.mock.calls.filter(([m]) => String(m).startsWith("[openrev] scheduled job"))).toEqual([]);
      await base.close?.();
    }, 120_000);
  }

  /** D1 refuses what's above the limit. */
  function strict(db: Database) {
    const c = counted(db);
    const guard = <K extends "all" | "first" | "run" | "batch" | "reads">(k: K) =>
      ((...args: unknown[]) => (c.seen.n >= 50 ? (c.seen.n++, Promise.reject(new Error("Too many API requests"))) : (c.db[k] as (...a: unknown[]) => unknown)(...args))) as Database[K];
    return { seen: c.seen, db: { ...c.db, all: guard("all"), first: guard("first"), run: guard("run"), batch: guard("batch"), reads: guard("reads") } as Database };
  }

  it("sends every digest once a day, however many there are for one hour, and checks every website for spikes", async () => {
    offline();
    const base = await testDb();
    await fill(base, 20);
    // The costliest: a KPI goal, and a second email for a member who may not see revenue.
    for (const [id, revenue] of [["a", 1], ["b", 0]] as const) {
      await base.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [id, `${id}@shop.test`]);
      await base.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('s7', ?, 'viewer', ?, 0)", [id, revenue]);
    }
    await base.run("UPDATE sites SET settings = ? WHERE id = 's7'", [JSON.stringify({ kpiGoal: "signup" })]);
    await base.run("UPDATE alerts SET channel = 'email', config = ? WHERE id = 'd7'", [JSON.stringify({ email: "a@shop.test,b@shop.test", hour: 8 })]);
    for (let i = 0; i < 20; i++) await base.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'traffic_spike', 'webhook', ?, 1, 0)", [`t${i}`, `s${i}`, JSON.stringify({ url: "https://hooks.test/x", minVisitors: 5 })]);
    // Made at noon for eight: it begins tomorrow.
    await base.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES ('new', 's0', 'digest', 'webhook', ?, 1, ?)", [JSON.stringify({ url: "https://hooks.test/x", hour: 8 }), T + 4 * HOUR]);
    // 20 visitors at once on every website.
    for (let i = 0; i < 20; i++) for (let k = 0; k < 20; k++) await base.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, entry_page, pageviews) VALUES (?, ?, ?, ?, ?, 'spike', 'Direct', '/', 1)", [`spike${i}-${k}`, `s${i}`, `w${k}`, T - 30 * MIN, T - 30 * MIN]);
    const { db, seen } = strict(base);
    for (let i = 0; i < 6 * 15; i++) {
      seen.n = 0;
      const rt = await cloudflare(db, 50);
      await runScheduled({ ...rt, config: { ...rt.config, resendApiKey: "k", emailFrom: "openrev@shop.test" } }, T + i * 10 * MIN);
      expect(seen.n).toBeLessThanOrEqual(50);
    }
    const sent = await base.all<{ alert_id: string; status: string }>("SELECT alert_id, status FROM alert_history ORDER BY alert_id");
    expect(sent.filter((r) => r.status !== "sent")).toEqual([]);
    expect(sent.map((r) => r.alert_id).filter((id) => id.startsWith("d")).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `d${i}`).sort());
    expect(sent.map((r) => r.alert_id)).not.toContain("new");
    // A check that comes later still looks at its own hour.
    expect(new Set(sent.map((r) => r.alert_id).filter((id) => id.startsWith("t"))).size).toBe(20);
    await base.close?.();
  }, 120_000);

  it("takes no more for the costliest weekly digest than the job keeps for one", async () => {
    offline();
    const base = await testDb();
    // A week that sold more than the one before, so that the source's earlier weeks are looked up too.
    const sale = { source: "Google", amount: 5000 };
    const site = await makeWeeks(base, { sales: [{ ...sale, week: 0, n: 12 }, { ...sale, week: 1, n: 5 }, ...[2, 3, 4, 5].map((week) => ({ ...sale, week, n: 3 })), { week: 0, source: null, n: 2, amount: 100 }], visits: [{ week: 0, source: "Google", n: 60 }, { week: 1, source: "Google", n: 60 }] });
    await base.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ kpiGoal: "signup" }), site.id]);
    for (const [id, revenue] of [["a", 1], ["b", 0]] as const) {
      await base.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [id, `${id}@shop.test`]);
      await base.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, 'viewer', ?, 0)", [site.id, id, revenue]);
    }
    await base.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES ('w', ?, 'digest', 'email', ?, 1, 0)", [site.id, JSON.stringify({ email: "a@shop.test,b@shop.test", hour: 8, frequency: "weekly" })]);
    const { db, seen } = counted(base);
    await runScheduledAlerts(await cloudflare(db, 50, { resendApiKey: "re_x", emailFrom: "openrev@shop.test" }), MONDAY);
    const sent = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith("https://api.resend.com/")).map(([, init]) => String(init?.body));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("best week for Google in");
    expect(seen.n).toBeLessThanOrEqual(34);
    await base.close?.();
  });

  it("sends evening digests after midnight if need be, about the day they're for, and once", async () => {
    offline();
    const base = await testDb();
    await fill(base, 8);
    await base.run("UPDATE alerts SET config = ? WHERE type = 'digest'", [JSON.stringify({ url: "https://hooks.test/x", hour: 23 })]);
    const { db, seen } = strict(base);
    for (let i = 0; i < 6 * 40; i++) {
      seen.n = 0;
      await runScheduled(await cloudflare(db, 50), T + 14 * HOUR + i * 10 * MIN);
    }
    // Two evenings, the 13th and the 14th; both are about the day before.
    const sent = await base.all<{ alert_id: string; message: string }>("SELECT alert_id, message FROM alert_history WHERE alert_id LIKE 'd%'");
    expect(sent.filter((r) => r.message.includes("2026-04-12"))).toHaveLength(8);
    expect(sent.filter((r) => r.message.includes("2026-04-13"))).toHaveLength(8);
    expect(sent).toHaveLength(16);
    await base.close?.();
  }, 60_000);

  it("isn't stopped by a damaged alert, nor by a digest whose reports fail every time", async () => {
    offline();
    for (const limit of [50, Infinity]) {
      const base = await testDb();
      await fill(base, 6);
      await base.run("UPDATE alerts SET config = '{' WHERE id = 'd1'");
      await base.run("UPDATE sites SET timezone = 'Mars/Base' WHERE id = 's2'");
      // Costly first, and then it fails.
      await base.run("UPDATE sites SET settings = ? WHERE id = 's0'", [JSON.stringify({ kpiGoal: "signup" })]);
      const { db, seen } = strict(base);
      const failing = { ...db, all: (sql: string, params?: never[]) => (params?.includes("s0" as never) && /GROUP BY/.test(sql) ? (seen.n += 10, Promise.reject(new Error("exceeded its CPU time limit"))) : db.all(sql, params)) } as Database;
      for (let i = 0; i < 18; i++) {
        seen.n = limit === 50 ? 0 : -1e9;
        await runScheduled(limit === 50 ? await cloudflare(failing, 50) : { ...(await testRuntime(failing)), platform: "node" }, T + i * 10 * MIN);
      }
      const sent = await base.all<{ alert_id: string }>("SELECT alert_id FROM alert_history WHERE status = 'sent' AND alert_id LIKE 'd%' ORDER BY alert_id");
      expect(sent.map((r) => r.alert_id), String(limit)).toEqual(["d3", "d4", "d5"]);
      await base.close?.();
    }
  }, 60_000);

  it("doesn't take a digest for late whose hour was changed after it, or that was off then", async () => {
    offline();
    const db = await testDb();
    await fill(db, 1);
    const rt = await testRuntime(db);
    const app = createApp(() => rt);
    let cookie = "";
    const call = async (path: string, method: string, body: object) => {
      vi.useFakeTimers({ now: T + 3 * HOUR, toFake: ["Date"] });
      try {
        const res = await app.fetch(new Request(`https://o.test${path}`, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) }));
        expect(res.status, await res.clone().text()).toBeLessThan(300);
        cookie ||= res.headers.get("set-cookie")?.split(";")[0] ?? "";
      } finally {
        vi.useRealTimers();
      }
    };
    await call("/api/auth/signup", "POST", { email: "a@shop.test", password: "supersecret", name: "A" });
    const patch = (body: object) => call("/api/sites/s0/alerts/d0", "PATCH", body);
    const sent = async () => (await db.all("SELECT id FROM alert_history WHERE alert_id = 'd0'")).length;
    const at = async (ts: number) => runScheduledAlerts(await cloudflare(db, 50), ts);
    await patch({ enabled: false });
    await patch({ enabled: true });
    await at(T + 4 * HOUR);
    expect(await sent()).toBe(0);
    await at(T + DAY);
    expect(await sent()).toBe(1);
    // Another address changes nothing about when it's due.
    await db.run("DELETE FROM jobs WHERE name LIKE 'digest%'");
    await patch({ config: { url: "https://hooks.test/y", hour: 8 } });
    await at(T + 4 * HOUR);
    expect(await sent()).toBe(2);
    await db.close?.();
  });

  it("is about the right day also when the clocks change", async () => {
    offline();
    for (const [hour, now, day] of [
      // New York: Saturday's at 23:00, sent on Sunday after the hour that comes twice. Then one for Sunday's midnight, after the hour that's missing.
      [23, Date.UTC(2026, 10, 1, 8, 5), "2026-10-30"],
      [0, Date.UTC(2026, 2, 8, 8, 5), "2026-03-07"],
    ] as const) {
      const db = await testDb();
      await fill(db, 1);
      await db.run("UPDATE sites SET timezone = 'America/New_York'");
      await db.run("UPDATE alerts SET config = ? WHERE id = 'd0'", [JSON.stringify({ url: "https://hooks.test/x", hour })]);
      await runScheduledAlerts(await cloudflare(db, 50), now);
      expect((await db.first<{ message: string }>("SELECT message FROM alert_history WHERE alert_id = 'd0'"))?.message).toContain(day);
      await db.close?.();
    }
  });

  it("reports a spike in each of two hours when the first check comes late", async () => {
    offline();
    const db = await testDb();
    await fill(db, 1);
    await db.run("DELETE FROM alerts");
    for (let i = 0; i < 25; i++) await db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, 's0', 'traffic_spike', 'webhook', ?, 1, 0)", [`t${String(i).padStart(2, "0")}`, JSON.stringify({ url: "https://hooks.test/x", minVisitors: 5 })]);
    for (const h of [0, 1]) for (let k = 0; k < 9; k++) await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, entry_page, pageviews) VALUES (?, 's0', ?, ?, ?, ?, 'Direct', '/', 1)", [`h${h}-${k}`, `h${h}-${k}`, T - 30 * MIN + h * HOUR, T, `source${h}`]);
    // 25 alerts, a few per run: the last ones look at the first hour in the second.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const at of [T, ...Array.from({ length: 13 }, (_, i) => T + HOUR + i * 4 * MIN)]) {
        vi.setSystemTime(at);
        await runScheduledAlerts(await cloudflare(db, 50), at);
      }
    } finally {
      vi.useRealTimers();
    }
    const n = async (source: string) => (await db.all("SELECT DISTINCT alert_id FROM alert_history WHERE message LIKE ?", [`%${source}%`])).length;
    expect([await n("source0"), await n("source1")]).toEqual([25, 25]);
    await db.close?.();
  });

  it("sends news from Site Health to everyone, in the next runs if need be", async () => {
    offline();
    const base = await testDb();
    await fill(base, 1);
    await base.run("DELETE FROM alerts WHERE type = 'digest'");
    for (let i = 1; i < 25; i++) await base.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, 's0', 'health', 'webhook', ?, 1, 0)", [`h${i}`, JSON.stringify({ url: "https://hooks.test/x" })]);
    const { db, seen } = strict(base);
    await runScheduled(await testRuntime(base), T);
    for (let k = 0; k < 5; k++) await base.batch([
      { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, entry_page, pageviews) VALUES (?, 's0', ?, ?, ?, 'x', 'Direct', '/gone', 1)", params: [`g${k}`, `g${k}`, T + HOUR, T + HOUR] },
      { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, status, hostname) VALUES (?, 's0', ?, ?, ?, 'pageview', '/gone', 404, 'shop0.test')", params: [`g${k}`, `g${k}`, `g${k}`, T + HOUR] },
    ]);
    for (let i = 0; i < 24; i++) {
      seen.n = 0;
      await runScheduled(await cloudflare(db, 50), T + 7 * HOUR + i * 10 * MIN);
    }
    const sent = await base.all<{ alert_id: string }>("SELECT alert_id FROM alert_history WHERE status = 'sent'");
    expect(sent.map((r) => r.alert_id).sort()).toEqual(Array.from({ length: 25 }, (_, i) => `h${i}`).sort());
    await base.close?.();
  }, 60_000);

  it("starts first what waited longest, and lets two runs at once do each job once", async () => {
    offline();
    const base = await testDb();
    await fill(base, 1);
    // The digest takes what a run on the Free plan should take, so it stays alone.
    expect(await runScheduled(await cloudflare(base, 50), T)).toEqual(["alerts:493352"]);
    const second = await runScheduled(await cloudflare(base, 50), T + 10 * MIN);
    expect(second[0]).toBe("fx-rates");
    expect(second).not.toContain("cleanup");
    // Skipped until now, so before anything that ran in the others.
    const order: string[] = [];
    for (let i = 2; i < 9; i++) order.push(...(await runScheduled(await cloudflare(base, 50), T + i * 10 * MIN)));
    expect(order).toContain("cleanup");
    const heavy = order.filter((name) => ["cleanup", "health", "site-check"].includes(name));
    expect(new Set(heavy).size).toBe(heavy.length);
    const [a, b] = await Promise.all([runScheduled(await cloudflare(base, 1000), T + 2 * DAY), runScheduled(await cloudflare(base, 1000), T + 2 * DAY)]);
    expect(a.filter((name) => b.includes(name))).toEqual([]);
    expect([...a, ...b]).toContain("cleanup");
    await base.close?.();
  });

  it("keeps the runs of a small website short", async () => {
    offline();
    const base = await testDb();
    await fill(base, 1);
    await base.run("DELETE FROM payments WHERE ref IS NULL");
    const { db, seen } = counted(base);
    const trips: number[] = [];
    for (let i = 0; i < 288; i++) {
      seen.n = 0;
      await runScheduled(await cloudflare(db, 50), T + i * 10 * MIN);
      if (i >= 144) trips.push(seen.n);
    }
    // The second day: the digest, four health checks, the daily look, the clean-up. Asking whether the website is up is in
    // each run, with a few queries.
    expect(Math.max(...trips)).toBeLessThanOrEqual(16);
    expect(trips.filter((n) => n > 10).length).toBeLessThanOrEqual(14);
    await base.close?.();
  }, 60_000);

  it("sends what is read at once as one query, and one that fails alone", async () => {
    const base = await testDb();
    const { db, seen } = counted(base);
    const rt = await cloudflare(db, 50);
    const left = queriesLeft(rt);
    const one = async (n: number) => (await rt.db.first<{ n: number }>("SELECT ? AS n", [n]))!.n;
    const deep = async () => [await one(4), await one(5)];
    expect(await Promise.all([one(1), rt.db.all("SELECT 2 AS n"), deep(), rt.db.first("SELECT 1 AS n WHERE 1 = 0")])).toEqual([1, [{ n: 2 }], [4, 5], null]);
    expect(seen.n).toBe(2);
    expect(left - queriesLeft(rt)).toBe(2);
    const some = await Promise.allSettled([one(1), rt.db.all("SELECT * FROM nothing"), one(3)]);
    expect(some.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    await base.close?.();
  });

  it("finds the same reasons for old payments when it looks at several at once", async () => {
    const answers = async (once: boolean) => {
      const base = await testDb();
      await fill(base, 2);
      await base.run("DELETE FROM payments");
      // Each customer's first sale, renewals and a refund, mixed with the others'.
      for (let i = 0; i < 60; i++) {
        const [c, type] = [i % 12, i < 12 ? "new" : i < 48 ? "renewal" : "refund"];
        await base.run(
          "INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, created_at, ts, customer_id, subscription_id, origin) VALUES (?, ?, 'stripe', ?, ?, ?, 'USD', 9, 'USD', 0, ?, ?, ?, ?)",
          [`p${i}`, `s${c % 2}`, `r${i}`, type, type === "refund" ? -900 : 900, T - 40 * DAY + i * HOUR, c % 3 ? `c${c}` : null, c % 4 ? `u${c}` : null, c === 5 && !i ? "no_checkout" : null],
        );
      }
      const { db, seen } = counted(base);
      const trips: number[] = [];
      for (let i = 0; i < 40; i++) {
        seen.n = 0;
        await explainOldPayments(once ? await cloudflare(db, 50) : await testRuntime(base));
        trips.push(seen.n);
      }
      const rows = await base.all("SELECT id, match_reason, match_method, last_session_id FROM payments ORDER BY id");
      await base.close?.();
      return { rows, trips };
    };
    const [one, several] = [await answers(false), await answers(true)];
    expect(several.rows).toEqual(one.rows);
    expect(several.rows.every((r) => r.match_reason)).toBe(true);
    expect(new Set(several.rows.map((r) => r.match_reason)).size).toBeGreaterThan(1);
    expect(Math.max(...several.trips)).toBeLessThanOrEqual(20);
  });

  it("cleans up in one query, and the rest too when one part fails", async () => {
    const base = await testDb();
    const { db, seen } = counted({ ...base, limitedQueries: true });
    const clean = (table: string) =>
      writeTogether(db, async (d) => {
        await d.run("DELETE FROM salts WHERE day < ?", ["2021"]);
        await d.run(`DELETE FROM ${table}`);
        await d.batch([{ sql: "DELETE FROM invite_sends WHERE ts < 5" }]);
      });
    await base.run("INSERT INTO salts (day, salt) VALUES ('2020-01-01', 'x')");
    await clean("auth_sessions");
    expect(seen.n).toBe(1);
    expect(await base.all("SELECT day FROM salts")).toEqual([]);
    await base.run("INSERT INTO salts (day, salt) VALUES ('2020-01-01', 'x')");
    await base.run("INSERT INTO invite_sends (id, user_id, ts) VALUES ('i', 'u', 1)");
    await expect(clean("nothing")).rejects.toThrow();
    expect(await base.all("SELECT day FROM salts")).toEqual([]);
    expect(await base.all("SELECT id FROM invite_sends")).toEqual([]);
    await base.close?.();
  });

  it("writes nothing for jobs that aren't due", async () => {
    offline();
    const { db, seen } = counted(await testDb());
    const rt = { ...(await testRuntime(db)), platform: "node" as const };
    await runScheduled(rt, T);
    seen.n = 0;
    expect(await runScheduled(rt, T + 1000)).toEqual([]);
    expect(seen.n).toBe(1);
    await db.close?.();
  });

  it("says once a day that RAW_MAX_GB needs more queries, and does without it", async () => {
    const errors = offline();
    const db = await testDb();
    await fill(db, 1);
    const said = () => errors.mock.calls.filter(([m]) => String(m).includes("RAW_MAX_GB does nothing")).length;
    for (let i = 0; i < 4; i++) expect(await runScheduled(await cloudflare(db, 50, { rawMaxGb: 1, retentionDays: 30 }), T + i * 10 * MIN)).not.toContain("rollups");
    expect(said()).toBe(1);
    // Old visits don't wait for totals that nobody makes.
    expect(await db.all("SELECT id FROM sessions WHERE started_at < ?", [T - 30 * DAY])).toEqual([]);
    for (let i = 0; i < 6; i++) await runScheduled(await cloudflare(db, 50, { rawMaxGb: 1 }), T + 25 * HOUR + i * 10 * MIN);
    expect(said()).toBe(2);
    expect(await runScheduled(await cloudflare(db, 1000, { rawMaxGb: 1 }), T + 27 * HOUR)).toEqual(expect.arrayContaining(["rollups", "make-room"]));
    await db.close?.();
  });

  it("reads the limit from D1_QUERIES_PER_RUN", () => {
    expect(queriesPerRunFromEnv(undefined)).toBe(50);
    expect([paidPlanFromEnv(undefined), paidPlanFromEnv("50"), paidPlanFromEnv("1000"), paidPlanFromEnv("", 5)]).toEqual([false, false, true, true]);
    expect(queriesPerRunFromEnv("")).toBe(50);
    expect(queriesPerRunFromEnv("many")).toBe(50);
    // Fewer than Cloudflare ever gives would stop jobs for good.
    expect(queriesPerRunFromEnv("10")).toBe(50);
    expect(queriesPerRunFromEnv("1000")).toBe(1000);
    // RAW_MAX_GB needs the Paid plan.
    expect(queriesPerRunFromEnv(undefined, 5)).toBe(1000);
    expect(queriesPerRunFromEnv("50", 5)).toBe(50);
  });

  it("counts a batch as one query, and nothing without a limit", async () => {
    const db = await testDb();
    const plain = await testRuntime(db);
    expect(queriesLeft(plain)).toBe(Infinity);
    const rt = limitQueries(plain, 50);
    const before = queriesLeft(rt);
    await rt.db.batch([{ sql: "DELETE FROM jobs" }, { sql: "DELETE FROM salts" }]);
    await rt.db.batch([]);
    await rt.db.all("SELECT 1");
    expect(before - queriesLeft(rt)).toBe(2);
    await db.close?.();
  });
});
