// The consent build with its optional files in a real browser: once consent is withdrawn, nothing of the visit that had
// it is recorded, measured or sent any more, whatever was under way.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const build = (file: string, define: Record<string, string> = {}) =>
  buildSync({ entryPoints: [`src/tracker/${file}.ts`], bundle: true, write: false, format: "iife", target: ["es2017"], minify: true, define }).outputFiles[0].text;
const NAMES = ["speed", "heatmap", "replay"];

const OLD = /session-0001|visitor-0001|rec-old/;
const PICTURE = "11111111-0000-4000-8000-000000000001";
const RULES = { maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] };

/** A visitor with a browser context and a server of their own. */
async function newVisitor(browser: Browser, files: Record<string, string>) {
  const v = {
    page: undefined as unknown as Page,
    /** Everything that reached the server: its address and body in one text. */
    got: [] as string[],
    picture: false,
    broken: false,
    /** How often the recorder hears that there's no such visit. */
    unknown: 0,
  };
  /** Requests to hold back until `release` is called. */
  let hold = "";
  let release: () => void = () => {};
  let held: Promise<void> = Promise.resolve();

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const path = new URL(req.url!, "http://x").pathname;
      const raw = Buffer.concat(chunks);
      const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
      const json = (value: unknown, status = 200) => void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (path.startsWith("/api/")) v.got.push(`${path} ${text}`);
      if (hold && path.startsWith(hold)) await held;
      if (path === "/api/events") return json({ ok: true, load: NAMES, ...(v.picture ? { picture: true } : {}) });
      // The server's own rules are tested elsewhere. This one allows everything.
      if (path === "/api/replay" && v.unknown-- > 0) return json({ ok: false, reason: "no_visit" });
      if (path === "/api/replay") return json(v.picture ? { ok: false, reason: "off", picture: PICTURE, ...RULES } : { ok: true, id: OLD.test(text) ? "rec-old" : "rec-new", ...RULES });
      if (path === "/api/heat") return json({ ok: true, hide: [], excludedPaths: [] });
      if (path.startsWith("/api/")) return json({ ok: !v.broken }, v.broken ? 503 : 200);
      if (files[path]) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(files[path]);
      const google = path.startsWith("/google-") ? `<script>window.dataLayer = []; function gtag() { dataLayer.push(arguments); } gtag("consent", "${path.slice(8) === "default" ? "default" : "update"}", { analytics_storage: "denied" });</script>` : "";
      const queue = path === "/queue" ? `<script>window.openrev = function () { (openrev.q = openrev.q || []).push(arguments); }; openrev("consent", false);</script>` : "";
      res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>${google}${queue}<button id="b">Hello</button><a id="pay" href="https://buy.stripe.com/x" target="_blank">Pay</a><script src="/js/script.consent.js" data-website-id="site" data-allow-localhost="true"${path.startsWith("/google") ? ' data-consent="google"' : ""}${path === "/never" ? " data-cookieless" : ""}></script>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const end = async () => {
    release();
    await v.page?.context().close();
    server.close();
  };

  /** A visitor who consented on an earlier page, or one who never did. */
  const open = async (path = "/", wait = "", consented = true) => {
    held = new Promise((resolve) => (release = resolve));
    hold = wait;
    const context = await browser.newContext({ userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
    if (consented) await context.addCookies([["openrev_consent", "1"], ["openrev_visitor_id", "visitor-0001"], ["openrev_session_id", "session-0001"]].map(([name, value]) => ({ name, value, url: base })));
    await context.addInitScript(() => Object.defineProperty(navigator, "webdriver", { value: false }));
    v.page = await context.newPage();
    await v.page.goto(base + path);
  };
  const consent = (value: boolean) => v.page.evaluate((yes) => (window as unknown as { openrev: (...a: unknown[]) => void }).openrev("consent", yes), value);
  const at = (path: string) => v.got.filter((g) => g.startsWith(path + " "));
  const count = (path: string) => v.got.filter((g) => g.startsWith(path)).length;
  const optional = () => v.got.filter((g) => /^\/api\/(replay|heat)|"type":"speed"/.test(g));
  const running = () => vi.waitFor(() => expect([at("/api/replay").length, at("/api/heat").length]).toEqual([1, 1]), { timeout: 8000 });
  /** Withdraws consent, then does all a visitor can still do on the page, up to closing it. */
  const withdraw = async (free = true) => {
    await consent(false);
    v.got = [];
    if (free) release();
    await use();
  };
  const use = async () => {
    await v.page.waitForTimeout(400);
    await v.page.click("#b");
    await v.page.evaluate(`document.body.append("later"); openrev("signup"); dispatchEvent(new PageTransitionEvent("pagehide"))`);
    await v.page.waitForTimeout(2800);
    await v.page.evaluate(`Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); document.dispatchEvent(new Event("visibilitychange")); dispatchEvent(new PageTransitionEvent("pagehide"))`);
    await v.page.waitForTimeout(400);
  };
  /** All the browser keeps. */
  const stored = async () => JSON.stringify([await v.page.evaluate("[{ ...sessionStorage }, { ...localStorage }]"), await v.page.context().cookies()]);
  const nothing = () => {
    expect(v.got.filter((g) => OLD.test(g))).toEqual([]);
    expect(optional()).toEqual([]);
    // The visitor is still counted, without cookies.
    expect(v.got.some((g) => g.includes('"signup"') && g.includes('"visitorId":null'))).toBe(true);
  };
  return Object.assign(v, { base, end, open, release: () => release(), consent, at, count, optional, running, withdraw, use, stored, nothing });
}

const test = it.extend<{ v: Awaited<ReturnType<typeof newVisitor>> }>({
  v: async ({}, use) => {
    const v = await newVisitor(browser, files);
    await use(v);
    await v.end();
  },
});
let browser: Browser;
const files: Record<string, string> = {};

// The recorder waits for seconds, so these run side by side: every one has a visitor and a server of its own.
// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("after consent was withdrawn", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    files["/js/script.consent.js"] = build("script", { __CONSENT__: "true", __COOKIELESS__: "false", __HASH_MODE__: "false" });
    for (const name of NAMES) files[`/js/script.${name}.js`] = build(name);
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(() => browser?.close());

  // A test shows its version by the visit's id before the yes, and by the visitor's after it (shared/tests.ts).
  test.concurrent("goes on with the visit's id as the visitor's when they consent", async ({ v }) => {
    await v.open("/", "", false);
    v.release();
    await vi.waitFor(() => expect(v.at("/api/events").length).toBeGreaterThan(0));
    const before = /"sessionId":"([^"]+)"/.exec(v.at("/api/events")[0])![1];
    const other = await v.page.context().newPage();
    await other.goto(v.base);
    await v.consent(true);
    const id = async () => (await v.page.context().cookies()).find((c) => c.name === "openrev_visitor_id")?.value;
    await vi.waitFor(async () => expect(await id()).toBe(before));
    // The cookie is there first, and then it's sent.
    await vi.waitFor(() => expect(v.got.some((g) => g.includes('"type":"consent"') && g.includes(`"visitorId":"${before}"`))).toBe(true));
    // A second tab, with a visit of its own, goes on with the first one's.
    await other.evaluate(() => (window as unknown as { openrev: (...a: unknown[]) => void }).openrev("consent", true));
    await other.waitForTimeout(300);
    expect(await id()).toBe(before);
    await other.close();
    // After a no, a new yes doesn't lead back to who they were.
    await v.consent(false);
    expect(await id()).toBeUndefined();
    await v.consent(true);
    await vi.waitFor(async () => expect(await id()).toMatch(/^[0-9a-f-]{36}$/));
    expect(await id()).not.toBe(before);
  });

  test.concurrent("begins nothing when it was withdrawn before a file was asked for", async ({ v }) => {
    await v.open("/", "/api/events");
    await v.withdraw();
    v.nothing();
  });

  test.concurrent.for(NAMES)("begins nothing when it was withdrawn while a file loads: %s", async (name, { v }) => {
    // The others are running by then.
    await v.open("/", `/js/script.${name}`);
    await v.page.waitForTimeout(800);
    await v.withdraw();
    v.nothing();
  });

  test.concurrent.for(["/api/replay", "/api/heat"])("begins nothing when it was withdrawn before the server answered: %s", async (wait, { v }) => {
    await v.open("/", wait);
    await v.running();
    await v.withdraw();
    v.nothing();
  });

  test.concurrent.for([50, 700])("takes no picture when it was withdrawn %i ms after the page view", async (wait, { v }) => {
    v.picture = true;
    await v.open();
    await v.running();
    await v.page.waitForTimeout(wait);
    await v.withdraw();
    v.nothing();
  });

  // Before the server is asked, and once more before the picture goes out. Without a withdrawal, it does.
  test.concurrent.for([0, 300, 1500])("takes no picture of a page an app opened when it was withdrawn in another tab meanwhile: after %i ms", async (wait, { v }) => {
    await v.open();
    await v.running();
    v.got = [];
    v.picture = true;
    await v.page.evaluate(`history.pushState(null, "", "/next")`);
    if (wait) {
      if (wait > 1000) await vi.waitFor(() => expect(v.at("/api/replay")).toHaveLength(1), { timeout: 5000, interval: 20 });
      else await v.page.waitForTimeout(wait);
      await v.page.context().clearCookies();
    }
    await v.page.waitForTimeout(4000);
    expect(v.count(`/api/heat/${PICTURE}`)).toBe(wait ? 0 : 1);
  });

  test.concurrent("sends nothing measured before, not the last of it, nor a part again that didn't get through", async ({ v }) => {
    v.broken = true;
    await v.open();
    await v.running();
    await v.page.click("#b");
    await v.page.evaluate(`document.body.append("before")`);
    await vi.waitFor(() => expect(v.count("/api/replay/rec-old")).toBeGreaterThan(0), { timeout: 10_000 });
    await v.page.evaluate(`document.body.append("a little later")`);
    v.broken = false;
    await v.withdraw();
    v.nothing();
    expect(v.got.filter((g) => g.includes("engagedMs") && Number(/"engagedMs":(\d+)/.exec(g)![1]) > 4500)).toEqual([]);
  });

  test.concurrent("starts anew when it's given again: with the next page, under the new visit, once", async ({ v }) => {
    await v.open();
    await v.running();
    await v.consent(false);
    v.got = [];
    await v.consent(true);
    // Longer than the recorder waits after consent.
    await v.page.waitForTimeout(3500);
    expect(v.optional()).toEqual([]);
    await v.page.evaluate(`history.pushState(null, "", "/next")`);
    await vi.waitFor(() => expect(v.count("/api/replay")).toBeGreaterThan(0), { timeout: 5000 });
    await v.use();
    expect(v.got.filter((g) => OLD.test(g))).toEqual([]);
    expect(v.at("/api/replay")).toHaveLength(1);
    const visit = await v.page.evaluate("openrev.sessionId()");
    expect(JSON.parse(v.at("/api/replay")[0].slice(12)).sessionId).toBe(visit);
    const views = v.at("/api/heat").map((g) => JSON.parse(g.slice(10)));
    expect(new Set(views.map((v) => v.sessionId))).toEqual(new Set([visit]));
    expect(v.got.some((g) => g.includes('"type":"speed"') && g.includes(String(visit)))).toBe(true);
    expect(v.count("/api/replay/rec-new")).toBeGreaterThan(0);
  });

  test.concurrent.for(["/js/script.replay", "/js/script.heatmap", "/api/replay", "/api/heat"])("the same when it's given again before the files are there or answered: %s", async (wait, { v }) => {
    await v.open("/", wait);
    await v.page.waitForTimeout(600);
    await v.consent(false);
    await v.consent(true);
    v.got = [];
    v.release();
    await v.page.waitForTimeout(3500);
    await v.use();
    expect([wait, v.got.filter((g) => OLD.test(g))]).toEqual([wait, []]);
  });

  test.concurrent("counts when it was withdrawn before the script loaded", async ({ v }) => {
    await v.open("/queue");
    await v.use();
    expect(await v.stored()).not.toMatch(OLD);
    expect(v.got.filter((g) => OLD.test(g))).toEqual([]);
    // Page speed is measured without cookies too: it's about the page, and this visit never had consent.
    expect(v.optional().map((g) => /"type":"(\w+)"/.exec(g)?.[1])).toEqual(["speed"]);
    expect((await v.page.context().cookies()).map((c) => c.name)).toEqual([]);
  });

  test.concurrent.for(["focus", "pageshow", ""])("counts in another tab that was open already, and on a page the browser brings back: '%s'", async (back, { v }) => {
    await v.open();
    await v.running();
    const other = await v.page.context().newPage();
    await other.goto(v.base);
    await other.evaluate(`openrev("consent", false)`);
    await other.close();
    await v.page.waitForTimeout(300);
    v.got = [];
    // Without a sign from the browser, the next thing that's sent finds out.
    if (back) await v.page.evaluate((type) => void dispatchEvent(new Event(type)), back);
    else await v.page.evaluate(`openrev("first")`);
    await v.use();
    v.nothing();
    expect((await v.page.context().cookies()).map((c) => c.name)).toEqual([]);
  });

  test.concurrent.for([false, true])("sends nothing from a tab in the background, and notices a yes that followed the no elsewhere: %s", async (again, { v }) => {
    await v.open();
    await v.running();
    await v.page.evaluate(`document.body.append("before")`);
    const other = await v.page.context().newPage();
    await other.goto(v.base);
    await other.evaluate(`openrev("consent", false)`);
    if (again) await other.evaluate(`openrev("consent", true)`);
    await other.close();
    await v.page.waitForTimeout(300);
    v.got = [];
    // Nobody touches it: the recorder's own timer comes first.
    await v.page.evaluate(`document.body.append("in the background")`);
    await v.page.waitForTimeout(4500);
    await v.page.evaluate(`openrev("signup")`);
    await v.use();
    expect([again, v.got.filter((g) => OLD.test(g)), v.optional()]).toEqual([again, [], []]);
    if (again) {
      // The consent given there stays, and this tab goes on with it.
      expect((await v.page.context().cookies()).map((c) => c.name).sort()).toEqual(["openrev_consent", "openrev_session_id", "openrev_visitor_id"]);
      v.got = [];
      await v.page.evaluate(`Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true }); history.pushState(null, "", "/next")`);
      await vi.waitFor(() => expect(v.at("/api/replay")).toHaveLength(1), { timeout: 5000 });
      expect(v.got.filter((g) => OLD.test(g))).toEqual([]);
    }
  });

  test.concurrent("asks once more when the server doesn't know the new visit yet", async ({ v }) => {
    await v.open();
    await v.running();
    await v.consent(false);
    await v.consent(true);
    await v.page.waitForTimeout(3500);
    v.got = [];
    v.unknown = 1;
    await v.page.evaluate(`history.pushState(null, "", "/next")`);
    await vi.waitFor(() => expect(v.at("/api/replay")).toHaveLength(2), { timeout: 5000 });
    await v.use();
    expect(v.count("/api/replay/rec-new")).toBeGreaterThan(0);
  });

  test.concurrent("but not again and again", async ({ v }) => {
    v.unknown = 99;
    await v.open();
    await v.running();
    await v.page.waitForTimeout(6000);
    expect(v.at("/api/replay")).toHaveLength(2);
  });

  test.concurrent("leaves no id behind, in links or for the tab's next page", async ({ v }) => {
    await v.open();
    await v.page.evaluate(`sessionStorage.setItem("openrev_cart", "visitor-0001")`);
    expect(await v.stored()).toMatch(OLD);
    await v.page.evaluate(`document.getElementById("pay").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);
    const link = () => v.page.evaluate(`document.getElementById("pay").href`);
    expect(await link()).toContain("visitor-0001");
    // As other scripts do.
    await v.page.evaluate(`const a = document.getElementById("pay"); a.href += "&_gl=1"; document.body.append(a.cloneNode(true)); document.body.insertAdjacentHTML("beforeend", '<a id="own" href="https://buy.stripe.com/y?client_reference_id=order-7">Own</a>')`);
    await v.consent(false);
    expect(await v.page.evaluate("[...document.links].map((a) => a.href)")).toEqual(["https://buy.stripe.com/x?_gl=1", "https://buy.stripe.com/x?_gl=1", "https://buy.stripe.com/y?client_reference_id=order-7"]);
    expect(await v.stored()).not.toMatch(OLD);
    // Consent given to a visit that began without cookies, then withdrawn in another tab.
    const visit = () => v.page.evaluate("openrev.sessionId()");
    await v.page.goto(v.base + "/a");
    const before = await visit();
    await v.consent(true);
    expect(await visit()).toBe(before);
    await v.page.context().clearCookies();
    await v.page.goto(v.base + "/b");
    expect(await visit()).not.toBe(before);
  });

  test.concurrent.for(["/", "/google", "/never"])("takes a no without a yes before it for a no: recording and heatmaps stop, the visit is still counted (%s)", async (path, { v }) => {
    const say = (value: boolean, google: boolean) =>
      google ? v.page.evaluate((state) => void (function (..._: unknown[]) { (window as unknown as { dataLayer: unknown[] }).dataLayer.push(arguments); })("consent", "update", { analytics_storage: state }), value ? "granted" : "denied") : v.consent(value);
    await v.open(path, "", false);
    await v.running();
    await vi.waitFor(() => expect(v.count("/api/replay/rec-new")).toBeGreaterThan(0), { timeout: 10_000 });
    const visit = await v.page.evaluate("openrev.sessionId()");
    v.got = [];
    await say(false, path === "/google");
    // Banners say it on every page, and more than once.
    await say(false, path === "/google");
    await v.page.click("#b");
    await v.page.evaluate(`document.body.append("later"); openrev("signup"); history.pushState(null, "", "/next")`);
    await v.page.waitForTimeout(3500);
    expect([path, v.optional()]).toEqual([path, []]);
    expect(v.got.some((g) => g.includes('"signup"') && g.includes(String(visit)))).toBe(true);
    // A yes after it: in the visit that goes on, once.
    await say(true, path === "/google");
    await vi.waitFor(() => expect(v.at("/api/replay")).toHaveLength(1), { timeout: 6000 });
    await v.use();
    expect(v.at("/api/replay").map((g) => JSON.parse(g.slice(12)).sessionId)).toEqual([visit]);
    expect(v.count("/api/replay/rec-new")).toBeGreaterThan(0);
    // Page speed lost nothing: both pages arrived.
    const speed = v.got.filter((g) => g.includes('"type":"speed"')).flatMap((g) => JSON.parse(g.slice(12)).pages.map((p: { href: string }) => new URL(p.href).pathname));
    expect(speed).toEqual([path, "/next"]);
  });

  test.concurrent.for(["/queue", "/google-denied"])("the same when the no comes before the script: %s", async (path, { v }) => {
    await v.open(path, "", false);
    await v.use();
    expect(v.optional().map((g) => /"type":"(\w+)"/.exec(g)?.[1])).toEqual(["speed"]);
  });

  test.concurrent("but Google's default isn't a no", async ({ v }) => {
    await v.open("/google-default", "", false);
    await v.running();
  });

  test.concurrent("changes nothing for a visitor whose consent stays", async ({ v }) => {
    await v.open();
    await v.running();
    await v.use();
    expect(v.at("/api/replay")).toHaveLength(1);
    expect(v.count("/api/replay/rec-old")).toBeGreaterThan(0);
    expect(v.at("/api/heat").length).toBeGreaterThan(1);
    expect(v.got.some((g) => g.includes('"type":"speed"') && g.includes("session-0001"))).toBe(true);
  });
});
