import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { sha256Hex } from "../src/server/lib/crypto";
import type { ResponseCache } from "../src/server/lib/share-cache";
import type { PhoneRight } from "../src/shared/phone-rights";
import { claimPairing, createApiKey, createPairing, createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { changeFormSettings } from "../src/server/services/forms";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { scheduledWork } from "../src/server/services/scheduled-work";
import { settleTests } from "../src/server/services/test-results";
import { eraseFromFlags, getTest, repairPublished, startTest, updateTest } from "../src/server/services/tests";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("tests and flags of a website (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  const cookies: Record<string, string> = {};

  /** Not in what the API answers: that a test did harm can be about sales. */
  const why = async (id: string) => (await getTest(db, "site", id))?.end_reason;
  const call = async (as: string, method: string, path = "", body?: unknown, site = "site") => {
    const res = await app.request(`http://openrev.test/api/sites/${site}/tests${path}`, {
      method,
      headers: { Origin: "http://openrev.test", "Content-Type": "application/json", ...(as ? { Cookie: cookies[as] } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const make = async (input: Record<string, unknown>) => (await call("owner", "POST", "", { name: "Pricing", ...input })).json.test;
  const start = (id: string, as = "owner") => call(as, "POST", `/${id}/start`);
  /** What a website gets. */
  const open = async (query = "", site = "site") => {
    invalidateSite(site);
    const res = await app.request(`http://openrev.test/api/tests/${site}${query}`);
    return { res, json: (await res.json()) as any };
  };
  const live = async (query = "") => (await open(query)).json.tests;

  beforeEach(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    app = createApp(() => rt);
    for (const site of ["site", "another"]) await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, 'UTC', 'USD', '{\"kpiGoal\":\"buy\"}', 0)", [site, `${site}.com`, site]);
    for (const [who, role, revenue] of [["owner", "owner", 1], ["admin", "admin", 0], ["viewer", "viewer", 1]] as const) {
      await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'x', 0)", [who, `${who}@example.com`, who]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, 0)", [who, role, revenue]);
      cookies[who] = `${SESSION_COOKIE}=${await createSession(db, who)}`;
    }
    invalidateSite("site");
  });
  afterEach(async () => {
    vi.useRealTimers();
    await db.close?.();
  });

  it("are drafts that nobody gets until they start", async () => {
    const test = await make({ pages: ["/pricing"], weeks: 3, about: "A shorter headline" });
    expect(test).toMatchObject({ key: "pricing", kind: "test", status: "draft", config: { pages: ["/pricing"], weeks: 3, goal: null, improvement: 20 }, started_at: null });
    expect(await live()).toEqual([]);
    const before = Date.now();
    const { json } = await start(test.id);
    expect(json.test).toMatchObject({ status: "live" });
    expect(json.test.ends_at - json.test.started_at).toBe(21 * DAY);
    expect(json.test.started_at).toBeGreaterThanOrEqual(before);
    const { res, json: got } = await open();
    expect(got).toEqual({
      v: 1, domain: "site.com", visits: false,
      tests: [{ key: "pricing", kind: "test", versions: [["original", 5000], ["new", 5000]], otherwise: "original", until: json.test.ends_at, pages: ["/pricing"], not: [] }],
    });
    // Any page of any website may read it, and keeps it for a minute.
    expect([res.headers.get("access-control-allow-origin"), res.headers.get("cache-control")]).toEqual(["*", "public, max-age=60, s-maxage=60"]);
    expect((await call("viewer", "GET", "/pricing")).json).toMatchObject({ test: { id: test.id }, canEdit: false });
    expect((await call("viewer", "GET")).json.tests).toHaveLength(1);
  });

  it("don't say which goal they have, or anything else a visitor needn't know", async () => {
    const { id } = await make({ goal: "secret_plan", about: "A secret" });
    await start(id);
    const text = JSON.stringify((await open()).json);
    expect(text).not.toMatch(/secret|goal|about|preview/i);
    expect(text).not.toContain(id);
  });

  it("start once, and stay as they were", async () => {
    const { id } = await make({});
    await start(id);
    expect((await start(id)).json.error).toMatch(/on already/);
    for (const change of [{ weeks: 4 }, { pages: ["/x"] }, { goal: "buy" }]) expect((await call("owner", "PATCH", `/${id}`, change)).json.error, JSON.stringify(change)).toMatch(/can't change once it has started/);
    expect((await call("owner", "PATCH", `/${id}`, { key: "other" })).json.error).toMatch(/key can't change/);
    expect((await call("owner", "PATCH", `/${id}`, { name: "Better name", about: "Why" })).json.test).toMatchObject({ name: "Better name", key: "pricing", config: { about: "Why" } });
    expect((await call("owner", "DELETE", `/${id}`)).json.error).toMatch(/Turn it off first/);
    expect((await call("owner", "POST", `/${id}/stop`)).json.test).toMatchObject({ status: "ended" });
    expect(await why(id)).toBe("stopped");
    expect(await live()).toEqual([]);
    expect((await start(id)).json.error).toMatch(/runs once/);
    expect((await call("owner", "DELETE", `/${id}`)).json.error).toMatch(/can't be deleted/);
    // So the key can't be used again: the same people would get the same version.
    expect((await call("owner", "POST", "", { name: "Pricing" })).json.error).toMatch(/"pricing" is taken/);
  });

  it("end by themselves, and can then be kept for everyone", async () => {
    const { id } = await make({ weeks: 2, pages: ["/pricing"] });
    await start(id);
    expect((await call("owner", "POST", `/${id}/keep`)).json.error).toMatch(/that's over/);
    vi.useFakeTimers({ now: Date.now() + 14 * DAY + 1000, toFake: ["Date"] });
    await db.run("UPDATE auth_sessions SET expires_at = expires_at + ?", [30 * DAY]);
    expect(await live()).toEqual([]);
    const over = (await call("owner", "GET", `/${id}`)).json.test;
    expect(over).toMatchObject({ status: "ended", ended_at: over.ends_at });
    expect(await why(id)).toBe("time");
    // Its pages are free again.
    const next = await make({ name: "Next", pages: ["/pricing"] });
    expect((await start(next.id)).status).toBe(200);
    // Goals of its last visitors count for another day.
    expect((await call("owner", "POST", `/${id}/keep`)).json.error).toMatch(/a day after its end/);
    vi.setSystemTime(Date.now() + DAY);
    expect((await call("owner", "POST", `/${id}/keep`)).json.test).toMatchObject({ status: "kept", ended_at: over.ends_at, kept_at: Date.now() });
    expect(await why(id)).toBe("time");
    expect((await live()).find((t: any) => t.key === "pricing")).toEqual({ key: "pricing", kind: "flag", versions: [["original", 0], ["new", 10_000]], otherwise: "original", pages: ["/pricing"], not: [] });
    expect((await call("owner", "POST", `/${id}/stop`)).json.test).toMatchObject({ status: "ended", ended_at: over.ends_at });
    expect(await why(id)).toBe("time");
    expect(await live()).toHaveLength(1);
  });

  it("don't share a page", async () => {
    const [first, second, elsewhere, flag] = [await make({ pages: ["/shop/*"] }), await make({ name: "Cart", pages: ["/shop/cart"] }), await make({ name: "Home", pages: ["/"] }), await make({ name: "Beta", kind: "flag", share: 1000 })];
    await start(first.id);
    expect((await start(second.id)).json.error).toMatch(/"Pricing" already runs on \/shop\/cart/);
    for (const { id } of [elsewhere, flag]) expect((await start(id)).status).toBe(200);
    await call("owner", "PATCH", `/${second.id}`, { pages: ["/cart"] });
    expect((await start(second.id)).status).toBe(200);
  });

  it("don't share a page either when two start at the same moment", async () => {
    const [a, b] = [await make({}), await make({ name: "Second" })];
    const began = await Promise.allSettled([a, b].map(({ id }) => startTest(db, "site", id, { revenue: true })));
    expect(began.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
    expect((await live()).length).toBe(began.filter((r) => r.status === "fulfilled").length);
    // Whoever was too late is a draft again, and can start later.
    const list = (await call("owner", "GET")).json.tests;
    expect(list.filter((t: any) => t.status === "draft" && t.ends_at === null)).toHaveLength(2 - (await live()).length);
  });

  it("start at the same moment on different pages, but not when one wants to be alone", async () => {
    const both = async (...alone: boolean[]) => {
      const drafts = [await make({ name: `A ${alone}`, pages: ["/a"] }), await make({ name: `B ${alone}`, pages: ["/b"] })];
      const began = await Promise.allSettled(drafts.map(({ id }, i) => startTest(db, "site", id, { revenue: true, alone: alone[i] })));
      const on = (await live()).map((t: any) => t.key);
      expect(on).toHaveLength(began.filter((r) => r.status === "fulfilled").length);
      for (const r of began) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "not_alone" });
      for (const { id } of drafts) if ((await getTest(db, "site", id))!.status === "live") await call("owner", "POST", `/${id}/stop`);
      return on.length;
    };
    expect(await both(false, false)).toBe(2);
    // The one that doesn't ask always starts.
    expect(await both(true, false)).toBe(1);
    expect(await both(true, true)).toBeLessThanOrEqual(1);
  });

  it("start from the dashboard's API only alone, if asked", async () => {
    const [a, b] = [await make({ pages: ["/a"] }), await make({ name: "Second", pages: ["/b"] })];
    const go = (id: string, alone?: unknown) => call("owner", "POST", `/${id}/start`, { alone });
    expect((await go(a.id, "yes")).status).toBe(400);
    expect((await go(a.id, true)).json).toMatchObject({ alone: true, test: { status: "live" } });
    expect(await go(b.id, true)).toMatchObject({ status: 400, json: { error: expect.stringContaining("runs on /a") } });
    const { status, json } = await go(b.id);
    expect(status).toBe(200);
    expect(json).not.toHaveProperty("alone");
  });

  it.each([
    ["the same page", "/pricing", {}, "already runs"],
    ["another page, when it asked to be alone", "/other", { alone: true }, '"Second" runs on /other'],
  ])("aren't given to visitors by the one that was too late: %s", async (_, other, asked, why) => {
    const [a, b] = [await make({ pages: ["/pricing"] }), await make({ name: "Second", pages: [other] })];
    // The second one starts between the first one's look at the others and its write, and publishes right after that write.
    const [batch, all] = [db.batch.bind(db), db.all.bind(db)];
    db.batch = async (...args: Parameters<Database["batch"]>) => {
      db.batch = batch;
      let written: Awaited<ReturnType<Database["batch"]>>;
      let lists = 0;
      db.all = (async (sql: string, ...rest: []) => {
        if (sql.startsWith("SELECT * FROM tests WHERE site_id") && ++lists === 3) {
          db.all = all;
          written = await batch(...args);
        }
        return all(sql, ...rest);
      }) as typeof db.all;
      await startTest(db, "site", b.id, { revenue: true });
      return written!;
    };
    await expect(startTest(db, "site", a.id, { revenue: true, ...asked })).rejects.toThrow(why);
    expect((await getTest(db, "site", a.id))!.status).toBe("draft");
    expect((await live()).map((t: any) => t.key)).toEqual([b.key]);
  });

  it("are repaired when what websites get couldn't be written", async () => {
    const failOnce = () => {
      const run = db.run.bind(db);
      db.run = async (sql: string, ...rest) => {
        if (!sql.startsWith("UPDATE sites SET settings")) return run(sql, ...rest);
        db.run = run;
        throw new Error("The database is busy");
      };
    };
    const work = async () => !!(await db.first(scheduledWork(rt, Date.now()).tests.sql));
    expect(await work()).toBe(false);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const { id } of [await make({}), await make({ name: "Beta", kind: "flag", share: 1000 })]) {
      // By the person who tries again...
      failOnce();
      expect((await start(id)).status).toBe(500);
      expect(await live()).toEqual([]);
      expect((await start(id)).json.error).toMatch("already");
      expect(await live()).toHaveLength(1);
      failOnce();
      expect((await call("owner", "POST", `/${id}/stop`)).status).toBe(500);
      expect(await live()).toHaveLength(1);
      expect((await call("owner", "POST", `/${id}/stop`)).json.error).toMatch("isn't on");
      expect(await live()).toEqual([]);
    }
    // ...or by the job that runs every hour.
    const { id } = await make({ name: "Dark", kind: "flag", share: 1000 });
    failOnce();
    await start(id);
    expect([await work(), await live()]).toEqual([true, []]);
    await settleTests(rt);
    expect(await live()).toHaveLength(1);
    failOnce();
    await call("owner", "POST", `/${id}/stop`);
    expect(await work()).toBe(true);
    await settleTests(rt);
    expect(await live()).toEqual([]);
    quiet.mockRestore();
    // Nothing to repair, nothing to write.
    const write = vi.spyOn(db, "run");
    await repairPublished(db);
    expect(write).not.toHaveBeenCalled();
  });

  it("turn on and off as flags, and change their share while they're on", async () => {
    const { id } = await make({ name: "New checkout", kind: "flag", share: 1000 });
    await start(id);
    expect(await live()).toEqual([{ key: "new-checkout", kind: "flag", versions: [["on", 1000], ["off", 9000]], otherwise: "off" }]);
    await call("owner", "PATCH", `/${id}`, { share: 2500 });
    expect((await live())[0].versions).toEqual([["on", 2500], ["off", 7500]]);
    expect((await call("owner", "PATCH", `/${id}`, { key: "x" })).status).toBe(400);
    await call("owner", "POST", `/${id}/stop`);
    expect(await live()).toEqual([]);
    expect((await call("owner", "POST", `/${id}/stop`)).json.error).toMatch(/isn't on/);
    expect((await call("owner", "PATCH", `/${id}`, { key: "x" })).json.error).toMatch(/key can't change/);
    expect((await start(id)).status).toBe(200);
    await call("owner", "POST", `/${id}/stop`);
    expect((await call("owner", "DELETE", `/${id}`)).status).toBe(200);
  });

  it("show a draft only to who has its link", async () => {
    const draft = await make({ pages: ["/pricing"] });
    expect(draft.preview).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const { res, json } = await open(`?preview=${draft.preview}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(json.tests).toMatchObject([{ key: "pricing", versions: [["original", 5000], ["new", 5000]] }]);
    for (const query of ["", "?preview=", "?preview=x", `?preview=${draft.preview.slice(0, -1)}`, "?preview=%25", `?preview=${draft.id}`]) expect(await live(query), query).toEqual([]);
    // Another website's link does nothing here.
    expect((await open(`?preview=${draft.preview}`, "another")).json.tests).toEqual([]);
    // Once it runs, there's one, and after it none.
    await start(draft.id);
    expect(await live(`?preview=${draft.preview}`)).toHaveLength(1);
    await call("owner", "POST", `/${draft.id}/stop`);
    expect(await live(`?preview=${draft.preview}`)).toEqual([]);
  });

  it("are made by owners and admins, and on purchases only by who sees revenue", async () => {
    const goal = { name: "Goal", goal: "signup", pages: ["/a"] };
    expect((await call("viewer", "POST", "", goal)).status).toBe(403);
    expect((await call("", "GET")).status).toBe(401);
    expect((await call("owner", "GET", "", undefined, "another")).status).toBe(404);
    const { json } = await call("admin", "POST", "", goal);
    expect(json.test).toMatchObject({ key: "goal" });
    for (const [method, path] of [["PATCH", ""], ["POST", "/start"], ["POST", "/stop"], ["POST", "/keep"], ["DELETE", ""]]) expect((await call("viewer", method, `/${json.test.id}${path}`, method === "PATCH" ? {} : undefined)).status, method + path).toBe(403);
    expect((await start(json.test.id, "admin")).status).toBe(200);
    expect((await call("admin", "POST", "", { name: "Sales" })).json.error).toMatch(/can see revenue/);
    const sales = await make({ name: "Sales", pages: ["/b"] });
    expect((await start(sales.id, "admin")).json.error).toMatch(/can see revenue/);
    // Another website's test isn't found through this one.
    await db.run("UPDATE tests SET site_id = 'another' WHERE id = ?", [sales.id]);
    expect((await call("owner", "GET", `/${sales.id}`)).status).toBe(404);
  });

  it("don't run longer than visits are kept", async () => {
    const [short, long] = [await make({ weeks: 4 }), await make({ name: "Long", weeks: 5 })];
    rt.config.retentionDays = 30;
    expect((await start(long.id)).json.error).toMatch(/after 30 days \(RETENTION_DAYS\), so a test can run for at most 4 weeks/);
    rt.config.retentionDays = 10;
    expect((await start(short.id)).json.error).toMatch(/needs at least 2 weeks/);
    rt.config.retentionDays = 30;
    expect((await start(short.id)).status).toBe(200);
  });

  it("don't write over what someone else changed, in the test or in the settings", async () => {
    const { id, updated_at } = await make({});
    await call("owner", "PATCH", `/${id}`, { weeks: 3 });
    expect((await call("owner", "PATCH", `/${id}`, { weeks: 4, updated_at })).status).toBe(409);
    await start(id);
    await changeFormSettings(db, "site", { textMonths: 3 });
    await app.request("http://openrev.test/api/sites/site", { method: "PATCH", headers: { Cookie: cookies.owner, Origin: "http://openrev.test" }, body: '{"settings":{"kpiGoal":"signup","tests":{"live":[]}}}' });
    expect((await getSite(db, "site"))!.settings).toMatchObject({ kpiGoal: "signup", forms: { textMonths: 3 }, tests: { live: [{ id }] } });
    await call("owner", "POST", `/${id}/stop`);
    expect((await getSite(db, "site"))!.settings).toEqual({ kpiGoal: "signup", forms: { textMonths: 3 } });
  });

  it("say when a website has no cookies, and nothing about one that isn't there", async () => {
    await db.run("UPDATE sites SET settings = '{\"cookieless\":true}' WHERE id = 'site'");
    expect((await open()).json).toEqual({ v: 1, domain: "site.com", visits: true, tests: [] });
    for (const id of ["nobody", "x".repeat(200)]) expect((await open("", id)).json).toEqual({ v: 1, domain: "", visits: false, tests: [] });
  });

  describe("changes made on the page", () => {
    const text = (to: string) => ({ parts: [{ is: "text", at: ["#top"], was: "Old", to }] });
    /** What the editor on the page asks: from another website, without a cookie. */
    const edit = async (body: unknown, site = "site") => {
      const res = await app.request(`http://openrev.test/api/tests/${site}/edit`, { method: "POST", headers: { Origin: "https://site.com", "Content-Type": "text/plain" }, body: typeof body === "string" ? body : JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as any, cors: res.headers.get("access-control-allow-origin"), cache: res.headers.get("cache-control") };
    };
    const keyFor = async (id: string, as = "owner") => (await call(as, "POST", `/${id}/edit`)).json.key as string;
    const startAt = (id: string, updated_at?: number) => call("owner", "POST", `/${id}/start`, { updated_at });

    it("are saved and looked at with the key from the dashboard", async () => {
      const { id } = await make({ pages: ["/pricing"] });
      const key = await keyFor(id);
      const now = await edit({ key });
      expect(now).toMatchObject({ status: 200, json: { name: "Pricing", changes: null, checked: false }, cors: "*", cache: "no-store" });
      expect(now.json.preview).toMatch(/^pricing:new:[\w-]{16,}$/);
      expect((await edit({ key, changes: text("New") })).json).toMatchObject({ changes: text("New"), checked: false });
      // Another tab has saved something else since.
      expect((await edit({ key, checked: text("Other") })).status).toBe(409);
      expect((await edit({ key, checked: text("New") })).json).toMatchObject({ checked: true });
      expect((await edit({ key, changes: null })).json).toMatchObject({ changes: null, checked: false });
    });

    it("are only changes: nothing else about the test, no code, and why something isn't possible", async () => {
      const { id } = await make({ pages: ["/pricing"] });
      const key = await keyFor(id);
      await edit({ key, changes: text("3 < 4 & 5"), name: "Mine", pages: [], status: "live", weeks: 8 });
      const { test } = (await call("owner", "GET", `/${id}`)).json;
      // Text stays text.
      expect(test).toMatchObject({ name: "Pricing", status: "draft", config: { pages: ["/pricing"], weeks: 2, changes: text("3 < 4 & 5") } });
      for (const changes of [text("<img src=x onerror=alert(1)>"), text("{{ 1 }}"), { html: "<b>" }, { parts: [{ is: "text", at: ["h1"], was: "a", to: "b" }] }, { page: "https://elsewhere.com" }]) {
        const { status, json } = await edit({ key, changes });
        expect([status, typeof json.error]).toEqual([400, "string"]);
      }
      for (const body of ["", "no", "null", "[]", "7", JSON.stringify({ key, changes: text("a\u0000b") }), "x".repeat(300_000)]) expect((await edit(body)).status, body.slice(0, 20)).toBeGreaterThanOrEqual(400);
    });

    it("that a website could read as code neither start nor reach a page, when they were saved before that was refused", async () => {
      const started = await make({ pages: ["/pricing"] });
      const key = await keyFor(started.id);
      await edit({ key, changes: text("New") });
      await edit({ key, checked: text("New") });
      const code = async (id: string) => db.run("UPDATE tests SET config = ? WHERE id = ?", [JSON.stringify({ ...JSON.parse((await db.first<{ config: string }>("SELECT config FROM tests WHERE id = ?", [id]))!.config), changes: text("{{ 1 }}") }), id]);
      const good = (await db.first<{ config: string }>("SELECT config FROM tests WHERE id = ?", [started.id]))!.config;
      await code(started.id);
      const { updated_at } = (await call("owner", "GET", `/${started.id}`)).json.test;
      expect(await startAt(started.id, updated_at)).toMatchObject({ status: 400, json: { error: expect.stringContaining("read as code") } });
      await db.run("UPDATE tests SET config = ? WHERE id = ?", [good, started.id]);
      expect((await startAt(started.id, updated_at)).status).toBe(200);
      expect(await live()).toHaveLength(1);
      // What websites get is stored with the website.
      await db.run("UPDATE sites SET settings = REPLACE(settings, ?, ?) WHERE id = 'site'", ['"to":"New"', '"to":"{{ 1 }}"']);
      invalidateSite("site");
      expect(await live()).toEqual([]);
    });

    it("need a key for this draft, and only owners and admins get one", async () => {
      const { id } = await make({ pages: ["/pricing"] });
      const other = await make({ name: "Other", pages: ["/other"] });
      const key = await keyFor(id);
      for (const wrong of [undefined, "", "x", key.replace(id, other.id)]) expect(await edit({ key: wrong, changes: text("New") })).toMatchObject({ status: 403, json: { error: expect.stringContaining("This link is over") }, cors: "*" });
      expect((await edit({ key, changes: text("New") }, "another")).status).toBe(403);
      expect((await call("viewer", "POST", `/${id}/edit`)).status).toBe(403);
      expect((await call("", "POST", `/${id}/edit`)).status).toBe(401);
      expect((await call("owner", "POST", "/nothing/edit")).status).toBe(404);
      const flag = (await call("owner", "POST", "", { name: "Flag", kind: "flag" })).json.test;
      expect((await call("owner", "POST", `/${flag.id}/edit`)).status).toBe(400);
      // The goal of a test on purchases is only for who sees revenue. Its changes aren't about that.
      expect(typeof (await keyFor(id, "admin"))).toBe("string");
      await call("owner", "DELETE", `/${id}`);
      expect((await edit({ key })).status).toBe(403);
    });

    it("start only as the dashboard has shown them, and stay as they are after that", async () => {
      const { id } = await make({ pages: ["/pricing"] });
      const key = await keyFor(id);
      await edit({ key, changes: text("New") });
      await edit({ key, checked: text("New") });
      const seen = (await call("owner", "GET", `/${id}`)).json.test.updated_at;
      // Another script on the page takes the key, saves its own text, and says that somebody looked at it.
      await edit({ key, changes: text("Evil") });
      expect((await edit({ key, checked: text("Evil") })).json.checked).toBe(true);
      expect(await startAt(id, seen)).toMatchObject({ status: 409, json: { error: expect.stringContaining("changed meanwhile") } });
      expect((await startAt(id)).status).toBe(409);
      expect(await live()).toEqual([]);
      await edit({ key, changes: text("New") });
      await edit({ key, checked: text("New") });
      expect((await startAt(id, (await call("owner", "GET", `/${id}`)).json.test.updated_at)).json.test.status).toBe("live");
      expect((await live())[0].changes).toEqual(text("New"));
      expect(await edit({ key, changes: text("Evil") })).toMatchObject({ status: 400, json: { error: expect.stringContaining("has started") } });
      expect((await call("owner", "POST", `/${id}/edit`)).status).toBe(400);
      expect((await live())[0].changes).toEqual(text("New"));
    });

    it("can't slip in while a test without changes starts", async () => {
      const { id } = await make({ pages: ["/pricing"] });
      const key = await keyFor(id);
      const first = db.first.bind(db);
      let saved = false;
      const spy = vi.spyOn(db, "first").mockImplementation((async (sql: string, params?: unknown[]) => {
        const row = await first(sql, params as never);
        // Right after the start has read the test for the first time.
        if (!saved && sql.includes("FROM tests WHERE") && (row as { id?: string } | null)?.id === id) {
          saved = true;
          await edit({ key, changes: text("Evil") });
          await edit({ key, checked: text("Evil") });
        }
        return row;
      }) as typeof db.first);
      const { status } = await startAt(id);
      spy.mockRestore();
      expect([saved, status]).toEqual([true, 409]);
      const { test } = (await call("owner", "GET", `/${id}`)).json;
      expect(test).toMatchObject({ status: "draft", config: { changes: text("Evil"), checked: expect.any(Number) } });
      expect(await live()).toEqual([]);
    });

    it("need a line that knows the pages of all such tests", async () => {
      const line = async (id: string) => (await call("owner", "GET", `/${id}`)).json.line;
      const a = await make({ name: "A", pages: ["/b", "/a"] });
      const b = await make({ name: "B", pages: ["/c"], changes: text("New") });
      // One that a developer builds doesn't need it.
      await make({ name: "C", pages: ["/d"] });
      expect(await line(a.id)).toEqual(["/a", "/b", "/c"]);
      expect(await line(b.id)).toEqual(["/c"]);
      await make({ name: "D", changes: text("New") });
      expect(await line(a.id)).toEqual([]);
      const flag = (await call("owner", "POST", "", { name: "Flag", kind: "flag" })).json.test;
      expect(await line(flag.id)).toBeNull();
    });
  });

  it("are read once for everyone near, where the platform has a cache", async () => {
    const kept = new Map<string, Response>();
    const cache: ResponseCache = { match: async (key) => kept.get(key)?.clone(), put: async (key, res) => void kept.set(key, res) };
    const later: Promise<unknown>[] = [];
    rt.responseCache = cache;
    rt.waitUntil = (p) => void later.push(p);
    const { id } = await make({});
    await start(id);
    let queries = 0;
    rt.db = new Proxy(db, { get: (target, key) => (key === "first" ? (...args: Parameters<Database["first"]>) => (queries++, target.first(...args)) : Reflect.get(target, key)) });
    const now = Date.now();
    vi.useFakeTimers({ now, toFake: ["Date"] });
    expect(await live()).toHaveLength(1);
    await Promise.all(later);
    expect(queries).toBe(1);
    vi.setSystemTime(now + 20_000);
    const { res, json } = await open();
    expect([queries, json.tests.length, res.headers.get("cache-control")]).toEqual([1, 1, "public, max-age=40, s-maxage=40"]);
    // Stopped: gone from here after 30 seconds, and from every browser after 60 more.
    rt.db = db;
    await db.run("UPDATE sites SET settings = '{}' WHERE id = 'site'");
    vi.setSystemTime(now + 29_000);
    expect(await live()).toHaveLength(1);
    vi.setSystemTime(now + 30_000);
    expect(await live()).toEqual([]);
    // A cache that fails doesn't matter.
    cache.match = () => Promise.reject(new Error("down"));
    cache.put = () => Promise.reject(new Error("down"));
    expect(await live()).toEqual([]);
  });

  describe("a flag for certain people", () => {
    const flag = async (people: unknown, more = {}) => {
      const { id } = await make({ kind: "flag", name: "New checkout", ...more });
      return { id, ...(await call("owner", "PATCH", `/${id}`, { people })) };
    };
    const key = async (user: string, site = "site") => {
      const text = `or_${(await sha256Hex(user)).slice(0, 48)}`;
      await db.run("INSERT INTO api_keys (id, user_id, site_id, name, key_hash, prefix, created_at) VALUES (?, ?, ?, 'k', ?, 'or_', 0)", [`key-${user}`, user, site, await sha256Hex(text)]);
      return text;
    };
    const ask = async (token?: string, query = "") => {
      const res = await app.request(`http://openrev.test/api/v1/flags/people${query}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      return { res, json: (await res.json()) as any };
    };

    it("gives the list to the website's server only", async () => {
      const { id, status, json } = await flag([" usr_secret_1 ", "usr_secret_1", "", "Usr_2"]);
      expect([status, json.test.config.people]).toEqual([200, ["usr_secret_1", "Usr_2"]]);
      const token = await key("viewer");
      // Off: nobody has it.
      expect((await ask(token)).json).toEqual({ status: "success", data: {} });
      await start(id);
      const { res, json: list } = await ask(token);
      expect([list.data, res.headers.get("cache-control")]).toEqual([{ "new-checkout": ["usr_secret_1", "Usr_2"] }, "private, no-store"]);
      expect((await ask()).res.status).toBe(401);
      // Not to the owner's own account tokens either: a phone has one, with or without boxes ticked.
      const byHand = (await createApiKey(db, { userId: "owner", siteId: null, name: "script" })).key;
      const phone = async (rights: PhoneRight[]) => (await claimPairing(db, (await createPairing(db, "owner", rights)).code, "Phone"))!.token;
      for (const account of [byHand, await phone([]), await phone(["tests"])]) {
        const { res: refused, json } = await ask(account, "?websiteId=site");
        expect([refused.status, json.error.message]).toEqual([403, expect.stringContaining("API key of the website")]);
      }
      // What every browser gets says nothing about it, and neither do the settings.
      const open = JSON.stringify(await live()) + (await db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = 'site'"))!.settings;
      expect(open).toContain("new-checkout");
      expect(open).not.toMatch(/usr_|people/i);
    });

    it("also gives a flag with a name that the filter for revenue would take out, to a key without revenue", async () => {
      const { id } = await flag(["a"], { name: "Revenue" });
      await start(id);
      expect((await ask(await key("admin"))).json.data).toEqual({ revenue: ["a"] });
    });

    it("changes while it's on, and keeps the share", async () => {
      const { id } = await flag(["a"], { share: 2500 });
      await start(id);
      const { json } = await call("owner", "PATCH", `/${id}`, { people: ["a", "b"] });
      expect([json.test.config.people, json.test.config.share, json.test.status]).toEqual([["a", "b"], 2500, "live"]);
      expect((await call("viewer", "PATCH", `/${id}`, { people: [] })).status).toBe(403);
    });

    it("refuses what isn't a list of ids, and ones that are too long", async () => {
      const { id } = await flag([]);
      for (const people of ["a", [1], ["x".repeat(201)], Array.from({ length: 501 }, (_, i) => `u${i}`)]) expect((await call("owner", "PATCH", `/${id}`, { people })).status, JSON.stringify(people).slice(0, 30)).toBe(400);
    });

    it("forgets someone who is erased, also when nothing else is known about them", async () => {
      const { id } = await flag(["usr_jane", "Jane@Example.com", "usr_bob", "USR_JANE"]);
      const erase = async (body: object) => {
        const res = await app.request("http://openrev.test/api/sites/site/erase", { method: "POST", headers: { Origin: "http://openrev.test", "Content-Type": "application/json", Cookie: cookies.owner }, body: JSON.stringify(body) });
        return { status: res.status, ...((await res.json()) as any) };
      };
      expect(await erase({ user_id: "usr_jane", preview: true })).toMatchObject({ erased: false, flags: 1 });
      expect((await getTest(db, "site", id))!.config.people).toHaveLength(4);
      expect(await erase({ user_id: "usr_jane" })).toMatchObject({ erased: true, flags: 1, visitors: 0 });
      // Capital letters count in an id, not in an email.
      expect((await getTest(db, "site", id))!.config.people).toEqual(["Jane@Example.com", "usr_bob", "USR_JANE"]);
      expect(await erase({ email: "jane@example.com" })).toMatchObject({ flags: 1 });
      expect((await getTest(db, "site", id))!.config.people).toEqual(["usr_bob", "USR_JANE"]);
      expect((await erase({ user_id: "usr_jane" })).status).toBe(404);
    });

    it("forgets them although someone changes the flag at that moment", async () => {
      const { id } = await flag(["usr_jane", "usr_bob"]);
      let once = true;
      const busy = new Proxy(db, {
        get: (target, key) =>
          key === "batch"
            ? async (...args: Parameters<Database["batch"]>) => {
                if (once) {
                  once = false;
                  await updateTest(target, "site", id, { share: 100 }, { revenue: true });
                }
                return target.batch(...args);
              }
            : Reflect.get(target, key),
      });
      await eraseFromFlags(busy, "site", ["usr_jane"]);
      expect((await getTest(db, "site", id))!.config).toMatchObject({ people: ["usr_bob"], share: 100 });
    });
  });
});
