import { afterEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import { limitQueries, queriesPerRunFromEnv, queriesLeft } from "../src/server/db/query-budget";
import type { Database, Statement } from "../src/server/db/types";
import { runScheduledAlerts } from "../src/server/services/alerts";
import { runScheduled } from "../src/server/services/scheduler";
import { testDb, testRuntime } from "./helpers";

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
  return { seen, db: { ...db, all: spy("all"), first: spy("first"), run: spy("run"), batch: spy("batch") } as Database };
}

async function fill(db: Database, websites: number) {
  const settings = JSON.stringify({ speed: true, replay: { enabled: true } });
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
      // A success page that said who paid, after the payment came in.
      if (k % 10 === 1) {
        rows.push({ sql: "INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)", params: [s, `ref-${id}`, `v${k}`, id, T - HOUR] });
        rows.push({ sql: "UPDATE payments SET ref = ? WHERE id = ?", params: [`ref-${id}`, id] });
      }
    }
    await db.batch(rows);
  }
}

describe("the scheduled jobs within D1's limit of queries", () => {
  afterEach(() => vi.restoreAllMocks());

  const offline = () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).startsWith("https://hooks.test/")) return new Response("ok");
      throw new Error("no network in tests");
    });
    return vi.spyOn(console, "error").mockImplementation(() => {});
  };
  const cloudflare = async (db: Database, limit: number, config: Partial<Runtime["config"]> = {}) => {
    const rt = await testRuntime(db);
    return limitQueries({ ...rt, platform: "cloudflare", config: { ...rt.config, ...config } }, limit);
  };

  for (const websites of [1, 10]) {
    it(`does everything within 50 queries a run, with ${websites} ${websites === 1 ? "website" : "websites"}`, async () => {
      const errors = offline();
      const base = await testDb();
      await fill(base, websites);
      const { db, seen } = counted(base);
      const ran = new Set<string>();
      const counts: number[] = [];
      const start = async (at: number) => {
        seen.n = 0;
        for (const name of await runScheduled(await cloudflare(db, 50, { retentionDays: 30 }), at)) ran.add(name.replace(/:.*/, ""));
        counts.push(seen.n);
      };
      for (let i = 0; i < 6; i++) await start(T + i * 10 * MIN);
      // None starves: each had its turn within an hour.
      expect([...ran].sort()).toEqual(
        ["ads", "alert-secrets", "alerts", "checkout-hints", "cleanup", "explain-payments", "fx-rates", "health", "installs", "replay", "retention", "search-console", "social", "speed-rates"].sort(),
      );
      for (let i = 6; i < 120; i++) await start(T + i * 10 * MIN);
      expect(Math.max(...counts)).toBeLessThanOrEqual(50);
      // And what was cut short was finished.
      const left = async (sql: string) => Number((await base.first<{ n: number }>(sql))!.n);
      expect(await left("SELECT COUNT(*) AS n FROM payments WHERE last_session_id IS NULL AND match_reason IS NULL")).toBe(0);
      expect(await left("SELECT COUNT(*) AS n FROM payments WHERE match_method = 'success_page'")).toBe(3 * websites);
      expect(await left(`SELECT COUNT(*) AS n FROM sessions WHERE started_at < ${T - 30 * DAY}`)).toBe(0);
      expect(await left(`SELECT COUNT(*) AS n FROM events WHERE ts < ${T - 30 * DAY}`)).toBe(0);
      expect(await left("SELECT COUNT(*) AS n FROM health_runs WHERE result IS NOT NULL")).toBe(websites);
      expect(errors.mock.calls.filter(([m]) => String(m).startsWith("[openrev] scheduled job"))).toEqual([]);
      await base.close?.();
    }, 120_000);
  }

  it("sends every digest once, over as many runs as they take", async () => {
    offline();
    const db = await testDb();
    await fill(db, 5);
    let runs = 0;
    for (; runs < 10; runs++) if (typeof (await runScheduledAlerts(await cloudflare(db, 50), T + runs * MIN)) !== "symbol") break;
    expect(runs).toBeGreaterThan(1);
    const sent = await db.all<{ alert_id: string }>("SELECT alert_id FROM alert_history ORDER BY alert_id");
    expect(sent.map((r) => r.alert_id)).toEqual(["d0", "d1", "d2", "d3", "d4"]);
    await db.close?.();
  });

  it("starts first what waited longest, and lets two runs at once do each job once", async () => {
    offline();
    const base = await testDb();
    await fill(base, 1);
    const first = await runScheduled(await cloudflare(base, 50), T);
    const second = await runScheduled(await cloudflare(base, 50), T + 10 * MIN);
    expect(first).not.toContain("cleanup");
    expect(first).toContain("fx-rates");
    // Skipped in the first run, so before anything that ran in it.
    expect(second[0]).toBe("cleanup");
    const [a, b] = await Promise.all([runScheduled(await cloudflare(base, 1000), T + 2 * DAY), runScheduled(await cloudflare(base, 1000), T + 2 * DAY)]);
    expect(a.filter((name) => b.includes(name))).toEqual([]);
    expect([...a, ...b]).toContain("cleanup");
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
    const said = () => errors.mock.calls.filter(([m]) => String(m).includes("RAW_MAX_GB does nothing")).length;
    for (let i = 0; i < 4; i++) expect(await runScheduled(await cloudflare(db, 50, { rawMaxGb: 1 }), T + i * 10 * MIN)).not.toContain("rollups");
    expect(said()).toBe(1);
    await runScheduled(await cloudflare(db, 50, { rawMaxGb: 1 }), T + 25 * HOUR);
    expect(said()).toBe(2);
    expect(await runScheduled(await cloudflare(db, 1000, { rawMaxGb: 1 }), T + 26 * HOUR)).toEqual(expect.arrayContaining(["rollups", "make-room"]));
    await db.close?.();
  });

  it("reads the limit from D1_QUERIES_PER_RUN", () => {
    expect(queriesPerRunFromEnv(undefined)).toBe(50);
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
