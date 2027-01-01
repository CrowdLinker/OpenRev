import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Declared from "../src/helpers/openrev-tests.mjs";
import * as helper from "../src/helpers/openrev-tests";
import type { LiveTest, LiveTests } from "../src/shared/tests";

// The types people get next to the file are written by hand.
const declared: typeof Declared = helper;
const { openrevTests } = declared;

const HEADLINE: LiveTest = { key: "pricing-headline", kind: "test", otherwise: "original", versions: [["original", 5000], ["new", 5000]], pages: ["/pricing", "/plans/*"], not: ["/plans/old"], until: Date.UTC(2027, 0, 1) };
const CHECKOUT: LiveTest = { key: "new-checkout", kind: "flag", otherwise: "off", versions: [["on", 5000], ["off", 5000]] };
/** From tests-shared.test.ts: they're at 823 and 7,204 in the test, the first at 4,886 in the flag. */
const OLD = "3f0c6a52-8d1e-4b7a-9c55-0e2f7a1b4d90";
const NEW = "a1b2c3d4-0000-4000-8000-000000000004";
const START = Date.UTC(2026, 9, 26, 12);
const SECRET = "s".repeat(24);

let list: LiveTests;
let asked: string[];
let answer: () => Response | Promise<Response>;
beforeEach(() => {
  vi.useFakeTimers({ now: START });
  list = { v: 1, domain: "www.example.com", visits: false, tests: [HEADLINE, CHECKOUT] };
  asked = [];
  answer = () => Response.json(list);
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return url.includes("?preview=") ? Response.json({ ...list, tests: [...list.tests, { ...HEADLINE, key: "a-draft", until: undefined }] }) : answer();
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const make = (more: Partial<helper.Options> = {}) => openrevTests({ url: "https://openrev.example.net/", website: "shop", ...more });
const from = (cookie: string | null, url = "https://example.com/pricing", headers: Record<string, string> = {}) => new Request(url, { headers: { ...(cookie ? { "x-cookie": cookie } : {}), host: new URL(url).host, ...headers } });
/** `Request` leaves cookies out in a browser and in some versions of Node.js, so the tests use plain headers for them. */
const by = (id: string | null, path = "/pricing", more: Record<string, string> = {}) => ({ url: `https://example.com${path}`, headers: { ...(id ? { cookie: `a=b; openrev_visitor_id=${id}; c=d` } : {}), host: "example.com", ...more } });

describe("a flag for certain people", () => {
  let people: () => Response;
  let sent: [string, string | null][];
  beforeEach(() => {
    sent = [];
    people = () => Response.json({ status: "success", data: { "new-checkout": ["usr_1", "42"] } });
    list.tests = [HEADLINE, { ...CHECKOUT, versions: [["on", 0], ["off", 10000]] }];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push([url, new Headers(init.headers).get("authorization")]);
      return url.includes("/people") ? people() : Response.json(list);
    });
  });
  const on = async (tests: ReturnType<typeof make>, user?: string | number | null, path?: string) => (await tests.forRequest(by(OLD, path), { user })).on("new-checkout");

  it("is on for them, and nobody else", async () => {
    const tests = make({ serverKey: "or_key" });
    expect([await on(tests, "usr_1"), await on(tests, 42), await on(tests, "USR_1"), await on(tests, "constructor")]).toEqual([true, true, false, false]);
    expect([await on(tests), await on(tests, null), await on(tests, "")]).toEqual([false, false, false]);
    // Both lists are asked for once, and only one gets the key.
    expect(sent).toEqual([["https://openrev.example.net/api/tests/shop", null], ["https://openrev.example.net/api/v1/flags/people?websiteId=shop", "Bearer or_key"]]);
  });

  it("doesn't need a visitor's id, and counts nobody", async () => {
    list.visits = true;
    const v = await make({ serverKey: "or_key" }).forRequest(by(null), { user: "usr_1" });
    expect([v.on("new-checkout"), v.mark("new-checkout"), v.on("pricing-headline")]).toEqual([true, "", false]);
  });

  it("goes off for them too when it's turned off, and a link to look at it wins", async () => {
    const tests = make({ serverKey: "or_key" });
    expect(await on(tests, "usr_1", "/?openrev_test=new-checkout:off")).toBe(false);
    list.tests = [HEADLINE];
    vi.advanceTimersByTime(31_000);
    expect(await on(tests, "usr_1")).toBe(false);
  });

  it("leaves everyone else's versions alone when the key doesn't work, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    people = () => Response.json({ status: "error" }, { status: 401 });
    const v = await make({ serverKey: "or_old" }).forRequest(by(NEW), { user: "usr_1" });
    expect([v.on("new-checkout"), v.on("pricing-headline")]).toEqual([false, true]);
    expect(warn.mock.calls.join()).toMatch(/401.*serverKey/);
    expect(warn.mock.calls.join()).not.toContain("or_old");
    warn.mockRestore();
    // Without a key it isn't asked for.
    sent = [];
    expect(await on(make(), "usr_1")).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

describe("the key for the lists", () => {
  it("is refused in a browser, before anything is asked", async () => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    await expect(make({ serverKey: "or_key" }).forPage()).rejects.toThrow(/for your server only/);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("versions on a server", () => {
  it("are the ones that count, with a mark for the page", async () => {
    const tests = make();
    const [old, now] = [await tests.forRequest(by(OLD)), await tests.forRequest(by(NEW))];
    expect([old.on("pricing-headline"), old.mark("pricing-headline"), old.cookie]).toEqual([false, "pricing-headline:original", null]);
    expect([now.on("pricing-headline"), now.mark("pricing-headline")]).toEqual([true, "pricing-headline:new"]);
    // A flag has no result, so nobody is counted.
    expect([old.on("new-checkout"), old.mark("new-checkout")]).toEqual([true, ""]);
    expect([old.on("no-such-test"), old.mark("no-such-test")]).toEqual([false, ""]);
    expect(asked).toEqual(["https://openrev.example.net/api/tests/shop"]);
  });

  it("take the headers of any framework", async () => {
    const tests = make();
    const cookie = `openrev_visitor_id=${NEW}`;
    for (const request of [
      { url: "/pricing?a=1", headers: { cookie, host: "example.com" } },
      { url: "/_internal", path: "/pricing/", headers: new Headers({ "x-a": "1" }) },
      { path: "/pricing", headers: { cookie: ["a=b", cookie] } },
      // Express, in a router that's mounted at /plans.
      { originalUrl: "/plans/a?b=1", url: "/a?b=1", path: "/a", query: { b: "1" }, headers: { cookie } },
      { path: "/pricing", headers: { cookie: `datafast_visitor_id=${NEW}` } },
    ]) {
      if (request.headers instanceof Headers) Object.assign(request, { headers: { get: (name: string) => (name === "cookie" ? cookie : null) } });
      expect((await tests.forRequest(request as helper.RequestLike)).on("pricing-headline"), JSON.stringify(request)).toBe(true);
    }
    await expect(tests.forRequest({ headers: {} })).rejects.toThrow("say which page");
  });

  it("are only on the test's pages", async () => {
    const tests = make();
    for (const [path, on] of [["/pricing", true], ["/pricing/", true], ["/plans/a", true], ["/plans/old", false], ["/Plans/Old/", false], ["/", false]] as const) {
      const v = await tests.forRequest(by(NEW, path));
      expect([v.on("pricing-headline"), v.mark("pricing-headline") !== ""], path).toEqual([on, on]);
    }
  });

  it("are the original for whoever can't be told apart", async () => {
    const tests = make();
    for (const id of [null, "short", "not an id!"]) {
      const v = await tests.forRequest(by(id));
      expect([v.on("pricing-headline"), v.mark("pricing-headline"), v.on("new-checkout"), v.cookie], String(id)).toEqual([false, "", false, null]);
    }
    // Without cookies, only the browser knows the visit.
    list.visits = true;
    const v = await make({ setCookie: true }).forRequest(by(NEW));
    expect([v.on("pricing-headline"), v.mark("pricing-headline"), v.cookie]).toEqual([false, "", null]);
  });

  it("start with a first visit when the server may set the cookie", async () => {
    const tests = make({ setCookie: true });
    const first = await tests.forRequest(by(null));
    const id = /^openrev_visitor_id=([0-9a-f-]{36}); Max-Age=31536000; Path=\/; SameSite=Lax; Secure; Domain=example\.com$/.exec(first.cookie!)![1];
    expect(first.mark("pricing-headline")).not.toBe("");
    // The next page shows the same.
    const next = await tests.forRequest(by(id));
    expect([next.mark("pricing-headline"), next.cookie]).toEqual([first.mark("pricing-headline"), null]);

    // The tracker's rules for where a cookie goes.
    const cookie = async (url: string, headers: Record<string, string> = {}) => (await tests.forRequest(from(null, url, headers))).cookie!.replace(/=[^;]*;/, "=;");
    expect(await cookie("https://shop.example.com/")).toMatch(/Domain=example\.com$/);
    expect(await cookie("https://notexample.com/")).toMatch(/Secure$/);
    expect(await cookie("http://localhost:3000/")).toMatch(/SameSite=Lax$/);
    expect(await cookie("http://10.0.0.1/", { "x-forwarded-proto": "https" })).toMatch(/Secure$/);

    // From another website of the owner, they bring their id. A crafted link can't change a known one.
    expect((await tests.forRequest(by(null, `/pricing?_or_vid=${NEW}`))).cookie).toContain(NEW);
    expect(await tests.forRequest(by(OLD, `/pricing?_or_vid=${NEW}`))).toMatchObject({ cookie: null });
    // Without a test there's no reason for one.
    list.tests = [];
    expect((await make({ setCookie: true }).forRequest(by(null))).cookie).toBeNull();
  });

  it("can be looked at with a link, without counting", async () => {
    const tests = make({ setCookie: true });
    const live = await tests.forRequest(by(null, "/pricing?openrev_test=pricing-headline:new"));
    expect([live.on("pricing-headline"), live.mark("pricing-headline"), live.cookie]).toEqual([true, "", null]);
    expect(asked).toHaveLength(1);
    const draft = await tests.forRequest(by(OLD, `/pricing?openrev_test=a-draft:new:${SECRET}`));
    expect([draft.on("a-draft"), draft.mark("a-draft")]).toEqual([true, ""]);
    expect(asked.slice(1)).toEqual([`https://openrev.example.net/api/tests/shop?preview=${SECRET}`]);
    // Next.js has the page and its query apart.
    const apart = await tests.forRequest({ ...by(OLD), path: "/pricing", query: { openrev_test: "pricing-headline:new", many: ["a", "b"] } });
    expect([apart.on("pricing-headline"), apart.mark("pricing-headline")]).toEqual([true, ""]);
    // Nobody else gets the draft.
    expect((await tests.forRequest(by(NEW))).on("a-draft")).toBe(false);
  });

  it("asks no more than a few times a second for links that someone made up", async () => {
    const plain = vi.fn(async (url: string) => {
      asked.push(url);
      return Response.json(url.endsWith(SECRET) ? { ...list, tests: [...list.tests, { ...HEADLINE, key: "a-draft", until: undefined }] } : list);
    });
    vi.stubGlobal("fetch", plain);
    const tests = make();
    const open = (key: string, secret: string) => tests.forRequest(by(OLD, `/pricing?openrev_test=${key}:new:${secret}`));
    expect((await open("a-draft", SECRET)).on("a-draft")).toBe(true);
    vi.advanceTimersByTime(1000);
    asked = [];
    const made = await Promise.all(Array.from({ length: 100 }, (_, i) => open("nope", `made-up-${"x".repeat(12)}-${i}`)));
    expect(asked).toHaveLength(5);
    expect(made.every((v) => !v.on("nope") && v.mark("pricing-headline") === "pricing-headline:original")).toBe(true);
    // A link that showed a draft before still does.
    expect((await open("a-draft", SECRET)).on("a-draft")).toBe(true);
    // A test that's on the list needs no question, whatever secret comes with it.
    asked = [];
    vi.advanceTimersByTime(1000);
    expect((await open("pricing-headline", "y".repeat(24))).on("pricing-headline")).toBe(true);
    expect(asked).toEqual([]);
    await open("nope", "z".repeat(24));
    expect(asked).toHaveLength(1);
  });

  it("waits once for a draft, also when OpenRev doesn't answer", async () => {
    vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => new Promise((_, fail) => signal!.addEventListener("abort", () => fail(signal!.reason))));
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const control = new AbortController();
      setTimeout(() => control.abort(), ms);
      return control.signal;
    });
    let done = false;
    const v = make().forRequest(by(OLD, `/pricing?openrev_test=a-draft:new:${SECRET}`)).then((answer) => ((done = true), answer));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
    expect((await v).on("a-draft")).toBe(false);
    vi.restoreAllMocks();
  });

  it("say the same for the mark and for what's shown when the test ends in between", async () => {
    vi.setSystemTime(HEADLINE.until! - 1);
    const v = await make().forRequest(by(NEW));
    expect(v.mark("pricing-headline")).toBe("pricing-headline:new");
    vi.setSystemTime(HEADLINE.until!);
    expect(v.on("pricing-headline")).toBe(true);
    expect((await make().forRequest(by(NEW))).on("pricing-headline")).toBe(false);
  });

  it("take the first of two visitor cookies, as the guide's proxy puts its own first", async () => {
    const v = await make().forRequest({ path: "/pricing", headers: { cookie: `openrev_visitor_id=${NEW}; openrev_visitor_id=short` } });
    expect(v.on("pricing-headline")).toBe(true);
  });

  it("are asked for every 30 seconds, and stop at their end by themselves", async () => {
    const tests = make();
    const on = async () => (await tests.forRequest(by(NEW))).on("pricing-headline");
    expect([await on(), await on(), asked.length]).toEqual([true, true, 1]);
    list.tests = [];
    vi.setSystemTime(START + 29_000);
    expect(await on()).toBe(true);
    vi.setSystemTime(START + 31_000);
    expect([await on(), asked.length]).toEqual([false, 2]);

    list.tests = [HEADLINE];
    const other = make();
    const still = async () => (await other.forRequest(by(NEW))).on("pricing-headline");
    expect(await still()).toBe(true);
    answer = () => new Response("", { status: 503 });
    // OpenRev is down: the last answer goes on, but not beyond the test's end.
    vi.setSystemTime(START + 3_600_000);
    expect(await still()).toBe(true);
    vi.setSystemTime(HEADLINE.until!);
    expect(await still()).toBe(false);
  });

  it("never break a page or hold it up", async () => {
    for (const bad of [() => new Response("", { status: 500 }), () => new Response("<html>"), () => Response.json({}), () => Promise.reject(new Error("offline"))]) {
      asked = [];
      answer = bad;
      const tests = make({ setCookie: true });
      const v = await tests.forRequest(by(NEW));
      expect([v.on("pricing-headline"), v.mark("pricing-headline"), v.cookie]).toEqual([false, "", null]);
      // Not every request asks a server that's down.
      await tests.forRequest(by(NEW));
      expect(asked).toHaveLength(1);
      answer = () => Response.json(list);
      vi.setSystemTime(Date.now() + 11_000);
      expect((await tests.forRequest(by(NEW))).on("pricing-headline")).toBe(true);
    }
    vi.useRealTimers();
    vi.stubGlobal("fetch", (_: string, { signal }: RequestInit) => new Promise((_go, no) => signal!.addEventListener("abort", () => no(signal!.reason))));
    const from = Date.now();
    expect((await make({ timeout: 50 }).forRequest(by(NEW))).on("pricing-headline")).toBe(false);
    expect(Date.now() - from).toBeLessThan(900);
  });

  it("don't know what a newer OpenRev asks for, so everyone gets the original", async () => {
    list.tests = [{ ...HEADLINE, needs: ["something-new"] }];
    const v = await make().forRequest(by(NEW));
    expect([v.on("pricing-headline"), v.mark("pricing-headline")]).toEqual([false, ""]);
  });
});

describe("versions in the browser", () => {
  const page = (address: string, { cookie = "", tracker = {} as object | null, stored = null as string | null } = {}) => {
    const { pathname, search, hash } = new URL(address, "https://example.com");
    vi.stubGlobal("location", { pathname, search, hash });
    vi.stubGlobal("document", { cookie });
    vi.stubGlobal("sessionStorage", { getItem: (key: string) => (key === "openrev_preview" ? stored : null) });
    vi.stubGlobal("window", { openrev: tracker });
  };
  const known = (id: string | null, visit = "visit-0000000001") => ({ getVisitorId: () => id, getSessionId: () => visit });
  const seen = async (tests = make()) => {
    const v = tests.forPage();
    await vi.advanceTimersByTimeAsync(1500);
    return v;
  };

  it("use the id that the tracker counts by", async () => {
    page("/pricing", { cookie: `openrev_visitor_id=${NEW}`, tracker: known(NEW) });
    expect((await seen()).mark("pricing-headline")).toBe("pricing-headline:new");
    // Without cookies: the visit's.
    list.visits = true;
    page("/pricing", { tracker: known(null, NEW) });
    expect((await seen()).mark("pricing-headline")).toBe("pricing-headline:new");
  });

  it("go by the visit where the website counts visits, also for a visitor the tracker knows", async () => {
    list.visits = true;
    page("/pricing", { cookie: `openrev_visitor_id=${OLD}`, tracker: known(OLD, NEW) });
    expect((await seen()).mark("pricing-headline")).toBe("pricing-headline:new");
  });

  it("wait for the tracker, but not forever", async () => {
    page("/pricing", { cookie: `openrev_visitor_id=${NEW}`, tracker: null });
    const v = make().forPage();
    await vi.advanceTimersByTimeAsync(200);
    (window as unknown as { openrev: object }).openrev = known(NEW);
    await vi.advanceTimersByTimeAsync(50);
    expect((await v).on("pricing-headline")).toBe(true);

    for (const [cookie, tracker] of [["", null], ["", known(NEW)]] as const) {
      // Blocked, or a browser that keeps no cookie: the next page would have another id.
      page("/pricing", { cookie, tracker });
      const none = await seen();
      expect([none.on("pricing-headline"), none.mark("pricing-headline")]).toEqual([false, ""]);
    }
  });

  it("follow the visitor to the next page of a single-page app", async () => {
    page("/", { cookie: `openrev_visitor_id=${NEW}`, tracker: known(NEW) });
    const v = await seen();
    expect(v.on("pricing-headline")).toBe(false);
    Object.assign(location, { pathname: "/pricing/" });
    expect(v.on("pricing-headline")).toBe(true);
  });

  it("can be looked at with a link", async () => {
    for (const [address, stored] of [["/pricing#openrev_test=pricing-headline:new", null], ["/pricing?openrev_test=pricing-headline:new", null], ["/pricing", "pricing-headline:new"]] as const) {
      page(address, { cookie: `openrev_visitor_id=${OLD}`, tracker: known(OLD), stored });
      const v = await seen();
      expect([v.on("pricing-headline"), v.mark("pricing-headline")], address).toEqual([true, ""]);
    }
  });
});
