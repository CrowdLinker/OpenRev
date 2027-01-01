import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PhoneRight } from "../src/shared/phone-rights";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { createApiKey, createPairing, createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { settleTests, testReport } from "../src/server/services/test-results";
import { createTest, getTest, keepTest, startTest } from "../src/server/services/tests";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Tests and flags in the public API: everyone with a key reads them, and only a phone that was allowed to changes something.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const DAY = 86_400_000;
const START = Date.UTC(2026, 9, 5, 12);
const END = START + 14 * DAY;
const DB: [string, () => Promise<Database>][] = [["sqlite", testDb], ["pglite", pgliteDb], ["d1", sharedD1()], ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : [])];

describe.each(DB)("tests in the API (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let id: string;
  /** Keys by person: `read` is an account token made by hand, `phone` a phone that may. */
  let read: Record<string, string>;
  let phone: Record<string, string>;

  const call = async (key: string, path: string, method = "GET", body?: unknown, site: string | null = "one") => {
    const at = `http://openrev.test/api/v1${path}${site ? `?websiteId=${site}` : ""}`;
    const res = await app.request(at, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const pair = async (user: string, rights: PhoneRight[]) => {
    const { code } = await createPairing(db, user, rights);
    const res = await app.request("http://openrev.test/api/v1/pair", { method: "POST", body: JSON.stringify({ code, device: "Phone" }), headers: { "Content-Type": "application/json" } });
    return ((await res.json()) as Json).data as { token: string; rights: string[] };
  };
  const live = async () => ((await (await app.request("http://openrev.test/api/tests/one")).json()) as Json).tests.map((t: Json) => t.key) as string[];
  const draft = (input: Record<string, unknown> = {}) => createTest(db, "one", { name: "Pricing", pages: ["/pricing"], about: "Says what you get", ...input }, { revenue: true, userId: "ann" }, START);

  beforeEach(async () => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    await db?.close?.();
    db = await makeDb();
    rt = await testRuntime(db);
    app = createApp(() => rt);
    for (const site of ["one", "two"]) {
      await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, 'One', 'UTC', 'USD', '{}', 0)", [site, `${site}.com`]);
      invalidateSite(site);
    }
    read = {};
    phone = {};
    // eve is an admin without revenue, vic only looks, and zed belongs to the other website.
    for (const [who, role, site] of [["ann", "owner", "one"], ["eve", "admin", "one"], ["vic", "viewer", "one"], ["zed", "owner", "two"]]) {
      await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'x', 0)", [who, `${who}@example.com`, who]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, 0, 0)", [site, who, role]);
      read[who] = (await createApiKey(db, { userId: who, siteId: null, name: "Token" })).key;
      phone[who] = (await pair(who, ["tests"])).token;
    }
    id = (await draft()).id;
  });
  afterEach(() => void vi.useRealTimers());
  afterAll(async () => db?.close?.());

  /** 3,000 visitors of each version, of whom so many bought. */
  const crowd = async (...bought: [number, number]) => {
    for (const [version, n] of bought.entries()) {
      const K = "WITH RECURSIVE k (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ";
      await db.run(`${K}3000) INSERT INTO test_visitors (test_id, unit, version, first_at) SELECT ?, 'visitor-${version}-' || i, ${version}, CAST(? AS BIGINT) FROM k`, [id, START + 1000]);
      await db.run(
        `${K}${n}) INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at)
         SELECT '${version}-' || i, 'one', 'api', '${version}-' || i, 'new', 5000, 'USD', 5000, 'USD', CAST(? AS BIGINT), 'visitor-${version}-' || i, 0 FROM k`,
        [START + DAY],
      );
    }
  };

  it("lists tests and flags, without names, secrets or what changes on the page", async () => {
    const changes = { parts: [{ is: "text", at: ["#hero>h1:nth-of-type(1)"], was: "Pricing", to: "What you get" }] };
    vi.setSystemTime(START + 1);
    await draft({ name: "Headline", pages: ["/headline"], goal: "signup", changes });
    vi.setSystemTime(START + 2);
    await draft({ kind: "flag", name: "New checkout", share: 2500, about: "", pages: undefined });
    await db.run("UPDATE tests SET app = ? WHERE id = ?", [JSON.stringify({ client: "c", user: "ann", name: "Claude" }), id]);
    const { status, json } = await call(read.ann, "/tests");
    expect([status, json.status, json.can_change]).toEqual([200, "success", false]);
    expect(json.data.map((t: Json) => [t.key, t.kind, t.status])).toEqual(expect.arrayContaining([["pricing", "test", "draft"], ["headline", "test", "draft"], ["new-checkout", "flag", "draft"]]));
    const by = (key: string) => json.data.find((t: Json) => t.key === key);
    expect(by("pricing")).toEqual({
      ...{ id, key: "pricing", kind: "test", name: "Pricing", about: "Says what you get", status: "draft", pages: ["/pricing"], not: [], goal: null, weeks: 2 },
      versions: [{ name: "original", share_percent: 50 }, { name: "new", share_percent: 50 }],
      ...{ started_at: null, ends_at: null, ended_at: null, kept_at: null, updated_at: START, outcome: null, outcome_code: null },
    });
    expect(by("new-checkout")).toEqual({
      ...{ id: expect.any(String), key: "new-checkout", kind: "flag", name: "New checkout", about: "", status: "draft" },
      ...{ versions: [{ name: "off", share_percent: 75 }, { name: "on", share_percent: 25 }], people: 0, started_at: null, ended_at: null, updated_at: expect.any(Number) },
    });
    expect(by("headline").goal).toBe("signup");
    const secret = (await getTest(db, "one", id))!.preview!;
    for (const text of [JSON.stringify(json), JSON.stringify((await call(read.ann, "/tests/headline")).json)]) for (const no of ["What you get", "#hero", secret, "Claude", "ann", "preview"]) expect(text).not.toContain(no);
  });

  it("gives the report that the dashboard gives", async () => {
    expect((await call(read.ann, "/tests/pricing")).json.data).toMatchObject({ test: { key: "pricing" }, report: null });
    await startTest(db, "one", id, { revenue: true }, START);
    await crowd(60, 100);
    vi.setSystemTime(START + 5 * DAY);
    const running = (await call(read.ann, `/tests/${id}`)).json.data;
    expect(running.report).toMatchObject({ state: "running", verdict: null, answer: "Still running", conversions: 160, versions: [{ name: "original", visitors: 3000 }, { name: "new", visitors: 3000 }], warnings: [] });
    expect(running.report).not.toHaveProperty("difference");
    vi.setSystemTime(END + DAY);
    await settleTests(rt, END + DAY);
    const { test, report } = (await call(read.ann, "/tests/pricing")).json.data;
    expect(test).toMatchObject({ status: "ended", outcome: "The new version won", outcome_code: "new", ended_at: END });
    const same = await testReport(db, (await getSite(db, "one"))!, (await getTest(db, "one", id))!, true, END + DAY);
    expect(report).toEqual({ ...same, advice: expect.stringContaining("to everyone in OpenRev's dashboard."), warnings: [] });
    expect(report.versions[1]).toMatchObject({ conversions: 100, money: 500_000 });
  });

  it("puts what's wrong with the numbers in sentences", async () => {
    await startTest(db, "one", id, { revenue: true }, START);
    await db.run("INSERT INTO test_visitors (test_id, unit, version, first_at) WITH RECURSIVE k (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 300) SELECT ?, 'only-' || i, 1, CAST(? AS BIGINT) FROM k", [id, START + 1000]);
    expect((await call(read.ann, "/tests/pricing")).json.data.report).toMatchObject({ problem: "split", warnings: [expect.stringContaining("far more visitors than the other")] });
  });

  it("keeps sales from keys that can't see revenue", async () => {
    await startTest(db, "one", id, { revenue: true }, START);
    await crowd(60, 100);
    vi.setSystemTime(END + DAY);
    await settleTests(rt, END + DAY);
    for (const who of ["eve", "vic"]) {
      const list = (await call(read[who], "/tests")).json;
      expect(list.data[0]).toMatchObject({ key: "pricing", outcome: null, outcome_code: null, hidden: true });
      const one = (await call(read[who], "/tests/pricing")).json;
      expect(one.data.report).toMatchObject({ hidden: true, verdict: null, versions: [{ name: "original", visitors: 3000 }, { name: "new", visitors: 3000 }] });
      expect(JSON.stringify([list, one])).not.toMatch(/money|won|conversions|rate"|currency|difference/);
    }
  });

  it("is only for people of the website, and not for share links", async () => {
    await db.run("UPDATE sites SET public_token = 'link', is_public = 1 WHERE id = 'one'").catch(() => {});
    for (const [path, method] of [["/tests", "GET"], ["/tests/pricing", "GET"], ["/tests/pricing/stop", "POST"]]) {
      expect((await call(phone.zed, path, method)).status, path).toBe(404);
      expect((await call("or_" + "0".repeat(48), path, method)).status, path).toBe(401);
    }
    expect((await call(phone.zed, "/tests/pricing", "PATCH", { on: true })).status).toBe(404);
    // With the right website, but another one's test.
    expect((await call(phone.zed, `/tests/${id}`, "GET", undefined, "two")).status).toBe(404);
    expect((await call(phone.zed, `/tests/${id}/stop`, "POST", undefined, "two")).status).toBe(404);
  });

  it("lets only a phone change something that was allowed to", async () => {
    await startTest(db, "one", id, { revenue: true }, START);
    const flag = await draft({ kind: "flag", name: "Flag", share: 5000, pages: undefined });
    const website = (await createApiKey(db, { userId: "ann", siteId: "one", name: "Website" })).key;
    const plain = await pair("ann", []);
    expect(plain.rights).toEqual([]);
    for (const [key, site] of [[read.ann, "one"], [plain.token, "one"], [website, null], [phone.vic, "one"]] as const) {
      for (const [path, method, body] of [["/tests/pricing/stop", "POST"], [`/tests/${flag.key}`, "PATCH", { on: true }]] as const) expect((await call(key, path, method, body, site)).status).toBe(403);
      const one = (await call(key, "/tests/pricing", "GET", undefined, site)).json;
      expect([one.can_change, one.data.ask]).toEqual([false, undefined]);
    }
    expect((await call(read.ann, "/tests/pricing/stop", "POST")).json.error.message).toContain("Account → Phone app");
    expect((await getTest(db, "one", id))!.status).toBe("live");
    // An admin without revenue may, as in the dashboard.
    expect((await call(phone.eve, "/tests")).json.can_change).toBe(true);
    expect((await call(phone.eve, "/tests/pricing/stop", "POST")).status).toBe(200);
    // Not any more once they only look.
    await db.run("UPDATE site_members SET role = 'viewer' WHERE user_id = 'eve'");
    expect((await call(phone.eve, `/tests/${flag.key}`, "PATCH", { on: true })).status).toBe(403);
    expect((await call(phone.eve, "/tests")).json.can_change).toBe(false);
  });

  it("stops a test, and a second try changes nothing", async () => {
    expect(await call(phone.ann, "/tests/pricing/stop", "POST")).toMatchObject({ status: 409, json: { error: { message: "It hasn't started yet" } } });
    await startTest(db, "one", id, { revenue: true }, START);
    expect(await live()).toEqual(["pricing"]);
    vi.setSystemTime(START + DAY);
    expect((await call(phone.ann, "/tests/pricing")).json.data.ask).toEqual({ stop: { title: "Stop the test", text: expect.stringContaining("without a result"), button: "Stop it" } });
    const stopped = await call(phone.ann, "/tests/pricing/stop", "POST");
    expect(stopped).toMatchObject({ status: 200, json: { status: "success", data: { key: "pricing", status: "ended", ended_at: START + DAY, outcome_code: "stopped" } } });
    expect(await live()).toEqual([]);
    vi.setSystemTime(START + 2 * DAY);
    expect(await call(phone.ann, "/tests/pricing/stop", "POST")).toEqual(stopped);
    expect((await call(phone.ann, "/tests/pricing")).json.data.ask).toEqual({});
    expect((await call(phone.ann, "/tests/nothing/stop", "POST")).status).toBe(404);
  });

  it("takes back a version that everyone gets", async () => {
    await startTest(db, "one", id, { revenue: true }, START);
    await crowd(60, 100);
    vi.setSystemTime(END + DAY);
    await settleTests(rt, END + DAY);
    await keepTest(db, "one", id, END + DAY);
    expect((await call(phone.ann, "/tests/pricing")).json.data).toMatchObject({ test: { status: "kept", kept_at: END + DAY }, ask: { stop: { button: "Show the original" } } });
    expect((await call(phone.ann, "/tests/pricing/stop", "POST")).json.data).toMatchObject({ status: "ended", outcome_code: "new" });
    expect(await live()).toEqual([]);
  });

  it("turns a flag on and off, and changes its share", async () => {
    const { key } = await draft({ kind: "flag", name: "Flag", share: 1000, pages: undefined });
    const patch = (body: unknown) => call(phone.ann, `/tests/${key}`, "PATCH", body);
    const shares = (off: number, on: number) => [{ name: "off", share_percent: off }, { name: "on", share_percent: on }];
    expect((await call(phone.ann, `/tests/${key}`)).json.data.ask.on.text).toContain("10% of your visitors");
    expect((await patch({ on: true, share_percent: 25 })).json.data).toMatchObject({ status: "live", versions: shares(75, 25) });
    expect(await live()).toEqual([key]);
    // Again: nothing changes.
    expect((await patch({ on: true })).json.data).toMatchObject({ status: "live", versions: shares(75, 25) });
    vi.setSystemTime(START + 1000);
    const { json } = await patch({ share_percent: 33.33 });
    expect(json.data.versions).toEqual(shares(66.67, 33.33));
    expect((await patch({ on: false, updated_at: START })).status).toBe(409);
    expect((await patch({ on: false, updated_at: json.data.updated_at })).json.data).toMatchObject({ status: "draft", versions: shares(66.67, 33.33) });
    expect(await live()).toEqual([]);
    for (const wrong of [{}, { on: "yes" }, { share_percent: 101 }, { share_percent: -1 }, { share_percent: "5" }, { share_percent: 1.005 }, { share_percent: null }]) expect((await patch(wrong)).status, JSON.stringify(wrong)).toBe(422);
    // A test isn't a flag, and a flag isn't a test.
    expect((await call(phone.ann, "/tests/pricing", "PATCH", { on: true })).status).toBe(409);
    expect((await call(phone.ann, `/tests/${key}/stop`, "POST")).status).toBe(409);
    expect((await getTest(db, "one", id))!.status).toBe("draft");
  });

  it("says in the list of tokens which phone may", async () => {
    const cookie = `${SESSION_COOKIE}=${await createSession(db, "ann")}`;
    const ask = async (path: string, body?: unknown) => (await (await app.request("http://openrev.test/api/account" + path, { method: body ? "POST" : "GET", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).json()) as Json;
    const { tokens } = await ask("/tokens");
    expect(tokens.map((t: Json) => [t.name, t.rights])).toEqual(expect.arrayContaining([["Token", []], ["Phone", ["tests"]]]));
    // Only when the box was ticked. Anything else isn't a yes.
    for (const [rights, may] of [[["tests"], ["tests"]], [["tests", "tests", "everything"], ["tests"]], [[], []], ["tests", []], [{ tests: true }, []], [undefined, []]] as const) {
      const { code } = await ask("/pairing", { rights });
      const res = await app.request("http://openrev.test/api/v1/pair", { method: "POST", body: JSON.stringify({ code, device: "New", rights: ["tests"] }), headers: { "Content-Type": "application/json" } });
      expect(((await res.json()) as Json).data.rights, String(rights)).toEqual(may);
    }
    // A token made by hand can't ask for it.
    const { key } = await ask("/tokens", { name: "Mine", rights: ["tests"] });
    expect((await call(key, "/tests")).json.can_change).toBe(false);
  });
});
