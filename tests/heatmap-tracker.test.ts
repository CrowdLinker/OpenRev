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
import { withoutTimes } from "./helpers";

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
  let asked: string[] = [];
  /** Parts of recordings. */
  let parts: string[] = [];
  let answer: unknown = null;
  const RULES = { ok: true, hide: [] as string[], excludedPaths: [] as string[] };
  let rules: object = RULES;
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
        const summary = pathname === "/api/heat" && (JSON.parse(body.toString()) as Summary);
        if (summary && summary.view) sent.push(summary);
        if (summary && !summary.view) return void (res.writeHead(200, { "Content-Type": "application/json" }), res.end(JSON.stringify(rules)));
        if (pathname.startsWith("/api/heat/")) pictures.push(`${pathname.slice(10)} ${gunzipSync(body).toString()}`);
        if (pathname.startsWith("/api/replay/")) parts.push(`${req.url} ${(body[0] === 0x1f ? gunzipSync(body) : body).toString()}`);
        if (pathname === "/api/replay") asked.push(JSON.parse(body.toString()).href);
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
    [sent, pictures, asked, parts, answer, rules] = [[], [], [], [], null, RULES];
  });

  const open = async (body: string, opts: { path?: string; init?: string; file?: string; head?: string } = {}) => {
    html = `<!doctype html><html><head><title>Shop</title><style>body{margin:0}</style>${opts.head ?? ""}</head><body>${body}</body></html>`;
    page = await (await browser.newContext({ viewport: { width: 800, height: 500 } })).newPage();
    await page.addInitScript(`window.openrev = { api: "${base}/api/events", pages: [[location.href, 1, "session-1", "visible"]] };
      window.tell = (type, value) => { if (type === "consent" && !value) openrev.dropped = openrev.pages.length; if (type === "consent") openrev.denied = !value; dispatchEvent(new CustomEvent("openrev", { detail: { type, value } })); };
      window.go = (path) => { history.pushState(null, "", path); openrev.pages.push([location.href, performance.now(), "session-1", "visible"]); tell("pageview", location.href); };
      ${opts.init ?? ""}`);
    await page.goto(base + (opts.path ?? "/"));
    const ready = opts.file ? null : page.waitForResponse((res) => res.url().endsWith("/api/heat"), { timeout: 1500 }).catch(() => null);
    const before = asked.length;
    await page.addScriptTag({ url: opts.file ?? "/heatmap.js" });
    await ready;
    // The recorder has its answer then: tests change it for the next question.
    if (opts.file) await vi.waitFor(() => expect(asked.length).toBeGreaterThan(before), { timeout: 5000 });
    await page.waitForTimeout(50);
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
    expect(withoutTimes(JSON.stringify(sent))).not.toMatch(/secret|48151/i);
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

  it("knows what scrolls: not a strip in a long page, and an app's own part before anyone scrolls it", async () => {
    const depth = async (body: string, act?: string) => {
      sent = [];
      await open(body);
      if (act) await page.evaluate(act);
      await page.waitForTimeout(100);
      const [view] = await leave();
      await page.context().close();
      return view.depth;
    };
    const app = `<div id="app" style="height:500px;overflow:auto"><div style="height:5000px"></div></div>`;
    expect(await depth(app)).toBe(1);
    const strip = `<div id="strip" style="height:400px;overflow:auto"><div style="width:5000px;height:300px"></div></div><div style="height:4600px"></div>`;
    expect(await depth(strip, `document.getElementById("strip").scrollTo(900, 0)`)).toBe(1);
    expect(await depth(strip, `document.getElementById("strip").scrollTo(900, 0); scrollTo(0, 2000)`)).toBe(5);
    // The next page of an app is measured a moment later, in the part that was scrolled meanwhile.
    await open(app);
    sent = [];
    await page.evaluate(`go("/two"); setTimeout(() => document.getElementById("app").scrollTo(0, 2500), 200)`);
    await page.waitForTimeout(1300);
    expect((await leave(2)).map((v) => v.depth)).toEqual([1, 6]);
  }, 20_000);

  it("says of a component only that it was clicked, and sees what a click does inside it", async () => {
    const make = `for (const [id, mode] of [["pin-pad", "closed"], ["plain", "open"]]) {
      const root = document.getElementById(id).attachShadow({ mode });
      root.innerHTML = '<div data-openrev-mask><button>1</button><button>2</button></div><button class="works">x</button><p></p>';
      root.querySelector(".works").onclick = () => (root.querySelector("p").textContent += "!");
    }`;
    await open(`<pin-pad id="pin-pad" style="display:block;width:400px;height:100px"></pin-pad><div id="plain" style="width:400px;height:100px"></div>`);
    await page.evaluate(make);
    await page.click("#plain [data-openrev-mask] button:nth-child(2)");
    await page.click("#plain .works");
    await page.mouse.click(12, 12);
    await page.mouse.click(40, 12);
    await page.waitForTimeout(2700);
    const [view] = await leave();
    expect(view.click).toEqual([["#plain@0.0/1.1", 2], ["#pin-pad@0.0/1.1", 2]]);
    // The key that did nothing, not the button that changed the component.
    expect(view.dead.filter(([t]) => t.startsWith("#plain"))).toEqual([]);
  }, 20_000);

  it("counts a click it can't name exactly for the part around it", async () => {
    await open(`<div id="deep">${"<div>".repeat(40)}<b class="t">x</b>${"</div>".repeat(40)}</div><div id="odd"><my_part-x><i class="t">y</i></my_part-x></div>`);
    for (const at of ["#deep .t", "#odd .t"]) await page.click(at);
    const [view] = await leave();
    expect(view.click.map(([t, n]) => [isTarget(t), t.split(">")[0].split("@")[0], n])).toEqual([[true, "#deep", 1], [true, "#odd", 1]]);
  });

  it("starts anew with quick clicks on the next page of an app", async () => {
    await open(`<button id="a">a</button>`);
    await page.click("#a");
    await page.click("#a");
    await page.evaluate(`go("/two")`);
    await page.click("#a");
    expect((await leave(2)).map((v) => v.rage)).toEqual([[], []]);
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

  it("says nothing about where in a hidden part was clicked", async () => {
    rules = { ...RULES, hide: ["#pin2", ".name"] };
    const keys = [1, 2, 3, 4].map((n) => `<button type="button">${n}</button>`).join("");
    await open(`<div id="pin" data-openrev-block>${keys}</div><div id="pin2">${keys}</div><p class="name">Jane <b>Roe</b></p><div data-openrev-mask><i>x</i></div>`);
    for (const at of ["#pin button:nth-child(4)", "#pin button:nth-child(2)", "#pin2 button:nth-child(3)", "#pin2 button:nth-child(1)", ".name b", "[data-openrev-mask] i"]) await page.click(at);
    expect((await leave())[0].click).toEqual([["#pin@0.0/1.1", 2], ["#pin2@0.0/1.1", 2], ["body>p:nth-of-type(1)@0.0/1.1", 1], ["body>div:nth-of-type(3)@0.0/1.1", 1]]);
    // A rule that can't be used, or no answer: nobody is measured.
    for (const answer of [{ ...RULES, hide: ["a:::b"] }, { ok: false }, {}]) {
      await page.context().close();
      [sent, rules] = [[], answer];
      await open(`<button id="a">a</button>`);
      await page.click("#a");
      await page.goto("about:blank");
      await page.waitForTimeout(200);
      expect([answer, sent]).toEqual([answer, []]);
    }
  });

  it("measures an app's page when it's there, and never an excluded one", async () => {
    rules = { ...RULES, excludedPaths: ["/account/*"] };
    await open(`<div id="app" style="height:5000px"></div>`);
    await page.evaluate(() => scrollTo(0, 4000));
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      const w = window as unknown as { go: (p: string) => void };
      w.go("/two");
      const app = document.getElementById("app")!;
      app.style.height = "100px";
      setTimeout(() => (app.style.height = "9000px"), 400);
    });
    await page.waitForTimeout(1300);
    await page.evaluate(() => (window as unknown as { go: (p: string) => void }).go("/account/me"));
    await page.click("#app");
    await page.evaluate(() => (window as unknown as { go: (p: string) => void }).go("/three"));
    const views = await leave(3);
    expect(views.map((v) => [v.href.replace(base, ""), v.depth])).toEqual([["/", 9], ["/two", 1], ["/three", 1]]);
  });

  it("says nothing of an excluded page that isn't a page view of its own", async () => {
    rules = { ...RULES, excludedPaths: ["/#/account/*"] };
    await open(`<div id="app" style="height:5000px"></div>`);
    await page.click("#app");
    await page.evaluate("location.hash = '#/account/me'");
    await page.click("#app");
    await page.evaluate(() => scrollTo(0, 4500));
    await page.waitForTimeout(100);
    const [view] = await leave();
    expect(view.click.map(([, n]) => n)).toEqual([1]);
    expect(view.depth).toBe(1);
  });

  it("stops when consent is withdrawn, also on the next pages", async () => {
    await open(`<button id="a">a</button>`);
    const tell = (value: boolean) => page.evaluate((v) => (window as unknown as { tell: (t: string, v: boolean) => void }).tell("consent", v), value);
    const go = (to: string) => page.evaluate((p) => (window as unknown as { go: (p: string) => void }).go(p), to);
    await tell(false);
    await go("/two");
    await page.click("#a");
    await tell(true);
    await go("/three");
    await page.click("#a");
    expect((await leave()).map((v) => v.href.replace(base, ""))).toEqual(["/three"]);
  });

  it("finds places on any page, whatever its fields are called and however long its text is", async () => {
    html = `<!doctype html><html><body><form id="book" name="body"><input name="children"><input name="firstElementChild"><input name="getAttribute"><input name="localName"><input name="nextElementSibling"><input name="getBoundingClientRect"><button>Book now</button></form>
      <form name="getElementById"><input name="textContent"></form><form name="defaultView"></form><form name="documentElement"></form><p id="long"></p></body></html>`;
    page = await (await browser.newContext()).newPage();
    await page.goto(base);
    const [found, ms] = await page.evaluate(async () => {
      // Read from outside, as the dashboard does.
      document.getElementById;
      const frame = Document.prototype.createElement.call(document, "iframe") as HTMLIFrameElement;
      frame.src = "/";
      const top = await (await fetch("/heat.js")).text();
      const load = new Promise((done) => (frame.onload = done));
      Element.prototype.append.call(Document.prototype.querySelector.call(document, "body")!, frame);
      await load;
      const doc = frame.contentDocument!;
      Document.prototype.getElementById.call(doc, "long")!.textContent = "word ".repeat(2_000_000);
      const heat = new Function(`${top};return heat`)() as { spotsOf: (d: Document, p: object[], k: string, w: string) => { spots: { label: string }[]; elsewhere: number } };
      const start = performance.now();
      const places = ["#book>button:nth-of-type(1)@0.0/1.1", ...Array.from({ length: 500 }, (_, i) => `body@${i % 8}.${(i >> 3) % 8}/8.8`), "#book>input:nth-of-type(99)@0.0/1.1"].map((target) => ({ kind: "click", target, all: 1 }));
      const { spots, elsewhere } = heat.spotsOf(doc, places, "click", "all");
      return [[spots.length, spots[0].label, spots[1].label.length < 60, elsewhere], performance.now() - start] as const;
    });
    expect(found).toEqual([501, "Book now", true, 1]);
    expect(ms).toBeLessThan(3000);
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
    expect(withoutTimes(pictures[0])).not.toMatch(/jane|48151|secret|later/i);
    expect([sent, parts]).toEqual([[], []]);
    // An excluded page isn't pictured, also when the server didn't know.
    await page.context().close();
    pictures = [];
    answer = { ...(answer as object), excludedPaths: ["/account/*"] };
    await open(body, { file: "/recorder.js", path: "/account/me" });
    await page.waitForTimeout(3500);
    expect(pictures).toEqual([]);
    // Nor one whose address was looked at before the rules were there.
    await page.context().close();
    answer = { ...(answer as object), ok: true, id, excludedPaths: ["/#/account/*"] };
    await open(body, { file: "/recorder.js", init: `const ask = fetch; fetch = async (...a) => { const r = await ask(...a); if (String(a[0]).endsWith("/replay")) { location.hash = "#/account/me"; await new Promise((done) => setTimeout(done, 300)); } return r; };` });
    await page.waitForTimeout(3500);
    await page.goto("about:blank");
    await new Promise((done) => setTimeout(done, 300));
    expect([pictures, parts]).toEqual([[], []]);
  }, 30_000);

  it("takes an app's picture once its new page is there", async () => {
    answer = { ok: false, reason: "off", maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] };
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(300);
    answer = { ...(answer as object), picture: "11111111-0000-4000-8000-000000000002" };
    // A new visit begins with the next page, which takes a moment to draw.
    await page.evaluate(`history.pushState(null, "", "/two"); openrev.pages.push([location.href, performance.now(), "session-2", "visible"]); tell("pageview", location.href); setTimeout(() => (document.getElementById("app").textContent = "new page"), 600)`);
    await vi.waitFor(() => expect(pictures).toHaveLength(1), { timeout: 8000 });
    expect(pictures[0]).toContain("new page");
    expect(pictures[0]).not.toContain("old page");
  }, 20_000);

  /** Goes to a page of an app that needs a picture: the tracker says so when its page view was counted. */
  const next = (path: string, text: string) =>
    page.evaluate(
      ([path, text]) => {
        const { go, tell } = window as unknown as { go: (path: string) => void; tell: (type: string, value: number) => void };
        go(path);
        setTimeout(() => tell("picture", 1), 50);
        setTimeout(() => (document.getElementById("app")!.innerHTML = text), 500);
      },
      [path, text],
    );
  const PICTURE = "11111111-0000-4000-8000-000000000003";
  const OFF = { ok: false, reason: "off", maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] as string[] };

  it("takes pictures of pages inside an app, in the same visit, and asks only for those", async () => {
    answer = OFF;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(300);
    await page.evaluate(`go("/one")`);
    await page.waitForTimeout(300);
    expect(asked).toEqual([`${base}/`]);
    answer = { ...OFF, picture: PICTURE };
    await next("/two", "second page");
    await vi.waitFor(() => expect(pictures).toHaveLength(1), { timeout: 8000 });
    await next("/three", "third page");
    await vi.waitFor(() => expect(pictures).toHaveLength(2), { timeout: 8000 });
    expect(asked).toEqual([`${base}/`, `${base}/two`, `${base}/three`]);
    expect([pictures[0], pictures[1]]).toEqual([expect.stringContaining("second page"), expect.stringContaining("third page")]);
    // One that was left before it could be copied isn't.
    await next("/four", "fourth page");
    await page.waitForTimeout(400);
    await page.evaluate(`go("/five")`);
    await page.waitForTimeout(3500);
    expect([pictures.length, parts]).toEqual([2, []]);
    // Nor was the server asked, which would have asked nobody else for a while.
    expect(asked).toHaveLength(3);
    // The next page wants one while the last is under way.
    await next("/six", "sixth page");
    await page.waitForTimeout(500);
    await next("/seven", "seventh page");
    await vi.waitFor(() => expect(pictures).toHaveLength(3), { timeout: 8000 });
    expect(pictures[2]).toContain("seventh page");
    expect(asked.slice(3)).toEqual([`${base}/seven`]);
  }, 40_000);

  it("takes them while the visit is recorded, and the recording goes on with the newest rules", async () => {
    const on = { ...OFF, ok: true, id: "rec-00000001" };
    answer = on;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(500);
    answer = { ...on, picture: PICTURE, mask: [".name"] };
    await next("/two", `second page <p class="name">Marigold</p><p id="late"></p>`);
    await vi.waitFor(() => expect(pictures).toHaveLength(1), { timeout: 8000 });
    await page.evaluate(`document.getElementById("late").textContent = "still recorded"; const p = document.createElement("p"); p.className = "name"; p.textContent = "Petunia"; document.body.append(p)`);
    await page.waitForTimeout(300);
    await page.goto("about:blank");
    await vi.waitFor(() => expect(parts.join()).toContain("still recorded"), { timeout: 5000 });
    expect(pictures[0]).toContain("second page");
    expect(pictures[0] + parts.slice(-1)).not.toContain("Petunia");
    expect(pictures[0]).not.toContain("Marigold");
    // Two pages, not three: going on isn't another one.
    expect(parts.reduce((n, p) => n + Number(/[?&]p=(-?\d+)/.exec(p)?.[1] ?? 0), 0)).toBe(2);
  }, 30_000);

  it("ends a recording when the page turned out to be excluded, and takes no picture", async () => {
    const on = { ...OFF, ok: true, id: "rec-00000001" };
    answer = on;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(500);
    answer = { ...on, picture: PICTURE, excludedPaths: ["/two"] };
    await next("/two", "second page");
    await page.waitForTimeout(3500);
    await page.evaluate(`document.body.append("after it")`);
    await page.goto("about:blank");
    await page.waitForTimeout(500);
    expect(pictures).toEqual([]);
    expect(parts.join()).not.toContain("after it");
    // The same when the server only says that it is.
    await page.context().close();
    parts = [];
    answer = on;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(500);
    answer = { ok: false, reason: "excluded" };
    await next("/two", "second page");
    await page.waitForTimeout(3500);
    await page.evaluate(`document.body.append("after it")`);
    await page.goto("about:blank");
    await page.waitForTimeout(500);
    expect([pictures, parts.join().includes("after it")]).toEqual([[], false]);
  }, 40_000);

  it("sends nothing it kept under older rules, once a page turned out to be excluded", async () => {
    const on = { ...OFF, ok: true, id: "rec-00000001" };
    answer = on;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await vi.waitFor(() => expect(parts).toHaveLength(1), { timeout: 8000 });
    await page.evaluate(`go("/one"); document.getElementById("app").textContent = "page one"`);
    await page.waitForTimeout(2500);
    answer = { ...on, picture: PICTURE, excludedPaths: ["/one"] };
    await next("/two", "second page");
    await page.waitForTimeout(3500);
    await page.goto("about:blank");
    await page.waitForTimeout(500);
    expect([pictures, parts.join().includes("page one")]).toEqual([[], false]);
  }, 30_000);

  it("takes the picture also when the visit can't be recorded any longer", async () => {
    const on = { ...OFF, ok: true, id: "rec-00000001" };
    answer = on;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(500);
    answer = { ...OFF, reason: "too_long", picture: PICTURE };
    await next("/two", "second page");
    await vi.waitFor(() => expect(pictures).toHaveLength(1), { timeout: 8000 });
  }, 20_000);

  it("begins the recording a goal asked for while a picture was under way, and still takes the picture", async () => {
    answer = { ...OFF, reason: "not_sampled" };
    await open(`<div id="app">old page</div>`, { file: "/recorder.js", init: `const ask = fetch; fetch = async (...a) => { const r = await ask(...a); if (location.pathname === "/two" && String(a[0]).endsWith("/replay") && !window.slow) { window.slow = 1; await new Promise((done) => setTimeout(done, 2500)); } return r; };` });
    await page.waitForTimeout(300);
    answer = { ...OFF, reason: "not_sampled", picture: PICTURE };
    await next("/two", "second page");
    await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 8000 });
    answer = { ...OFF, ok: true, id: "rec-00000001" };
    await page.evaluate(`tell("goal", "signup")`);
    await vi.waitFor(() => expect(pictures).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(parts.join()).toContain("second page"), { timeout: 10_000 });
  }, 40_000);

  it("begins nothing for a picture after consent was withdrawn, or once masking failed", async () => {
    const on = { ...OFF, ok: true, id: "rec-00000001" };
    answer = on;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(500);
    answer = { ...on, picture: PICTURE };
    await page.evaluate(`go("/two"); openrev.dropped = openrev.pages.length; tell("consent", false); tell("picture", 1)`);
    await page.waitForTimeout(2500);
    await page.evaluate(`document.body.append("after it")`);
    await page.goto("about:blank");
    await page.waitForTimeout(500);
    expect([asked.length, pictures, parts.join().includes("after it")]).toEqual([1, [], false]);
    await page.context().close();
    asked = [];
    answer = on;
    await open(`<div id="app">old page</div>`, { file: "/recorder.js" });
    await page.waitForTimeout(500);
    answer = { ...on, picture: PICTURE };
    await page.evaluate(`const text = JSON.stringify; JSON.stringify = (v, ...a) => { if (v && v.type === 3) throw new Error("broken"); return text(v, ...a); }; document.body.append("x"); setTimeout(() => { JSON.stringify = text; go("/two"); tell("picture", 1); }, 200)`);
    await page.waitForTimeout(3500);
    expect([asked.length, pictures]).toEqual([1, []]);
  }, 40_000);
});
