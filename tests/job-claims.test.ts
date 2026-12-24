import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/db/migrations";
import { limitQueries } from "../src/server/db/query-budget";
import type { Database, Statement } from "../src/server/db/types";
import { claimJob, HOLD_MS, readJob } from "../src/server/services/job-claims";
import { runScheduled } from "../src/server/services/scheduler";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { giveWork } from "./job-work";
import { pgliteDb } from "./pglite";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Five past eight, when the digests go out. */
const T = Date.UTC(2026, 3, 13, 8, 5);

/** Every trip to the database, in order, and a place to stop the run at one of them. */
function watched(db: Database) {
  const trips: string[] = [];
  const state = { stopAt: (_sql: string): "before" | "after" | null => null, stopped: false };
  const spy = <K extends "all" | "first" | "run" | "batch">(k: K) =>
    (async (...args: [string | Statement[], ...unknown[]]) => {
      // As when Cloudflare ends a run: nothing after it is done, not even in a `finally`.
      if (state.stopped) return new Promise(() => {});
      const sql = typeof args[0] === "string" ? args[0] : args[0].map((s) => s.sql).join(";\n");
      trips.push(sql);
      const at = state.stopAt(sql);
      if (at === "before") state.stopped = true;
      if (state.stopped) return new Promise(() => {});
      const res = await (db[k] as (...a: unknown[]) => Promise<unknown>)(...args);
      if (at === "after") state.stopped = true;
      return state.stopped ? new Promise(() => {}) : res;
    }) as unknown as Database[K];
  return { trips, state, db: { ...db, all: spy("all"), first: spy("first"), run: spy("run"), batch: spy("batch") } as Database };
}

describe.each([
  ["SQLite", testDb],
  ["PGlite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["PostgreSQL", realPostgresDb] as [string, () => Promise<Database>]] : []),
])("the claims of scheduled jobs (%s)", (_name, makeDb) => {
  let db: Database;
  let sent: string[];
  beforeEach(async () => {
    db = await makeDb();
    sent = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://hooks.test/")) throw new Error("no network in tests");
      sent.push(String(JSON.parse(String(init?.body)).title ?? init?.body));
      return new Response("ok");
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await db.close?.();
  });

  const cloudflare = async (on: Database) => limitQueries({ ...(await testRuntime(on)), platform: "cloudflare" }, 50);
  const last = async (name: string) => Number((await db.first<{ last_run_at: number }>("SELECT last_run_at FROM jobs WHERE name = ?", [name]))?.last_run_at);
  const addSite = (settings: object = {}) =>
    db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES ('s', 'shop.test', 'Shop', 'UTC', 'USD', ?, 0, 'token')", [JSON.stringify(settings)]);
  const addAlert = (id: string, type: string, config: object = {}) =>
    db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, 's', ?, 'webhook', ?, 1, 0)", [id, type, JSON.stringify({ url: "https://hooks.test/x", ...config })]);
  const addSpike = async (at = T - 30 * MIN) => {
    for (let k = 0; k < 20; k++) {
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, entry_page, pageviews) VALUES (?, 's', ?, ?, ?, 'x', 'Direct', '/', 1)", [`v${k}`, `v${k}`, at, at]);
    }
  };
  const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
  /** Starts a run that's stopped at one of its trips to the database, and never ends. */
  async function stoppedRun(at: number, where: (sql: string) => "before" | "after" | null, limited = true) {
    const w = watched(db);
    w.state.stopAt = where;
    void runScheduled(limited ? await cloudflare(w.db) : await testRuntime(w.db), at);
    await vi.waitFor(() => expect(w.state.stopped).toBe(true), 5000);
  }

  it("gives a job to one run, and only for a while", async () => {
    const take = async (now: number) => (await db.batch([claimJob("job", DAY, now).take]))[0].changes;
    expect(await Promise.all([take(T), take(T), take(T + 1)]).then((r) => r.reduce((a, b) => a + b))).toBe(1);
    expect(readJob(await last("job"), DAY)).toEqual({ dueAt: T + HOLD_MS, stops: 1 });
    expect(await take(T + 10 * MIN)).toBe(0);
    expect(await take(T + 20 * MIN)).toBe(1);
    expect(readJob(await last("job"), DAY)).toEqual({ dueAt: T + 20 * MIN + HOLD_MS, stops: 2 });
  });

  it("begins the usual time when the job is done, and leaves a claim alone that someone else has", async () => {
    const mine = claimJob("job", DAY, T);
    await db.batch([mine.take]);
    const other = claimJob("job", DAY, T + 20 * MIN);
    await db.batch([other.take]);
    expect((await db.batch([mine.finish(T)]))[0].changes).toBe(0);
    expect((await db.batch([other.finish(T + 20 * MIN)]))[0].changes).toBe(1);
    expect(await last("job")).toBe(T + 20 * MIN);
    expect(readJob(await last("job"), DAY)).toEqual({ dueAt: T + 20 * MIN + DAY, stops: 0 });
    expect((await db.batch([claimJob("job", DAY, T + DAY).take]))[0].changes).toBe(0);
    expect((await db.batch([claimJob("job", DAY, T + 20 * MIN + DAY).take]))[0].changes).toBe(1);
  });

  it("keeps the claim of a job that takes long, where nothing ends a run", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const claim = claimJob("job", 10 * MIN, T);
    await db.batch([claim.take]);
    const release = claim.renew(db);
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(5 * MIN);
      await vi.waitFor(async () => expect(readJob(await last("job"), 0).dueAt).toBe(T + HOLD_MS + (i + 1) * 5 * MIN));
      expect((await db.batch([claimJob("job", 10 * MIN, T + (i + 1) * 5 * MIN).take]))[0].changes).toBe(0);
    }
    await release();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect((await db.batch([claim.finish(T)]))[0].changes).toBe(1);
    expect(await last("job")).toBe(T);
  });

  it("starts a job again in the second run after it was stopped: before, between and after its writes", async () => {
    await db.run("INSERT INTO auth_sessions (id, user_id, created_at, expires_at) VALUES ('old', 'u', 0, 1)");
    await db.run("INSERT INTO salts (day, salt) VALUES ('2020-01-01', 'x')");
    // The clean-up writes many times; the last one of them deletes old rows of this table.
    const stops: ((sql: string) => "before" | "after" | null)[] = [
      (sql) => (/^DELETE FROM auth_sessions/.test(sql) ? "before" : null),
      (sql) => (/^DELETE FROM salts/.test(sql) ? "after" : null),
      (sql) => (/^DELETE FROM jobs WHERE name LIKE 'alerts:%'/.test(sql) ? "after" : null),
    ];
    for (const [i, stop] of stops.entries()) {
      const day = T + i * 2 * DAY;
      await stoppedRun(day, stop, false);
      expect(readJob(await last("cleanup"), DAY), String(i)).toEqual({ dueAt: day + HOLD_MS, stops: 1 });
      expect(await runScheduled(await testRuntime(db), day + 10 * MIN)).not.toContain("cleanup");
      expect(await runScheduled(await testRuntime(db), day + 20 * MIN)).toContain("cleanup");
      expect(await last("cleanup")).toBe(day + 20 * MIN);
    }
    expect(await db.all("SELECT id FROM auth_sessions")).toEqual([]);
    expect(await db.all("SELECT day FROM salts")).toEqual([]);
  });

  it("notes the jobs that were done before the one that was stopped", async () => {
    await stoppedRun(T, (sql) => (/^DELETE FROM auth_sessions/.test(sql) ? "before" : null), false);
    expect(await last("fx-rates")).toBe(T);
    expect(await last("checkout-hints")).toBe(T);
  });

  it("lets a job wait its usual time after three stops in a row, says so once, and does the others meanwhile", async () => {
    const errors = quiet();
    const said = () => errors.mock.calls.filter(([m]) => String(m).includes("cleanup was stopped 3 times in a row")).length;
    const stop = (sql: string) => (/^DELETE FROM auth_sessions/.test(sql) ? ("before" as const) : null);
    for (let i = 0; i < 3; i++) await stoppedRun(T + i * 20 * MIN, stop, false);
    expect(readJob(await last("cleanup"), DAY).stops).toBe(3);
    const rts = [await testRuntime(db), await testRuntime(db)];
    await Promise.all(rts.map((rt) => runScheduled(rt, T + 60 * MIN)));
    expect(said()).toBe(1);
    expect(await last("cleanup")).toBe(T + 60 * MIN);
    expect(await runScheduled(rts[0], T + 80 * MIN)).not.toContain("cleanup");
    expect(await runScheduled(rts[0], T + 60 * MIN + DAY)).toContain("cleanup");
    expect(said()).toBe(1);
  });

  it("sends a spike alert once, and at most two runs late, wherever the run is stopped", async () => {
    await addSite();
    await addAlert("spike", "traffic_spike", { minVisitors: 5 });
    await addSpike();
    // Stopped after it was sent and before that was written down.
    await stoppedRun(T, (sql) => (/INSERT INTO alert_history/.test(sql) ? "before" : null));
    expect(sent).toHaveLength(1);
    for (let i = 1; i < 6; i++) await runScheduled(await cloudflare(db), T + i * 10 * MIN);
    expect(sent).toHaveLength(1);
    // Stopped before it was sent.
    await db.run("UPDATE alerts SET last_triggered_at = NULL");
    await db.run("DELETE FROM jobs WHERE name LIKE 'alerts%'");
    await db.run("DELETE FROM instance WHERE key = 'alerts-stopped'");
    await stoppedRun(T, (sql) => (/COUNT\(DISTINCT CASE/.test(sql) ? "before" : null));
    await runScheduled(await cloudflare(db), T + 10 * MIN);
    expect(sent).toHaveLength(1);
    await runScheduled(await cloudflare(db), T + 20 * MIN);
    expect(sent).toHaveLength(2);
  });

  it("checks an hour for spikes also when its last run was stopped and the next hour has begun", async () => {
    await addSite();
    await addAlert("spike", "traffic_spike", { minVisitors: 5 });
    await addSpike();
    await stoppedRun(T + 50 * MIN, (sql) => (/COUNT\(DISTINCT CASE/.test(sql) ? "before" : null));
    await runScheduled(await cloudflare(db), T + 60 * MIN);
    expect(sent).toHaveLength(1);
    for (let i = 7; i < 20; i++) await runScheduled(await cloudflare(db), T + i * 10 * MIN);
    expect(sent).toHaveLength(1);
  });

  it("sends a digest once when the run is stopped before, and never twice when it's stopped after", async () => {
    await addSite();
    await addAlert("digest", "digest", { hour: 8 });
    await stoppedRun(T, (sql) => (/^INSERT INTO jobs/.test(sql) && !/CASE/.test(sql) ? "before" : null));
    expect(sent).toHaveLength(0);
    await runScheduled(await cloudflare(db), T + 20 * MIN);
    expect(sent).toHaveLength(1);
    await stoppedRun(T + DAY, (sql) => (/INSERT INTO alert_history/.test(sql) ? "before" : null));
    expect(sent).toHaveLength(2);
    for (let i = 1; i < 12; i++) await runScheduled(await cloudflare(db), T + DAY + i * 10 * MIN);
    expect(sent).toHaveLength(2);
  });

  it("keeps the last run of a version before this one, and an older version takes a claim for due", async () => {
    await db.run("INSERT INTO jobs (name, last_run_at) VALUES ('cleanup', ?)", [T - DAY + MIN]);
    expect(await runScheduled(await testRuntime(db), T)).not.toContain("cleanup");
    expect(await runScheduled(await testRuntime(db), T + MIN)).toContain("cleanup");
    await db.batch([claimJob("job", DAY, T).take]);
    expect(await last("job")).toBeLessThanOrEqual(T - DAY);
  });

  it("needs at most three trips to the database for a run with nothing to do, in a new isolate too", async () => {
    quiet();
    await addSite({ speed: true });
    await addAlert("spike", "traffic_spike", { minVisitors: 5 });
    await addAlert("health", "health");
    for (let i = 0; i < 5; i++) await runScheduled(await cloudflare(db), T + i * 10 * MIN);
    const w = watched(db);
    await migrate(w.db);
    expect(await runScheduled(await cloudflare(w.db), T + 50 * MIN)).toEqual([]);
    expect(w.trips.length, w.trips.join("\n---\n")).toBeLessThanOrEqual(3);
    expect(w.trips.filter((sql) => !/^\s*SELECT/.test(sql))).toEqual([]);
  });

  it("starts each job when there's something for it, and not without", async () => {
    quiet();
    const all = ["ads", "alerts", "explain-payments", "health", "installs", "replay", "replay-delete", "search-console", "site-check", "social"];
    const started = async (at: number) => (await runScheduled({ ...(await testRuntime(db)), replay: { store: { delete: async () => {} } } as never }, at)).map((n) => n.replace(/:.*/, "")).filter((n) => all.includes(n)).sort();
    expect(await started(T)).toEqual([]);
    await giveWork(db);
    await db.run("INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at, parts, deleted_at) VALUES ('r', 'work', 'x', 'v', ?, ?, 1, ?)", [T, T, T - HOUR]);
    expect(await started(T + MIN)).toEqual(all);
    // The files and the row of the recording, the payment, the install and the looks at the website are done.
    expect(await started(T + 11 * MIN)).toEqual(["ads", "replay", "replay-delete", "search-console", "social"]);
    // An alert about Site Health that had to wait is work for that.
    await db.run("INSERT INTO instance (key, value) VALUES ('health-alerts-waiting', ?)", [JSON.stringify({ siteId: "gone", ids: [], msg: {}, at: T })]);
    expect(await started(T + 21 * MIN)).toContain("health");
  });

  it("doesn't start the daily look where SITE_CHECKS is off", async () => {
    await giveWork(db);
    const rt = await testRuntime(db);
    expect(await runScheduled({ ...rt, config: { ...rt.config, siteChecksOff: true } }, T)).not.toContain("site-check");
  });
});
