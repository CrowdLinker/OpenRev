// The consent build with its optional files in a real browser: once consent is withdrawn, nothing of the visit that had
// it is recorded, measured or sent any more, whatever was under way.
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const build = (file: string, define: Record<string, string> = {}) =>
  buildSync({ entryPoints: [`src/tracker/${file}.ts`], bundle: true, write: false, format: "iife", target: ["es2017"], minify: true, define }).outputFiles[0].text;
const NAMES = ["speed", "heatmap", "replay"];

const OLD = /session-0001|visitor-0001|rec-old/;
const PICTURE = "11111111-0000-4000-8000-000000000001";
const RULES = { maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] };

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("after consent was withdrawn", () => {
  let browser: Browser;
  let server: Server;
  let base: string;
  let page: Page;
  const files: Record<string, string> = {};
  /** Everything that reached the server: its address and body in one text. */
  let got: string[] = [];
  /** Requests to hold back until `release` is called. */
  let hold = "";
  let release: () => void = () => {};
  let held: Promise<void> = Promise.resolve();
  let picture = false;
  let broken = false;
  /** How often the recorder hears that there's no such visit. */
  let unknown = 0;

  beforeAll(async () => {
    files["/js/script.consent.js"] = build("script", { __CONSENT__: "true", __COOKIELESS__: "false", __HASH_MODE__: "false" });
    for (const name of NAMES) files[`/js/script.${name}.js`] = build(name);
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const path = new URL(req.url!, "http://x").pathname;
        const raw = Buffer.concat(chunks);
        const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
        const json = (value: unknown, status = 200) => void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
        if (path.startsWith("/api/")) got.push(`${path} ${text}`);
        if (hold && path.startsWith(hold)) await held;
        if (path === "/api/events") return json({ ok: true, load: NAMES });
        // The server's own rules are tested elsewhere. This one allows everything.
        if (path === "/api/replay" && unknown-- > 0) return json({ ok: false, reason: "no_visit" });
        if (path === "/api/replay") return json(picture ? { ok: false, reason: "off", picture: PICTURE, ...RULES } : { ok: true, id: OLD.test(text) ? "rec-old" : "rec-new", ...RULES });
        if (path === "/api/heat") return json({ ok: true, hide: [], excludedPaths: [] });
        if (path.startsWith("/api/")) return json({ ok: !broken }, broken ? 503 : 200);
        if (files[path]) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(files[path]);
        const google = path.startsWith("/google-") ? `<script>window.dataLayer = []; function gtag() { dataLayer.push(arguments); } gtag("consent", "${path.slice(8) === "default" ? "default" : "update"}", { analytics_storage: "denied" });</script>` : "";
        const queue = path === "/queue" ? `<script>window.openrev = function () { (openrev.q = openrev.q || []).push(arguments); }; openrev("consent", false);</script>` : "";
        res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>${google}${queue}<button id="b">Hello</button><a id="pay" href="https://buy.stripe.com/x" target="_blank">Pay</a><script src="/js/script.consent.js" data-website-id="site" data-allow-localhost="true"${path.startsWith("/google") ? ' data-consent="google"' : ""}${path === "/never" ? " data-cookieless" : ""}></script>`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.close();
  });
  afterEach(async () => {
    release();
    await page?.context().close();
    // What the page sent as it closed belongs to its test.
    await new Promise((resolve) => setTimeout(resolve, 200));
    [got, hold, picture, broken, unknown] = [[], "", false, false, 0];
  });

  /** A visitor who consented on an earlier page, or one who never did. */
  const open = async (path = "/", wait = "", consented = true) => {
    held = new Promise((resolve) => (release = resolve));
    hold = wait;
    const context = await browser.newContext({ userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
    if (consented) await context.addCookies([["openrev_consent", "1"], ["openrev_visitor_id", "visitor-0001"], ["openrev_session_id", "session-0001"]].map(([name, value]) => ({ name, value, url: base })));
    await context.addInitScript(() => Object.defineProperty(navigator, "webdriver", { value: false }));
    page = await context.newPage();
    await page.goto(base + path);
  };
  const closed = async () => {
    await page.context().close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    got = [];
  };
  const consent = (value: boolean) => page.evaluate((v) => (window as unknown as { openrev: (...a: unknown[]) => void }).openrev("consent", v), value);
  const at = (path: string) => got.filter((g) => g.startsWith(path + " "));
  const count = (path: string) => got.filter((g) => g.startsWith(path)).length;
  const optional = () => got.filter((g) => /^\/api\/(replay|heat)|"type":"speed"/.test(g));
  const running = () => vi.waitFor(() => expect([at("/api/replay").length, at("/api/heat").length]).toEqual([1, 1]), { timeout: 8000 });
  /** Withdraws consent, then does all a visitor can still do on the page, up to closing it. */
  const withdraw = async (free = true) => {
    await consent(false);
    got = [];
    if (free) release();
    await use();
  };
  const use = async () => {
    await page.waitForTimeout(400);
    await page.click("#b");
    await page.evaluate(`document.body.append("later"); openrev("signup"); dispatchEvent(new PageTransitionEvent("pagehide"))`);
    await page.waitForTimeout(2800);
    await page.evaluate(`Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); document.dispatchEvent(new Event("visibilitychange")); dispatchEvent(new PageTransitionEvent("pagehide"))`);
    await page.waitForTimeout(400);
  };
  /** All the browser keeps. */
  const stored = async () => JSON.stringify([await page.evaluate("[{ ...sessionStorage }, { ...localStorage }]"), await page.context().cookies()]);
  const nothing = () => {
    expect(got.filter((g) => OLD.test(g))).toEqual([]);
    expect(optional()).toEqual([]);
    // The visitor is still counted, without cookies.
    expect(got.some((g) => g.includes('"signup"') && g.includes('"visitorId":null'))).toBe(true);
  };

  it("begins nothing when it was withdrawn before a file was asked for", async () => {
    await open("/", "/api/events");
    await withdraw();
    nothing();
  }, 20_000);

  it("begins nothing when it was withdrawn while a file loads", async () => {
    // One at a time: the others are running by then.
    for (const name of NAMES) {
      await open("/", `/js/script.${name}`);
      await page.waitForTimeout(800);
      await withdraw();
      nothing();
      await closed();
    }
  }, 60_000);

  it("begins nothing when it was withdrawn before the server answered the files", async () => {
    await open("/", "/api/replay");
    await running();
    await withdraw();
    nothing();
    await closed();
    await open("/", "/api/heat");
    await running();
    await withdraw();
    nothing();
  }, 40_000);

  it("takes no picture when it was withdrawn after the page view", async () => {
    picture = true;
    for (const wait of [50, 700]) {
      await open();
      await running();
      await page.waitForTimeout(wait);
      await withdraw();
      nothing();
      await closed();
    }
  }, 40_000);

  it("sends nothing measured before, not the last of it, nor a part again that didn't get through", async () => {
    broken = true;
    await open();
    await running();
    await page.click("#b");
    await page.evaluate(`document.body.append("before")`);
    await vi.waitFor(() => expect(count("/api/replay/rec-old")).toBeGreaterThan(0), { timeout: 10_000 });
    await page.evaluate(`document.body.append("a little later")`);
    broken = false;
    await withdraw();
    nothing();
    expect(got.filter((g) => g.includes("engagedMs") && Number(/"engagedMs":(\d+)/.exec(g)![1]) > 4500)).toEqual([]);
  }, 40_000);

  it("starts anew when it's given again: with the next page, under the new visit, once", async () => {
    await open();
    await running();
    await consent(false);
    got = [];
    await consent(true);
    // Longer than the recorder waits after consent.
    await page.waitForTimeout(3500);
    expect(optional()).toEqual([]);
    await page.evaluate(`history.pushState(null, "", "/next")`);
    await vi.waitFor(() => expect(count("/api/replay")).toBeGreaterThan(0), { timeout: 5000 });
    await use();
    expect(got.filter((g) => OLD.test(g))).toEqual([]);
    expect(at("/api/replay")).toHaveLength(1);
    const visit = await page.evaluate("openrev.sessionId()");
    expect(JSON.parse(at("/api/replay")[0].slice(12)).sessionId).toBe(visit);
    const views = at("/api/heat").map((g) => JSON.parse(g.slice(10)));
    expect(new Set(views.map((v) => v.sessionId))).toEqual(new Set([visit]));
    expect(got.some((g) => g.includes('"type":"speed"') && g.includes(String(visit)))).toBe(true);
    expect(count("/api/replay/rec-new")).toBeGreaterThan(0);
  }, 40_000);

  it("the same when it's given again before the files are there or answered", async () => {
    for (const wait of ["/js/script.replay", "/js/script.heatmap", "/api/replay", "/api/heat"]) {
      await open("/", wait);
      await page.waitForTimeout(600);
      await consent(false);
      await consent(true);
      got = [];
      release();
      await page.waitForTimeout(3500);
      await use();
      expect([wait, got.filter((g) => OLD.test(g))]).toEqual([wait, []]);
      await page.context().close();
    }
  }, 60_000);

  it("counts when it was withdrawn before the script loaded", async () => {
    await open("/queue");
    await use();
    expect(await stored()).not.toMatch(OLD);
    expect(got.filter((g) => OLD.test(g))).toEqual([]);
    // Page speed is measured without cookies too: it's about the page, and this visit never had consent.
    expect(optional().map((g) => /"type":"(\w+)"/.exec(g)?.[1])).toEqual(["speed"]);
    expect((await page.context().cookies()).map((c) => c.name)).toEqual([]);
  }, 20_000);

  it("counts in another tab that was open already, and on a page the browser brings back", async () => {
    for (const back of ["focus", "pageshow", ""]) {
      await open();
      await running();
      const other = await page.context().newPage();
      await other.goto(base);
      await other.evaluate(`openrev("consent", false)`);
      await other.close();
      await page.waitForTimeout(300);
      got = [];
      // Without a sign from the browser, the next thing that's sent finds out.
      if (back) await page.evaluate((type) => void dispatchEvent(new Event(type)), back);
      else await page.evaluate(`openrev("first")`);
      await use();
      nothing();
      expect((await page.context().cookies()).map((c) => c.name)).toEqual([]);
      await closed();
    }
  }, 60_000);

  it("sends nothing from a tab in the background, and notices a yes that followed the no elsewhere", async () => {
    for (const again of [false, true]) {
      await open();
      await running();
      await page.evaluate(`document.body.append("before")`);
      const other = await page.context().newPage();
      await other.goto(base);
      await other.evaluate(`openrev("consent", false)`);
      if (again) await other.evaluate(`openrev("consent", true)`);
      await other.close();
      await page.waitForTimeout(300);
      got = [];
      // Nobody touches it: the recorder's own timer comes first.
      await page.evaluate(`document.body.append("in the background")`);
      await page.waitForTimeout(4500);
      await page.evaluate(`openrev("signup")`);
      await use();
      expect([again, got.filter((g) => OLD.test(g)), optional()]).toEqual([again, [], []]);
      if (again) {
        // The consent given there stays, and this tab goes on with it.
        expect((await page.context().cookies()).map((c) => c.name).sort()).toEqual(["openrev_consent", "openrev_session_id", "openrev_visitor_id"]);
        got = [];
        await page.evaluate(`Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true }); history.pushState(null, "", "/next")`);
        await vi.waitFor(() => expect(at("/api/replay")).toHaveLength(1), { timeout: 5000 });
        expect(got.filter((g) => OLD.test(g))).toEqual([]);
      }
      await closed();
    }
  }, 60_000);

  it("asks once more when the server doesn't know the new visit yet", async () => {
    await open();
    await running();
    await consent(false);
    await consent(true);
    await page.waitForTimeout(3500);
    got = [];
    unknown = 1;
    await page.evaluate(`history.pushState(null, "", "/next")`);
    await vi.waitFor(() => expect(at("/api/replay")).toHaveLength(2), { timeout: 5000 });
    await use();
    expect(count("/api/replay/rec-new")).toBeGreaterThan(0);
    // But not again and again.
    await closed();
    unknown = 99;
    await open();
    await running();
    await page.waitForTimeout(6000);
    expect(at("/api/replay")).toHaveLength(2);
  }, 40_000);

  it("leaves no id behind, in links or for the tab's next page", async () => {
    await open();
    await page.evaluate(`sessionStorage.setItem("openrev_cart", "visitor-0001")`);
    expect(await stored()).toMatch(OLD);
    await page.evaluate(`document.getElementById("pay").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);
    const link = () => page.evaluate(`document.getElementById("pay").href`);
    expect(await link()).toContain("visitor-0001");
    // As other scripts do.
    await page.evaluate(`const a = document.getElementById("pay"); a.href += "&_gl=1"; document.body.append(a.cloneNode(true)); document.body.insertAdjacentHTML("beforeend", '<a id="own" href="https://buy.stripe.com/y?client_reference_id=order-7">Own</a>')`);
    await consent(false);
    expect(await page.evaluate("[...document.links].map((a) => a.href)")).toEqual(["https://buy.stripe.com/x?_gl=1", "https://buy.stripe.com/x?_gl=1", "https://buy.stripe.com/y?client_reference_id=order-7"]);
    expect(await stored()).not.toMatch(OLD);
    // Consent given to a visit that began without cookies, then withdrawn in another tab.
    const visit = () => page.evaluate("openrev.sessionId()");
    await page.goto(base + "/a");
    const before = await visit();
    await consent(true);
    expect(await visit()).toBe(before);
    await page.context().clearCookies();
    await page.goto(base + "/b");
    expect(await visit()).not.toBe(before);
  }, 20_000);

  it("takes a no without a yes before it for a no: recording and heatmaps stop, the visit is still counted", async () => {
    const say = (value: boolean, google: boolean) =>
      google ? page.evaluate((state) => void (function (..._: unknown[]) { (window as unknown as { dataLayer: unknown[] }).dataLayer.push(arguments); })("consent", "update", { analytics_storage: state }), value ? "granted" : "denied") : consent(value);
    for (const path of ["/", "/google", "/never"]) {
      await open(path, "", false);
      await running();
      await vi.waitFor(() => expect(count("/api/replay/rec-new")).toBeGreaterThan(0), { timeout: 10_000 });
      const visit = await page.evaluate("openrev.sessionId()");
      got = [];
      await say(false, path === "/google");
      // Banners say it on every page, and more than once.
      await say(false, path === "/google");
      await page.click("#b");
      await page.evaluate(`document.body.append("later"); openrev("signup"); history.pushState(null, "", "/next")`);
      await page.waitForTimeout(3500);
      expect([path, optional()]).toEqual([path, []]);
      expect(got.some((g) => g.includes('"signup"') && g.includes(String(visit)))).toBe(true);
      // A yes after it: in the visit that goes on, once.
      await say(true, path === "/google");
      await vi.waitFor(() => expect(at("/api/replay")).toHaveLength(1), { timeout: 6000 });
      await use();
      expect(at("/api/replay").map((g) => JSON.parse(g.slice(12)).sessionId)).toEqual([visit]);
      expect(count("/api/replay/rec-new")).toBeGreaterThan(0);
      // Page speed lost nothing: both pages arrived.
      const speed = got.filter((g) => g.includes('"type":"speed"')).flatMap((g) => JSON.parse(g.slice(12)).pages.map((p: { href: string }) => new URL(p.href).pathname));
      expect(speed).toEqual([path, "/next"]);
      await closed();
    }
  }, 90_000);

  it("the same when the no comes before the script, and Google's default isn't one", async () => {
    await open("/queue", "", false);
    await use();
    expect(optional().map((g) => /"type":"(\w+)"/.exec(g)?.[1])).toEqual(["speed"]);
    await closed();
    await open("/google-denied", "", false);
    await use();
    expect(optional().map((g) => /"type":"(\w+)"/.exec(g)?.[1])).toEqual(["speed"]);
    await closed();
    await open("/google-default", "", false);
    await running();
  }, 40_000);

  it("changes nothing for a visitor whose consent stays", async () => {
    await open();
    await running();
    await use();
    expect(at("/api/replay")).toHaveLength(1);
    expect(count("/api/replay/rec-old")).toBeGreaterThan(0);
    expect(at("/api/heat").length).toBeGreaterThan(1);
    expect(got.some((g) => g.includes('"type":"speed"') && g.includes("session-0001"))).toBe(true);
  }, 20_000);
});
