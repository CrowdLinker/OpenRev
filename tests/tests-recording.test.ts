import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database, Statement } from "../src/server/db/types";
import { createApp } from "../src/server/app";
import { sha256Hex } from "../src/server/lib/crypto";
import { erasePerson } from "../src/server/services/erase";
import { ingestEvent, recordServerGoal, type IncomingEvent } from "../src/server/services/ingest";
import { optionalFiles } from "../src/server/services/optional-files";
import { changeSettings, getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { recordServerSeen } from "../src/server/services/test-recording";
import { createTest, liveTests, startTest, stopTest } from "../src/server/services/tests";
import { placeOf } from "../src/shared/tests";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const meta = { ip: "203.0.113.7", userAgent: CHROME, geo: null };
const DAY = 86_400_000;
const versionOf = (key: string, unit: string) => (placeOf(key, unit) < 5000 ? "original" : "new");

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("who saw a test (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let site: Site;
  let id: string;
  let start: number;

  const add = async (input: Record<string, unknown>, now = Date.now()) => {
    const test = await createTest(db, "one", input, { revenue: true }, now);
    await startTest(db, "one", test.id, { revenue: true }, now);
    site = (await getSite(db, "one"))!;
    return test.id;
  };
  beforeEach(async () => {
    await db?.close?.();
    db = await makeDb();
    rt = await testRuntime(db);
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('one', 'one.com', 'One', 'UTC', 'USD', '{}', 0)");
    invalidateSite("one");
    start = Date.now();
    // With the same time: a millisecond later, it would end later than the tests expect.
    id = await add({ name: "Pricing", goal: "signup", pages: ["/pricing"] }, start);
  });
  afterAll(async () => db?.close?.());

  /** `who` is a visitor, with cookies. */
  const event = (who: string | null, extra: Partial<IncomingEvent> = {}, more: object = {}, at = start) =>
    ingestEvent(rt, { type: "pageview", websiteId: "one", href: "https://one.com/pricing", visitorId: who ? `visitor-${who}` : null, sessionId: `session-${who ?? "nobody"}`, ...extra }, { ...meta, ...more }, { id: crypto.randomUUID(), at });
  const saw = (who: string | null, tests: unknown = { pricing: null }, extra: Partial<IncomingEvent> = {}, more: object = {}, at = start) => event(who, { type: "tests", tests, ...extra }, more, at);
  const rows = async () => (await db.all<{ unit: string; version: number; first_at: number; goal_at: number | null }>("SELECT unit, version, first_at, goal_at FROM test_visitors ORDER BY unit")).map((r) => ({ ...r, first_at: Number(r.first_at) - start, goal_at: r.goal_at == null ? null : Number(r.goal_at) - start }));
  const wrong = async () => Number((await db.first<{ wrong: number }>("SELECT wrong FROM tests WHERE id = ?", [id]))!.wrong);

  it("counts a visitor once, from the first time, with the version that's calculated", async () => {
    await event("jane");
    expect(await saw("jane", { pricing: versionOf("pricing", "visitor-jane") }, { ago: 1500 })).toMatchObject({ ok: true });
    await saw("jane", { pricing: "new" }, {}, {}, start + 5000);
    // On another day too.
    await event("jane", { sessionId: "session-later" }, {}, start + 3 * DAY);
    await saw("jane", { pricing: null }, { sessionId: "session-later" }, {}, start + 3 * DAY);
    expect(await rows()).toEqual([{ unit: "visitor-jane", version: versionOf("pricing", "visitor-jane") === "new" ? 1 : 0, first_at: -1500, goal_at: null }]);
    expect(await wrong()).toBe(0);
  });

  it("notices when a website shows the wrong version, once per visitor", async () => {
    await event("jane");
    const other = versionOf("pricing", "visitor-jane") === "new" ? "original" : "new";
    await saw("jane", { pricing: other });
    await saw("jane", { pricing: other });
    expect(await wrong()).toBe(1);
    expect((await rows())[0].version).toBe(other === "new" ? 0 : 1);
  });

  it("takes only what makes sense", async () => {
    await event("jane");
    for (const [tests, reason] of [[null, "invalid_tests"], [["pricing"], "invalid_tests"], ["pricing", "invalid_tests"], [{}, "no_test"], [{ other: "new" }, "no_test"], [{ "Pricing'": 1 }, "no_test"]] as const) expect(await saw("jane", tests), JSON.stringify(tests)).toEqual({ ok: false, reason });
    expect(await saw("jane", undefined, { sessionId: "x" })).toEqual({ ok: false, reason: "no_visit" });
    expect(await saw("jane", { pricing: null }, {}, { optedOut: true })).toEqual({ ok: false, reason: "opted_out" });
    expect(await saw("jane", { pricing: null }, {}, { userAgent: "Googlebot/2.1" })).toEqual({ ok: false, reason: "bot" });
    // Nobody who never visited, and nobody else's visit.
    await saw("bob");
    await saw("bob", { pricing: null }, { sessionId: "session-jane" });
    expect(await rows()).toEqual([]);
    for (const ago of [-5, Number.NaN, "x"]) await saw("jane", { pricing: null, extra: "new" }, { ago });
    expect(await rows()).toMatchObject([{ first_at: 0 }]);
    await event("late");
    await saw("late", { pricing: null }, { ago: 1e12 });
    expect((await rows())[1].first_at).toBe(-30 * 60_000);
  });

  it("counts visits on a website without cookies, and before a visitor consents", async () => {
    await event(null);
    await saw(null);
    expect(await rows()).toMatchObject([{ unit: "session-nobody" }]);
    // They consent: the visit's id is theirs, also while the visit still has its old one.
    await saw(null, { pricing: null }, { visitorId: "session-nobody" });
    await event(null, { type: "consent", visitorId: "session-nobody" });
    await saw(null, { pricing: null }, { visitorId: "session-nobody" });
    expect(await rows()).toHaveLength(1);
    await changeSettings(db, "one", (s) => ({ ...s, cookieless: true }));
    await event("jane");
    await saw("jane");
    expect((await rows()).map((r) => r.unit)).toEqual(["session-jane", "session-nobody"]);
    await event("jane", { type: "goal", name: "signup" }, {}, start + 10);
    expect((await rows())[0].goal_at).toBe(10);
  });

  it("counts who saw a test in an app, on whatever screen", async () => {
    await changeSettings(db, "one", (s) => ({ ...s, appIds: ["com.one.app"] }));
    invalidateSite("one");
    const app = { href: "app://com.one.app/Paywall", app: { os: "ios", osVersion: "18.1", device: "phone", version: "1.0" } } as Partial<IncomingEvent>;
    // What an app's requests say they are, and a browser's never do.
    const phone = { userAgent: "okhttp/4.12.0" };
    const version = versionOf("pricing", "visitor-jane");
    // Nothing of their visit has arrived yet.
    await saw("jane", { pricing: version }, app, phone);
    expect(await rows()).toEqual([]);
    await event("jane", app, phone);
    expect(await saw("jane", { pricing: version }, app, phone)).toMatchObject({ ok: true });
    await event("jane", { ...app, type: "goal", name: "signup" }, phone, start + 10);
    expect(await rows()).toEqual([{ unit: "visitor-jane", version: version === "new" ? 1 : 0, first_at: 0, goal_at: 10 }]);
    expect(await wrong()).toBe(0);
    // The same person on the website is still one visitor.
    await event("jane", { sessionId: "session-web" }, {}, start + 20);
    await saw("jane", { pricing: version }, { sessionId: "session-web" }, {}, start + 20);
    expect(await rows()).toHaveLength(1);
    expect(await saw("jane", { pricing: version }, { ...app, href: "app://com.other.app/Paywall" }, phone)).toEqual({ ok: false, reason: "app_not_allowed" });
    expect(await saw("jane", { pricing: version }, app, { ...phone, optedOut: true })).toEqual({ ok: false, reason: "opted_out" });
    // What OpenRev changes on a web page isn't in the app.
    await changeSettings(db, "one", (s) => ({ ...s, tests: { live: s.tests!.live.map((t) => ({ ...t, changes: { page: "/pricing-b" } })) } }));
    invalidateSite("one");
    await event("bob", app, phone);
    expect(await saw("bob", { pricing: "new" }, app, phone)).toEqual({ ok: false, reason: "no_test" });
    expect(await saw("bob", { pricing: "new" })).toMatchObject({ ok: true });
  });

  it("keeps the first version of someone who was counted by a visit before, and their goal", async () => {
    await event(null);
    await saw(null);
    // They consented in another tab, where they got another id.
    await event(null, { type: "consent", visitorId: "visitor-jane" });
    await saw(null, { pricing: null }, { visitorId: "visitor-jane" });
    await event("jane", { sessionId: "session-later" }, {}, start + DAY);
    await saw("jane", undefined, { sessionId: "session-later" }, {}, start + DAY);
    await event("jane", { type: "goal", name: "signup", sessionId: "session-later" }, {}, start + DAY + 5);
    expect(await rows()).toMatchObject([{ unit: "session-nobody", first_at: 0, goal_at: DAY + 5 }]);
  });

  it("doesn't take a goal of today's next visit without cookies for this one's", async () => {
    await event(null);
    await saw(null);
    await event(null, { sessionId: "session-second" }, {}, start + 60 * 60_000);
    await event(null, { sessionId: "session-second", type: "goal", name: "signup" }, {}, start + 60 * 60_000 + 5);
    expect(await rows()).toMatchObject([{ unit: "session-nobody", goal_at: null }]);
  });

  it("counts visits where the versions came too late, for the tests that the browser changes on that page", async () => {
    const browser = await add({ name: "Headline", pages: ["/late"] });
    await changeSettings(db, "one", (s) => ({ ...s, tests: { live: s.tests!.live.map((t) => (t.id === browser ? { ...t, changes: { page: "/late-b" } } : t)) } }));
    await event("jane");
    const late = (href: string, extra = {}) => saw("jane", {}, { href, late: 1, ...extra });
    expect(await late("https://one.com/late")).toMatchObject({ ok: true });
    expect(await late("https://one.com/late-b")).toMatchObject({ ok: true });
    for (const [href, extra] of [["https://one.com/pricing", {}], ["https://one.com/late", { late: 2 }], ["https://one.com/late", { late: "1" }]] as const) expect(await late(href, extra)).toEqual({ ok: false, reason: "no_test" });
    await late("https://one.com/late", { sessionId: "session-nobody" });
    expect(await db.all("SELECT name, late FROM tests ORDER BY name")).toEqual([{ name: "Headline", late: 2 }, { name: "Pricing", late: 0 }]);
    expect(await rows()).toEqual([]);
    // The file is needed on the second page too: that's where whoever is sent there sees the new version.
    expect((await optionalFiles(rt, { type: "pageview", websiteId: "one", href: "https://one.com/late-b", sessionId: "session-1" }, false)).load).toEqual(["tests"]);
  });

  it("notes when they first reach the goal after that", async () => {
    await event("jane");
    await event("jane", { type: "goal", name: "signup" }, {}, start + 100);
    await saw("jane", undefined, {}, {}, start + 200);
    expect((await rows())[0].goal_at).toBeNull();
    for (const [name, at] of [["other", 300], ["signup", 400], ["signup", 500]] as const) await event("jane", { type: "goal", name }, {}, start + at);
    expect((await rows())[0].goal_at).toBe(400);
    // In another visit, days later.
    await event("bob");
    await saw("bob");
    await event("bob", { type: "goal", name: "signup", sessionId: "session-later" }, {}, start + 5 * DAY);
    // From a server.
    await event("eve");
    await saw("eve");
    await recordServerGoal(rt, site, { name: "signup", visitorId: "visitor-eve", timestamp: start + 50 });
    expect((await rows()).map((r) => r.goal_at)).toEqual([5 * DAY, 50, 400]);
  });

  it("finds a goal that was faster than the news that they saw it", async () => {
    await event("jane");
    await event("jane", { type: "goal", name: "signup" }, {}, start + 900);
    await saw("jane", undefined, { ago: 1000 }, {}, start + 1000);
    expect(await rows()).toMatchObject([{ first_at: 0, goal_at: 900 }]);
  });

  it("leaves a day for the goal at the end, and nobody new", async () => {
    await event("jane");
    const end = start + 14 * DAY;
    for (const [who, at] of [["jane", end - 10], ["bob", end - 10], ["eve", end + 10]] as const) {
      await event(who, { sessionId: `session-end-${who}` }, {}, at);
      await saw(who, undefined, { sessionId: `session-end-${who}` }, {}, at);
    }
    await event("jane", { type: "goal", name: "signup", sessionId: "session-end-jane" }, {}, end + DAY - 1000);
    await event("bob", { type: "goal", name: "signup", sessionId: "session-end-bob" }, {}, end + DAY + 1000);
    expect((await rows()).map((r) => [r.unit, r.goal_at !== null])).toEqual([["visitor-bob", false], ["visitor-jane", true]]);
  });

  it("counts the last ones, whose news comes after the end", async () => {
    const end = start + 14 * DAY;
    for (const who of ["jane", "bob"]) await event(who, {}, {}, end - 1000);
    await saw("jane", undefined, { ago: 500 }, {}, end + 300);
    await saw("bob", undefined, { ago: 200 }, {}, end + 300);
    expect(await rows()).toMatchObject([{ unit: "visitor-jane", first_at: 14 * DAY - 200 }]);
  });

  it("keeps the day for the goal when something else starts after the end", async () => {
    const end = start + 14 * DAY;
    await event("jane", {}, {}, end - 1000);
    await saw("jane", undefined, {}, {}, end - 900);
    await add({ name: "Beta", kind: "flag", share: 100 }, end + 1000);
    expect((await liveTests(db, site, end + 1000)).tests.map((t) => t.key)).toEqual(["beta"]);
    await event("jane", { type: "goal", name: "signup" }, {}, end + DAY - 1000);
    expect(await rows()).toMatchObject([{ goal_at: 15 * DAY - 1000 }]);
    await add({ name: "Gamma", kind: "flag", share: 100 }, end + DAY);
    expect(site.settings.tests!.live.map((t) => t.key).sort()).toEqual(["beta", "gamma"]);
  });

  it("puts in order what arrives late", async () => {
    // Two tabs: the news of the first one comes last, and there was a goal in between.
    await event("jane");
    await event("jane", { type: "goal", name: "signup" }, {}, start + 200);
    await saw("jane", undefined, {}, {}, start + 500);
    expect(await rows()).toMatchObject([{ first_at: 500, goal_at: null }]);
    await saw("jane", undefined, { ago: 600 }, {}, start + 600);
    expect(await rows()).toMatchObject([{ first_at: 0, goal_at: 200 }]);
    await recordServerGoal(rt, site, { name: "signup", visitorId: "visitor-jane", timestamp: start + 100 });
    expect(await rows()).toMatchObject([{ first_at: 0, goal_at: 100 }]);
    // A goal in their next visit, before the news.
    await event("bob");
    await event("bob", { type: "goal", name: "signup", sessionId: "session-later" }, {}, start + 300);
    await saw("bob", undefined, { ago: 400 }, {}, start + 400);
    expect((await rows())[0]).toMatchObject({ unit: "visitor-bob", first_at: 0, goal_at: 300 });
  });

  it("makes one of a visitor and their visit when they consent", async () => {
    for (const [who, first, second] of [["ann", "visitor", "visit"], ["cat", "visit", "visitor"]] as const) {
      const visit = { visitorId: null, sessionId: `session-new-${who}` };
      const see = { visitor: (at: number) => saw(who, undefined, {}, {}, at), visit: (at: number) => saw(who, undefined, visit, {}, at) };
      await event(who);
      await event(who, visit);
      await see[first](start + 10);
      await see[second](start + 20);
      await event(who, { ...visit, type: "goal", name: "signup" }, {}, start + 30);
      const [before] = (await rows()).filter((r) => r.unit.endsWith(who)).sort((a, b) => a.first_at - b.first_at);
      await event(who, { type: "consent", sessionId: visit.sessionId });
      expect((await rows()).filter((r) => r.unit.endsWith(who))).toEqual([{ ...before, goal_at: 30 }]);
    }
  });

  it("needs no more statements with 20 tests than with one", async () => {
    for (let n = 1; n < 20; n++) await add({ name: `Test ${n}`, goal: "signup", pages: [`/page-${n}`] });
    const all = Object.fromEntries(site.settings.tests!.live.map((t) => [t.key, null]));
    const visit = { visitorId: null, sessionId: "session-new-jane" };
    await event("jane");
    await event("jane", visit);
    await saw("jane", all, {}, {}, start + 10);
    await saw("jane", all, visit, {}, start + 20);
    expect(await rows()).toHaveLength(40);
    const batches: number[] = [];
    rt.db = Object.assign(Object.create(db), { batch: (statements: Statement[]) => (batches.push(statements.length), db.batch(statements)) }) as Database;
    await event("jane", { ...visit, type: "goal", name: "signup" }, {}, start + 30);
    await event("jane", { type: "consent", sessionId: visit.sessionId });
    expect(batches).toHaveLength(2);
    // Cloudflare's Free plan allows 50 queries per request.
    expect(Math.max(...batches)).toBeLessThan(25);
    const left = await rows();
    expect(left).toHaveLength(20);
    expect(new Set(left.map((r) => `${r.unit} ${r.first_at} ${r.goal_at}`))).toEqual(new Set(["visitor-jane 10 30"]));
  });

  it("stops with the test, also where the settings are still cached", async () => {
    await event("jane");
    const cached = (await getSite(db, "one"))!;
    await stopTest(db, "one", id);
    expect(await recordServerSeen(rt, cached, { key: "pricing", version: null, visitorId: "visitor-jane", sessionId: null })).toMatchObject({ ok: true });
    expect(await saw("jane")).toEqual({ ok: false, reason: "no_test" });
    expect(await rows()).toEqual([]);
  });

  it("counts several tests at once, but no flag", async () => {
    await add({ name: "Buyers", pages: ["/other"] });
    await add({ name: "Beta", kind: "flag", share: 5000 });
    await event("jane");
    await saw("jane", { pricing: "x", buyers: null, beta: "on" });
    expect(await rows()).toHaveLength(2);
    expect(await wrong()).toBe(1);
  });

  it("is erased with the person", async () => {
    await event("jane");
    await saw("jane");
    await erasePerson(rt, site, { visitorId: "visitor-jane" });
    expect(await rows()).toEqual([]);
    await saw("jane");
    expect(await rows()).toEqual([]);
  });

  it("asks for the file only on pages with a test that counts", async () => {
    const load = async (path: string, extra: Partial<IncomingEvent> = {}, optedOut = false) => (await optionalFiles(rt, { type: "pageview", websiteId: "one", href: `https://one.com${path}`, sessionId: "session-1", ...extra }, optedOut)).load ?? [];
    expect(await load("/pricing/?a=1")).toEqual(["tests"]);
    for (const nothing of [load("/"), load("/pricing", {}, true), load("/pricing", { type: "goal" }), load("/pricing", { href: "nonsense" })]) expect(await nothing).toEqual([]);
    await stopTest(db, "one", id);
    await add({ name: "Beta", kind: "flag", share: 5000 });
    expect(await load("/pricing")).toEqual([]);
  });

  it("comes from a server too, with a key", async () => {
    const app = createApp(() => rt);
    const key = `or_${"a".repeat(48)}`;
    await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES ('u', 'u@example.com', 'x', 0)");
    await db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES ('one', 'u', 'owner', 0)");
    await db.run("INSERT INTO api_keys (id, site_id, user_id, name, key_hash, prefix, created_at) VALUES ('k', 'one', 'u', 'k', ?, 'or_', 0)", [await sha256Hex(key)]);
    const post = async (path: string, body: object, auth = `Bearer ${key}`) => (await app.request(`http://openrev.test/api/v1/tests/${path}/seen`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify(body) })).status;
    await event("jane");
    expect(await post("pricing", { openrev_visitor_id: "visitor-jane", version: "new" })).toBe(201);
    expect(await post("pricing", { visitor_id: "visitor-bob" })).toBe(422);
    // The same again once they're known, with when it was. A goal meanwhile counts.
    const shown = Date.now() - 60_000;
    await event("bob", { type: "goal", name: "signup" }, {}, shown + 1000);
    expect(await post("pricing", { visitor_id: "visitor-bob", timestamp: new Date(shown).toISOString() })).toBe(201);
    expect(await rows()).toMatchObject([{ unit: "visitor-bob", first_at: shown - start, goal_at: shown - start + 1000 }, {}]);
    await db.run("DELETE FROM test_visitors WHERE unit = 'visitor-bob'");
    expect(await post("pricing", { openrev_session_id: "session-nobody" })).toBe(422);
    expect(await post("pricing", {})).toBe(422);
    expect(await post("other", { visitor_id: "visitor-jane" })).toBe(404);
    expect(await post("pricing", { visitor_id: "visitor-jane" }, "")).toBe(401);
    expect((await rows()).map((r) => r.unit)).toEqual(["visitor-jane"]);
  });
});
