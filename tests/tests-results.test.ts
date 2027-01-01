import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { ingestEvent } from "../src/server/services/ingest";
import { recordPayment } from "../src/server/services/payments";
import { runScheduled } from "../src/server/services/scheduler";
import { changeSettings, getSite, invalidateSite } from "../src/server/services/sites";
import { outcomeOf, settleTests, testReport } from "../src/server/services/test-results";
import { mayKeep } from "../src/dashboard/lib/tests";
import { createTest, getTest, keepTest, startTest, stopTest } from "../src/server/services/tests";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const START = Date.UTC(2026, 9, 5, 12);
const END = START + 14 * DAY;
const meta = { ip: "203.0.113.7", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36", geo: null };

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("what came of a test (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let id: string;
  let sent: { to: string[]; subject: string; html: string }[];
  let sales = 0;
  /** The final numbers, and then the deleting, in as many runs as it takes. */
  const rest = async (at: number) => {
    for (let run = 0; run < 4; run++) await settleTests(rt, at + run);
  };

  const site = async () => (await getSite(db, "one"))!;
  const start = async (input: Record<string, unknown> = {}) => {
    id = (await createTest(db, "one", { name: "Pricing", pages: ["/pricing"], ...input }, { revenue: true }, START)).id;
    await startTest(db, "one", id, { revenue: true }, START);
  };
  const test = async (now = START) => (await getTest(db, "one", id, now))!;
  const report = async (now: number, revenue = true) => testReport(db, await site(), await test(now), revenue, now);

  beforeEach(async () => {
    await db?.close?.();
    db = await makeDb();
    rt = await testRuntime(db);
    rt.config.resendApiKey = "re_x";
    rt.config.publicUrl = "https://openrev.test";
    sent = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => (sent.push(JSON.parse(init.body)), Response.json({ id: "x" })));
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('one', 'one.com', 'One', 'UTC', 'USD', '{}', 0)");
    for (const [who, role] of [["ann", "owner"], ["bob", "owner"], ["eve", "admin"]]) {
      await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'x', 0)", [who, `${who}@example.com`, who]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('one', ?, ?, 0, 0)", [who, role]);
    }
    invalidateSite("one");
    await start();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  afterAll(async () => db?.close?.());

  /** `n` visitors who saw a version on the first day, named o-1... or n-1... `reached` of them the goal. */
  const crowd = async (version: 0 | 1, n: number, reached = 0) => {
    await db.run(
      `WITH RECURSIVE k (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n})
       INSERT INTO test_visitors (test_id, unit, version, first_at, goal_at)
       SELECT ?, ${version ? "'visitor-n-'" : "'visitor-o-'"} || i, ${version}, CAST(? AS BIGINT), CASE WHEN i <= ${reached} THEN CAST(? AS BIGINT) END FROM k`,
      [id, START + 1000, START + 2000],
    );
  };
  /** The first `n` of them bought. Straight into the table: the tests below go through recordPayment. */
  const buy = async (version: 0 | 1, n: number, amount = 5000) => {
    await db.run(
      `WITH RECURSIVE k (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n})
       INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at)
       SELECT '${version}-' || i, 'one', 'api', '${version}-' || i, 'new', ${amount}, 'USD', ${amount}, 'USD', CAST(? AS BIGINT), ${version ? "'visitor-n-'" : "'visitor-o-'"} || i, 0 FROM k`,
      [START + DAY],
    );
  };
  const visit = (visitorId: string | null, sessionId: string, at = START) => ingestEvent(rt, { type: "pageview", websiteId: "one", href: "https://one.com/", visitorId, sessionId }, meta, { id: crypto.randomUUID(), at });
  const saw = (unit: string, version: 0 | 1, at = START + 1000) => db.run("INSERT INTO test_visitors (test_id, unit, version, first_at) VALUES (?, ?, ?, ?)", [id, unit, version, at]);
  const pay = async (more: Record<string, unknown>) => recordPayment(rt, await site(), { provider: "api", transactionId: `tx-${++sales}`, type: "new", amount: 1000, currency: "USD", timestamp: START + DAY, ...more } as never);
  const buyers = async (now = END + 2 * DAY) => {
    await settleTests(rt, END + DAY);
    return (await report(now)).versions.map((v) => [v.conversions, v.money]);
  };

  it("is decided once, a day after the end, and then goes to rest", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 60);
    await buy(1, 100);
    // While it runs there's no winner to see, whoever looks.
    const running = await report(START + 10 * DAY);
    expect(running).toMatchObject({ state: "running", verdict: null, conversions: 160, decides_at: END + DAY, final_at: null });
    expect(running.versions).toEqual([{ name: "original", visitors: 3000 }, { name: "new", visitors: 3000 }]);
    expect(await settleTests(rt, END + 1000)).toBeUndefined();
    expect(await report(END + 1000)).toMatchObject({ state: "waiting", verdict: null, early: false });
    await settleTests(rt, END + DAY);
    const decided = await report(END + DAY);
    expect(decided).toMatchObject({ state: "decided", verdict: "new", answer: "The new version won", early: true, final_at: END + 30 * DAY, currency: "USD" });
    expect(decided.versions[1]).toEqual({ name: "new", visitors: 3000, conversions: 100, rate: 1 / 30, money: 500_000, money_per_visitor: 500_000 / 3000 });
    expect((await site()).settings.tests).toBeUndefined();
    expect(await test()).toMatchObject({ status: "ended", end_reason: "time", ended_at: END });
    // The numbers stay when the visitors' rows go.
    await rest(END + 30 * DAY);
    expect(await db.all("SELECT unit FROM test_visitors LIMIT 1")).toEqual([]);
    expect(await report(END + 31 * DAY)).toEqual({ ...decided, early: false });
    const before = await test();
    await settleTests(rt, END + 60 * DAY);
    expect(await test()).toEqual(before);
  });

  it("loses its winner to refunds, and never gets one later", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 60);
    await buy(1, 100);
    await settleTests(rt, END + DAY);
    const refund = (version: 0 | 1, from: number, to: number) =>
      Promise.all(Array.from({ length: to - from }, (_, i) => pay({ type: "refund", amount: 5000, timestamp: END + 5 * DAY, relatedTransactionId: `${version}-${from + i}` })));
    await refund(1, 1, 36);
    expect((await report(END + 6 * DAY)).versions[1]).toMatchObject({ conversions: 65, money: 325_000 });
    await settleTests(rt, END + 30 * DAY);
    expect(await report(END + 31 * DAY)).toMatchObject({ verdict: "none", early: false });
  });

  it("has no winner when refunds turn it around", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 60);
    await buy(1, 100);
    await settleTests(rt, END + DAY);
    expect((await report(END + DAY)).verdict).toBe("new");
    await db.run("DELETE FROM payments WHERE id LIKE '1-%' AND id NOT IN ('1-1', '1-2', '1-3', '1-4', '1-5', '1-6', '1-7', '1-8', '1-9', '1-10', '1-11', '1-12', '1-13', '1-14', '1-15', '1-16', '1-17', '1-18', '1-19', '1-20')");
    await settleTests(rt, END + 30 * DAY);
    expect(await report(END + 31 * DAY)).toMatchObject({ verdict: "none", early: false });
  });

  it("doesn't get a winner from refunds", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 80);
    await buy(1, 100);
    await settleTests(rt, END + DAY);
    expect((await report(END + DAY)).verdict).toBe("none");
    await db.run("DELETE FROM payments WHERE id LIKE '0-%' AND id <> '0-1'");
    await settleTests(rt, END + 30 * DAY);
    expect((await report(END + 31 * DAY)).verdict).toBe("none");
  });

  it("stops by itself when the new version does harm, and tells the owners", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 100);
    await buy(1, 40);
    // Not in the first week, when a few people decide.
    await settleTests(rt, START + 6 * DAY);
    expect((await test()).status).toBe("live");
    await settleTests(rt, START + 7 * DAY);
    expect(await test()).toMatchObject({ status: "ended", end_reason: "harm", ended_at: START + 7 * DAY });
    expect((await site()).settings.tests).toBeUndefined();
    expect(sent.map((m) => m.to)).toEqual([["ann@example.com"], ["bob@example.com"]]);
    expect(sent[0].subject).toBe("[one.com] Stopped as a precaution: the test “Pricing”");
    expect(sent[0].html).toContain("1.33% against 3.33%");
    expect(sent[0].html).toContain(`https://openrev.test/sites/one/tests/${id}`);
    const seen = await report(START + 8 * DAY);
    expect(seen).toMatchObject({ state: "harm", verdict: null, early: false, decides_at: null, answer: "Stopped as a precaution", advice: expect.stringContaining("not a result") });
    // What was seen then stays, whatever happens to the sales.
    await db.run("DELETE FROM payments");
    expect((await report(START + 9 * DAY)).versions).toEqual(seen.versions);
    await rest(START + 40 * DAY);
    expect(await report(START + 41 * DAY)).toEqual(seen);
    expect(await db.all("SELECT unit FROM test_visitors LIMIT 1")).toEqual([]);
  });

  it("isn't stopped by visitors that someone made up, but tells the owners once", async () => {
    await crowd(0, 1000);
    // 1,000 of them are real. The others never buy.
    await crowd(1, 3000);
    await buy(0, 40);
    await buy(1, 40);
    for (const day of [7, 8, 9]) await settleTests(rt, START + day * DAY);
    expect((await test()).status).toBe("live");
    expect(sent.map((m) => [m.to, m.subject])).toEqual([[["ann@example.com"], "[one.com] Please look at the test “Pricing”"], [["bob@example.com"], "[one.com] Please look at the test “Pricing”"]]);
    await settleTests(rt, END + DAY);
    expect(await report(END + DAY)).toMatchObject({ state: "decided", verdict: "untrusted", problem: "split" });
  });

  it("stops when the new version has too few visitors, because it's broken", async () => {
    await crowd(0, 3000);
    await crowd(1, 2000);
    await buy(0, 100);
    await buy(1, 25);
    await settleTests(rt, START + 7 * DAY);
    expect(await test()).toMatchObject({ status: "ended", end_reason: "harm" });
    expect(sent.map((m) => m.subject)).toEqual(Array(2).fill("[one.com] Stopped as a precaution: the test “Pricing”"));
    expect(await report(START + 8 * DAY)).toMatchObject({ state: "harm", problem: "split" });
  });

  it("goes on when it counts a goal and the visitors don't add up, because anyone can send goals", async () => {
    await stopTest(db, "one", id, START);
    await start({ name: "Signups", goal: "signup" });
    // Someone sent visitors of the original who all signed up.
    await crowd(0, 3000, 1000);
    await crowd(1, 2000, 40);
    for (const day of [7, 8]) await settleTests(rt, START + day * DAY);
    expect((await test()).status).toBe("live");
    expect(sent.map((m) => m.subject)).toEqual(Array(2).fill("[one.com] Please look at the test “Signups”"));
  });

  it("isn't shown to everyone after it did harm", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 100);
    await buy(1, 40);
    await settleTests(rt, START + 7 * DAY);
    await expect(keepTest(db, "one", id, START + 8 * DAY)).rejects.toThrow("make a new test");
    expect(await test()).toMatchObject({ status: "ended", kept_at: null });
  });

  it("is in the list in a few words, for who may know", async () => {
    const outcome = async (now: number, revenue = true) => outcomeOf(await test(now), revenue);
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 60);
    await buy(1, 100);
    expect(await outcome(START + DAY)).toBeNull();
    expect(await outcome(END)).toBe("Over, and not decided yet");
    await expect(keepTest(db, "one", id, END + 1000)).rejects.toThrow("a day after its end");
    await settleTests(rt, END + DAY);
    expect(await outcome(END + DAY)).toBe("The new version won");
    expect(await outcome(END + DAY, false)).toBeNull();
    await keepTest(db, "one", id, END + 2 * DAY);
    expect(await outcome(END + 2 * DAY)).toBe("The new version won");
    await start({ name: "Signup", goal: "signup", pages: ["/b"] });
    await stopTest(db, "one", id, START + DAY);
    expect(await outcome(START + DAY, false)).toBe("Stopped before its end");
  });

  it("looks for harm once a day, and leaves a better version alone", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 40);
    await buy(1, 100);
    const looked = async () => JSON.parse((await test()).result ?? "{}").looked_at;
    await settleTests(rt, START + 8 * DAY);
    await settleTests(rt, START + 8 * DAY + 3_600_000);
    expect(await looked()).toBe(START + 8 * DAY);
    await settleTests(rt, START + 9 * DAY);
    expect(await looked()).toBe(START + 9 * DAY);
    expect((await test()).status).toBe("live");
    expect(sent).toEqual([]);
  });

  it("has no result when someone stops it", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(1, 100);
    await stopTest(db, "one", id, START + 5 * DAY);
    await settleTests(rt, END + 5 * DAY);
    expect(await report(END + 5 * DAY)).toMatchObject({ state: "stopped", verdict: null, answer: "Stopped before its end", versions: [{ conversions: 0 }, { conversions: 100 }] });
    // Next to "it has no result", a difference would look like one.
    expect(await report(END + 5 * DAY)).not.toHaveProperty("difference");
    expect(await report(END + 5 * DAY)).not.toHaveProperty("money_difference");
    await expect(keepTest(db, "one", id, END + 5 * DAY)).rejects.toThrow("stopped before its end");
    expect(mayKeep(await test(END + 5 * DAY), await report(END + 5 * DAY))).toBe(false);
  });

  it("offers the new version for everyone only when a decided result allows it", async () => {
    const offered = async (now: number, revenue = true) => mayKeep(await test(now), await report(now, revenue));
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 100);
    await buy(1, 95);
    expect(await offered(START + DAY)).toBe(false);
    expect(await offered(END + 1000)).toBe(false);
    await settleTests(rt, END + DAY);
    expect((await report(END + DAY)).verdict).toBe("none");
    expect(await offered(END + DAY)).toBe(true);
    // Someone who may change it, and doesn't see revenue, isn't told that the original won. So there's no button either.
    expect(await offered(END + DAY, false)).toBe(false);
    const ended = { kind: "test", status: "ended" } as const;
    const may = (["new", "none", "mixed", "too_few", "original", "untrusted", null] as const).filter((verdict) => mayKeep(ended, { state: "decided", verdict }));
    expect(may).toEqual(["new", "none", "mixed", "too_few"]);
    for (const state of ["running", "waiting", "stopped", "harm"] as const) expect(mayKeep(ended, { state, verdict: null }), state).toBe(false);
    expect([mayKeep(ended, null), mayKeep({ kind: "test", status: "kept" }, { state: "decided", verdict: "new" }), mayKeep({ kind: "flag", status: "live" }, null)]).toEqual([false, false, false]);
  });

  it("is decided too when the new version was kept before the job came by", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(1, 100);
    await keepTest(db, "one", id, END + DAY);
    await settleTests(rt, END + DAY + 1000);
    expect(await test()).toMatchObject({ status: "kept" });
    expect((await report(END + 2 * DAY)).verdict).toBe("new");
    expect((await site()).settings.tests!.live).toHaveLength(1);
  });

  it("counts a goal until a day after the end", async () => {
    await stopTest(db, "one", id, START + 1);
    await start({ name: "Signups", goal: "signup" });
    await crowd(0, 3000, 60);
    await crowd(1, 3000, 100);
    await db.run("UPDATE test_visitors SET goal_at = ? WHERE unit = 'visitor-n-1'", [END + DAY]);
    // Sales don't decide it, but whoever sees revenue sees them.
    await buy(0, 5);
    await settleTests(rt, END + DAY);
    const seen = await report(END + DAY);
    expect(seen).toMatchObject({ verdict: "new", goal: "signup", versions: [{ conversions: 60, money: 25_000 }, { conversions: 99, money: 0 }] });
    const without = await report(END + DAY, false);
    expect(without).toMatchObject({ verdict: "new", versions: [{ conversions: 60 }, { conversions: 99 }] });
    expect(JSON.stringify(without)).not.toMatch(/money|currency/);
  });

  it("tells whoever doesn't see revenue nothing about sales", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(1, 100);
    for (const now of [START + DAY, END + DAY]) {
      await settleTests(rt, now);
      const seen = await report(now, false);
      expect(seen).toMatchObject({ hidden: true, verdict: null });
      expect(seen.versions).toEqual([{ name: "original", visitors: 3000 }, { name: "new", visitors: 3000 }]);
      expect(JSON.stringify(seen)).not.toMatch(/conversions|money|won|harm/);
    }
  });

  it("counts new sales after they saw the test, and no renewals", async () => {
    await visit("visitor-jane", "session-jane");
    await saw("visitor-jane", 1);
    await pay({ visitorId: "visitor-jane", timestamp: START + 500 });
    await pay({ visitorId: "visitor-jane", type: "renewal" });
    await pay({ visitorId: "visitor-jane", timestamp: END + DAY + 1 });
    await pay({ visitorId: "visitor-jane", amount: 700 });
    await pay({ visitorId: "visitor-jane", amount: 300 });
    expect(await buyers()).toEqual([[0, 0], [1, 1000]]);
  });

  it("takes refunds off, and a buyer who got everything back", async () => {
    for (const [i, who] of ["jane", "bob"].entries()) {
      await visit(`visitor-${who}`, `session-${who}`);
      await saw(`visitor-${who}`, i as 0 | 1);
      await pay({ visitorId: `visitor-${who}`, transactionId: `sale-${who}` });
    }
    await pay({ type: "refund", amount: 1000, relatedTransactionId: "sale-jane", timestamp: START + 3 * DAY });
    await pay({ type: "refund", amount: 400, relatedTransactionId: "sale-bob", timestamp: END + 20 * DAY });
    expect(await buyers(END + 21 * DAY)).toEqual([[0, 0], [1, 600]]);
  });

  it("moves a sale to the version of whoever it's matched to later", async () => {
    for (const [i, who] of ["jane", "bob"].entries()) {
      await visit(`visitor-${who}`, `session-${who}`);
      await saw(`visitor-${who}`, i as 0 | 1);
    }
    await pay({ transactionId: "later", email: "buyer@example.com" });
    expect(await buyers()).toEqual([[0, 0], [0, 0]]);
    const match = (who: string) => db.run("UPDATE payments SET visitor_id = ?, last_session_id = ? WHERE transaction_id = 'later'", [`visitor-${who}`, `session-${who}`]);
    await match("jane");
    expect(await buyers()).toEqual([[1, 1000], [0, 0]]);
    await match("bob");
    expect(await buyers()).toEqual([[0, 0], [1, 1000]]);
    // Not any more once it's at rest.
    await settleTests(rt, END + 30 * DAY);
    await match("jane");
    expect((await report(END + 31 * DAY)).versions.map((v) => v.conversions)).toEqual([0, 1]);
  });

  it("counts a sale once, for the first version its buyer saw", async () => {
    await visit("visitor-jane", "session-before");
    await visit("visitor-jane", "session-later", START + DAY / 2);
    await saw("session-before", 1, START + 1000);
    await saw("visitor-jane", 0, START + 5000);
    await pay({ visitorId: "visitor-jane" });
    expect(await buyers()).toEqual([[0, 0], [1, 1000]]);
  });

  it("goes by the visit without cookies", async () => {
    await changeSettings(db, "one", (s) => ({ ...s, cookieless: true }));
    const { visitorId } = (await visit(null, "session-first")) as { visitorId: string };
    await visit(null, "session-second", START + 2 * 3_600_000);
    await saw("session-first", 0);
    await saw("session-second", 1, START + 2 * 3_600_000);
    await db.run("INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, last_session_id, created_at) VALUES ('p', 'one', 'api', 'p', 'new', 100, 'USD', 100, 'USD', ?, ?, 'session-second', 0)", [START + 3 * 3_600_000, visitorId]);
    expect(await buyers()).toEqual([[0, 0], [1, 100]]);
    expect((await report(END + 2 * DAY)).counts).toBe("visits");
  });

  it("leaves the money out while older payments wait for another currency", async () => {
    await crowd(0, 3000);
    await crowd(1, 3000);
    await buy(0, 60);
    await buy(1, 100, 1);
    await db.run("UPDATE payments SET revenue_currency = 'EUR' WHERE id = '1-1'");
    await settleTests(rt, END + DAY);
    const seen = await report(END + DAY);
    expect(seen).toMatchObject({ verdict: "new", converting: true });
    expect(JSON.stringify(seen)).not.toContain("money");
  });

  it("warns about many visits where the versions came too late", async () => {
    await crowd(0, 45);
    await crowd(1, 45);
    await db.run("UPDATE tests SET late = 10 WHERE id = ?", [id]);
    expect(await report(START + DAY)).toMatchObject({ late: 10, late_many: false });
    await db.run("UPDATE tests SET late = 11 WHERE id = ?", [id]);
    // With cookies the versions count visitors, and someone who comes often has many visits.
    expect(await report(START + DAY)).toMatchObject({ counts: "visitors", late: 11, late_many: false });
    await changeSettings(db, "one", (s) => ({ ...s, cookieless: true }));
    expect(await report(START + DAY)).toMatchObject({ counts: "visits", late: 11, late_many: true });
  });

  it("is settled by the scheduled jobs, which start nothing without a test", async () => {
    expect(await runScheduled(rt, END + DAY)).toContain("tests");
    expect((await test()).status).toBe("ended");
    await db.run("DELETE FROM tests");
    expect(await runScheduled(rt, END + 2 * DAY)).not.toContain("tests");
  });

  it("is in the dashboard's answer, with an email when a test starts, and nobody gets what's stored", async () => {
    const app = createApp(() => rt);
    const later: Promise<unknown>[] = [];
    rt.waitUntil = (p) => void later.push(p);
    const call = async (who: string, method: string, path: string, body?: object) => {
      const res = await app.request(`http://openrev.test/api/sites/one/tests${path}`, { method, headers: { Origin: "http://openrev.test", Cookie: `${SESSION_COOKIE}=${await createSession(db, who)}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return (await res.json()) as any;
    };
    vi.useFakeTimers({ now: START + DAY, toFake: ["Date"] });
    const { test: draft } = await call("eve", "POST", "", { name: "Button", goal: "signup", pages: ["/b"] });
    expect((await call("eve", "GET", `/${draft.id}`)).report).toBeNull();
    await call("eve", "POST", `/${draft.id}/start`);
    await Promise.all(later);
    expect(sent.map((m) => [m.to[0], m.subject])).toEqual([["ann@example.com", "[one.com] The test “Button” has started"], ["bob@example.com", "[one.com] The test “Button” has started"]]);
    expect(sent[0].html).toContain("eve started it. Until October 20, 2026, half of the visitors");
    expect((await call("eve", "GET", `/${draft.id}`)).report).toMatchObject({ state: "running", goal: "signup" });
    expect((await call("eve", "GET", `/${id}`)).report).toMatchObject({ hidden: true });
    expect((await call("ann", "GET", `/${id}`)).report).toMatchObject({ conversions: 0 });
    await db.run("UPDATE tests SET result = '{\"secret\":1}'");
    for (const path of ["", `/${id}`]) expect(JSON.stringify(await call("eve", "GET", path))).not.toContain("secret");
    // A stop for harm tells how sales went. Without the right to see revenue, it's a stop like any other.
    const how = async (who: string, reason: string) => {
      await db.run("UPDATE tests SET status = 'ended', ended_at = ?, end_reason = ?, result = NULL WHERE id = ?", [START + DAY, reason, id]);
      return JSON.stringify([await call(who, "GET", ""), await call(who, "GET", `/${id}`)]);
    };
    expect(await how("eve", "harm")).toBe(await how("eve", "stopped"));
    expect(await how("ann", "harm")).not.toBe(await how("ann", "stopped"));
    // No email without a mail server, for a flag, or on a demo.
    sent = [];
    const flag = await call("ann", "POST", "", { name: "Beta", kind: "flag" });
    await call("ann", "POST", `/${flag.test.id}/start`);
    await Promise.all(later);
    expect(sent).toEqual([]);
  });
});
