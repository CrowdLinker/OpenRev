import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import type { ObjectStore } from "../src/server/lib/object-store";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { ingestEvent } from "../src/server/services/ingest";
import {
  addPart,
  dailyBytes,
  dailyMax,
  dailyMaxMatters,
  deleteAllRecordings,
  deleteLeftoverRecordings,
  deleteRecording,
  deleteVisitorRecordings,
  inSample,
  maintainRecordings,
  MAX_PARTS,
  MAX_TEXT_BYTES,
  purgeRecordings,
  readPart,
  replayUsage,
  startRecording,
  type ReplaySettings,
} from "../src/server/services/replay";
import { optionalFiles } from "../src/server/services/optional-files";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const NOW = Date.UTC(2026, 11, 15, 12);
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const NONE = { pages: 0, clicks: 0, errors: 0, rage: 0, dead: 0 };
const part = (s: string) => new TextEncoder().encode(JSON.stringify({ text: s }));

function memoryStore() {
  const files = new Map<string, Uint8Array>();
  const store: ObjectStore = {
    put: async (k, v) => void files.set(k, v),
    get: async (k) => files.get(k) ?? null,
    delete: async (keys) => keys.forEach((k) => files.delete(k)),
  };
  return { files, store };
}

const unzip = async (data: Uint8Array) => JSON.parse(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip") as never)).text());

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("session recordings (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let files: Map<string, Uint8Array>;
  let siteId: string;
  let n = 0;

  const configure = async (replay: Partial<ReplaySettings>, more: Record<string, unknown> = {}) => {
    await db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ ...more, replay: { enabled: true, ...replay } }), siteId]);
    invalidateSite(siteId);
  };
  const visit = async (id: string, opts: { at?: number; visitor?: string; goals?: number } = {}) => {
    const at = opts.at ?? NOW;
    await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, goals, channel) VALUES (?, ?, ?, ?, ?, ?, 'Direct')", [id, siteId, opts.visitor ?? `visitor-${id}`, at, at, opts.goals ?? 0]);
  };
  const event = (session: string, type: string, name: string | null, path: string) =>
    db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [`event-${++n}`, siteId, session, `visitor-${session}`, NOW, type, name, path]);
  const pay = (session: string, type = "new") =>
    db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, last_session_id, created_at)
       VALUES (?, ?, 'stripe', ?, ?, 100, 'USD', 100, 'USD', ?, ?, ?, ?)`,
      [`pay-${++n}`, siteId, `tx-${n}`, type, NOW, `visitor-${session}`, session, NOW],
    );
  const start = (sessionId: string, more: { href?: string; optedOut?: boolean; userAgent?: string; ip?: string; now?: number } = {}) =>
    startRecording(rt, { sessionId, href: more.href ?? "https://example.com/pricing?email=a@b.co" }, { ip: more.ip ?? "203.0.113.9", geo: null, userAgent: more.userAgent ?? UA, optedOut: !!more.optedOut }, more.now ?? NOW);
  const started = async (sessionId: string, now = NOW) => {
    await visit(sessionId, { at: now });
    const res = await start(sessionId, { now });
    if (!res.ok) throw new Error(res.reason);
    return res.id;
  };
  const row = (id: string) => db.first<Record<string, unknown>>("SELECT * FROM replay_recordings WHERE id = ?", [id]);

  beforeEach(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    const memory = memoryStore();
    files = memory.files;
    rt.replay = { store: memory.store, kind: "folder", prefix: "" };
    siteId = `${_name}-site${++n}`;
    await db.run("INSERT INTO sites (id, domain, name, created_at) VALUES (?, 'example.com', 'Example', ?)", [siteId, NOW - 90 * DAY]);
    await configure({});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close?.();
  });

  it("is off until someone turns it on, and without storage", async () => {
    await visit("session-1");
    await db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [siteId]);
    invalidateSite(siteId);
    expect(await start("session-1")).toEqual({ ok: false, reason: "off" });
    await configure({});
    rt.replay = {};
    expect(await start("session-1")).toEqual({ ok: false, reason: "off" });
  });

  it("tells the browser the newest rules, also when another server saved them", async () => {
    await configure({});
    expect(await optionalFiles(rt, { websiteId: siteId, sessionId: "session-1", visitorId: "visitor-session-1", href: "https://example.com/" } as never, false)).toBeDefined();
    await visit("session-1");
    // Nothing here says that the settings have changed.
    await db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ replay: { enabled: true, sample: 100, mask: [".name"] } }), siteId]);
    expect(await start("session-1")).toMatchObject({ mask: [".name"] });
  });

  it("keeps the parts in storage, gzipped, and one row in the database without the query string", async () => {
    const id = await started("session-1");
    expect(await addPart(rt, id, part("one"), { ...NONE, pages: 1, clicks: 2 }, NOW + 1000)).toBe("ok");
    const gz = new Uint8Array(await new Response(new Blob([part("two")]).stream().pipeThrough(new CompressionStream("gzip") as never)).arrayBuffer());
    expect(await addPart(rt, id, gz, { ...NONE, errors: 1 }, NOW + 2000)).toBe("ok");
    expect([...files.keys()]).toEqual([`replay/${siteId}/${id}/1.gz`, `replay/${siteId}/${id}/2.gz`]);
    expect(await unzip((await readPart(rt, siteId, id, 1))!)).toEqual({ text: "one" });
    expect(await unzip((await readPart(rt, siteId, id, 2))!)).toEqual({ text: "two" });
    expect(await row(id)).toMatchObject({ entry_page: "/pricing", parts: 2, pages: 1, clicks: 2, errors: 1, visitor_id: "visitor-session-1" });
  });

  it("goes on with the same recording on the visit's next page", async () => {
    const id = await started("session-1");
    expect(await start("session-1", { href: "https://example.com/other", now: NOW + 5000 })).toMatchObject({ ok: true, id });
    expect((await replayUsage(db, (await getSite(db, siteId))!, NOW)).month).toBe(1);
  });

  it("starts one recording when two tabs ask at once", async () => {
    await visit("session-1");
    const [a, b] = await Promise.all([start("session-1"), start("session-1")]);
    expect(a.ok && b.ok && a.id === b.id).toBe(true);
    expect((await replayUsage(db, (await getSite(db, siteId))!, NOW)).month).toBe(1);
  });

  it("records only visits that were counted, on the website's own pages, from people who didn't opt out", async () => {
    expect(await start("session-unknown")).toEqual({ ok: false, reason: "no_visit" });
    await visit("session-old", { at: NOW - HOUR });
    expect(await start("session-old")).toEqual({ ok: false, reason: "no_visit" });
    await visit("session-1");
    expect(await start("session-1", { optedOut: true })).toEqual({ ok: false, reason: "opted_out" });
    expect(await start("session-1", { userAgent: "Googlebot/2.1" })).toEqual({ ok: false, reason: "bot" });
    expect(await start("session-1", { href: "https://evil.test/" })).toEqual({ ok: false, reason: "invalid" });
    await configure({ excludedPaths: ["/account/*"] });
    expect(await start("session-1", { href: "https://example.com/account/billing" })).toEqual({ ok: false, reason: "excluded" });
    expect(await db.first("SELECT 1 FROM replay_recordings")).toBeNull();
  });

  it("doesn't record visitors without cookies, unless the owner chose to", async () => {
    await visit("session-1", { visitor: "h" + "0123456789abcdef".repeat(2).slice(0, 31) });
    expect(await start("session-1")).toEqual({ ok: false, reason: "no_consent" });
    await visit("session-2");
    await configure({}, { cookieless: true });
    expect(await start("session-2")).toEqual({ ok: false, reason: "no_consent" });
    await configure({ cookieless: true }, { cookieless: true });
    expect((await start("session-1")).ok).toBe(true);
  });

  it("records visits outside the sample once they reach a goal or a checkout", async () => {
    await configure({ sample: 0, checkoutPaths: ["/buy*", "/100%_off"] });
    for (const id of ["session-plain", "session-path", "session-link", "session-near"]) await visit(id);
    await visit("session-goal", { goals: 1 });
    await event("session-path", "pageview", null, "/buy/pro");
    await event("session-link", "outbound", "https://buy.stripe.com/abc", "/");
    await event("session-near", "pageview", null, "/100x-off");
    const results = Object.fromEntries(await Promise.all(["plain", "path", "link", "near", "goal"].map(async (s) => [s, (await start(`session-${s}`)).ok])));
    expect(results).toEqual({ plain: false, path: true, link: true, near: false, goal: true });
  });

  it("loads the recorder only for visits that may be recorded", async () => {
    const wanted = async (body: Record<string, unknown> = {}, optedOut = false) =>
      !!(await optionalFiles(rt, { websiteId: siteId, sessionId: "session-1", visitorId: "visitor-session-1", href: "https://example.com/pricing", ...body } as never, optedOut)).load?.includes("replay");
    await visit("session-1");
    expect(await wanted()).toBe(true);
    expect(await wanted({}, true)).toBe(false);
    // Without cookies, on an excluded page, from an app, and for what isn't a visit's event.
    await configure({ excludedPaths: ["/account*"] });
    for (const body of [{ visitorId: undefined }, { href: "https://example.com/account/me" }, { href: "app://example/pricing" }, { type: "identify" }, { sessionId: undefined }]) expect(await wanted(body), JSON.stringify(body)).toBe(false);
    // Outside the sample: from a goal or a checkout page on, and on every page after it.
    await configure({ sample: 0 });
    expect(await wanted()).toBe(false);
    expect(await wanted({ type: "goal", name: "signup" })).toBe(true);
    expect(await wanted({ href: "https://example.com/checkout/pay" })).toBe(true);
    await db.run("UPDATE sessions SET goals = 1 WHERE id = 'session-1'");
    expect(await wanted()).toBe(true);
    // Back from a checkout on another website, also when a minute ago the visit was still an ordinary one.
    await visit("session-2");
    const second = { sessionId: "session-2", visitorId: "visitor-session-2" };
    expect(await wanted(second)).toBe(false);
    await event("session-2", "outbound", "https://buy.stripe.com/abc", "/pricing");
    await wanted({ ...second, type: "outbound" });
    expect(await wanted({ ...second, href: "https://example.com/thanks" })).toBe(true);
    // Off, or without storage.
    await configure({ enabled: false });
    expect(await wanted()).toBe(false);
    await configure({});
    rt.replay = {};
    expect(await wanted()).toBe(false);
  });

  it("answers an event as always when it can't tell whether to record", async () => {
    await configure({ sample: 0 });
    const broken = { ...rt, db: { ...rt.db, first: () => Promise.reject(new Error("busy")) } } as never;
    const body = { websiteId: siteId, sessionId: "session-1", visitorId: "visitor-session-1", href: "https://example.com/pricing" } as never;
    await optionalFiles(rt, { ...(body as object), sessionId: "session-0" } as never, false);
    expect(await optionalFiles(broken, body, false)).toEqual({});
  });

  it("doesn't load the recorder for ordinary visits for some minutes once a limit is reached", async () => {
    await configure({ monthlyLimit: 10 });
    const now = Date.now();
    const wanted = async (sessionId: string) => !!(await optionalFiles(rt, { websiteId: siteId, sessionId, visitorId: `visitor-${sessionId}`, href: "https://example.com/" } as never, false)).load;
    for (let i = 0; i < 5; i++) await started(`session-${i}`, now);
    expect(await wanted("session-new")).toBe(true);
    await visit("session-new", { at: now });
    expect(await start("session-new", { now })).toMatchObject({ ok: false, reason: "daily_limit" });
    expect(await wanted("session-other")).toBe(false);
    // One that's being recorded goes on.
    expect(await wanted("session-1")).toBe(true);
  });

  it("stops a recording that's too long, too big, over, deleted or turned off", async () => {
    const id = await started("session-1");
    expect(await addPart(rt, id, part("late"), NONE, NOW + HOUR)).toBe("stop");
    await db.run("UPDATE replay_recordings SET parts = ? WHERE id = ?", [MAX_PARTS, id]);
    expect(await addPart(rt, id, part("x"), NONE, NOW)).toBe("stop");
    expect(await start("session-1")).toEqual({ ok: false, reason: "too_long" });
    await db.run("UPDATE replay_recordings SET parts = 0 WHERE id = ?", [id]);
    expect(await addPart(rt, id, new TextEncoder().encode("<script>"), NONE, NOW)).toBe("invalid");
    await configure({ enabled: false });
    expect(await addPart(rt, id, part("x"), NONE, NOW)).toBe("stop");
    await configure({});
    await deleteAllRecordings(rt, siteId);
    expect(await addPart(rt, id, part("x"), NONE, NOW)).toBe("stop");
    expect(await start("session-1")).toEqual({ ok: false, reason: "deleted" });
    expect(files.size).toBe(0);
  });

  it("stops uploads when a website reached what it may store in a day", async () => {
    const id = await started("session-1");
    await db.run("UPDATE replay_days SET bytes = ? WHERE site_id = ?", [dailyBytes(1000), siteId]);
    expect(await addPart(rt, id, part("x"), NONE, NOW)).toBe("stop");
    expect(files.size).toBe(0);
    expect(await addPart(rt, id, part("x"), NONE, NOW + 1)).toBe("stop");
  });

  it("gives ordinary visits a tenth of the limit per day, and visits that matter more", async () => {
    await configure({ monthlyLimit: 50 });
    for (let i = 0; i < dailyMax(50); i++) await started(`session-${i}`);
    await visit("session-next");
    expect(await start("session-next")).toEqual({ ok: false, reason: "daily_limit" });
    await visit("session-goal", { goals: 1 });
    expect((await start("session-goal")).ok).toBe(true);
    expect(await replayUsage(db, (await getSite(db, siteId))!, NOW)).toMatchObject({ month: 6, fullToday: true, full: false });
  });

  it("keeps to the monthly limit when visits start at once, and gives the place back when one fails", async () => {
    await configure({ monthlyLimit: 10 });
    for (let i = 0; i < 9; i++) await started(`session-${i}`, NOW - (12 - i) * DAY);
    for (const id of ["session-a", "session-b", "session-c"]) await visit(id);
    const broken = { ...rt, db: Object.assign(Object.create(db), { run: (sql: string, params?: never[]) => (sql.includes("INSERT INTO replay_recordings") ? Promise.reject(new Error("away")) : db.run(sql, params)) }) };
    await expect(startRecording(broken, { sessionId: "session-a", href: "https://example.com/" }, { ip: "", userAgent: "Mozilla/5.0 Chrome/140.0.0.0", geo: null, optedOut: false }, NOW)).rejects.toThrow("away");
    const results = await Promise.all(["session-a", "session-b", "session-c"].map((id) => start(id)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await replayUsage(db, (await getSite(db, siteId))!, NOW)).month).toBe(10);
  });

  describe("with a limit for all websites together", () => {
    /** Another website that has recorded this much this month, and uploaded this much today. */
    const other = async (month: number, bytes = 0) => {
      const id = `${_name}-other${++n}`;
      await db.run("INSERT INTO sites (id, domain, name, created_at) VALUES (?, 'example.org', 'Other', 0)", [id]);
      await db.run("INSERT INTO replay_days (site_id, day, ordinary, bytes) VALUES (?, ?, ?, 0), (?, ?, 0, ?), (?, ?, 5000, 5000)", [id, dayOf(NOW - DAY), month, id, dayOf(NOW), bytes, id, dayOf(NOW - 45 * DAY)]);
    };
    const usage = async () => replayUsage(db, (await getSite(db, siteId))!, NOW, rt.replay!.monthlyMax);

    it("records until it's reached, then only visits that matter, in place of this website's ordinary ones", async () => {
      await other(8);
      rt.replay!.monthlyMax = 10;
      const first = await started("session-1", NOW - 2 * HOUR);
      expect((await usage()).together).toEqual({ month: 9, monthlyLimit: 10, full: false, stoppedToday: false });
      await started("session-2", NOW - 1.5 * HOUR);
      await visit("session-3");
      expect(await start("session-3")).toEqual({ ok: false, reason: "limit" });
      expect(await usage()).toMatchObject({ month: 2, full: false, replacing: true, together: { month: 10, full: true } });
      await visit("session-4", { goals: 1 });
      expect((await start("session-4")).ok).toBe(true);
      expect(await db.first("SELECT deleted_at FROM replay_recordings WHERE id = ?", [first])).not.toEqual({ deleted_at: null });
      expect((await usage()).together).toMatchObject({ month: 10 });
      // One more ordinary recording is left, then none. The other website's stay.
      await visit("session-5", { goals: 1 });
      expect((await start("session-5")).ok).toBe(true);
      await visit("session-6", { goals: 1 });
      expect(await start("session-6")).toEqual({ ok: false, reason: "limit" });
      // The scheduled job marks the two as visits that matter.
      await maintainRecordings(rt, NOW);
      expect(await usage()).toMatchObject({ replacing: false, together: { month: 10, full: true } });
    });

    it("keeps a website's own limit within it", async () => {
      await other(0);
      rt.replay!.monthlyMax = 1000;
      await configure({ monthlyLimit: 10 });
      for (let i = 0; i < 10; i++) await started(`session-${i}`, NOW - (12 - i) * DAY);
      await visit("session-next");
      expect(await start("session-next")).toEqual({ ok: false, reason: "limit" });
      expect(await usage()).toMatchObject({ full: true, together: { full: false } });
    });

    it("records nothing with 0, and takes no more parts", async () => {
      await other(0);
      const id = await started("session-1");
      rt.replay!.monthlyMax = 0;
      expect(await addPart(rt, id, part("x"), NONE, NOW)).toBe("stop");
      await visit("session-2", { goals: 1 });
      expect(await start("session-2")).toEqual({ ok: false, reason: "limit" });
      expect(await usage()).toMatchObject({ replacing: false, together: { monthlyLimit: 0, full: true } });
    });

    it("limits what they upload in a day", async () => {
      await other(0, 50 * 1024 * 1024 - 1);
      rt.replay!.monthlyMax = 10;
      const id = await started("session-1");
      expect(await addPart(rt, id, part("x"), NONE, NOW)).toBe("ok");
      expect(await addPart(rt, id, part("x"), NONE, NOW)).toBe("stop");
      expect((await usage()).together).toMatchObject({ stoppedToday: true });
      expect((await usage()).stoppedToday).toBe(false);
    });

    it("adds up with the table's key, not by reading every row", async () => {
      if (_name !== "sqlite") return;
      const sql = "SELECT SUM(ordinary + matters - removed) FROM replay_days WHERE site_id IN (SELECT id FROM sites) AND day >= ? AND day <= ?";
      const plan = await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ["2026-01-01", "2026-01-31"]);
      expect(plan.map((p) => p.detail).join("; ")).toMatch(/SEARCH replay_days .*site_id=\? AND day>\? AND day<\?/);
    });
  });

  it("doesn't pass the monthly limit when two visits that matter take the same ordinary recording", async () => {
    await configure({ monthlyLimit: 10 });
    for (let i = 0; i < 10; i++) await started(`session-${i}`, NOW - (12 - i) * DAY);
    await visit("session-a", { goals: 1 });
    await visit("session-b", { goals: 1 });
    // Both look before either takes one.
    const waiting: (() => void)[] = [];
    let looked = 0;
    const all = async (sql: string, params?: never[]) => {
      const rows = await db.all(sql, params);
      if (sql.includes("ORDER BY started_at LIMIT") && ++looked <= 4) {
        if (looked % 2) await new Promise<void>((resolve) => waiting.push(resolve));
        else waiting.splice(0).forEach((resolve) => resolve());
      }
      return rows;
    };
    const usual = rt;
    rt = { ...rt, db: Object.assign(Object.create(db), { all }) };
    const results = await Promise.all([start("session-a"), start("session-b")]);
    rt = usual;
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect((await replayUsage(db, (await getSite(db, siteId))!, NOW)).month).toBe(10);
    expect(await db.first("SELECT COUNT(*) AS n FROM replay_recordings WHERE site_id = ? AND deleted_at IS NULL", [siteId])).toEqual({ n: 10 });
  });

  it("gets to every website, also when a run is cut short", async () => {
    for (let i = 0; i < 3; i++) await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.org', 'x', 'UTC', 'USD', ?, 0)", [`rotate-${i}`, JSON.stringify({ replay: { enabled: true } })]);
    const reached = new Set<unknown>();
    // Once a day, as on some hosts.
    for (let k = 0; k < 6; k++) {
      let left = 1;
      const run = (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("UPDATE replay_recordings") && left-- <= 0) throw new Error("too many queries");
        if (sql.startsWith("UPDATE replay_recordings")) reached.add(params[1]);
        return db.run(sql, params as never[]);
      };
      await maintainRecordings({ ...rt, db: Object.assign(Object.create(db), { run }) }, NOW + k * DAY).catch(() => {});
    }
    for (let i = 0; i < 3; i++) expect(reached).toContain(`rotate-${i}`);
    await db.run("DELETE FROM sites WHERE id LIKE 'rotate-%'");
  });

  it("looks at 4 websites per run on Cloudflare, and gets to all 25", async () => {
    await db.run("DELETE FROM sites WHERE id = ?", [siteId]);
    for (let i = 0; i < 25; i++) await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.org', 'x', 'UTC', 'USD', ?, 0)", [`many-${i}`, JSON.stringify({ replay: { enabled: true } })]);
    const reached: unknown[] = [];
    let queries = 0;
    const counting = Object.create(db) as Database;
    for (const key of ["run", "all", "first"] as const) {
      Object.assign(counting, { [key]: (sql: string, params: unknown[] = []) => {
        queries++;
        if (sql.startsWith("UPDATE replay_recordings") && sql.includes("started_at < ?")) reached.push(params[1]);
        return db[key](sql, params as never[]);
      } });
    }
    for (let k = 0; k < 7; k++) {
      queries = 0;
      await maintainRecordings({ ...rt, platform: "cloudflare", db: counting }, NOW + k * DAY);
      expect(reached).toHaveLength(4 * (k + 1));
      expect(queries).toBeLessThanOrEqual(22);
    }
    expect(new Set(reached).size).toBe(25);
    // Elsewhere there's no such limit.
    await maintainRecordings({ ...rt, platform: "node", db: counting }, NOW);
    expect(reached).toHaveLength(7 * 4 + 25);
    await db.run("DELETE FROM sites WHERE id LIKE 'many-%'");
  });

  it("at the monthly limit, replaces the oldest ordinary recording and keeps those that matter", async () => {
    await configure({ monthlyLimit: 10 });
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await started(`session-${i}`, NOW - (12 - i) * DAY));
    // The two oldest matter: one paid later, one had an error.
    const later = async (id: string) => (await visit(id, { goals: 1 }), start(id));
    await pay("session-0");
    await db.run("UPDATE replay_recordings SET errors = 1 WHERE id = ?", [ids[1]]);
    const site = (await getSite(db, siteId))!;
    expect(await replayUsage(db, site, NOW)).toMatchObject({ month: 10, full: true, replacing: true });
    // An ordinary visit doesn't replace anything.
    await visit("session-ordinary");
    expect(await start("session-ordinary")).toEqual({ ok: false, reason: "limit" });
    expect((await later("session-new")).ok).toBe(true);
    expect((await row(ids[2]))!.deleted_at).not.toBeNull();
    for (const i of [0, 1, 3]) expect((await row(ids[i]))!.deleted_at, String(i)).toBeNull();
    expect((await replayUsage(db, site, NOW)).month).toBe(10);
    // Once only recordings that matter are left, nothing new is recorded.
    await db.run("UPDATE replay_recordings SET rage = 1");
    expect(await later("session-last")).toEqual({ ok: false, reason: "limit" });
    expect(await replayUsage(db, site, NOW)).toMatchObject({ full: true, replacing: false });
    // The next visits don't look for one again, which would read a lot each time.
    const run = vi.spyOn(db, "run");
    expect(await later("session-again")).toEqual({ ok: false, reason: "limit" });
    expect(run.mock.calls.filter(([sql]) => !sql.includes("INSERT INTO sessions"))).toEqual([]);
    run.mockRestore();
    // The next month starts from zero.
    const january = Date.UTC(2027, 0, 1, 1);
    await started("session-january", january);
  });

  it("marks who paid, and not for a renewal", async () => {
    const [paid, renewed] = [await started("session-1"), await started("session-2")];
    await pay("session-1");
    await pay("session-2", "renewal");
    await db.run("UPDATE sessions SET goals = 2 WHERE id = 'session-2'");
    await maintainRecordings(rt, NOW);
    expect(await row(paid)).toMatchObject({ paid: 1, goals: 0 });
    expect(await row(renewed)).toMatchObject({ paid: 0, goals: 2 });
  });

  it("deletes recordings after keepDays or RETENTION_DAYS, whichever is first", async () => {
    const old = await started("session-1", NOW - 8 * DAY);
    const recent = await started("session-2", NOW - 2 * DAY);
    await maintainRecordings(rt, NOW);
    expect((await row(old))!.deleted_at).toBeNull();
    rt.config.retentionDays = 7;
    await maintainRecordings(rt, NOW);
    expect((await row(old))!.deleted_at).not.toBeNull();
    await configure({ keepDays: 1 });
    await maintainRecordings(rt, NOW);
    expect((await row(recent))!.deleted_at).not.toBeNull();
  });

  it("keeps the row until the files are gone", async () => {
    const id = await started("session-1");
    await addPart(rt, id, part("one"), NONE, NOW);
    await db.run("UPDATE replay_recordings SET deleted_at = ? WHERE id = ?", [NOW, id]);
    // An upload may still be on its way.
    expect(await purgeRecordings(rt, NOW + 60_000)).toBe(0);
    expect(files.size).toBe(1);
    const { delete: remove } = rt.replay!.store!;
    rt.replay!.store!.delete = async () => {
      throw new Error("storage is down");
    };
    await expect(purgeRecordings(rt, NOW + HOUR)).rejects.toThrow("storage is down");
    expect(await row(id)).not.toBeNull();
    rt.replay!.store!.delete = remove;
    expect(await purgeRecordings(rt, NOW + HOUR)).toBe(1);
    expect(files.size).toBe(0);
    // The visit may go on after the files went: its recording must not start again.
    expect(await start("session-1", { now: NOW + 1000 })).toEqual({ ok: false, reason: "deleted" });
    await maintainRecordings(rt, NOW + 2 * DAY);
    expect(await row(id)).toBeNull();
  });

  it("goes on with a big recording where the last run stopped", async () => {
    const id = await started("session-1");
    for (let i = 0; i < 90; i++) files.set(`replay/${siteId}/${id}/${i + 1}.gz`, part("x"));
    await db.run("UPDATE replay_recordings SET parts = 90, deleted_at = ? WHERE id = ?", [NOW, id]);
    rt.platform = "cloudflare";
    rt.replay!.kind = "s3";
    const left: number[] = [];
    for (let i = 0; i < 3; i++) {
      await purgeRecordings(rt, NOW + HOUR);
      left.push(files.size);
    }
    expect(left).toEqual([50, 10, 0]);
    // Two runs that overlap delete the same files, and don't lose track of the others.
    const other = await started("session-2");
    for (let i = 0; i < 90; i++) files.set(`replay/${siteId}/${other}/${i + 1}.gz`, part("x"));
    await db.run("UPDATE replay_recordings SET parts = 90, deleted_at = ? WHERE id = ?", [NOW, other]);
    const store = rt.replay!.store!;
    const { delete: remove } = store;
    let both = () => {};
    const met = new Promise<void>((resolve) => (both = resolve));
    let waiting = 0;
    store.delete = async (keys) => {
      if (++waiting === 2) both();
      await met;
      await remove(keys);
    };
    await Promise.all([purgeRecordings(rt, NOW + HOUR), purgeRecordings(rt, NOW + HOUR)]);
    store.delete = remove;
    expect((await row(other))!.parts).toBe(50);
    for (let i = 0; i < 2; i++) await purgeRecordings(rt, NOW + HOUR);
    expect(files.size).toBe(0);
  });

  it("forgets whose a deleted recording was", async () => {
    const id = await started("session-1");
    await deleteRecording(rt, siteId, id);
    expect(await row(id)).toMatchObject({ visitor_id: "", entry_page: null });
  });

  it("gives room back when the owner deletes recordings", async () => {
    await configure({ monthlyLimit: 50 });
    const ids = [await started("session-1"), await started("session-2"), await started("session-3")];
    const month = async () => (await replayUsage(db, (await getSite(db, siteId))!, NOW)).month;
    expect(await deleteRecording(rt, siteId, ids[0])).toBe(true);
    expect(await deleteRecording(rt, siteId, ids[0])).toBe(false);
    expect(await month()).toBe(2);
    await deleteAllRecordings(rt, siteId);
    expect(await month()).toBe(0);
    // Deleting a person's does too.
    await started("session-4");
    await deleteVisitorRecordings(rt, siteId, "visitor-session-4");
    expect(await month()).toBe(0);
  });

  it("gives room back once when a recording is deleted several times at the same moment", async () => {
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await started(`session-${i}`));
    const deleted = await Promise.all(ids.flatMap((id) => [1, 2, 3].map(() => deleteRecording(rt, siteId, id))));
    expect(deleted.filter(Boolean)).toHaveLength(12);
    expect((await replayUsage(db, (await getSite(db, siteId))!, NOW)).month).toBe(0);
  });

  it("limits the visits with a goal per day too: anyone can send goals", async () => {
    await configure({ monthlyLimit: 40 });
    for (let i = 0; i < dailyMaxMatters(40); i++) {
      await visit(`session-${i}`, { goals: 1 });
      expect((await start(`session-${i}`)).ok).toBe(true);
    }
    await visit("session-next", { goals: 1 });
    expect(await start("session-next")).toEqual({ ok: false, reason: "daily_limit" });
  });

  it("follows the website's own exclusions, also in a visit that began elsewhere", async () => {
    await configure({ excludedPaths: ["/thanks"] }, { excludedPaths: ["/account/*"], excludedIps: ["198.51.100.7"] });
    await visit("session-1");
    expect(await start("session-1", { href: "https://example.com/account/billing" })).toEqual({ ok: false, reason: "excluded" });
    expect(await start("session-1", { ip: "198.51.100.7" })).toEqual({ ok: false, reason: "excluded" });
    expect(await start("session-1")).toMatchObject({ ok: true, excludedPaths: ["/account/*", "/thanks"] });
  });

  it("doesn't start a recording for a visit or website that's deleted at that moment", async () => {
    await visit("session-1");
    await visit("session-2");
    const first = db.first.bind(db);
    // Right after the visit was read.
    const spy = vi.spyOn(db, "first").mockImplementation((async (sql: string, params?: never[]) => {
      const result = await first(sql, params);
      if (sql.startsWith("SELECT id, site_id, visitor_id, goals, device FROM sessions")) await db.run("DELETE FROM sessions WHERE id = 'session-1'");
      return result;
    }) as typeof db.first);
    expect(await start("session-1")).toEqual({ ok: false, reason: "no_visit" });
    spy.mockRestore();
    expect((await replayUsage(db, (await getSite(db, siteId))!, NOW)).month).toBe(0);
    await db.run("DELETE FROM sites WHERE id = ?", [siteId]);
    expect(await start("session-2")).toEqual({ ok: false, reason: "no_visit" });
  });

  it("finds recordings whose website is gone", async () => {
    const id = await started("session-1");
    await deleteLeftoverRecordings(db, NOW);
    expect((await row(id))!.deleted_at).toBeNull();
    await db.run("DELETE FROM sites WHERE id = ?", [siteId]);
    await deleteLeftoverRecordings(db, NOW);
    expect((await row(id))!.deleted_at).not.toBeNull();
  });

  it("only writes recordings that change when it looks who paid", async () => {
    await started("session-1");
    await started("session-2");
    await pay("session-1");
    await db.run("UPDATE sessions SET goals = 1 WHERE id = 'session-2'");
    const changes = async () => {
      const run = db.run.bind(db);
      let n = 0;
      const spy = vi.spyOn(db, "run").mockImplementation(async (sql, params) => {
        const res = await run(sql, params);
        if (sql.startsWith("UPDATE replay_recordings")) n += res.changes;
        return res;
      });
      await maintainRecordings(rt, NOW);
      spy.mockRestore();
      return n;
    };
    expect(await changes()).toBe(2);
    expect(await changes()).toBe(0);
  });

  it("looks a recording up before it compresses anything, and takes less as text", async () => {
    const compress = vi.spyOn(globalThis, "CompressionStream");
    expect(await addPart(rt, "unknown-recording", part("x"), NONE, NOW)).toBe("stop");
    const id = await started("session-1");
    expect(await addPart(rt, id, part("x".repeat(MAX_TEXT_BYTES)), NONE, NOW)).toBe("invalid");
    expect(compress).not.toHaveBeenCalled();
  });

  it("deletes everything recorded of one person, and nobody else", async () => {
    const [a, b, other] = [await started("session-1"), await started("session-2"), await started("session-3")];
    for (const id of [a, b, other]) await addPart(rt, id, part("x"), NONE, NOW);
    // session-2 moved to visitor-session-1 after its recording began.
    await db.run("UPDATE sessions SET visitor_id = 'visitor-session-1' WHERE id = 'session-2'");
    expect(await deleteVisitorRecordings(rt, siteId, "visitor-session-1")).toBe(2);
    await vi.waitFor(() => expect([...files.keys()]).toEqual([`replay/${siteId}/${other}/1.gz`]));
    expect((await row(other))!.deleted_at).toBeNull();
  });

  it("follows a visitor who gives consent during the visit", async () => {
    await configure({ cookieless: true });
    const meta = { ip: "203.0.113.9", userAgent: UA, geo: null };
    const send = (body: Record<string, unknown>) => ingestEvent(rt, { websiteId: siteId, href: "https://example.com/", sessionId: "session-c1", ...body }, meta);
    await send({ type: "pageview" });
    const res = await start("session-c1", { now: Date.now() });
    expect(res.ok).toBe(true);
    await send({ type: "consent", visitorId: "visitor-consented" });
    expect(await row((res as { id: string }).id)).toMatchObject({ visitor_id: "visitor-consented" });
  });

  describe("over HTTP", () => {
    let app: ReturnType<typeof createApp>;
    const cookies: Record<string, string> = {};
    const call = (method: string, path: string, who?: string, body?: unknown, headers: Record<string, string> = {}) =>
      app.request(`http://localhost${path}`, {
        method,
        headers: { "Content-Type": "application/json", "User-Agent": UA, ...(who ? { cookie: cookies[who] } : {}), ...headers },
        body: body === undefined ? undefined : body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
      });

    beforeEach(async () => {
      app = createApp(() => rt);
      for (const role of ["owner", "viewer"]) {
        await db.run("INSERT INTO users (id, email, password_hash, is_admin, created_at) VALUES (?, ?, 'x', 0, 0)", [role, `${role}@example.com`]);
        await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, 0, 0)", [siteId, role, role]);
        cookies[role] = `${SESSION_COOKIE}=${await createSession(db, role)}`;
      }
    });

    it("takes recordings from any website, but not from browsers that opt out", async () => {
      await visit("session-1", { at: Date.now() });
      const body = { sessionId: "session-1", href: "https://example.com/" };
      expect(await (await call("POST", "/api/replay", undefined, body, { "Sec-GPC": "1" })).json()).toEqual({ ok: false, reason: "opted_out" });
      const res = await call("POST", "/api/replay", undefined, body, { Origin: "https://example.com" });
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      const { id } = (await res.json()) as { id: string };
      expect((await call("POST", `/api/replay/${id}?p=1&c=-5&e=99999&r=x`, undefined, part("x"))).status).toBe(202);
      expect(await (await call("POST", `/api/replay/${id}`, undefined, part("x"), { DNT: "1" })).json()).toEqual({ ok: false, stop: true });
      expect(await row(id)).toMatchObject({ pages: 1, clicks: 0, errors: 1000, rage: 0 });
      expect((await call("POST", `/api/replay/${id}`, undefined, new Uint8Array(1_600_000))).status).toBe(413);
      expect((await call("POST", "/api/replay", undefined, new TextEncoder().encode("null"))).status).toBe(400);
    });

    it("answers 503 when storage fails, and doesn't say why", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await visit("session-1", { at: Date.now() });
      const { id } = (await (await call("POST", "/api/replay", undefined, { sessionId: "session-1", href: "https://example.com/" })).json()) as { id: string };
      rt.replay!.store!.put = async () => {
        throw new Error("secret detail");
      };
      const res = await call("POST", `/api/replay/${id}`, undefined, part("x"));
      expect([res.status, await res.text()]).toEqual([503, '{"ok":false}']);
    });

    it("lets admins change settings, checks them, and keeps the website's other settings", async () => {
      await configure({}, { kpiGoal: "signup" });
      const url = `/api/sites/${siteId}/replay`;
      expect((await call("GET", url)).status).toBe(401);
      expect((await call("GET", url, "viewer")).status).toBe(403);
      expect((await call("PATCH", url, "viewer", { enabled: false })).status).toBe(403);
      for (const bad of [{ sample: 101 }, { sample: "50" }, { monthlyLimit: 1.5 }, { keepDays: 0 }, { maskText: "none" }, { mask: "p" }, { mask: Array.from({ length: 51 }, (_, i) => `.m${i}`) }, { checkoutPaths: ["/" + "x".repeat(60)] }]) {
        expect((await call("PATCH", url, "owner", bad)).status, JSON.stringify(bad)).toBe(400);
      }
      const saved = await call("PATCH", url, "owner", { sample: 12.5, mask: [" .name ", ".name"], unknown: 1 });
      expect(await saved.json()).toMatchObject({ settings: { enabled: true, sample: 12.5, mask: [".name"], keepDays: 30 } });
      expect((await getSite(db, siteId))!.settings).toMatchObject({ kpiGoal: "signup", replay: { sample: 12.5 } });
      // The general settings keep the replay settings.
      await call("PATCH", `/api/sites/${siteId}`, "owner", { settings: { kpiGoal: null } });
      expect((await getSite(db, siteId))!.settings.replay).toMatchObject({ sample: 12.5 });
    });

    it("can't be turned on without storage, and says so", async () => {
      await configure({ enabled: false });
      rt.replay = { problem: "REPLAY_S3_BUCKET is missing" };
      const res = await call("PATCH", `/api/sites/${siteId}/replay`, "owner", { enabled: true });
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, "Session replay needs storage for recordings: REPLAY_S3_BUCKET is missing"]);
      expect((await call("PATCH", `/api/sites/${siteId}/replay`, "owner", { sample: 5 })).status).toBe(200);
    });

    it("deletes one recording or all of them, for admins, and only of their website", async () => {
      const [a, b] = [await started("session-1"), await started("session-2")];
      const url = `/api/sites/${siteId}/replay/recordings`;
      expect((await call("DELETE", `${url}/${a}`, "viewer")).status).toBe(403);
      expect((await call("DELETE", `${url}/${a}`, "owner")).status).toBe(200);
      expect((await call("DELETE", `${url}/${a}`, "owner")).status).toBe(404);
      await db.run("UPDATE replay_recordings SET site_id = 'another' WHERE id = ?", [b]);
      expect((await call("DELETE", `${url}/${b}`, "owner")).status).toBe(404);
      expect(await (await call("DELETE", url, "owner")).json()).toEqual({ deleted: 0 });
    });

    it.each(["delete", "reset"])("deletes the recordings when a website is %s", async (how) => {
      const id = await started("session-1");
      await addPart(rt, id, part("x"), NONE, NOW);
      const res = how === "delete" ? await call("DELETE", `/api/sites/${siteId}`, "owner") : await call("POST", `/api/sites/${siteId}/reset`, "owner", {});
      expect(res.status).toBe(200);
      expect(await purgeRecordings(rt, Date.now() + HOUR)).toBe(1);
      expect(files.size).toBe(0);
    });
  });
});

describe("the sample", () => {
  it("takes the share asked for, and answers the same for one visit", () => {
    const ids = Array.from({ length: 20_000 }, () => crypto.randomUUID());
    for (const percent of [0, 1, 25, 50, 100]) {
      const share = (ids.filter((id) => inSample(id, percent)).length / ids.length) * 100;
      expect(Math.abs(share - percent), `${percent}% gave ${share}%`).toBeLessThan(1.5);
    }
    // Ids that only count up are spread too.
    expect(Math.abs(ids.filter((_, i) => inSample(`session-${i}`, 25)).length / 200 - 25)).toBeLessThan(3);
    expect(inSample(ids[0], 40)).toBe(inSample(ids[0], 40));
  });
});
