// Errors on the website's pages: what's taken from a browser, what's stored of it, the limits, and that all of it goes
// when it has to.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { limitQueries, UNFINISHED } from "../src/server/db/query-budget";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { erasePerson } from "../src/server/services/erase";
import { ingestEvent, type IncomingEvent } from "../src/server/services/ingest";
import { optionalFiles } from "../src/server/services/optional-files";
import { deleteOldErrors, errorsTaken, MAX_DAILY, MAX_DIFFERENT, readError } from "../src/server/services/page-errors";
import { runScheduled } from "../src/server/services/scheduler";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { cleanFile, cleanMessage, isNoise } from "../src/shared/error-text";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const DAY = 86_400_000;

describe("the text of an error", () => {
  it.each([
    ["Uncaught TypeError: Cannot read properties of undefined (reading 'price')", "TypeError: Cannot read properties of undefined (reading 'price')"],
    ["Uncaught (in promise) Error: No cart", "Error: No cart"],
    ["undefined is not an object (evaluating 'cart?.items')", "undefined is not an object (evaluating 'cart?.items')"],
    ["Can't find variable: Stripe", "Can't find variable: Stripe"],
    ["No user ann.lee+shop@example.co.uk here", "No user [email] here"],
    ["No user jürgen@müller.de", "No user [email]"],
    ["GET https://shop.test/api/cart?email=ann%40example.com&t=1 failed", "GET https://shop.test/api/cart failed"],
    ["GET /reset#token=abcdef failed", "GET /reset failed"],
    ["Bad token=abcdef", "Bad token=[text]"],
    ["Order 1234567 not found", "Order [number] not found"],
    ["Call +1 (555) 123-4567 now", "Call [number] now"],
    ["No customer cus_Nabc123Xyz", "No customer [id]"],
    ["No cart 3f2b8c1e-aaaa-4bbb-8ccc-1234567890ab", "No cart [id]"],
    [`Unexpected token 'J', "John Smith" is not valid JSON`, "Unexpected token 'J', [text] is not valid JSON"],
    [`Unexpected token 'J', ..."name": John "... is not valid JSON`, "Unexpected token 'J', ...[text]... is not valid JSON"],
    [`JSON Parse error: Unexpected identifier "John"`, "JSON Parse error: Unexpected identifier [text]"],
    ["No address 'John Smith, 5 High Street'", "No address '[text]'"],
    ["two\n lines\u0000 here", "two lines here"],
    ["Loading chunk 12 failed", "Loading chunk 12 failed"],
  ])("%s", (text, clean) => {
    expect(cleanMessage(text)).toBe(clean);
    // The server cleans again what the browser cleaned.
    expect(cleanMessage(clean)).toBe(clean);
  });

  it("is short, and isn't cut in the middle of an email first", () => {
    const text = cleanMessage(`${"word ".repeat(198)}someone@example.com`);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(cleanMessage(`${" ".repeat(985)}ann.lee@example.com`)).toBe("");
    expect(cleanMessage("x@".repeat(100_000)).length).toBeLessThanOrEqual(200);
  });

  it("is read quickly, whatever is in it", () => {
    const start = performance.now();
    for (const text of ["@", "a@", "@.", "a@a.", "1 ", '"a', "a"].map((part) => part.repeat(990))) {
      for (let i = 0; i < 10; i++) cleanMessage(text), cleanFile(`https://shop.test/${text}`);
    }
    // It was over 5 seconds for the first one alone.
    expect(performance.now() - start).toBeLessThan(2000);
    expect(cleanMessage("From @ann@example.com and a@b@example.com")).toBe("From @[email] and [email]");
  });

  it("names its file without what comes after the path", () => {
    expect(cleanFile("https://shop.test/assets/index-DkS93kfa.js?user=ann@example.com#x")).toBe("https://shop.test/assets/index-DkS93kfa.js");
    expect(cleanFile("https://shop.test/u/ann@example.com/1234567/a.js")).toBe("https://shop.test/u/[email]/[number]/a.js");
    // Encoded, all of it or a part, and twice.
    for (const ann of ["ann%40example%2Ecom", "ann@example%2ecom", "%61nn%40example.com", "ann%2540example%252Ecom"]) {
      expect(cleanFile(`https://shop.test/u/${ann}/a.js`)).toBe("https://shop.test/u/[email]/a.js");
      expect(cleanMessage(`Failed to fetch https://shop.test/u/${ann}/a`)).toBe("Failed to fetch https://shop.test/u/[email]/a");
    }
    expect(cleanFile("https://shop.test/a%2Fb%3Fc%20d%C3%BC%25/a.js")).toBe("https://shop.test/a%2Fb%3Fc%20d%C3%BC%25/a.js");
    expect(cleanFile("https://cdn.test/npm/vue@3.2.1/vue.js")).toBe("https://cdn.test/npm/vue@3.2.1/vue.js");
  });

  it("is left alone when the website can't do anything about it", () => {
    for (const file of ["chrome-extension://abc/x.js", "moz-extension://abc/x.js", "safari-web-extension://abc/x.js", "webkit-masked-url://hidden/"]) expect(isNoise("TypeError: x", file)).toBe(true);
    expect([isNoise("Script error.", ""), isNoise("ResizeObserver loop completed with undelivered notifications.", "")]).toEqual([true, true]);
    expect([isNoise("Script error in cart", "https://shop.test/a.js"), isNoise("Script error in cart", ""), isNoise("TypeError: x", "")]).toEqual([false, false, false]);
    expect([isNoise("Script error", ""), isNoise("script error.", "")]).toEqual([true, true]);
  });
});

describe("an error from a browser", () => {
  const page = new URL("https://shop.test/checkout?step=2");
  const read = (e: object) => readError({ kind: "error", message: "TypeError: x", file: "https://shop.test/a.js", line: 3, ...e }, page);

  it("keeps its message, file and line", async () => {
    expect(await read({})).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), kind: "error", message: "TypeError: x", file: "/a.js", line: 3 });
    expect(await read({ file: "https://js.pay.test/v3/" })).toMatchObject({ file: "js.pay.test/v3/" });
    // In the page itself.
    expect(await read({ file: page.href })).toMatchObject({ file: "" });
    expect(await read({ file: "blob:https://shop.test/123" })).toMatchObject({ file: "" });
    for (const line of [0, -1, 1.5, "3", null, 1e12]) expect(await read({ line })).toMatchObject({ line: null });
  });

  it("is cleaned again, whatever the browser sent", async () => {
    expect(await read({ message: "No user ann@example.com", file: "https://shop.test/a.js?t=secret" })).toMatchObject({ message: "No user [email]", file: "/a.js" });
    expect(await read({ message: "Call ٠١٢٣٤٥٦٧٨" })).toMatchObject({ message: "Call [number]" });
    expect(await read({ message: "a\ud800b" })).toMatchObject({ message: "ab" });
  });

  it("is refused when it's nothing", async () => {
    for (const bad of [null, "x", 1, [], {}, { kind: "console", message: "x" }, { kind: "error" }, { kind: "error", message: { a: 1 } }, { kind: "script" }, { kind: "style", file: "nope" }]) expect(await readError(bad, page), JSON.stringify(bad)).toBeNull();
    expect(await read({ message: "Script error.", file: "" })).toBeNull();
    expect(await read({ file: "chrome-extension://abc/x.js" })).toBeNull();
  });

  describe("in a script or style that doesn't load", () => {
    const script = (file: string) => read({ kind: "script", message: "ignored", file });
    it.each([
      "https://www.googletagmanager.com/gtag/js",
      "https://www.google-analytics.com/analytics.js",
      "https://connect.facebook.net/en_US/fbevents.js",
      "https://googleads.g.doubleclick.net/pagead/id",
      "https://static.hotjar.com/c/hotjar-1.js",
      "https://snap.licdn.com/li.lms-analytics/insight.min.js",
      "https://www.clarity.ms/tag/abc",
    ])("is left out when ad blockers stop it on purpose: %s", async (file) => expect(await script(file)).toBeNull());
    it.each([
      "https://js.stripe.com/v3/",
      "https://checkout.stripe.com/checkout.js",
      "https://cdn.paddle.com/paddle/v2/paddle.js",
      "https://www.paypal.com/sdk/js",
      "https://www.paypalobjects.com/api/checkout.js",
      "https://pay.google.com/gp/p/js/pay.js",
      "https://applepay.cdn-apple.com/jsapi/v1/apple-pay-sdk.js",
      "https://x.klarnacdn.net/kp/lib/v1/api.js",
      "https://js.braintreegateway.com/web/3.97.2/js/client.min.js",
      "https://checkoutshopper-live.adyen.com/checkoutshopper/sdk/5.0.0/adyen.js",
      "https://web.squarecdn.com/v1/square.js",
      "https://checkout.razorpay.com/v1/checkout.js",
      "https://js.paystack.co/v1/inline.js",
      "https://app.lemonsqueezy.com/js/lemon.js",
      "https://gumroad.com/js/gumroad.js",
      "https://cdn.shopify.com/shopifycloud/checkout-web/assets/app.js",
      "https://www.google.com/recaptcha/api.js",
      "https://notfacebook.net/a.js",
    ])("is kept when a website sells with it: %s", async (file) => expect(await script(file)).toMatchObject({ kind: "script", message: "" }));
  });

  it("is the same one in another line, with another number, and after another build", async () => {
    const id = async (e: object) => (await read(e))!.id;
    const one = await id({ file: "https://shop.test/assets/index-DkS93kfa.js", message: "No item 12" });
    expect(await id({ file: "https://shop.test/assets/index-Bx1zz9Qp.js", message: "No item 7", line: 9 })).toBe(one);
    expect(await id({ file: "https://shop.test/assets/cart-Bx1zz9Qp.js", message: "No item 7" })).not.toBe(one);
    expect(await id({ file: "https://shop.test/assets/index-DkS93kfa.js", message: "No cart" })).not.toBe(one);
    expect(await id({ file: "https://shop.test/app-checkout.js" })).not.toBe(await id({ file: "https://shop.test/app-products.js" }));
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("errors on pages (%s)", (name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  /** The limit per visit is one for the whole process. */
  let test = 0;
  const meta = { ip: "203.0.113.7", userAgent: CHROME, geo: null };

  beforeEach(async () => {
    test++;
    db = await makeDb();
    rt = await testRuntime(db);
    app = createApp(() => rt);
    for (const id of ["site", "another"]) {
      await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, settings) VALUES (?, ?, 'x', 0, 'UTC', ?)", [id, `${id}.test`, JSON.stringify({ errors: true })]);
      invalidateSite(id);
    }
  }, 30_000);
  afterEach(async () => {
    vi.useRealTimers();
    await db.close?.();
  });

  const settings = async (value: Record<string, unknown>) => {
    await db.run("UPDATE sites SET settings = ? WHERE id = 'site'", [JSON.stringify({ errors: true, ...value })]);
    invalidateSite("site");
  };
  const session = (v: string) => `session-${name}-${test}-${v}`;
  const visit = (v: string, extra: Partial<IncomingEvent> = {}, more = {}, now = Date.now()) =>
    ingestEvent(rt, { type: "pageview", websiteId: "site", href: "https://site.test/checkout", visitorId: `visitor-${v}`, sessionId: session(v), ...extra }, { ...meta, ...more }, { id: crypto.randomUUID(), at: now });
  const ERROR = { kind: "error", message: "TypeError: pay is not a function", file: "https://site.test/pay.js", line: 7 };
  const send = (v: string, errors: unknown = [ERROR], extra: Partial<IncomingEvent> = {}, more = {}, now = Date.now()) => visit(v, { type: "errors", visitorId: undefined, errors, ...extra }, more, now);
  const rows = <T = any>(table: string, site = "site") => db.all<T>(`SELECT * FROM ${table} WHERE site_id = ?`, [site]);
  const days = async (site = "site") => (await rows("error_days", site)).filter((r) => r.error);
  const total = async () => {
    const r = (await rows("error_days")).find((d) => !d.error);
    return r ? [r.loads, r.different, r.left_out].map(Number) : null;
  };
  const other = (i: number) => ({ ...ERROR, message: `Error: in ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}` });

  it("are counted per day and browser, with the visits that had them", async () => {
    await visit("ann");
    await visit("bob", {}, { userAgent: SAFARI });
    expect(await send("ann", [ERROR, { ...ERROR, line: 9 }, { kind: "script", file: "https://js.pay.test/v3" }])).toMatchObject({ ok: true });
    // Another load of the same page in the same visit.
    await send("ann");
    await send("bob", [ERROR], { href: "https://www.site.test/checkout/?token=secret" }, { userAgent: SAFARI });
    await send("bob", [ERROR], { href: "https://shop.site.test/checkout" }, { userAgent: SAFARI });
    const list = (await days()).map((r) => [r.kind, r.message, r.file, r.browser, Number(r.loads)]).sort((a, b) => String(a).localeCompare(String(b)));
    expect(list).toEqual([
      ["error", "TypeError: pay is not a function", "/pay.js", "Chrome", 2],
      ["error", "TypeError: pay is not a function", "/pay.js", expect.stringMatching(/Safari/), 1],
      ["error", "TypeError: pay is not a function", "site.test/pay.js", expect.stringMatching(/Safari/), 1],
      ["script", "", "js.pay.test/v3", "Chrome", 1],
    ]);
    // The pages are only known with the visits.
    expect((await rows("error_days")).map((r) => r.page).join("")).toBe("");
    expect(await total()).toEqual([5, 3, 0]);
    const visits = await rows("error_visits");
    expect(visits.map((r) => [r.visitor_id, r.session_id, r.page]).sort()).toEqual([
      ["visitor-ann", session("ann"), "/checkout"],
      ["visitor-ann", session("ann"), "/checkout"],
      ["visitor-bob", session("bob"), "/checkout"],
      ["visitor-bob", session("bob"), "shop.site.test/checkout"],
    ]);
    expect(JSON.stringify([visits, await days()])).not.toContain("secret");
    // No event, and the visit is as it was.
    expect(await rows("events")).toHaveLength(2);
  });

  it("are refused when something isn't right, and leave nothing behind", async () => {
    await visit("ann");
    const reason = async (...args: Parameters<typeof send>) => ((await send(...args)) as { reason?: string }).reason;
    expect(await reason("nobody")).toBe("no_visit");
    expect(await reason("ann", [ERROR], { sessionId: "x" })).toBe("invalid_errors");
    expect(await reason("ann", "x")).toBe("invalid_errors");
    expect(await reason("ann", [])).toBe("no_errors");
    expect(await reason("ann", [{ kind: "console", message: "x" }])).toBe("no_errors");
    expect(await reason("ann", [ERROR], { websiteId: "another", href: "https://another.test/" })).toBe("no_visit");
    expect(await reason("ann", [ERROR], { href: "https://elsewhere.test/" })).toBe("hostname_not_allowed");
    expect(await reason("ann", [ERROR], { href: "app://com.example/home" })).toMatch(/app_not_allowed|invalid_url/);
    expect(await reason("ann", [ERROR], {}, { userAgent: "Googlebot/2.1" })).toBe("bot");
    expect(await reason("ann", [ERROR], {}, { optedOut: true })).toBe("opted_out");
    // A demo's share links show the texts to anyone.
    rt.config.demoMode = true;
    expect(await reason("ann")).toBe("demo");
    rt.config.demoMode = false;
    await settings({ excludedPaths: ["/checkout"] });
    expect(await reason("ann")).toBe("excluded");
    await settings({ errors: false });
    expect(await reason("ann")).toBe("errors_off");
    expect([await rows("error_days"), await rows("error_visits")]).toEqual([[], []]);
  });

  it("are refused over HTTP too with Do Not Track or Global Privacy Control", async () => {
    await visit("ann");
    const post = async (headers: Record<string, string>) => {
      const res = await app.request("http://openrev.test/api/events", { method: "POST", headers: { "User-Agent": CHROME, ...headers }, body: JSON.stringify({ type: "errors", websiteId: "site", href: "https://site.test/checkout", sessionId: session("ann"), errors: [ERROR] }) });
      return (await res.json()) as any;
    };
    expect((await post({ DNT: "1" })).reason).toBe("opted_out");
    expect((await post({ "Sec-GPC": "1" })).reason).toBe("opted_out");
    expect(await days()).toEqual([]);
    expect((await post({})).ok).toBe(true);
    expect(await days()).toHaveLength(1);
  });

  it("have a file that's named only when they're on and nobody asked not to be tracked", async () => {
    const load = async (optedOut = false, extra = {}) => (await optionalFiles(rt, { type: "pageview", websiteId: "site", href: "https://site.test/", sessionId: "session-1", ...extra }, optedOut)).load ?? [];
    expect(await load()).toEqual(["errors"]);
    expect(await load(true)).toEqual([]);
    expect(await load(false, { type: "goal" })).toEqual([]);
    expect(await load(false, { href: "app://com.example/home" })).toEqual([]);
    await settings({ errors: false });
    expect(await load()).toEqual([]);
  });

  it("have limits, and say how many were left out", async () => {
    await visit("ann");
    // Ten of one page load, and what the browser says it left out itself.
    await send("ann", Array.from({ length: 12 }, (_, i) => other(i)), { left: 3 });
    expect(await total()).toEqual([10, 10, 5]);
    await send("ann", [ERROR], { left: 1e9 });
    expect(await total()).toEqual([11, 11, 105]);
    await send("ann", [ERROR], { left: -5 });
    expect((await total())![2]).toBe(105);
    // Different ones: one that's known today still counts.
    await db.run("UPDATE error_days SET different = ? WHERE error = ''", [MAX_DIFFERENT - 1]);
    await send("ann", [other(100), other(101), ERROR]);
    expect(await total()).toEqual([14, MAX_DIFFERENT, 106]);
    expect((await days()).some((d) => d.message === other(101).message)).toBe(false);
    // Page loads.
    await db.run("UPDATE error_days SET loads = ? WHERE error = ''", [MAX_DAILY - 1]);
    const visits = (await rows("error_visits")).length;
    await visit("bob");
    await send("bob", [ERROR, other(1)]);
    expect(await total()).toEqual([MAX_DAILY, MAX_DIFFERENT, 107]);
    expect(await rows("error_visits")).toHaveLength(visits + 1);
    const today = new Date().toISOString().slice(0, 10);
    expect(await errorsTaken(db, "site", [today])).toEqual({ collected: true, left_out: [{ day: today, errors: 107 }] });
    expect(await errorsTaken(db, "another", [today])).toEqual({ collected: false, left_out: [] });
  });

  it("can't use up the day from one visit", async () => {
    await visit("ann");
    for (let i = 0; i < 30; i++) expect(await send("ann")).toMatchObject({ ok: true });
    expect(await send("ann", [ERROR, other(1)], { left: 2 })).toEqual({ ok: false, reason: "too_many" });
    expect(await total()).toEqual([30, 1, 4]);
  });

  it("are only read for a visit that exists and may still send some", async () => {
    let read = 0;
    const error = () => Object.defineProperty({ ...ERROR }, "kind", { get: () => (read++, "error") });
    expect(await send("nobody", [error()])).toEqual({ ok: false, reason: "no_visit" });
    expect(read).toBe(0);
    await visit("ann");
    for (let i = 0; i < 30; i++) await send("ann", [error()]);
    expect(read).toBe(30);
    expect(await send("ann", [error()])).toEqual({ ok: false, reason: "too_many" });
    expect(read).toBe(30);
  });

  it("lose the pages that an earlier version stored with them, each day and when someone is erased", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const old = async () => {
      for (const [page, loads] of [["/u/ann@example.com", 2], ["/checkout", 3]]) await db.run("INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, line, loads, left_out, different, shared) VALUES ('site', ?, 'e1', ?, 'Chrome', 'error', 'Error: x', '/a.js', 3, ?, 0, 0, 1)", [day, page, loads]);
    };
    const now = async () => (await days()).filter((r) => r.error === "e1").map((r) => [r.page, r.message, r.file, Number(r.line), Number(r.loads), Number(r.shared)]);
    await old();
    await deleteOldErrors(rt);
    expect(await now()).toEqual([["", "Error: x", "/a.js", 3, 5, 1]]);
    await deleteOldErrors(rt);
    expect(await now()).toEqual([["", "Error: x", "/a.js", 3, 5, 1]]);
    // Added to the row that's there.
    await old();
    await visit("ann");
    await erasePerson(rt, (await getSite(db, "site"))!, { visitorId: "visitor-ann" });
    expect(await now()).toEqual([["", "Error: x", "/a.js", 3, 10, 1]]);
  });

  it("don't use up a visit's requests when the database couldn't store them", async () => {
    await visit("ann");
    for (let i = 0; i < 29; i++) await send("ann");
    const { batch } = db;
    db.batch = async () => {
      throw new Error("busy");
    };
    try {
      for (let i = 0; i < 3; i++) await expect(send("ann")).rejects.toThrow("busy");
    } finally {
      db.batch = batch;
    }
    expect(await send("ann")).toMatchObject({ ok: true });
    expect(await send("ann")).toEqual({ ok: false, reason: "too_many" });
    expect(await total()).toEqual([30, 1, 1]);
  });

  it("count right when many come at once", async () => {
    for (const v of ["a1", "b2", "c3", "d4"]) await visit(v);
    await db.run("INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, loads, left_out, different, shared) VALUES ('site', ?, '', '', '', '', '', '', ?, 0, 0, 1)", [new Date().toISOString().slice(0, 10), MAX_DAILY - 2]);
    await Promise.all(["a1", "b2", "c3", "d4"].map((v) => send(v)));
    expect(await total()).toEqual([MAX_DAILY, 1, 2]);
    expect(await rows("error_visits")).toHaveLength(2);
    expect((await days()).map((d) => Number(d.loads))).toEqual([2]);
  });

  it("belong to the daily visitor without cookies, and move with the visit when its visitor consents", async () => {
    await visit("new", { visitorId: undefined });
    await send("new");
    const [before] = await rows("error_visits");
    expect(before.visitor_id).toMatch(/^h[0-9a-f]{31}$/);
    await visit("new", { type: "consent" });
    expect((await rows("error_visits")).map((r) => r.visitor_id)).toEqual(["visitor-new"]);
    await send("new", [other(1)]);
    expect((await rows("error_visits")).map((r) => r.visitor_id)).toEqual(["visitor-new", "visitor-new"]);
    await settings({ cookieless: true });
    await visit("less");
    await send("less");
    expect((await rows("error_visits")).find((r) => r.session_id === session("less")).visitor_id).toMatch(/^h[0-9a-f]{31}$/);
  });

  it("go with a person who is erased, and so does a text only they had", async () => {
    await visit("ann");
    await visit("bob");
    await send("ann", [ERROR, { ...ERROR, message: "No account for Ann Lee" }]);
    await send("bob", [ERROR, other(2)]);
    const site = (await getSite(db, "site"))!;
    await erasePerson(rt, site, { visitorId: "visitor-ann" });
    expect((await rows("error_visits")).map((r) => r.visitor_id)).toEqual(["visitor-bob", "visitor-bob"]);
    expect((await days()).map((d) => d.message).sort()).toEqual([other(2).message, ERROR.message].sort());
    // Also when the visit itself is gone.
    for (const table of ["sessions", "events", "visitors"]) await db.run(`DELETE FROM ${table} WHERE site_id = 'site'`);
    expect(await erasePerson(rt, site, { visitorId: "visitor-bob" })).not.toBeNull();
    expect([await rows("error_visits"), await days()]).toEqual([[], []]);
    expect(await erasePerson(rt, site, { visitorId: "visitor-bob" })).toBeNull();
  });

  it("can't arrive for a visit that was erased meanwhile", async () => {
    await visit("ann");
    const site = (await getSite(db, "site"))!;
    const slow = { ...rt, db: { ...db, batch: async (statements: Parameters<Database["batch"]>[0]) => (await erasePerson(rt, site, { visitorId: "visitor-ann" }), db.batch(statements)) } } as Runtime;
    await ingestEvent(slow, { type: "errors", websiteId: "site", href: "https://site.test/checkout", sessionId: session("ann"), errors: [ERROR] }, meta);
    expect([await rows("error_visits"), await rows("error_days")]).toEqual([[], []]);
  });

  it("are deleted after a week, or a month when several visitors had them", async () => {
    const now = Date.now();
    const at = now - 7 * DAY - 60_000;
    for (const v of ["ann", "bob"]) {
      await visit(v, {}, {}, at);
      await send(v, v === "ann" ? [ERROR, other(3)] : [ERROR], {}, {}, at);
    }
    await visit("eve", {}, {}, now);
    await send("eve", [other(4)], {}, {}, now);
    // Each day a look: before they're a week old, both are there.
    await deleteOldErrors(rt, now - DAY);
    expect([(await rows("error_visits")).length, (await days()).length]).toEqual([4, 3]);
    await deleteOldErrors(rt, now);
    expect((await rows("error_visits")).map((r) => r.visitor_id)).toEqual(["visitor-eve"]);
    // The text only one visitor had went with their visit.
    expect((await days()).map((d) => d.message).sort()).toEqual([other(4).message, ERROR.message].sort());
    await deleteOldErrors(rt, now + 26 * DAY);
    expect(await days()).toEqual([]);
    await deleteOldErrors(rt, now + 40 * DAY);
    expect(await rows("error_days")).toEqual([]);
  });

  it("are deleted sooner with a shorter RETENTION_DAYS", async () => {
    rt = { ...rt, config: { ...rt.config, retentionDays: 2 } };
    const now = Date.now();
    for (const v of ["ann", "bob"]) {
      await visit(v, {}, {}, now - 4 * DAY);
      await send(v, [ERROR], {}, {}, now - 4 * DAY);
    }
    await deleteOldErrors(rt, now);
    expect([await rows("error_visits"), await rows("error_days")]).toEqual([[], []]);
  });

  it("have a daily job as long as something is kept, that also gets what came in after they were turned off", async () => {
    const ran = async (now: number) => (await runScheduled(rt, now)).includes("errors");
    expect(await ran(Date.now())).toBe(false);
    await visit("ann");
    await send("ann");
    await db.run("UPDATE sites SET settings = '{}' WHERE id = 'site'");
    expect(await ran(Date.now())).toBe(true);
    expect([await rows("error_visits"), await rows("error_days")]).toEqual([[], []]);
    const none = limitQueries(rt, 3);
    expect(await deleteOldErrors(none)).toBe(UNFINISHED);
  });

  it("go when they're turned off, with a reset and with the website, and leave other websites alone", async () => {
    const fill = async () => {
      for (const site of ["site", "another"]) {
        const on = { websiteId: site, href: `https://${site}.test/checkout`, sessionId: session(site) };
        await visit("ann", on);
        await send("ann", [ERROR], on);
      }
    };
    const left = async (site: string) => (await rows("error_visits", site)).length + (await rows("error_days", site)).length;
    await fill();
    expect([await left("site"), await left("another")]).toEqual([3, 3]);
    await db.batch(deleteSiteStatements("site", false));
    expect([await left("site"), await left("another")]).toEqual([0, 3]);
    await fill();
    await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u', 'u@example.com', 'U', 'x', 0)");
    await db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES ('site', 'u', 'admin', 0)");
    const token = await createSession(db, "u");
    const patch = async (body: object) => {
      const res = await app.request("http://openrev.test/api/sites/site", { method: "PATCH", headers: { Cookie: `${SESSION_COOKIE}=${token}`, Origin: "http://openrev.test", "Content-Type": "application/json" }, body: JSON.stringify({ settings: body }) });
      return [res.status, ((await res.json()) as any).site?.settings.errors];
    };
    expect(await patch({ hideSetup: true })).toEqual([200, true]);
    expect(await left("site")).toBe(3);
    expect(await patch({ errors: false })).toEqual([200, false]);
    expect([await left("site"), await left("another")]).toEqual([0, 3]);
    expect(await patch({ errors: true })).toEqual([200, true]);
    await db.batch(deleteSiteStatements("another", true));
    expect(await left("another")).toBe(0);
  });
});
