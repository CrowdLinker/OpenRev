import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { folderArchive } from "../src/runtime/archive-node";
import { r2Archive, type ArchiveBucket } from "../src/runtime/cloudflare";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { archiveDay, archiveDeleteStatement, deleteOldArchives, type ArchiveStore } from "../src/server/services/archive";
import { installReport } from "../src/server/services/installs";
import { clearDay, makeRoom, MIN_WINDOW, ROOM_STATE } from "../src/server/services/raw-rows";
import { deleteOldRows, passDays, type DeleteBudget } from "../src/server/services/retention";
import { runScheduled } from "../src/server/services/scheduler";
import { recordServerGoal } from "../src/server/services/ingest";
import { recordPayment } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { pageviewUsage } from "../src/server/services/usage";
import * as stats from "../src/server/services/stats";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "./helpers";
import { pgliteDb } from "./pglite";
import { eraseStatements, rollUp } from "../src/server/services/rollups";
import { setInstanceValue } from "../src/server/services/instance";
import { remembered } from "./reuse";
import { DAY, fillSite, fullRuntime, rollUpAll, SITE } from "./rollup-data";

vi.mock("cloudflare:sockets", () => ({ connect: () => ({}) }));
vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const END = Date.UTC(2026, 5, 1);
/** Most of the days are older than MIN_WINDOW, so they can go. */
const NOW = END + 28 * DAY;
const DAYS = 22;
const FROM = END - DAYS * DAY;
const all = (): DeleteBudget => ({ batches: Infinity, until: Infinity });
const count = async (db: Database, table: string, where = "1 = 1", params: unknown[] = []) =>
  Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params as never))?.n);

/** As if the totals were written long enough ago (BACKUP_GAP). */
const settle = (db: Database) => db.run("UPDATE rollup_days SET created_at = ?", [NOW - 3 * DAY]);

/** The reports whose totals must not change, over the whole time. */
async function reports(db: Database) {
  const site = (await getSite(db, SITE))!;
  const range = { from: FROM, to: NOW, interval: "day", timezone: "UTC", previous: { from: FROM - (NOW - FROM), to: FROM } };
  const q = { site, range, filters: [] } as unknown as stats.StatsQuery;
  const overview = (await stats.overview(db, q)) as unknown as Record<string, unknown>;
  const exact = (rows: unknown) =>
    JSON.parse(JSON.stringify(rows), (key, value) => (/visitor|conversionRate|revenuePer|rate|previous|change|estimated|limitedFrom/i.test(key) ? undefined : value));
  const out: Record<string, unknown> = { overview: exact(overview) };
  for (const dim of ["source", "channel", "country", "page", "entry_page", "goal"]) {
    const rows = exact(await stats.breakdown(db, q, dim as never, { limit: 500 })) as Record<string, unknown>[];
    out[dim] = Array.isArray(rows) ? rows.map((r) => JSON.stringify(r)).sort() : rows;
  }
  return out;
}

async function until(rt: Runtime, times = 200) {
  for (let i = 0; i < times; i++) {
    const { marked, cleared } = await makeRoom(rt, NOW, all());
    if (!marked && !cleared) return;
  }
  throw new Error("makeRoom didn't finish");
}

function memoryArchive() {
  const files = new Map<string, Uint8Array>();
  const store: ArchiveStore = {
    put: async (key, data) => void files.set(key, data),
    get: async (key) => files.get(key) ?? null,
    list: async (prefix) => [...files.keys()].filter((k) => k.startsWith(prefix)),
    delete: async (keys) => keys.forEach((k) => files.delete(k)),
  };
  return { files, store };
}

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("deleting raw rows (%s)", (_name, makeDb) => {
  afterEach(() => vi.restoreAllMocks());

  /** By visits a day. Adding the totals up takes seconds, and is the same each time. */
  const sites = new Map<number, () => Promise<Database>>();
  async function full(perDay = 12) {
    if (!sites.has(perDay))
      sites.set(perDay, remembered(makeDb, async (db) => {
        await fillSite(db, { end: END, days: DAYS, perDay });
        await rollUpAll(await fullRuntime(db), NOW);
        await settle(db);
      }));
    const db = await sites.get(perDay)!();
    const rt = await fullRuntime(db);
    rt.db.size = async () => 1e9;
    return { db, rt };
  }

  it("deletes the oldest days, keeps the last ones, and changes no total", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await reports(db);
    const events = await count(db, "events");
    await until(rt);
    const site = (await getSite(db, SITE))!;
    expect(site.raw_from).toBeGreaterThan(FROM);
    expect(site.raw_from).toBeLessThanOrEqual(NOW - MIN_WINDOW);
    expect(site.raw_from! + DAY).toBeGreaterThan(NOW - MIN_WINDOW);
    expect(await count(db, "events")).toBeLessThan(events * 0.85);
    expect(await reports(db)).toEqual(before);
    await db.close?.();
  });

  it("leaves the report of app installs as it is, and still counts what someone pays after their visits are gone", async () => {
    const { db, rt } = await full();
    // Everybody in the first days installed the app, some with another id than they had on the website.
    const people = (await db.all<{ visitor_id: string }>("SELECT DISTINCT visitor_id FROM sessions WHERE started_at < ? ORDER BY visitor_id", [FROM + 3 * DAY])).map((r) => r.visitor_id);
    for (const [i, id] of people.entries())
      await db.run("INSERT INTO installs (site_id, id, visitor_id, app_visitor_id, ts, app_id, kind, basis, source) VALUES (?, ?, ?, ?, ?, 'app', 'install', 'website', ?)", [SITE, `install-${i}`, id, i % 2 ? `app-visitor-${i}` : null, FROM + i, `source-${i % 3}`]);
    const site = (await getSite(db, SITE))!;
    const range = { from: FROM, to: NOW, interval: "day", timezone: "UTC" };
    const report = () => installReport(db, { site, range, filters: [], revenue: true } as unknown as stats.StatsQuery, "campaign");
    const before = await report();
    expect(before.installs).toBe(people.length);
    await until(rt);
    expect(await report()).toEqual(before);
    const gone = (await db.all<{ visitor_id: string }>("SELECT visitor_id FROM installs i WHERE NOT EXISTS (SELECT 1 FROM visitors v WHERE v.site_id = i.site_id AND v.id = i.visitor_id) ORDER BY id")).map((r) => r.visitor_id);
    expect(gone.length).toBeGreaterThan(0);
    await recordPayment(rt, site, { provider: "stripe", transactionId: "after-all", type: "new", amount: 700, currency: site.currency, visitorId: gone[0], timestamp: NOW - DAY });
    const after = await report();
    expect([after.revenue - before.revenue, after.customers - before.customers]).toEqual([700, 1]);
    await db.close?.();
  });

  it("keeps everything of people who paid, and the visits a later payment would be credited to", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const payers = "visitor_id IN (SELECT visitor_id FROM payments)";
    const kept = [await count(db, "events", payers), await count(db, "sessions", payers)];
    // Of everyone still there later: their first visit, and the last that wasn't direct.
    const credited = (table = "sessions") =>
      db.all<{ v: string; first: string; touch: string | null }>(
        `SELECT v.id AS v, (SELECT s.id FROM ${table} s WHERE s.visitor_id = v.id ORDER BY s.started_at LIMIT 1) AS first,
                (SELECT s.id FROM ${table} s WHERE s.visitor_id = v.id AND s.channel <> 'Direct' ORDER BY s.started_at DESC LIMIT 1) AS touch
         FROM visitors v WHERE v.last_seen >= ? ORDER BY v.id`,
        [NOW - MIN_WINDOW],
      );
    const before = await credited();
    await until(rt);
    expect([await count(db, "events", payers), await count(db, "sessions", payers)]).toEqual(kept);
    expect(await credited()).toEqual(before);
    const { raw_from } = (await getSite(db, SITE))!;
    // Someone who never came back is gone, with everything that was theirs.
    expect(await count(db, "visitors", `last_seen < ? AND email IS NULL AND id NOT IN (SELECT visitor_id FROM payments)`, [raw_from])).toBe(0);
    expect(await count(db, "sessions", "NOT EXISTS (SELECT 1 FROM visitors v WHERE v.id = sessions.visitor_id)")).toBe(0);
    await db.close?.();
  });

  it("can stop after any few batches and end up the same", async () => {
    const { db, rt } = await full(9);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await reports(db);
    let runs = 0;
    for (let idle = 0; idle < 2 && runs < 3000; runs++) {
      const from = (await getSite(db, SITE))!.raw_from;
      const rows = (await count(db, "events")) + (await count(db, "sessions")) + (await count(db, "visitors"));
      // One batch each for events, visits and visitors: a run starts its day from the top.
      await makeRoom(rt, NOW, { batches: 3, until: Infinity, rows: 5 });
      if (runs % 10 === 0) expect(await reports(db)).toEqual(before);
      const now = (await count(db, "events")) + (await count(db, "sessions")) + (await count(db, "visitors"));
      const open = await count(db, "rollup_days", "cleared_at IS NULL AND ts_end <= ?", [(await getSite(db, SITE))!.raw_from ?? 0]);
      idle = !open && rows === now && from === (await getSite(db, SITE))!.raw_from ? idle + 1 : 0;
    }
    expect(runs).toBeGreaterThan(50);
    expect(await reports(db)).toEqual(before);
    const left = [await count(db, "events"), await count(db, "sessions"), await count(db, "visitors")];
    // In one go, on the same data.
    const other = await full(9);
    await until(other.rt);
    expect(left).toEqual([await count(other.db, "events"), await count(other.db, "sessions"), await count(other.db, "visitors")]);
    await db.close?.();
    await other.db.close?.();
  }, 90_000);

  it("adds a day up again when its totals are wrong, before anything goes", async () => {
    const { db, rt } = await full();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await reports(db);
    const rolled = (await getSite(db, SITE))!.rolled_until;
    // Two goals at the same moment can take one visit's bounce off twice. And a page counted too often.
    await db.run("UPDATE rollup_days SET bounces = bounces - 1 WHERE ts = (SELECT MIN(ts) FROM rollup_days)");
    await db.run("UPDATE rollup_stats SET pageviews = pageviews + 5 WHERE dim = 'page' AND ts = (SELECT MIN(ts) FROM rollup_days)");
    await makeRoom(rt, NOW, all());
    expect(errors.mock.calls.flat().join("\n")).toMatch(/added up again/);
    // Its totals are new, so it waits.
    expect(await getSite(db, SITE)).toMatchObject({ rolled_until: rolled });
    expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    expect(await makeRoom(rt, NOW, all())).toEqual({ marked: 0, cleared: 0 });
    await settle(db);
    await until(rt);
    expect((await getSite(db, SITE))!.raw_from).toBeGreaterThan(FROM + 5 * DAY);
    expect(await reports(db)).toEqual(before);
    await db.close?.();
  });

  it("finds a goal that came in while its day was added up", async () => {
    const db = await makeDb();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    await fillSite(db, { end: END, days: DAYS, perDay: 6 });
    const site = (await getSite(db, SITE))!;
    const target = (await db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions ORDER BY started_at LIMIT 1"))!.visitor_id;
    const batch = db.batch;
    let sent = false;
    const racing: Database = {
      ...db,
      batch: async (list) => {
        // After the day was checked, and before its row is written.
        if (!sent && list.some((s) => s.sql.includes("INSERT INTO rollup_days"))) {
          sent = true;
          const rt = await fullRuntime(db);
          expect((await recordServerGoal(rt, site, { name: "late", visitorId: target, timestamp: FROM + 3_600_000 })).ok).toBe(true);
        }
        return batch(list);
      },
    };
    await rollUpAll(await fullRuntime(racing), NOW);
    await settle(db);
    const rt = await fullRuntime(db);
    rt.db.size = async () => 1e9;
    expect(await count(db, "rollup_stats", "value = 'late'")).toBe(0);
    await rollUpAll(rt, NOW);
    await settle(db);
    await until(rt);
    expect((await getSite(db, SITE))!.raw_from).toBeGreaterThan(FROM);
    expect(await count(db, "rollup_stats", "value = 'late' AND dim = 'goal' AND events = 1")).toBe(1);
    await db.close?.();
  });

  it("stops when something comes in during the last check", async () => {
    const { db, rt } = await full(5);
    const site = (await getSite(db, SITE))!;
    const { store } = memoryArchive();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const visitorId = (await db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions ORDER BY started_at LIMIT 1"))!.visitor_id;
    let sent = false;
    rt.archive = {
      ...store,
      put: async (key, data) => {
        await store.put(key, data);
        if (sent || !key.endsWith("manifest.json")) return;
        sent = true;
        await recordServerGoal(rt, site, { name: "late", visitorId, timestamp: FROM + 3_600_000 });
      },
    };
    expect((await makeRoom(rt, NOW, { batches: 1, until: Infinity })).marked).toBe(0);
    expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    // The next run adds the day up again, with the goal. Once those totals are old enough, it's archived again.
    await makeRoom(rt, NOW, all());
    await settle(db);
    await until(rt);
    expect((await getSite(db, SITE))!.raw_from).toBeGreaterThan(FROM);
    expect(await count(db, "rollup_stats", "value = 'late' AND dim = 'goal' AND events = 1")).toBe(1);
    await db.close?.();
  });

  it("never adds up a day again from what's left of it", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    const before = await reports(db);
    const totals = async () => [await db.all("SELECT * FROM rollup_days ORDER BY ts"), await count(db, "rollup_stats"), await count(db, "rollup_hours")];
    const had = JSON.stringify((await db.all<Record<string, unknown>>("SELECT * FROM rollup_days ORDER BY ts")).map(({ cleared_at: _, ...d }) => d));
    const size = (await totals()).slice(1);
    // A restored backup: made while three days were being deleted, their tables one after the other. `raw_from` is old.
    const days = await db.all<{ ts: number; ts_end: number }>("SELECT ts, ts_end FROM rollup_days ORDER BY ts LIMIT 3");
    // The third is in the archive already, from before the delete.
    const whole = await archiveDay(db, store, (await getSite(db, SITE))!, Number(days[2].ts), Number(days[2].ts_end));
    // One day is gone, one lost its events and one half of them: each delete is cut short after another step.
    await clearDay(db, SITE, Number(days[0].ts), Number(days[0].ts_end), NOW, all());
    await clearDay(db, SITE, Number(days[1].ts), Number(days[1].ts_end), NOW, { batches: 1, until: Infinity });
    await clearDay(db, SITE, Number(days[2].ts), Number(days[2].ts_end), NOW, { batches: 1, until: Infinity, rows: 5 });
    await db.run("UPDATE rollup_days SET cleared_at = NULL");
    // Even when the days are to be looked at again.
    await db.run("UPDATE sites SET rolled_until = NULL");
    await rollUpAll(rt, NOW);
    await until(rt);
    expect((await getSite(db, SITE))!.raw_from).toBeGreaterThan(Number(days[2].ts_end));
    expect(JSON.stringify((await db.all<Record<string, unknown>>("SELECT * FROM rollup_days ORDER BY ts")).map(({ cleared_at: _, ...d }) => d))).toBe(had);
    expect((await totals()).slice(1)).toEqual(size);
    expect(await reports(db)).toEqual(before);
    // What's left of them doesn't take the place of the archive the whole days are in.
    const manifest = (day: number) => JSON.parse(new TextDecoder().decode([...files].find(([k]) => k.endsWith(`_${days[day].ts}/manifest.json`))![1]));
    expect(manifest(2)).toEqual(whole);
    // What's left of a day that isn't there yet is archived before it goes, and says so.
    expect(manifest(1)).toMatchObject({ incomplete: true });
    expect(manifest(1).sessions).toBeGreaterThan(0);
    await db.close?.();
  });

  it("leaves no hole when a day can't be added up", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const events = await count(db, "events");
    const before = await reports(db);
    const first = Number((await db.first<{ ts: number }>("SELECT MIN(ts) AS ts FROM rollup_days"))!.ts);
    const rolled = (await getSite(db, SITE))!.rolled_until;
    await db.run("UPDATE rollup_days SET bounces = bounces + 1 WHERE ts = ?", [first]);
    const batch = rt.db.batch.bind(rt.db);
    const spy = vi.spyOn(rt.db, "batch").mockImplementation(async (statements) => {
      if (statements.some((s) => /INSERT INTO rollup_stats/.test(s.sql))) throw new Error("cut short");
      return batch(statements);
    });
    await expect(makeRoom(rt, NOW, all())).rejects.toThrow("cut short");
    expect(await count(db, "events")).toBe(events);
    expect(await getSite(db, SITE)).toMatchObject({ rolled_until: rolled });
    expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    spy.mockRestore();
    expect(await makeRoom(rt, NOW, all())).toMatchObject({ marked: 0 });
    await settle(db);
    await until(rt);
    expect((await getSite(db, SITE))!.raw_from).toBeGreaterThan(first);
    expect(await reports(db)).toEqual(before);
    await db.close?.();
  });

  it("counts nobody twice: with the raw rows gone, reports say what the totals said", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Half of them are identified, so many rows stay.
    await db.run("UPDATE visitors SET user_id = id WHERE id LIKE '%2' OR id LIKE '%4' OR id LIKE '%6' OR id LIKE '%7' OR id LIKE '%9'");
    const everything = async (from?: number) => {
      const site = { ...(await getSite(db, SITE))!, ...(from ? { raw_from: from } : {}) };
      const out: Record<string, unknown> = {};
      for (const [name, start, end] of [["all", FROM, NOW], ["old", FROM, FROM + 15 * DAY], ["day", FROM + 5 * DAY, FROM + 6 * DAY]] as const) {
        const range = { from: start, to: end, interval: "day", timezone: "UTC", previous: { from: start - 1, to: start } };
        const q = { site, range, filters: [] } as unknown as stats.StatsQuery;
        out[name] = [(await stats.overview(db, q, false)).current, ...(await Promise.all(["source", "page", "country", "goal"].map(async (d) => (await stats.breakdown(db, q, d as never, { limit: 500 })).map((x) => JSON.stringify(x)).sort())))];
      }
      return out;
    };
    // The same `raw_from`, before anything is deleted: visitors too, estimates included.
    const from = Math.floor((NOW - MIN_WINDOW) / DAY) * DAY;
    const before = await everything(from);
    await until(rt);
    expect((await getSite(db, SITE))!.raw_from).toBe(from);
    expect(await count(db, "sessions", "started_at < ?", [from])).toBeGreaterThan(50);
    expect(await everything()).toEqual(before);
    await db.close?.();
  });

  it("credits a first payment long after the raw rows are gone as if they were there", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const credit = async (deleting: boolean) => {
      const { db, rt } = await full(5);
      const site = (await getSite(db, SITE))!;
      // Free sign-ups at the start: found from an ad, back through a newsletter, then twice directly.
      const people = ["direct", "email", "customer", "phone", "laptop"];
      for (const [n, who] of people.entries()) {
        for (const [i, source, channel] of [[0, "Google Ads", "Paid Search"], [1, "X", "Organic Social"], [2, "Newsletter", "Email"], [3, "Direct", "Direct"], [4, "Direct", "Direct"]] as const) {
          const at = FROM + 5 * DAY + n * 1000 + i * DAY;
          await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, source, channel) VALUES (?, ?, ?, ?, ?, 1, ?, ?)", [`${who}-${i}`, SITE, `visitor-${who}`, at, at, source, channel]);
          await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, ?, ?, ?, 'pageview', '/')", [`${who}-${i}`, SITE, `${who}-${i}`, `visitor-${who}`, at]);
        }
        const user = who === "phone" || who === "laptop" ? "one-person" : `user-${who}`;
        await db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions, user_id, email) VALUES (?, ?, ?, ?, 5, ?, ?)", [SITE, `visitor-${who}`, FROM + 5 * DAY, FROM + 9 * DAY, user, who === "email" ? "someone@example.net" : null]);
      }
      await db.run("INSERT INTO customers (site_id, provider, customer_id, visitor_id, created_at) VALUES (?, 'stripe', 'cus_1', 'visitor-customer', ?)", [SITE, FROM]);
      // The rows came in after the days were added up.
      await db.run("UPDATE sites SET rolled_until = NULL");
      await rollUpAll(rt, NOW);
      await settle(db);
      if (deleting) {
        await until(rt);
        // Of five visits, the first, the last, and the last that wasn't direct.
        expect((await db.all<{ id: string }>("SELECT id FROM sessions WHERE visitor_id = 'visitor-direct' ORDER BY id")).map((s) => s.id)).toEqual(["direct-0", "direct-2", "direct-4"]);
        expect(await count(db, "events", "visitor_id = 'visitor-direct'")).toBe(0);
        // A customer counts as someone who paid.
        expect(await count(db, "sessions", "visitor_id = 'visitor-customer'")).toBe(5);
      }
      const later = FROM + 300 * DAY;
      vi.spyOn(Date, "now").mockReturnValue(later);
      const pay = async (id: string, by: Record<string, string>) => {
        const { payment } = await recordPayment(rt, site, { provider: "stripe", transactionId: id, type: "new", amount: 4900, currency: "USD", timestamp: later, ...by } as never);
        return [payment.visitor_id, payment.first_session_id, payment.last_session_id, payment.touch_session_id];
      };
      const out = {
        visitor: await pay("tx-1", { visitorId: "visitor-direct" }),
        email: await pay("tx-2", { email: "Someone@example.net" }),
        customer: await pay("tx-3", { customerId: "cus_1" }),
        merged: await pay("tx-4", { visitorId: "visitor-laptop" }),
        goal: await recordServerGoal(rt, site, { name: "upgraded", visitorId: "visitor-phone" }),
        profile: ((await stats.visitorProfile(db, site, "visitor-phone"))?.visitor as unknown as { user_id: string } | undefined)?.user_id,
      };
      vi.mocked(Date.now).mockRestore();
      const range = { from: later - DAY, to: later + DAY, interval: "day", timezone: "UTC", previous: { from: 0, to: 1 } };
      const q = (attribution: string) => ({ site, range, filters: [], attribution }) as unknown as stats.StatsQuery;
      const revenue = await Promise.all(["first", "last", "touch"].map(async (a) => (await stats.breakdown(db, q(a), "source", { limit: 10 })).map((x) => [x.value, x.revenue]).sort()));
      await db.close?.();
      return { ...out, revenue };
    };
    const kept = await credit(false);
    expect(kept.visitor).toEqual(["visitor-direct", "direct-0", "direct-4", "direct-2"]);
    expect(kept.email[0]).toBe("visitor-email");
    expect(kept.customer[0]).toBe("visitor-customer");
    expect(kept.goal).toMatchObject({ ok: true });
    expect(await credit(true)).toEqual(kept);
  }, 60_000);

  it("adds a goal that arrives after its visits are gone to the totals, as if it had been there", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const totals = async (gone: boolean) => {
      const { db, rt } = await full();
      await db.run("UPDATE visitors SET user_id = id");
      // Someone whose last visit, long ago, was one page without a goal.
      const visit = (await db.first<{ visitor_id: string; started_at: number }>(
        `SELECT o.visitor_id, o.started_at FROM sessions o WHERE o.pageviews = 1 AND o.goals = 0 AND o.started_at > ? AND o.started_at < ?
           AND NOT EXISTS (SELECT 1 FROM sessions l WHERE l.visitor_id = o.visitor_id AND l.started_at > o.started_at) ORDER BY o.started_at LIMIT 1`,
        [FROM + DAY, FROM + 8 * DAY],
      ))!;
      if (gone) await until(rt);
      const site = (await getSite(db, SITE))!;
      expect(Number(site.raw_from ?? 0) > Number(visit.started_at)).toBe(gone);
      const day = Number(visit.started_at) - (Number(visit.started_at) % DAY);
      const send = (name: string, at: number, props?: Record<string, string>) => recordServerGoal(rt, site, { name, visitorId: visit.visitor_id, timestamp: day + at, props });
      // Two at once, for a visit that stops being a bounce only once.
      await Promise.all([send("renewed", 3_600_000, { plan: "pro" }), send("renewed", 3_700_000, { plan: "pro", seats: "it's 5" })]);
      await send("renewed", 9 * 3_600_000, { plan: "free" });
      await send("signup", 9 * 3_600_000);
      await rollUpAll(rt, NOW);
      const plain = (rows: Record<string, unknown>[]) => rows.map(({ created_at: _c, cleared_at: _d, redo: _r, ...row }) => JSON.stringify(Object.fromEntries(Object.entries(row).filter(([k]) => !/^g\d$/.test(k))))).sort();
      const out = {
        days: plain(await db.all("SELECT * FROM rollup_days")),
        hours: plain(await db.all("SELECT * FROM rollup_hours")),
        stats: plain(await db.all("SELECT * FROM rollup_stats")),
      };
      expect(await count(db, "rollup_days", "redo > 0")).toBe(0);
      if (gone) {
        // A day that has its most values already gets no more: a new one goes to the others.
        const meta = "renewed\u001fcoupon";
        await db.batch(Array.from({ length: 100 }, (_, i) => ({ sql: "INSERT INTO rollup_stats (site_id, dim, ts, value, meta, visitors, events) VALUES (?, 'prop', ?, ?, ?, 1, 1)", params: [SITE, day, `c${i}`, meta] })));
        for (const coupon of ["new", "c7", "newer"]) await send("renewed", 9 * 3_600_000, { coupon });
        const rows = await db.all<{ value: string; events: number }>("SELECT value, events FROM rollup_stats WHERE dim = 'prop' AND meta = ? AND (events > 1 OR value LIKE 'new%') ORDER BY value", [meta]);
        expect(rows.map((r) => [r.value, Number(r.events)])).toEqual([["__other__", 2], ["c7", 2]]);
      }
      await db.close?.();
      return out;
    };
    expect(await totals(true)).toEqual(await totals(false));
  }, 60_000);

  it("goes on with the other websites when one can't", async () => {
    const { db, rt } = await full(3);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const others = Array.from({ length: 12 }, (_, i) => `other-${i}`);
    for (const site of others) await fillSite(db, { end: FROM + 3 * DAY, days: 2, perDay: 1, site });
    await rollUpAll(rt, NOW);
    await settle(db);
    // The oldest day of all never matches.
    const wrong: Database = { ...rt.db, first: async <T>(sql: string, params?: never[]) => {
      const row = await rt.db.first<T>(sql, params);
      return sql.includes("COUNT(*) AS visits") && (params as unknown[])?.[0] === SITE ? ({ ...row, bounces: 1000 } as T) : row;
    } };
    const broken: Runtime = { ...rt, db: wrong };
    for (let i = 0; i < 12; i++) await makeRoom(broken, NOW, all());
    expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    for (const site of others) expect((await getSite(db, site))!.raw_from, site).toBeGreaterThan(0);
    const { rollUp } = await import("../src/server/services/rollups");
    for (let i = 0; i < 4; i++) await rollUp(broken, NOW);
    expect((await pageviewUsage(db, { now: NOW })).problems).toMatchObject([{ site: SITE }]);
    await db.close?.();
  });

  it("says in the usage report when nothing more can go", async () => {
    const { db, rt } = await full(2);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await until(rt);
    expect((await pageviewUsage(db, { now: NOW })).full).toEqual({ since: new Date(NOW).toISOString(), size: 1e9, max: 1 });
    rt.db.size = async () => 0;
    await makeRoom(rt, NOW, all());
    expect((await pageviewUsage(db, { now: NOW })).full).toBeUndefined();
    await db.close?.();
  });

  it("doesn't say so while older days are still being added up", async () => {
    const db = await makeDb();
    await fillSite(db, { end: END, days: DAYS, perDay: 3 });
    const rt = await fullRuntime(db);
    rt.db.size = async () => 1e9;
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    // It was too big before RAW_MAX_GB was set: no day has totals yet, then a few do.
    await makeRoom(rt, NOW, all());
    await setInstanceValue(db, ROOM_STATE, JSON.stringify({ full: { since: NOW, size: 1e9, max: 1, said: NOW } }));
    expect(await rollUp(rt, NOW, { days: 1, until: Infinity })).toBe(1);
    await db.run("UPDATE rollup_days SET cleared_at = 1");
    await db.run("UPDATE sites SET raw_from = rolled_until");
    await makeRoom(rt, NOW, all());
    expect((await pageviewUsage(db, { now: NOW })).full).toBeUndefined();
    expect(said).not.toHaveBeenCalled();
    await db.close?.();
  });

  it("does nothing without RAW_MAX_GB or while the database is small enough", async () => {
    const { db, rt } = await full(3);
    rt.config.rawMaxGb = 1;
    expect(await makeRoom(rt, NOW, all())).toEqual({ marked: 0, cleared: 0 });
    rt.config.rawMaxGb = undefined;
    expect(await makeRoom(rt, NOW, all())).toEqual({ marked: 0, cleared: 0 });
    expect(await runScheduled(rt, NOW)).not.toContain("make-room");
    expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    await db.close?.();
  });

  it("stops when deleting doesn't make the database smaller", async () => {
    const { db, rt } = await full(3);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.run("INSERT INTO instance (key, value) VALUES ('make-room', ?)", [JSON.stringify({ expected: 30_000_000, dropped: 0, at: NOW - DAY / 2 })]);
    expect(await makeRoom(rt, NOW, all())).toEqual({ marked: 0, cleared: 0 });
    // Once a day it tries again, and says so.
    expect((await makeRoom(rt, NOW + DAY, all())).marked).toBeGreaterThan(0);
    expect(errors.mock.calls.flat().join("\n")).toMatch(/doesn't make the database smaller/);
    await db.close?.();
  });

  it("RETENTION_DAYS deletes to the minute, and its days keep their totals", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const totals = async () => ((await reports(db)).overview as Record<string, unknown>);
    const before = await totals();
    rt.config.rawMaxGb = 1;
    rt.config.retentionDays = 40;
    const now = NOW + DAY / 2;
    const cutoff = now - 40 * DAY;
    await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff, now));
    expect(await count(db, "events", "ts < ?", [cutoff])).toBe(0);
    const rest = await count(db, "events", "ts >= ? AND ts < ?", [cutoff, cutoff + DAY / 2]);
    expect(rest).toBeGreaterThan(0);
    await makeRoom(rt, now, all());
    expect(await count(db, "events", "ts >= ? AND ts < ?", [cutoff, cutoff + DAY / 2])).toBe(rest);
    const after = await totals();
    for (const key of ["pageviews", "sessions", "visits", "revenue"]) expect(after[key]).toEqual(before[key]);
    await db.close?.();
  });

  it("RETENTION_DAYS waits for the totals of a day that has none yet", async () => {
    const db = await makeDb();
    await fillSite(db, { end: END, days: DAYS, perDay: 4 });
    const rt = await fullRuntime(db);
    const { rollUp } = await import("../src/server/services/rollups");
    await rollUp(rt, NOW, { days: 3, until: Infinity });
    // The last of the three days hasn't waited for as long as it may (MAX_WAIT).
    const cutoff = NOW - 46 * DAY;
    // Their totals are new: a backup being made now may only have the raw rows.
    await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff, NOW));
    expect(await count(db, "events", "ts < ?", [(await getSite(db, SITE))!.rolled_until])).toBeGreaterThan(0);
    await settle(db);
    const { rolled_until } = (await getSite(db, SITE))!;
    const events = await count(db, "events", "ts >= ?", [rolled_until]);
    await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff, NOW));
    expect(await count(db, "events", "ts < ?", [rolled_until])).toBe(0);
    expect(await count(db, "events", "ts >= ?", [rolled_until])).toBe(events);
    await db.close?.();
  });

  it("archives a day before its rows go, and only then deletes them", async () => {
    const { db, rt } = await full(5);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    const old = await db.all<{ id: string }>("SELECT id FROM events WHERE ts < ? ORDER BY id", [NOW - MIN_WINDOW - DAY]);
    const visits = await count(db, "sessions", "started_at < ?", [NOW - MIN_WINDOW - DAY]);
    // An archive that loses or changes what it's given: nothing goes.
    for (const get of [async () => null, async (key: string) => { const f = files.get(key)!; return f.slice(0, f.length - 9); }]) {
      rt.archive = { ...store, get };
      await expect(makeRoom(rt, NOW, all())).rejects.toThrow();
      expect((await getSite(db, SITE))!.raw_from).toBeUndefined();
    }
    await expect(makeRoom(rt, NOW, all())).rejects.toThrow();
    expect((await pageviewUsage(db, { now: NOW })).problems).toMatchObject([{ site: SITE, differs: [expect.stringMatching(/^archive: /)] }]);
    rt.archive = store;
    await until(rt);
    const read = (table: string) =>
      [...files].filter(([key]) => key.includes(`/${table}-`)).flatMap(([, data]) => gunzipSync(data).toString().trim().split("\n").map((line) => JSON.parse(line) as { id: string }));
    const archived = new Set(read("events").map((r) => r.id));
    expect(old.filter(({ id }) => !archived.has(id))).toEqual([]);
    expect(read("sessions").length).toBeGreaterThanOrEqual(visits);
    const manifests = [...files].filter(([key]) => key.endsWith("manifest.json")).map(([, data]) => JSON.parse(new TextDecoder().decode(data)) as { events: number; sessions: number });
    expect(manifests.reduce((n, m) => n + m.events, 0)).toBe(archived.size);
    expect([...files.keys()][0]).toMatch(new RegExp(`^openrev/${SITE}/2026-\\d\\d-\\d\\d_\\d+/`));
    // No names or emails in it.
    expect(JSON.stringify(read("sessions"))).not.toMatch(/example\.net/);
    await db.close?.();
  });

  it("archives the rest of a day when a person's visits were deleted from it", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    const { ts, ts_end } = (await db.first<{ ts: number; ts_end: number }>("SELECT ts, ts_end FROM rollup_days ORDER BY ts LIMIT 1"))!;
    const { visitor_id } = (await db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE started_at < ? ORDER BY started_at LIMIT 1", [ts_end]))!;
    for (const table of ["events", "sessions"]) await db.run(`DELETE FROM ${table} WHERE site_id = ? AND visitor_id = ?`, [SITE, visitor_id]);
    const left = await db.all<{ id: string }>("SELECT id FROM events WHERE ts >= ? AND ts < ? ORDER BY id", [ts, ts_end]);
    await until(rt);
    const inDay = [...files].filter(([k]) => k.includes(`_${ts}/`));
    const rows = inDay.filter(([k]) => k.includes("/events-")).flatMap(([, data]) => gunzipSync(data).toString().trim().split("\n").map((line) => JSON.parse(line) as { id: string; visitor_id: string }));
    expect(rows.map((r) => r.id).sort()).toEqual(left.map((r) => r.id).sort());
    expect(rows.some((r) => r.visitor_id === visitor_id)).toBe(false);
    await db.close?.();
  });

  it("adds days up again without a person who is erased, and leaves days without all their visits alone", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    const stats = (where: string) => db.all<Record<string, unknown>>(`SELECT * FROM rollup_stats WHERE ${where} ORDER BY dim, ts, value, meta`);
    const days = (where: string) => db.all<Record<string, unknown>>(`SELECT * FROM rollup_days WHERE ${where} ORDER BY ts`).then((l) => l.map(({ created_at: _, redo: __, ...d }) => d));
    const list = await db.all<{ ts: number; ts_end: number }>("SELECT ts, ts_end FROM rollup_days ORDER BY ts");
    // The first day's rows are gone, and those of the second partly, as after restoring a backup.
    await db.run("UPDATE sites SET raw_from = ?", [list[1].ts]);
    await clearDay(db, SITE, Number(list[0].ts), Number(list[0].ts_end), NOW, all());
    await db.run("DELETE FROM events WHERE ts >= ? AND ts < ? AND id IN (SELECT id FROM events WHERE ts >= ? ORDER BY ts LIMIT 3)", [list[1].ts, list[1].ts_end, list[1].ts]);
    const old = `ts < ${list[2].ts}`;
    const before = { days: await days(old), stats: await stats(old) };
    const people = (await db.all<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE started_at >= ? GROUP BY visitor_id ORDER BY COUNT(*) DESC, visitor_id LIMIT 60", [list[2].ts])).map((r) => r.visitor_id);
    const erase = (ids: string[]) =>
      db.batch([...eraseStatements(SITE, ids), ...ids.flatMap((id) => ["events", "sessions"].map((t) => ({ sql: `DELETE FROM ${t} WHERE site_id = ? AND visitor_id = ?`, params: [SITE, id] })))]);
    // One more before the first was dealt with.
    await erase(people.slice(0, 59));
    await erase(people.slice(59));
    await rollUpAll(rt, NOW);
    for (let i = 0; i < 20; i++) await rollUpAll(rt, NOW);
    expect(await count(db, "rollup_days", "redo > 0 OR erased > 0")).toBe(0);
    expect({ days: await days(old), stats: await stats(old) }).toEqual(before);
    const after = { days: await days(`NOT (${old})`), stats: await stats(`NOT (${old})`) };
    const visits = await count(db, "sessions", "started_at >= ? AND started_at < ?", [list[2].ts, END]);
    expect(after.days.reduce((n, d) => n + Number(d.visits), 0)).toBe(visits);
    // Nothing is missing from them now, so they're archived as whole days.
    await settle(db);
    await until(rt);
    const manifests = [...files].filter(([k]) => k.endsWith("manifest.json")).map(([, d]) => JSON.parse(new TextDecoder().decode(d)) as { from: number; incomplete?: true });
    expect(manifests.filter((m) => m.incomplete).map((m) => m.from)).toEqual([Number(list[1].ts)]);
    expect(manifests.length).toBeGreaterThan(5);
    const text = [...files].filter(([k]) => k.endsWith(".gz")).map(([, d]) => gunzipSync(d).toString()).join("");
    expect(people.filter((id) => text.includes(`"${id}"`))).toEqual([]);
    await db.close?.();
  });

  it("never counts, archives or deletes a source set by hand, and credits its payment", async () => {
    const { db, rt } = await full();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    // It's a row in sessions of a website that isn't in `sites`, and only its payment points to it.
    const hand = `by-hand:${SITE}`;
    const payment = (await db.first<{ id: string; ts: number }>("SELECT id, ts FROM payments WHERE site_id = ? ORDER BY ts LIMIT 1", [SITE]))!;
    const visits = await count(db, "rollup_days");
    const setSource = async (source: string) => {
      await db.run("DELETE FROM sessions WHERE site_id = ?", [hand]);
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, channel, source) VALUES (?, ?, ?, ?, ?, 0, 'Referral', ?)", [`by-hand:${payment.id}`, hand, `by-hand:${payment.id}`, FROM + DAY, FROM + DAY, source]);
      await db.run("UPDATE payments SET first_session_id = ?, last_session_id = ?, touch_session_id = ? WHERE id = ?", [...Array(3).fill(`by-hand:${payment.id}`), payment.id]);
    };
    await setSource("a podcast");
    const before = await reports(db);
    expect(JSON.stringify(before.source)).toContain("a podcast");
    await rollUpAll(rt, NOW);
    await until(rt);
    rt.config.retentionDays = 30;
    const cutoff = NOW - 30 * DAY;
    await deleteOldRows(db, cutoff, { batches: 1000, until: Infinity }, await passDays(rt, cutoff, NOW));
    expect(await count(db, "sessions", "site_id = ?", [hand])).toBe(1);
    expect(await count(db, "rollup_days")).toBe(visits);
    for (const table of ["rollup_days", "rollup_hours", "rollup_stats"]) expect(await count(db, table, "site_id = ?", [hand])).toBe(0);
    expect([...files].filter(([k]) => k.endsWith(".gz")).some(([k, d]) => k.includes("by-hand") || gunzipSync(d).toString().includes("by-hand:"))).toBe(false);
    const revenue = async (source: string) => {
      const site = (await getSite(db, SITE))!;
      const q = { site, range: { from: FROM, to: NOW, interval: "day", timezone: "UTC", previous: { from: FROM - (NOW - FROM), to: FROM } }, filters: [] } as unknown as stats.StatsQuery;
      return (await stats.breakdown(db, q, "source", { limit: 500 })).find((r) => r.value === source)?.revenue ?? 0;
    };
    const amount = await revenue("a podcast");
    expect(amount).toBeGreaterThan(0);
    // Revenue isn't in the totals, so another source needs no day to be added up again.
    await setSource("a friend");
    expect([await revenue("a podcast"), await revenue("a friend")]).toEqual([0, amount]);
    await db.close?.();
  });

  it("deletes the archive with the website, or its data", async () => {
    const { db, rt } = await full(2);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { files, store } = memoryArchive();
    rt.archive = store;
    await makeRoom(rt, NOW, all());
    files.set("openrev/other/2026-01-01_1/manifest.json", new Uint8Array());
    expect(files.size).toBeGreaterThan(1);
    await db.batch([...deleteSiteStatements(SITE, false), archiveDeleteStatement(SITE)]);
    await deleteOldArchives(db, { ...store, delete: async () => { throw new Error("offline"); } }).catch(() => {});
    await deleteOldArchives(db, store);
    expect([...files.keys()]).toEqual(["openrev/other/2026-01-01_1/manifest.json"]);
    expect(await count(db, "jobs", "name LIKE 'archive-delete:%'")).toBe(0);
    await db.close?.();
  });
});

it("reads only a few visitors' rows per batch, not the website's", async () => {
  const db = await testDb();
  await fillSite(db, { end: END, days: 10, perDay: 400 });
  await db.run("ANALYZE");
  const seen: string[] = [];
  const watch: Database = {
    ...db,
    run: async (sql, params) => (seen.push(sql), db.run(sql, params)),
    batch: async (statements) => (seen.push(...statements.map((s) => s.sql)), db.batch(statements)),
  };
  await clearDay(watch, SITE, END - 9 * DAY, END - 8 * DAY, NOW, all());
  for (const sql of seen.filter((s) => s.startsWith("DELETE"))) {
    const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, Array.from(sql.matchAll(/\?/g), () => 1))).map((r) => r.detail).join("\n");
    expect(plan).not.toMatch(/SCAN (?!CONSTANT)/);
    expect(plan).not.toMatch(/\b(l|p|c)\b[^\n]*\(site_id=\?\)(?! AND)/);
    expect(plan).not.toMatch(/events USING INDEX events_site_ts|sessions USING INDEX sessions_site_started/);
  }
  await db.close?.();
});

it("keeps the archive in a folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openrev-archive-"));
  const store = folderArchive(dir);
  expect(await store.list("openrev/a/")).toEqual([]);
  expect(await store.get("openrev/a/x")).toBeNull();
  await store.put("openrev/a/day/x.gz", new Uint8Array([1, 2]));
  await store.put("openrev/ab/day/y.gz", new Uint8Array([3]));
  expect([...(await store.get("openrev/a/day/x.gz"))!]).toEqual([1, 2]);
  expect(await store.list("openrev/a/")).toEqual(["openrev/a/day/x.gz"]);
  await expect(store.put("../out", new Uint8Array())).rejects.toThrow(/Not a storage key/);
  await store.delete(["openrev/a/day/x.gz"]);
  expect(await readdir(join(dir, "openrev/a"))).toEqual([]);
  await rm(dir, { recursive: true });
});

it("lists every page of an R2 bucket", async () => {
  const bucket: ArchiveBucket = {
    put: async () => ({}),
    get: async () => null,
    list: async ({ cursor }) => (cursor ? { objects: [{ key: "b" }], truncated: false } : { objects: [{ key: "a" }], truncated: true, cursor: "next" }),
    delete: async () => {},
  };
  expect(await r2Archive(bucket).list("")).toEqual(["a", "b"]);
  expect(await r2Archive(bucket).get("a")).toBeNull();
});
