// script.errors.js with the real tracker on a real broken page: what's sent of its errors, what isn't, and when.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const build = (file: string, consent = false) =>
  buildSync({
    entryPoints: [`src/tracker/${file}.ts`],
    bundle: true,
    write: false,
    format: "iife",
    target: ["es2017"],
    minify: true,
    legalComments: "none",
    define: file === "script" ? { __HASH_MODE__: "false", __COOKIELESS__: "false", __CONSENT__: String(consent) } : {},
  }).outputFiles![0].text;

it("stays small", () => {
  // Raise this only on purpose: every visitor of a website that has it on loads it. 300 bytes are the list of ads and analytics.
  expect(gzipSync(build("errors"), { level: 9 }).length).toBeLessThanOrEqual(1700);
});

interface Sent {
  type: string;
  href: string;
  sessionId: string;
  left: number;
  errors: { kind: string; message: string; file: string; line?: number }[];
}

const SHOP = `
function pay(cart) {
  return cart.total.toFixed(2);
}
window.fail = (text) => setTimeout(() => { throw new Error(text); });
window.reject = (reason) => void Promise.reject(reason);
window.add = (tag, props) => document.body.append(Object.assign(document.createElement(tag), props));
document.getElementById("pay").onclick = () => pay({});
`;

/** A visitor with a browser context and a server of their own. */
async function newVisitor(browser: Browser, files: Record<string, string>) {
  const v = { page: undefined as unknown as Page, load: ["errors"], events: [] as string[], asked: [] as string[] };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = new URL(req.url!, "http://x").pathname;
      const raw = Buffer.concat(chunks);
      v.asked.push(path);
      if (path === "/api/events") {
        v.events.push((raw[0] === 0x1f ? gunzipSync(raw) : raw).toString());
        return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, load: v.load }));
      }
      if (files[path]) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(files[path]);
      if (path.startsWith("/missing")) return void res.writeHead(404).end();
      const script = path === "/consent" ? "script.consent" : "script";
      res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><title>Shop</title><button id="pay">Pay</button><script src="/shop.js"></script><script src="/js/${script}.js" data-website-id="site" data-allow-localhost="true"></script>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async (path = "/checkout", init = "", cookies: [string, string][] = []) => {
    const context = await browser.newContext({ userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
    if (cookies.length) await context.addCookies(cookies.map(([name, value]) => ({ name, value, url: base })));
    await context.addInitScript(() => Object.defineProperty(navigator, "webdriver", { value: false }));
    if (init) await context.addInitScript(init);
    v.page = await context.newPage();
    await v.page.goto(base + path);
  };
  /** The file runs. */
  const ready = () => v.page.waitForFunction("window.openrev && window.openrev.errors", undefined, { timeout: 8000 });
  const run = (code: string) => v.page.evaluate(`void (${code})`);
  const sent = () => v.events.map((e) => JSON.parse(e) as Sent).filter((e) => e.type === "errors");
  const arrived = (n = 1) => vi.waitFor(() => expect(sent()).toHaveLength(n), { timeout: 8000 });
  const wait = (ms = 1600) => v.page.waitForTimeout(ms);
  const end = async () => {
    await v.page?.context().close();
    server.close();
  };
  return Object.assign(v, { base, open, ready, run, sent, arrived, wait, end });
}

const test = it.extend<{ v: Awaited<ReturnType<typeof newVisitor>> }>({
  v: async ({}, use) => {
    const v = await newVisitor(browser, files);
    await use(v);
    await v.end();
  },
});
let browser: Browser;
const files: Record<string, string> = { "/shop.js": SHOP };

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("errors on a broken page", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    files["/js/script.js"] = build("script");
    files["/js/script.consent.js"] = build("script", true);
    files["/js/script.errors.js"] = build("errors");
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(() => browser?.close());

  test.concurrent("sends what broke, with its file and line, in one request", async ({ v }) => {
    await v.open("/checkout?email=ann@example.com");
    await v.ready();
    await v.page.click("#pay");
    await v.page.click("#pay");
    await v.run(`reject(new TypeError("No cart"))`);
    await v.run(`reject("Card declined")`);
    await v.run(`add("script", { src: "/missing/app.js?token=secret" })`);
    await v.run(`add("link", { rel: "stylesheet", href: "/missing/app.css" })`);
    // Images and what the page logs are no errors here.
    await v.run(`add("img", { src: "/missing/a.png" })`);
    await v.run(`console.error("logged")`);
    await v.arrived();
    const [{ href, errors, left, sessionId }] = v.sent();
    expect([href, left]).toEqual([`${v.base}/checkout`, 0]);
    expect(sessionId).toMatch(/^[\w-]{8,}$/);
    expect(errors.map((e) => [e.kind, e.message, e.file.replace(v.base, "")])).toEqual(
      expect.arrayContaining([
        ["error", "TypeError: Cannot read properties of undefined (reading 'toFixed')", expect.stringMatching(/\/shop\.js$/)],
        ["error", "TypeError: No cart", expect.any(String)],
        ["error", "Card declined", ""],
        ["script", "", expect.stringMatching(/\/missing\/app\.js$/)],
        ["style", "", expect.stringMatching(/\/missing\/app\.css$/)],
      ]),
    );
    expect(errors).toHaveLength(5);
    expect(errors[0].line).toBe(3);
    expect(JSON.stringify(v.sent())).not.toMatch(/secret|ann@|visitorId|logged/);
  });

  test.concurrent("takes personal data out before anything leaves the browser", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.run(`fail("No account for ann.lee@example.com, order 123456789, customer cus_Nabc123Xyz at /reset?token=letmein")`);
    await v.run(`setTimeout(() => JSON.parse('{"name": John Smith}'))`);
    await v.arrived();
    const text = JSON.stringify(v.sent());
    expect(text).toContain("No account for [email], order [number], customer [id] at /reset");
    // Not letters that a random session id can have.
    expect(text).not.toMatch(/ann\.lee|123456789|cus_N|letmein|John|Smith/);
  });

  test.concurrent("sends ten per page load, and says how many more there were", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.run(`"abcdefghijklm".split("").forEach((c) => fail("in " + c))`);
    await v.arrived();
    expect([v.sent()[0].errors.length, v.sent()[0].left]).toEqual([10, 3]);
    await v.run(`fail("later")`);
    await v.arrived(2);
    expect([v.sent()[1].errors.length, v.sent()[1].left]).toEqual([0, 1]);
  });

  test.concurrent("sends the payment script that didn't load, also after ten blocked ads and analytics", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.page.route(/^https:/, (route) => route.abort("blockedbyclient"));
    await v.run(`"abcdefghijkl".split("").forEach((c) => add("script", { src: "https://www.googletagmanager.com/" + c + ".js" }))`);
    await v.run(`add("script", { src: "https://connect.facebook.net/en_US/fbevents.js" })`);
    await v.wait();
    expect(v.sent()).toEqual([]);
    await v.run(`add("script", { src: "https://js.stripe.com/v3/" })`);
    await v.arrived();
    expect([v.sent()[0].errors, v.sent()[0].left]).toEqual([[expect.objectContaining({ kind: "script", file: "https://js.stripe.com/v3/" })], 0]);
  });

  test.concurrent("stops when a page makes up new errors all the time", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.run(`Array.from({ length: 150 }, (_, i) => fail("in " + String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))))`);
    await v.arrived();
    expect([v.sent()[0].errors.length, v.sent()[0].left]).toEqual([10, 90]);
    await v.run(`fail("one more")`);
    await v.wait();
    expect(v.sent()).toHaveLength(1);
  });

  test.concurrent("leaves out browser extensions and errors without details", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.run(`dispatchEvent(new ErrorEvent("error", { message: "TypeError: x", filename: "chrome-extension://abc/x.js", lineno: 1 }))`);
    await v.run(`dispatchEvent(new ErrorEvent("error", { message: "Script error.", filename: "", lineno: 0 }))`);
    await v.run(`dispatchEvent(new ErrorEvent("error", { message: "ResizeObserver loop completed with undelivered notifications." }))`);
    await v.run(`reject()`);
    await v.run(`reject({ email: "ann@example.com" })`);
    await v.wait();
    expect(v.sent()).toEqual([]);
  });

  test.concurrent("names the page it happened on in a single-page app, and sends what's left when the page closes", async ({ v }) => {
    await v.open("/cart");
    await v.ready();
    await v.run(`history.pushState(null, "", "/checkout?id=1")`);
    await vi.waitFor(() => expect(v.events.filter((e) => e.includes('"pageview"'))).toHaveLength(2));
    await v.run(`fail("On checkout")`);
    await v.wait(100);
    await v.page.goto("about:blank");
    await v.arrived();
    expect([v.sent()[0].href, v.sent()[0].errors[0].message]).toEqual([`${v.base}/checkout`, "Error: On checkout"]);
  });

  test.concurrent("isn't loaded when the server doesn't name it", async ({ v }) => {
    v.load = [];
    await v.open();
    await v.wait();
    await v.page.click("#pay");
    await v.wait();
    expect(v.asked.filter((a) => a.includes("errors"))).toEqual([]);
    expect(v.sent()).toEqual([]);
  });

  test.concurrent.for(["doNotTrack", "globalPrivacyControl"])("sends nothing with %s", async (name, { v }) => {
    await v.open("/checkout", `Object.defineProperty(navigator, "${name}", { value: ${name === "doNotTrack" ? '"1"' : "true"} })`);
    await v.wait();
    await v.page.click("#pay");
    await v.wait();
    expect(v.sent()).toEqual([]);
  });

  test.concurrent("doesn't send what happened before consent was withdrawn", async ({ v }) => {
    await v.open("/consent", "", [["openrev_consent", "1"], ["openrev_visitor_id", "visitor-0001"], ["openrev_session_id", "session-0001"]]);
    await v.ready();
    await v.run(`dispatchEvent(new ErrorEvent("error", { message: "Before" }))`);
    await v.run(`openrev("consent", false)`);
    await v.wait();
    expect(JSON.stringify(v.sent())).not.toMatch(/Before|session-0001/);
  });

  test.concurrent("keeps nothing in the browser", async ({ v }) => {
    await v.open("/consent");
    await v.ready();
    await v.page.click("#pay");
    await v.arrived();
    expect(await v.page.evaluate("JSON.stringify([{ ...sessionStorage }, { ...localStorage }])")).not.toMatch(/toFixed|shop\.js/);
    expect(await v.page.context().cookies()).toEqual([]);
  });
});
