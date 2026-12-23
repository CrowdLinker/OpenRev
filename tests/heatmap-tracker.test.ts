// The heatmap's tracker file in a real browser: which places it names, what counts as in anger or in vain, and that no text leaves.
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { byElement, reached } from "../src/dashboard/lib/heat";
import { isTarget } from "../src/server/services/heatmap";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const bundle = (entry: string, globalName?: string) => buildSync({ entryPoints: [entry], bundle: true, write: false, format: "iife", globalName, target: ["es2017"], minify: true }).outputFiles[0].text;

interface Summary {
  sessionId: string;
  view: string;
  href: string;
  hash: boolean;
  depth: number;
  click: [string, number][];
  rage: [string, number][];
  dead: [string, number][];
}

describe("the numbers beside a heatmap", () => {
  const depth = [
    { kind: "depth", target: "10", all: 1, buyers: 1 },
    { kind: "depth", target: "5", all: 3, buyers: 0 },
  ];
  it("says which share saw each tenth of the page", () => {
    expect(reached(depth, "all")).toEqual([1, 1, 1, 1, 1, 0.25, 0.25, 0.25, 0.25, 0.25]);
    expect(reached(depth, "buyers")).toEqual(Array(10).fill(1));
    expect(reached([], "all")).toEqual(Array(10).fill(0));
  });
  it("adds up the parts of an element", () => {
    const at = (target: string, all: number) => ({ kind: "click", target, all });
    expect(byElement([at("#a@0.0/2.1", 4), at("#b@0.0/1.1", 5), at("#a@1.0/2.1", 3)], "all")).toEqual([{ target: "#a@0.0/2.1", n: 7 }, { target: "#b@0.0/1.1", n: 5 }]);
  });
});

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("the heatmap file", () => {
  let browser: Browser;
  let server: Server;
  let base: string;
  let html = "";
  let sent: Summary[] = [];
  let pictures: string[] = [];
  let answer: unknown = null;
  let page: Page;
  const files: Record<string, string> = {};

  beforeAll(async () => {
    files["/heatmap.js"] = bundle("src/tracker/heatmap.ts");
    files["/recorder.js"] = bundle("src/tracker/replay.ts");
    files["/heat.js"] = bundle("src/dashboard/lib/heat.ts", "heat");
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const { pathname } = new URL(req.url!, "http://x");
        const body = Buffer.concat(chunks);
        if (pathname === "/api/heat") sent.push(JSON.parse(body.toString()) as Summary);
        else if (pathname.startsWith("/api/heat/")) pictures.push(`${pathname.slice(10)} ${gunzipSync(body).toString()}`);
        const file = files[pathname];
        res.writeHead(200, { "Content-Type": file ? "text/javascript" : pathname.startsWith("/api/") ? "application/json" : "text/html" });
        res.end(file ?? (pathname === "/api/replay" ? JSON.stringify(answer) : pathname.startsWith("/api/") ? "{}" : html));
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
    await page?.context().close();
    [sent, pictures, answer] = [[], [], null];
  });

  const open = async (body: string, opts: { path?: string; init?: string; file?: string; head?: string } = {}) => {
    html = `<!doctype html><html><head><title>Shop</title><style>body{margin:0}</style>${opts.head ?? ""}</head><body>${body}</body></html>`;
    page = await (await browser.newContext({ viewport: { width: 800, height: 500 } })).newPage();
    await page.addInitScript(`window.openrev = { api: "${base}/api/events", pages: [[location.href, 1, "session-1", "visible"]] };
      window.tell = (type, value) => dispatchEvent(new CustomEvent("openrev", { detail: { type, value } }));
      window.go = (path) => { history.pushState(null, "", path); openrev.pages.push([location.href, 1, "session-1", "visible"]); tell("pageview", location.href); };
      ${opts.init ?? ""}`);
    await page.goto(base + (opts.path ?? "/"));
    await page.addScriptTag({ url: opts.file ?? "/heatmap.js" });
  };
  /** Leaves the page and gives what came of it. */
  const leave = async (views = 1) => {
    await page.goto("about:blank");
    await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(views));
    return sent;
  };

  it("names places that are found again, whatever the page is made of, and sends no text", async () => {
    await open(`
      <form id="f"><input name="id" value="secret"><button type="button">Secret one</button><button type="button" class="t">Secret two</button></form>
      <div id="order-48151"><a class="t" href="#x">Secret order</a></div>
      <my-card><p>a</p><p class="t">Secret text</p></my-card>
      <svg class="t" width="90" height="90"><g><circle cx="45" cy="45" r="40"/></g></svg>
      <div id="twice"><b>x</b></div><div id="twice"><b class="t">Secret twice</b></div>`);
    const targets = page.locator(".t");
    for (let i = 0; i < (await targets.count()); i++) await targets.nth(i).click();
    const [view] = await leave();
    expect(view).toMatchObject({ sessionId: "session-1", href: `${base}/`, hash: false, depth: 10 });
    expect(view.click).toHaveLength(5);
    for (const [target, n] of view.click) expect([target, isTarget(target), n]).toEqual([target, true, 1]);
    expect(JSON.stringify(sent)).not.toMatch(/secret|48151/i);
    // The dashboard finds the very elements that were clicked.
    await page.goto(base);
    await page.addScriptTag({ url: "/heat.js" });
    const found = await page.evaluate((list) => {
      const { elementAt } = (window as unknown as { heat: { elementAt: (d: Document, t: string) => Element | null } }).heat;
      const all = [...document.querySelectorAll(".t")];
      return list.map((t) => all.indexOf(elementAt(document, t)!));
    }, view.click.map(([t]) => t));
    expect(found).toEqual([0, 1, 2, 3, 4]);
  });

  it("tells which part of a big element was clicked", async () => {
    await open(`<div id="hero" style="width:800px;height:400px"></div>`);
    await page.mouse.click(10, 10);
    await page.mouse.click(790, 390);
    await page.mouse.click(790, 391);
    const [view] = await leave();
    expect(view.click).toEqual([["#hero@0.0/8.8", 1], ["#hero@7.7/8.8", 2]]);
  });

  it("knows how far down the page was seen, also when it scrolls inside an element", async () => {
    await open(`<div style="height:5000px"></div>`);
    await page.evaluate(() => scrollTo(0, 2000));
    await page.waitForTimeout(100);
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForTimeout(100);
    expect((await leave())[0].depth).toBe(5);
    await page.context().close();
    sent = [];
    await open(`<div id="app" style="height:500px;overflow:auto"><div style="height:5000px"></div></div>`);
    await page.evaluate(() => document.getElementById("app")!.scrollTo(0, 2500));
    await page.waitForTimeout(100);
    expect((await leave())[0].depth).toBe(6);
  });

  it("tells clicks in anger and in vain from those that did something", async () => {
    await open(`<button id="dead">a</button><button id="works" onclick="this.append('!')">b</button><p id="text">plain</p>`);
    for (let i = 0; i < 4; i++) await page.click("#dead");
    await page.waitForTimeout(2700);
    await page.click("#works");
    await page.waitForTimeout(2700);
    await page.click("#text");
    await page.waitForTimeout(2700);
    const [view] = await leave();
    expect(view.rage).toEqual([["#dead@0.0/1.1", 1]]);
    expect(view.dead).toEqual([["#dead@0.0/1.1", 4]]);
    expect(view.click.map(([t]) => t.split("@")[0])).toEqual(["#dead", "#works", "#text"]);
  }, 20_000);

  it("counts each page of an app on its own, and stops when consent changes", async () => {
    await open(`<button id="a">a</button>`, { path: "/one/" });
    await page.click("#a");
    await page.evaluate(() => (window as unknown as { go: (p: string) => void }).go("/two"));
    await page.click("#a");
    await page.click("#a");
    await page.evaluate(() => (window as unknown as { go: (p: string) => void }).go("/#/three"));
    const views = await leave(3);
    expect(views.map((v) => [v.href.replace(base, ""), v.hash, v.click[0]?.[1]])).toEqual([["/one", false, 1], ["/two", false, 2], ["/#/three", true, undefined]]);
    expect(new Set(views.map((v) => v.view)).size).toBe(3);
    await page.context().close();
    sent = [];
    await open(`<button id="a">a</button>`);
    await page.click("#a");
    await page.evaluate(() => (window as unknown as { tell: (t: string, v: boolean) => void }).tell("consent", false));
    await page.click("#a");
    await page.goto("about:blank");
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
  });

  it("measures nobody who opted out, and no page twice", async () => {
    await open(`<button id="a">a</button>`, { init: `Object.defineProperty(navigator, "globalPrivacyControl", { value: true });` });
    await page.click("#a");
    await page.goto("about:blank");
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
    await page.context().close();
    await open(`<button id="a">a</button>`);
    await page.addScriptTag({ url: "/heatmap.js" });
    await page.click("#a");
    await leave();
    await new Promise((done) => setTimeout(done, 200));
    expect(sent.map((v) => v.click)).toEqual([[["#a@0.0/1.1", 1]]]);
  });

  it("takes a picture with everything hidden, and records nothing else", async () => {
    const id = "11111111-0000-4000-8000-000000000001";
    answer = { ok: false, reason: "off", picture: id, maskText: "personal", mask: [".name"], block: ["#chat"], unmask: [], excludedPaths: [] };
    const body = `<h1>Welcome</h1><p>jane@example.com, order 48151</p><p class="name">Jane Roe</p><div id="chat">secret-chat</div><input value="secret-typed"><button id="a">Go</button>`;
    await open(body, { file: "/recorder.js" });
    await vi.waitFor(() => expect(pictures).toHaveLength(1), { timeout: 8000 });
    await page.click("#a");
    await page.evaluate(() => document.body.append("later"));
    await page.goto("about:blank");
    await new Promise((done) => setTimeout(done, 300));
    expect(pictures).toHaveLength(1);
    expect(pictures[0]).toMatch(new RegExp(`^${id} .*Welcome`));
    expect(pictures[0]).not.toMatch(/jane|48151|secret|later/i);
    expect(sent).toEqual([]);
    // An excluded page isn't pictured, also when the server didn't know.
    await page.context().close();
    pictures = [];
    answer = { ...(answer as object), excludedPaths: ["/account/*"] };
    await open(body, { file: "/recorder.js", path: "/account/me" });
    await page.waitForTimeout(3500);
    expect(pictures).toEqual([]);
  }, 25_000);
});
