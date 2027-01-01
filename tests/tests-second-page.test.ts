import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { PublicResponse, Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { ingestEvent } from "../src/server/services/ingest";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { lookAtPage, lookBefore } from "../src/server/services/test-page";
import { settleTests, testReport } from "../src/server/services/test-results";
import { createTest, getTest, keepTest, markChecked, startTest, stopTest, updateTest } from "../src/server/services/tests";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const HOUR = 3_600_000;
const MIN = 60_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 9, 5, 12);
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("a test with a second page (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let id: string;
  let sent: { to: string[]; subject: string; html: string }[];
  let waiting: Promise<unknown>[];
  /** What the website answers: a status, or where it leads to. */
  let website: Record<string, number | string | Error>;
  let opened: string[];

  const site = async () => (await getSite(db, "one"))!;
  const test = async (now = START) => (await getTest(db, "one", id, now))!;
  const call = async (path: string, method = "POST") => {
    // The start says which version of the test was on the screen.
    const seen = path.endsWith("/start") ? { body: JSON.stringify({ updated_at: (await test()).updated_at }) } : {};
    const res = await app.request(`http://openrev.test/api/sites/one/tests${path}`, { method, headers: { Origin: "http://openrev.test", Cookie: cookie }, ...seen });
    return { status: res.status, json: (await res.json()) as any };
  };
  const draft = async (input: Record<string, unknown> = {}, now = START) => {
    const access = { revenue: true };
    id = (await createTest(db, "one", { name: "Pricing", pages: ["/pricing"], changes: { page: "/pricing-b" }, ...input }, access, now)).id;
    await markChecked(db, "one", id, (await test(now)).config.changes, now);
  };
  const begin = async (now = START) => {
    await draft({}, now);
    await startTest(db, "one", id, { revenue: true, lookAt: async () => ({}) }, now);
  };
  const visit = async (who: string, status: number | undefined, at: number, path = "/pricing-b", host = "one.com") => {
    vi.setSystemTime(at);
    invalidateSite("one");
    const result = await ingestEvent(rt, { websiteId: "one", type: "pageview", href: `https://${host}${path}`, visitorId: `visitor-${who}`, sessionId: `session-${who}`, status } as never, { ip: "203.0.113.7", userAgent: UA, geo: null });
    expect(result.ok).toBe(true);
    await Promise.all(waiting.splice(0));
  };

  beforeEach(async () => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    await db?.close?.();
    db = await makeDb();
    rt = await testRuntime(db);
    waiting = [];
    rt.waitUntil = (p) => void waiting.push(p);
    rt.config.resendApiKey = "re_x";
    rt.config.publicUrl = "https://openrev.test";
    sent = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => (sent.push(JSON.parse(init.body)), Response.json({ id: "x" })));
    website = { "/pricing": 200, "/pricing-b": 200 };
    opened = [];
    rt.openPage = async (url): Promise<PublicResponse> => {
      opened.push(url.href);
      const answer = website[url.pathname] ?? 404;
      if (answer instanceof Error) throw answer;
      return { status: typeof answer === "number" ? answer : 302, headers: typeof answer === "string" ? { location: answer } : {}, body: "<p>Hello</p>", truncated: false, certificateEnds: null };
    };
    app = createApp(() => rt);
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('one', 'one.com', 'One', 'UTC', 'USD', '{}', 0)");
    await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('ann', 'ann@example.com', 'Ann', 'x', 0)");
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('one', 'ann', 'owner', 1, 0)");
    cookie = `${SESSION_COOKIE}=${await createSession(db, "ann")}`;
    invalidateSite("one");
  });
  afterEach(async () => {
    // Emails are sent on the side. Without their fake, they'd go out for real.
    while (waiting.length) await Promise.all(waiting.splice(0));
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  afterAll(async () => db?.close?.());

  it("tells websites what changes, and what a reader has to know for it", async () => {
    await begin();
    const live = (await site()).settings.tests!.live[0];
    expect(live).toMatchObject({ needs: ["page"], changes: { page: "/pricing-b" } });
    invalidateSite("one");
    const { tests } = (await (await app.request("http://openrev.test/api/tests/one")).json()) as any;
    expect(tests).toEqual([expect.objectContaining({ key: "pricing", needs: ["page"], changes: { page: "/pricing-b" } })]);
    expect(JSON.stringify(tests)).not.toMatch(/checked|goal/);
  });

  it("starts only after someone looked at exactly what's saved", async () => {
    const access = { revenue: true };
    const { id: other } = await createTest(db, "one", { name: "Text", pages: ["/a"], changes: { parts: [{ is: "text", at: ["#h"], was: "Old", to: "New" }] } }, access, START);
    const go = () => startTest(db, "one", other, access, START);
    await expect(go()).rejects.toThrow("Look at the new version");
    const saved = (await getTest(db, "one", other, START))!.config.changes!;
    await expect(markChecked(db, "one", other, { parts: [{ is: "text", at: ["#h"], was: "Old", to: "Else" }] }, START)).rejects.toThrow("changed meanwhile");
    expect((await markChecked(db, "one", other, saved, START + 5))!.config.checked).toBe(START + 5);
    // Another change, another look.
    await updateTest(db, "one", other, { changes: { parts: [{ is: "hide", at: ["#h"], was: "Old" }] }, checked: 1 }, access, START + 6);
    await expect(go()).rejects.toThrow("Look at the new version");
    await markChecked(db, "one", other, (await getTest(db, "one", other, START))!.config.changes!, START + 7);
    expect((await go())!.status).toBe("live");
    await expect(markChecked(db, "one", other, (await getTest(db, "one", other, START))!.config.changes!, START + 8)).rejects.toThrow();
  });

  it("starts only when the second page is there", async () => {
    await draft();
    const refused: [number | string | Error, RegExp][] = [
      [404, /doesn't exist \(404\)/],
      [410, /was removed/],
      [503, /an error \(503\)/],
      ["/pricing", /leads to \/pricing\b/],
      ["https://elsewhere.test/pricing-b", /leads to elsewhere/],
      [Object.assign(new Error("x"), { code: "ECONNREFUSED" }), /can't be opened/],
      // Some storage answers this for a file that was deleted.
      [403, /it answers 403, although \/pricing opens/],
      [400, /it answers 400/],
      ["/pricing-b", /leads back to itself/],
    ];
    for (const [answer, why] of refused) {
      website["/pricing-b"] = answer;
      const { status, json } = await call(`/${id}/start`);
      expect([status, json.error], String(answer)).toEqual([400, expect.stringMatching(why)]);
      expect((await test()).status).toBe("draft");
    }
    // The same page with www. and a slash at its end is the same page.
    website["/pricing-b"] = "https://www.one.com/pricing-b/";
    website["/pricing-b/"] = 200;
    opened = [];
    expect((await call(`/${id}/start`)).json.test.status).toBe("live");
    expect(opened).toEqual(["https://one.com/pricing-b", "https://www.one.com/pricing-b/"]);
  });

  it("starts when OpenRev can't tell: too many requests, or a server that never opens websites", async () => {
    await draft();
    website["/pricing-b"] = 429;
    expect((await call(`/${id}/start`)).json.test.status).toBe("live");
    await call(`/${id}/stop`);
    rt.config.siteChecksOff = true;
    opened = [];
    await draft({ name: "Off" });
    expect((await call(`/${id}/start`)).json.test.status).toBe("live");
    await settleTests(rt, START + HOUR);
    expect(opened).toEqual([]);
    expect((await call(`/${id}`, "GET")).json.report.unwatched).toBe("/pricing-b");
  });

  it("starts when a firewall turns OpenRev away: someone has looked at it", async () => {
    await draft();
    website = { "/pricing": 403, "/pricing-b": 403 };
    expect((await call(`/${id}/start`)).json.test.status).toBe("live");
    // The owner is told that nobody watches the page, as long as that's so.
    const unwatched = async () => (await call(`/${id}`, "GET")).json.report.unwatched;
    expect(await unwatched()).toBe("/pricing-b");
    website["/pricing-b"] = 200;
    await settleTests(rt, START + HOUR);
    expect(await unwatched()).toBeUndefined();
    website["/pricing-b"] = 429;
    await settleTests(rt, START + 2 * HOUR);
    expect(await unwatched()).toBe("/pricing-b");
    expect((await test()).status).toBe("live");
  });

  it("only opens the website's own pages, and never what looks like it does something", async () => {
    website["/logout"] = 200;
    expect(await lookAtPage(rt, await site(), "/logout")).toBe("unsure");
    website["/pricing-b"] = "http://127.0.0.1/pricing-b";
    expect(await lookAtPage(rt, await site(), "/pricing-b")).toEqual({ gone: expect.stringContaining("leads to"), alone: true });
    expect(opened).toEqual(["https://one.com/pricing-b"]);
  });

  it("stops when three visitors get an error there, and it's gone twice", async () => {
    await begin();
    website["/pricing-b"] = 404;
    await visit("a", 404, START + HOUR);
    await visit("a", 404, START + HOUR + 1000);
    await visit("b", 404, START + HOUR + 2000);
    expect(opened).toEqual([]);
    await visit("c", 404, START + HOUR + 3000);
    // The first page is asked too.
    expect(opened).toEqual(["https://one.com/pricing-b", "https://one.com/pricing"]);
    await visit("d", 404, START + HOUR + 4 * MIN);
    expect((await test()).status).toBe("live");
    expect(sent).toEqual([]);
    const at = START + HOUR + 6 * MIN;
    await visit("e", 404, at);
    const stopped = await test(at);
    expect(stopped).toMatchObject({ status: "ended", end_reason: "page_gone", ended_at: at });
    expect((await site()).settings.tests).toBeUndefined();
    expect(sent.map((m) => [m.to, m.subject])).toEqual([[["ann@example.com"], expect.stringContaining("The second page is gone")]]);
    expect(sent[0].html).toContain("404");
    const report = await testReport(db, await site(), stopped, true, START + DAY);
    expect(report).toMatchObject({ state: "gone", verdict: null, answer: "Stopped: the second page is gone", decides_at: null });
    expect(report.advice).toContain("it doesn't exist (404)");
    expect(report).not.toHaveProperty("difference");
    await expect(keepTest(db, "one", id, START + 40 * DAY)).rejects.toThrow("make a new test");
  });

  it("isn't stopped by a deploy, whatever it answers meanwhile", async () => {
    await begin();
    for (const [i, status] of [502, 404, 502].entries()) {
      const at = START + (i + 1) * HOUR + 30 * MIN;
      website["/pricing-b"] = status;
      for (const who of ["a", "b", "c"]) await visit(`${who}${i}`, status, at + who.charCodeAt(0));
      // Over by the next look. The one failure before doesn't count for the next deploy.
      website["/pricing-b"] = 200;
      await visit(`later${i}`, 200, at + 6 * MIN);
      await settleTests(rt, at + 70 * MIN);
      expect((await test(at)).status).toBe("live");
    }
    expect(sent).toEqual([]);
  });

  it("forgets one failure when OpenRev can't tell any more", async () => {
    await begin();
    website["/pricing-b"] = 404;
    await settleTests(rt, START + HOUR);
    website["/pricing-b"] = 429;
    await settleTests(rt, START + 2 * HOUR);
    website["/pricing-b"] = 404;
    await settleTests(rt, START + 3 * HOUR);
    expect((await test()).status).toBe("live");
    await settleTests(rt, START + 4 * HOUR);
    expect((await test()).status).toBe("ended");
  });

  it("blames the second page only when the first one says enough", async () => {
    // OpenRev never opens /subscribe, so it can't know whether the website is down.
    await draft({ pages: ["/subscribe"] });
    await startTest(db, "one", id, { revenue: true, lookAt: async () => ({}) }, START);
    website = { "/pricing-b": 503 };
    for (let i = 1; i < 5; i++) await settleTests(rt, START + i * HOUR);
    expect((await test()).status).toBe("live");
    expect((await call(`/${id}`, "GET")).json.report.unwatched).toBe("/pricing-b");
    // A page that doesn't exist says enough by itself.
    website = { "/pricing-b": 404 };
    for (let i = 5; i < 7; i++) await settleTests(rt, START + i * HOUR);
    expect((await test()).status).toBe("ended");
  });

  it("isn't stopped by pageviews that only say so", async () => {
    await begin();
    for (const who of ["a", "b", "c", "d"]) await visit(who, 404, START + HOUR + who.charCodeAt(0));
    expect((await test()).status).toBe("live");
    // Looked once, and not again for each of them.
    expect(opened).toEqual(["https://one.com/pricing-b"]);
  });

  it("only tells the owners where OpenRev can't see for itself, however many say so", async () => {
    await begin();
    website = { "/pricing": 403, "/pricing-b": 403 };
    const T = START + 2 * HOUR;
    for (const [i, who] of ["a", "b", "c"].entries()) await visit(who, 403, T - 20 * MIN + i);
    // No other page works, so it may be the whole website.
    expect(sent).toEqual([]);
    await visit("z", 200, T - MIN, "/other");
    for (const [i, who] of ["a", "b", "c", "d"].entries()) await visit(who, 500, T + i);
    // With a space nobody sees, so that it's no link (lib/plain.ts).
    expect(sent.map((m) => m.subject.replaceAll("\u200b", ""))).toEqual([expect.stringContaining("Please look at /pricing-b")]);
    expect(sent[0].html).toContain("the test goes on");
    // A stranger can go on like this for days: one email a day, and the test runs.
    for (let at = T + 7 * MIN; at < T + 23 * HOUR; at += at < T + 2 * HOUR ? 7 * MIN : HOUR) {
      for (const who of ["e", "f", "g"]) await visit(`${who}${at}`, 500, at);
      await visit("z", 200, at + 1, "/other");
      await visit(`h${at}`, 500, at + 2);
    }
    expect([(await test(T + 23 * HOUR)).status, sent.length]).toEqual(["live", 1]);
    // It gets an answer in between, and then none again. That doesn't bring another email.
    website = { "/pricing": 200, "/pricing-b": 200 };
    await settleTests(rt, T + 23 * HOUR);
    website = { "/pricing": 403, "/pricing-b": 403 };
    const again = async (at: number) => {
      for (const [i, who] of ["i", "j", "k"].entries()) {
        await visit(who, 500, at + 2 * i);
        await visit("z", 200, at + 2 * i + 1, "/other");
      }
    };
    await again(T + 23 * HOUR + 10 * MIN);
    expect([(await test(T + 23 * HOUR)).status, sent.length]).toEqual(["live", 1]);
    await again(T + 25 * HOUR);
    expect([(await test(T + 25 * HOUR)).status, sent.length]).toEqual(["live", 2]);
    // When it can open the page again, what it sees counts.
    website = { "/pricing": 200, "/pricing-b": 404 };
    for (const at of [27, 28]) await settleTests(rt, T + at * HOUR);
    expect((await test(T + 28 * HOUR)).end_reason).toBe("page_gone");
  }, 60_000);

  it("isn't asked about when it works for someone in between", async () => {
    await begin();
    website = { "/pricing": 403, "/pricing-b": 403 };
    const T = START + 2 * HOUR;
    await visit("z", 200, T, "/other");
    for (const [i, who] of ["a", "b"].entries()) await visit(who, 500, T + i);
    await visit("fine", 200, T + 10);
    for (const [i, who] of ["c", "d"].entries()) await visit(who, 500, T + 20 + i);
    expect(sent).toEqual([]);
  });

  it("is looked for where visitors saw the first page, if that host is the website's", async () => {
    for (const [i, who] of ["a", "b", "c"].entries()) await visit(who, 200, START - DAY + i, "/pricing");
    // Most came to the shop, and the last one says it's elsewhere.
    await db.run("UPDATE events SET hostname = 'shop.one.com' WHERE visitor_id <> 'visitor-c'");
    await db.run("UPDATE events SET hostname = 'elsewhere.test' WHERE visitor_id = 'visitor-c'");
    vi.setSystemTime(START);
    const hosts: Record<string, Record<string, number>> = { "shop.one.com": { "/pricing": 200, "/pricing-b": 200 } };
    rt.openPage = async (url) => (opened.push(url.href), { status: hosts[url.hostname]?.[url.pathname] ?? 404, headers: {}, body: "<p>Hello</p>", truncated: false, certificateEnds: null });
    await draft();
    expect((await call(`/${id}/start`)).json.test.status).toBe("live");
    expect(opened).toEqual(["https://shop.one.com/pricing-b"]);
    // It leads to the same address with www., and that's opened too.
    const plain = rt.openPage;
    rt.openPage = async (url, ...rest) => (url.hostname === "shop.one.com" ? (opened.push(url.href), { status: 301, headers: { location: url.href.replace("shop.", "www.shop.") }, body: "", truncated: false, certificateEnds: null }) : plain!(url, ...rest));
    hosts["www.shop.one.com"] = hosts["shop.one.com"];
    opened = [];
    await settleTests(rt, START + HOUR);
    expect(opened).toEqual(["https://shop.one.com/pricing-b", "https://www.shop.one.com/pricing-b"]);
    expect((await call(`/${id}`, "GET")).json.report.unwatched).toBeUndefined();
    rt.openPage = plain;
    opened = ["https://shop.one.com/pricing-b"];
    // It stays there, whatever pageviews say later, and when the website's data is reset.
    await db.batch(deleteSiteStatements("one", false));
    invalidateSite("one");
    for (const who of ["x", "y", "z", "w"]) await visit(who, 200, START + 1000, "/pricing");
    await settleTests(rt, START + 2 * HOUR);
    expect(opened).toEqual(["https://shop.one.com/pricing-b", "https://shop.one.com/pricing-b"]);
    // Pageviews can't make it open another website.
    await db.run("UPDATE events SET hostname = 'elsewhere.test'");
    opened = [];
    await draft({ name: "Next", pages: ["/next"], changes: { page: "/next-b" } });
    hosts["one.com"] = { "/next": 200, "/next-b": 200 };
    expect((await call(`/${id}/start`)).json.test.status).toBe("live");
    expect(opened).toEqual(["https://one.com/next-b"]);
  });

  it("isn't led to another host by made-up visits", async () => {
    for (const who of ["a", "b"]) await visit(who, 200, START - DAY, "/pricing");
    // Anyone can send these: a subdomain counts for the website.
    for (const who of ["c", "d", "e"]) await visit(who, 200, START - HOUR, "/pricing", "old.one.com");
    vi.setSystemTime(START);
    const old: Record<string, number> = {};
    rt.openPage = async (url) => (opened.push(url.href), { status: url.hostname === "one.com" ? 200 : (old[url.pathname] ?? 404), headers: {}, body: "<p>Hello</p>", truncated: false, certificateEnds: null });
    await draft();
    // With the first page there, it's taken for a host of the website. The message names it, and the owner can exclude it.
    old["/pricing"] = 200;
    expect((await call(`/${id}/start`)).json.error).toContain("old.one.com/pricing-b, but it doesn't exist (404)");
    const was = (await site()).settings;
    await db.run("UPDATE sites SET settings = ? WHERE id = 'one'", [JSON.stringify({ ...was, excludedHostnames: ["old.one.com"] })]);
    opened = [];
    expect((await lookBefore(rt, await site(), await test())).first).toEqual({ path: "/pricing" });
    expect(opened).toEqual(["https://one.com/pricing-b"]);
    // Without it, the website's own domain is watched.
    await db.run("UPDATE sites SET settings = ? WHERE id = 'one'", [JSON.stringify(was)]);
    delete old["/pricing"];
    const { json } = await call(`/${id}/start`);
    expect([json.test.status, json.test.config.first]).toEqual(["live", { path: "/pricing" }]);
    opened = [];
    await settleTests(rt, START + HOUR);
    expect(opened).toEqual(["https://one.com/pricing-b"]);
  });

  it("stays at the host where visitors are when OpenRev is turned away there", async () => {
    for (const who of ["a", "b", "c"]) await visit(who, 200, START - DAY, "/pricing", "shop.one.com");
    vi.setSystemTime(START);
    // The website's own domain answers for any address, so it says nothing about the shop.
    let shop = { status: 403, headers: {} as Record<string, string> };
    rt.openPage = async (url) => (opened.push(url.href), { status: 200, headers: {}, ...(url.hostname === "one.com" ? {} : shop), body: "<p>Hello</p>", truncated: false, certificateEnds: null });
    await draft();
    for (const answer of [shop, { status: 429, headers: {} }, { status: 503, headers: {} }, { status: 403, headers: { "cf-mitigated": "challenge" } }]) {
      shop = answer;
      expect(await lookBefore(rt, await site(), await test())).toMatchObject({ problem: undefined, state: { page_unseen: true }, first: { path: "/pricing", host: "shop.one.com" } });
    }
    for (const status of [404, 410]) {
      shop = { status, headers: {} };
      expect(await lookBefore(rt, await site(), await test())).toMatchObject({ state: { page_unseen: false }, first: { path: "/pricing" } });
    }
    shop = { status: 403, headers: {} };
    const { json } = await call(`/${id}/start`);
    expect([json.test.status, json.test.config.first]).toEqual(["live", { path: "/pricing", host: "shop.one.com" }]);
    opened = [];
    await settleTests(rt, START + HOUR);
    expect(opened.every((url) => url.startsWith("https://shop.one.com/"))).toBe(true);
    expect((await call(`/${id}`, "GET")).json.report.unwatched).toBe("/pricing-b");
  });

  it("only listens to visitors at the host where they're sent", async () => {
    await begin();
    // OpenRev can't open it, so visitors tell. Another host of the website has a page with the same path, and it's broken.
    website = { "/pricing": 403, "/pricing-b": 403 };
    await db.run("UPDATE sites SET settings = REPLACE(settings, '\"tests\":', '\"allowedHostnames\":[\"other.com\"],\"tests\":') WHERE id = 'one'");
    const round = async (host: string, status: number, at: number) => {
      for (const who of ["a", "b", "c"]) await visit(`${host.replace(".", "-")}-${who}-${at}`, status, at + who.charCodeAt(0), "/pricing-b", host);
    };
    const errors = async () => JSON.parse((await db.first<{ result: string | null }>("SELECT result FROM tests WHERE id = ?", [id]))!.result ?? "{}").page_errors;
    await visit("fine", 200, START + HOUR, "/");
    await round("other.com", 404, START + HOUR + 1000);
    await visit("fine", 200, START + HOUR + 2000, "/");
    await visit("last", 404, START + HOUR + 3000, "/pricing-b", "other.com");
    // Not even a look.
    expect([opened, await errors(), sent]).toEqual([[], undefined, []]);
    // Here it is broken, and that it works over there changes nothing.
    await round("one.com", 404, START + 2 * HOUR);
    await round("other.com", 200, START + 2 * HOUR + 1000);
    await visit("fine", 200, START + 2 * HOUR + 2000, "/");
    await visit("last", 404, START + 2 * HOUR + 6 * MIN, "/pricing-b");
    expect(await errors()).toBeTypeOf("number");
    expect(sent).toHaveLength(1);
  });

  it("starts without being watched when the first page can't be opened either", async () => {
    website = {};
    await draft();
    expect((await call(`/${id}/start`)).json.test.status).toBe("live");
    expect((await call(`/${id}`, "GET")).json.report.unwatched).toBe("/pricing-b");
  });

  it("goes on when the whole website is down, or another page has errors", async () => {
    await begin();
    website = { "/pricing": 503, "/pricing-b": 503 };
    for (const who of ["a", "b", "c"]) await visit(who, 503, START + HOUR + who.charCodeAt(0));
    for (const who of ["d", "e", "f"]) await visit(who, 404, START + 2 * HOUR + who.charCodeAt(0), "/other");
    await settleTests(rt, START + 5 * HOUR);
    await settleTests(rt, START + 7 * HOUR);
    expect((await test()).status).toBe("live");
    expect(sent).toEqual([]);
  });

  it("is looked at every hour, and has to be gone twice", async () => {
    await begin();
    await settleTests(rt, START + HOUR / 2);
    expect(opened).toEqual([]);
    await settleTests(rt, START + HOUR);
    expect(opened).toEqual(["https://one.com/pricing-b"]);
    // Back to the first page: visitors don't get an error, so nobody would say so.
    website["/pricing-b"] = "/pricing";
    await settleTests(rt, START + 2 * HOUR);
    website["/pricing-b"] = 200;
    await settleTests(rt, START + 3 * HOUR);
    website["/pricing-b"] = "/pricing";
    await settleTests(rt, START + 4 * HOUR);
    expect((await test()).status).toBe("live");
    await settleTests(rt, START + 5 * HOUR);
    expect(await test()).toMatchObject({ status: "ended", end_reason: "page_gone" });
    expect(sent[0].html).toContain("leads to");
  });

  it("isn't shown to everyone when it's gone, and no longer once it goes", async () => {
    await begin();
    vi.setSystemTime(START + 16 * DAY);
    await settleTests(rt, START + 16 * DAY);
    website["/pricing-b"] = 404;
    expect((await call(`/${id}/keep`)).json.error).toMatch(/doesn't exist/);
    website["/pricing-b"] = 200;
    expect((await call(`/${id}/keep`)).json.test.status).toBe("kept");
    website["/pricing-b"] = 404;
    for (const who of ["a", "b", "c"]) await visit(who, 404, START + 17 * DAY + who.charCodeAt(0));
    expect((await test(START + 17 * DAY)).status).toBe("kept");
    await visit("d", 404, START + 17 * DAY + 6 * MIN);
    expect(await test(START + 17 * DAY)).toMatchObject({ status: "ended", end_reason: "time" });
    expect((await site()).settings.tests).toBeUndefined();
    expect(sent.at(-1)!.html).toContain("sending everyone there");
  });

  it("is watched as long as everyone is sent there, also long after the test", async () => {
    await begin();
    vi.setSystemTime(START + 60 * DAY);
    for (let i = 0; i < 6; i++) await settleTests(rt, START + 60 * DAY);
    expect((await test()).result).toContain('"cleared":true');
    expect((await keepTest(db, "one", id, START + 60 * DAY, { lookAt: async (t) => lookBefore(rt, await site(), t) }))!.status).toBe("kept");
    opened = [];
    await settleTests(rt, START + 61 * DAY);
    expect(opened).toEqual(["https://one.com/pricing-b"]);
    await stopTest(db, "one", id, START + 61 * DAY);
    await settleTests(rt, START + 62 * DAY);
    expect(opened).toHaveLength(1);
  });

  it("is looked at before a large test is tidied up", async () => {
    await begin();
    const old = await createTest(db, "one", { name: "Old", pages: ["/old"] }, { revenue: true }, START - 60 * DAY);
    await startTest(db, "one", old.id, { revenue: true }, START - 60 * DAY);
    await db.run("UPDATE tests SET status = 'ended', end_reason = 'time', ended_at = ends_at, result = '{\"final\":{}}', updated_at = 1 WHERE id = ?", [old.id]);
    // The tidying fails or takes several rounds: the page is looked at all the same.
    const run = db.run.bind(db);
    db.run = async (sql, params) => {
      if (sql.startsWith("DELETE FROM test_visitors")) throw new Error("busy");
      return run(sql, params);
    };
    await expect(settleTests(rt, START + HOUR)).rejects.toThrow("busy");
    db.run = run;
    expect(opened).toEqual(["https://one.com/pricing-b"]);
  });

  it("keeps new tests off both pages while everyone is still sent on, and a change on the page itself doesn't", async () => {
    const access = { revenue: true };
    const [LATER, look] = [START + 16 * DAY, { lookAt: async () => ({}) }];
    const over = async (input: Record<string, unknown>) => {
      await draft(input);
      await startTest(db, "one", id, { ...access, ...look }, START);
      return id;
    };
    const next = async (page: string, input: Record<string, unknown> = {}) => {
      const made = await createTest(db, "one", { name: `On ${page} ${Math.random()}`, pages: [page], ...input }, access, LATER);
      return () => startTest(db, "one", made.id, { ...access, ...look }, LATER);
    };
    const parts = { parts: [{ is: "text", at: ["#h"], was: "Old", to: "New" }] };
    const moved = await over({});
    const changed = await over({ name: "Headline", pages: ["/start"], changes: parts });
    await keepTest(db, "one", changed, LATER);
    expect((await (await next("/start"))())!.status).toBe("live");

    // Kept while another test runs on its page.
    const running = (await (await next("/pricing"))())!;
    await expect(keepTest(db, "one", moved, LATER, look)).rejects.toThrow("would send everyone to /pricing-b. Wait for it to end");
    await stopTest(db, "one", running.id, LATER);
    await keepTest(db, "one", moved, LATER, look);
    for (const page of ["/pricing", "/pricing-b", "/pri*"]) await expect((await next(page))(), page).rejects.toThrow('"Pricing" still sends everyone from /pricing to /pricing-b. Build the new page in, then stop it');
    expect((await (await next("/other"))())!.status).toBe("live");
    await stopTest(db, "one", moved, LATER);
    expect((await (await next("/pricing"))())!.status).toBe("live");
  });

  it("keeps other tests off its second page, in both directions", async () => {
    await begin();
    const access = { revenue: true };
    const other = await createTest(db, "one", { name: "Other", pages: ["/pricing-b"] }, access, START);
    await expect(startTest(db, "one", other.id, access, START)).rejects.toThrow("already runs on /pricing-b");
    const back = await createTest(db, "one", { name: "Back", pages: ["/x"], changes: { page: "/pricing" } }, access, START);
    await markChecked(db, "one", back.id, back.config.changes, START);
    await expect(startTest(db, "one", back.id, { ...access, lookAt: async () => ({}) }, START)).rejects.toThrow("already runs on /pricing");
  });
});
