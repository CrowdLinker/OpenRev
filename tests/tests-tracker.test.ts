// script.tests.js with the real tracker: which tests it says were seen, how often, and what it keeps.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { placeOf } from "../src/shared/tests";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const build = (file: string, consent = false, cookieless = false) =>
  buildSync({
    entryPoints: [`src/tracker/${file}.ts`],
    bundle: true,
    write: false,
    format: "iife",
    target: ["es2017"],
    minify: true,
    legalComments: "none",
    define: file === "script" ? { __HASH_MODE__: "false", __COOKIELESS__: String(cookieless), __CONSENT__: String(consent) } : {},
  }).outputFiles![0].text;

it("stays small", () => {
  // Raise this only on purpose: every visitor of a page with a test loads it.
  expect(gzipSync(build("tests"), { level: 9 }).length).toBeLessThanOrEqual(1150);
});

interface Sent {
  type: string;
  tests: Record<string, string | null>;
  ago: number;
  late?: number;
  visitorId: string | null;
  sessionId: string;
}

async function newVisitor(browser: Browser, files: Record<string, string>) {
  const v = { page: undefined as unknown as Page, body: "", events: [] as string[], asked: [] as string[] };
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const path = new URL(req.url!, "http://x").pathname;
      v.asked.push(path);
      if (path === "/api/events") {
        v.events.push(text);
        return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, load: ["tests"] }));
      }
      if (files[path]) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(files[path]);
      const script = path === "/consent" ? "script.consent" : path === "/cookieless" ? "script.cookieless" : "script";
      res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><title>Shop</title><main>${v.body}</main><script src="/js/${script}.js" data-website-id="site" data-allow-localhost="true"></script>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async (path = "/", init = "") => {
    if (!v.page) {
      const context = await browser.newContext({ userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
      await context.addInitScript(() => Object.defineProperty(navigator, "webdriver", { value: false }));
      if (init) await context.addInitScript(init);
      v.page = await context.newPage();
    }
    await v.page.goto(base + path);
    await v.page.waitForFunction("window.openrev && window.openrev.pages.length", undefined, { timeout: 8000 });
  };
  const ready = () => v.page.waitForFunction("window.openrev.tests", undefined, { timeout: 8000 });
  const sent = () => v.events.map((e) => JSON.parse(e) as Sent).filter((e) => e.type === "tests");
  const arrived = (n = 1) => vi.waitFor(() => expect(sent()).toHaveLength(n), { timeout: 8000 });
  const wait = (ms = 700) => v.page.waitForTimeout(ms);
  const end = async () => {
    await v.page?.context().close();
    server.close();
  };
  return Object.assign(v, { base, open, ready, sent, arrived, wait, end });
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
const SEEN = `window.openrevTests = { seen: [["headline", "original"]] };`;
const NOTE = `dispatchEvent(new CustomEvent("openrev", { detail: { type: "test", value: "x" } }))`;

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("which tests a visitor saw", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    files["/js/script.js"] = build("script");
    files["/js/script.consent.js"] = build("script", true);
    files["/js/script.cookieless.js"] = build("script", false, true);
    files["/js/script.tests.js"] = build("tests");
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(() => browser?.close());

  test.concurrent("comes from the page and from code, in one request, and once per visit", async ({ v }) => {
    v.body = `<h1 data-openrev-test="pricing:new">Hi</h1><p data-openrev-test="plain">x</p><p data-openrev-test="Not a key:new">x</p>`;
    await v.open("/", SEEN);
    await v.arrived();
    const [{ tests, ago, late, visitorId }] = v.sent();
    expect(tests).toEqual({ headline: "original", pricing: "new", plain: null });
    expect(ago).toBeGreaterThan(0);
    expect(ago).toBeLessThan(8000);
    expect(late).toBeUndefined();
    // What it keeps can't tell who they are.
    const kept = await v.page.evaluate(`sessionStorage.openrev_tests`);
    expect(JSON.parse(kept as string)).toEqual(Object.fromEntries(["headline", "pricing", "plain"].map((key) => [key, placeOf(key, visitorId!)])));
    await v.open("/second");
    await v.ready();
    await v.wait();
    expect(v.sent()).toHaveLength(1);
  });

  test.concurrent("comes later too, from a part of the page or from code", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.wait();
    expect(v.sent()).toEqual([]);
    await v.page.evaluate(`document.querySelector("main").innerHTML = '<b data-openrev-test="pricing:new">x</b>'`);
    await v.arrived();
    await v.page.evaluate(`window.openrevTests = { seen: [["headline", "new"]] }; ${NOTE}`);
    await v.arrived(2);
    await v.page.evaluate(`document.querySelector("b").setAttribute("data-openrev-test", "other:original")`);
    await v.arrived(3);
    expect(v.sent().map((s) => [s.tests, s.ago])).toEqual([[{ pricing: "new" }, 0], [{ headline: "new" }, 0], [{ other: "original" }, 0]]);
  });

  test.concurrent("says once that the versions came too late", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.page.evaluate(`window.openrevTests = { seen: [], late: 1 }; ${NOTE}`);
    await v.arrived();
    await v.page.evaluate(NOTE);
    await v.wait();
    expect(v.sent()).toMatchObject([{ late: 1, tests: {} }]);
  });

  test.concurrent("doesn't say it again on the visit's next pages", async ({ v }) => {
    await v.open("/", `window.openrevTests = { seen: [], late: 2 };`);
    await v.ready();
    await v.wait();
    expect(v.sent()).toEqual([]);
  });

  test.concurrent("isn't said of someone who asks not to be tracked", async ({ v }) => {
    await v.open("/", `${SEEN} Object.defineProperty(navigator, "globalPrivacyControl", { value: true });`);
    await v.wait(1500);
    expect(v.asked).toContain("/js/script.tests.js");
    expect(v.sent()).toEqual([]);
    expect(await v.page.evaluate("sessionStorage.openrev_tests")).toBeUndefined();
  });

  test.concurrent("goes on after consent, and stops with it", async ({ v }) => {
    const consent = (yes: boolean) => v.page.evaluate((y) => (window as unknown as { openrev: (...a: unknown[]) => void }).openrev("consent", y), yes);
    await v.open("/consent", SEEN);
    await v.arrived();
    expect(v.sent()[0].visitorId).toBeNull();
    // The visit's id is theirs now, so there's nothing new.
    await consent(true);
    await v.page.evaluate(NOTE);
    await v.wait();
    expect(v.sent()).toHaveLength(1);
    // The page still shows the version of the visit that had consent. The next page is another visit's.
    await consent(false);
    await v.page.evaluate(NOTE);
    await v.wait();
    expect(v.sent()).toHaveLength(1);
    await v.open("/consent");
    await v.arrived(2);
    expect(v.sent()[1].visitorId).toBeNull();
    expect(v.sent()[1].sessionId).not.toBe(v.sent()[0].sessionId);
  });

  test.concurrent("counts each visit without cookies, whatever cookie is left from before", async ({ v }) => {
    await v.open("/cookieless", `${SEEN} document.cookie = "openrev_visitor_id=visitor-from-before";`);
    await v.arrived();
    await v.page.evaluate("sessionStorage.openrev_session_id_t = 1");
    await v.open("/cookieless");
    await v.arrived(2);
    const [one, two] = v.sent();
    expect([one.visitorId, two.visitorId]).toEqual([null, null]);
    expect(two.sessionId).not.toBe(one.sessionId);
  });

  test.concurrent("waits for the first pageview of a new visit in an open tab", async ({ v }) => {
    await v.open("/cookieless", SEEN);
    await v.arrived();
    // They look at another tab for an hour and come back. The visit starts after 3 seconds.
    await v.page.evaluate(`{
      const look = (state) => { Object.defineProperty(document, "visibilityState", { value: state, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); };
      look("hidden");
      const now = Date.now;
      Date.now = () => now() + 3600000;
      look("visible");
    }`);
    await v.page.waitForFunction("window.openrev.pages.length === 2", undefined, { timeout: 8000 });
    await v.page.evaluate(NOTE);
    await v.arrived(2);
    expect(v.sent()[1].ago).toBeGreaterThanOrEqual(1000);
    expect(v.sent()[1].sessionId).not.toBe(v.sent()[0].sessionId);
  });

  test.concurrent("works where the browser keeps nothing", async ({ v }) => {
    await v.open("/", `${SEEN} Object.defineProperty(window, "sessionStorage", { get() { throw new Error("no"); } });`);
    await v.arrived();
    await v.page.evaluate(NOTE);
    await v.wait();
    expect(v.sent()).toHaveLength(1);
  });
});
