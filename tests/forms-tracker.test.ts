// script.forms.js with the real tracker in a real browser: what opens a form, what's sent, what the browser remembers, and
// that neither a recording nor a heatmap knows of it.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { contrast, paint } from "../src/shared/form-colors";
import { cleanForm, onPage } from "../src/shared/forms";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const build = (file: string, consent = false) =>
  buildSync({
    entryPoints: [`src/tracker/${file}.ts`],
    bundle: true,
    write: false,
    format: "iife",
    // As scripts/build-tracker.mjs does.
    target: [file === "forms" ? "es2020" : "es2017"],
    minify: true,
    legalComments: "none",
    define: file === "script" ? { __HASH_MODE__: "false", __COOKIELESS__: "false", __CONSENT__: String(consent) } : {},
  }).outputFiles![0].text;

const HEARD = { id: "heard", type: "one", title: "Secret question?", options: [{ id: "pod", label: "Secret podcast" }, { id: "friend", label: "Secret friend" }], other: true };
const form = (id: string, extra: Record<string, unknown> = {}) => {
  let n = 0;
  const config = cleanForm({ questions: [HEARD], when: { on: "seconds", seconds: 0 }, ...extra }, () => `n${++n}`);
  return { id, version: 3, ...config, paint: paint(config.look.color) };
};

describe("the files on a visitor's page", () => {
  // Raise these only on purpose: every visitor of every website loads them.
  it("stay small", () => {
    const size = (file: string, consent = false) => gzipSync(build(file, consent), { level: 9 }).length;
    expect(size("forms")).toBeLessThanOrEqual(6000);
    // Forms added 39 and 66 bytes to 4507 and 5244, and the visit that begins when someone comes back to a tab 169 and 159.
    // Where a visitor of a test's second page really came from added 43 and 39.
    expect(size("script")).toBeLessThan(4763);
    expect(size("script", true)).toBeLessThan(5519);
  });
});

it("keeps the owner's colour, and makes it seen", () => {
  for (const color of ["#ffffff", "#000000", "#facc15", "#1e3a8a", "#808080", "#797979", "#4f46e5", "#1c1c1f"]) {
    const { light, dark } = paint(color);
    for (const [[line, area, ink], card] of [[light, "#ffffff"], [dark, "#1c1c1f"]] as const) {
      expect(contrast(line, card), `${color} on ${card}`).toBeGreaterThanOrEqual(3);
      expect(contrast(area, card)).toBeGreaterThanOrEqual(1.4);
      expect(contrast(area, ink), `${ink} on ${area}`).toBeGreaterThanOrEqual(4.5);
    }
  }
  expect(paint("#4f46e5").light).toEqual(["#4f46e5", "#4f46e5", "#ffffff"]);
});

interface Sent {
  type: string;
  formId?: string;
  [key: string]: unknown;
}

/** A visitor with a browser context and a server of their own. */
async function newVisitor(browser: Browser, files: Record<string, string>) {
  const v = {
    page: undefined as unknown as Page,
    forms: [] as ReturnType<typeof form>[],
    /** What /api/forms was sent. */
    sent: [] as Sent[],
    /** What everything else was sent: visits, recordings, heatmaps. */
    rest: [] as string[],
    asked: [] as string[],
    load: [] as string[],
    /** How often an answer hears that there's no such visit yet. */
    early: 0,
    /** How long that takes to say, in ms. */
    slow: 0,
    /** The server knows of a sale. */
    bought: false,
    errors: [] as string[],
  };
  let body = "";
  let head = "";
  let headers: Record<string, string> = {};
  let script = "/js/script.js";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const raw = Buffer.concat(chunks);
      const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
      const json = (value: unknown) => void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      v.asked.push(`${req.method} ${req.url}`);
      if (url.pathname === "/api/forms") {
        if (req.method === "GET") return json({ forms: v.forms });
        v.sent.push(JSON.parse(text));
        if (v.sent.at(-1)!.type === "sale" && !v.bought) return json({ ok: false, reason: "no_sale" });
        if (v.early-- > 0) return void setTimeout(() => json({ ok: false, reason: "no_visit" }), v.slow);
        return json({ ok: true });
      }
      if (url.pathname.startsWith("/api/")) v.rest.push(`${url.pathname} ${text}`);
      if (url.pathname === "/api/events") {
        // As services/optional-files.ts does.
        const { pathname, hash } = new URL(JSON.parse(text).href);
        return json({ ok: true, load: [...v.load, ...(v.forms.some((f) => onPage(f, pathname, pathname + hash.split("?")[0])) ? ["forms"] : [])] });
      }
      if (url.pathname === "/api/replay") return json({ ok: true, id: "rec-1", maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] });
      if (url.pathname === "/api/heat") return json({ ok: true, hide: [], excludedPaths: [] });
      if (url.pathname.startsWith("/api/")) return json({ ok: true });
      if (files[url.pathname]) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(files[url.pathname]);
      res.writeHead(200, { "Content-Type": "text/html", ...headers }).end(`<!doctype html><html lang="en"><head><title>Shop</title><meta name="viewport" content="width=device-width">${head}</head><body>${body}<script nonce="abc" src="${script}" data-website-id="site" data-allow-localhost="true"></script></body></html>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const open = async (opts: { path?: string; body?: string; head?: string; headers?: Record<string, string>; script?: string; init?: string; context?: BrowserContextOptions } = {}) => {
    ({ body = "<h1>Hello</h1>", head = "", headers = {}, script = "/js/script.js" } = opts);
    const context = await browser.newContext({ userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36", viewport: { width: 900, height: 600 }, ...opts.context });
    await context.addInitScript(() => Object.defineProperty(navigator, "webdriver", { value: false }));
    if (opts.init) await context.addInitScript(opts.init);
    v.page = await context.newPage();
    v.page.on("pageerror", (e) => v.errors.push(e.message));
    v.page.on("console", (m) => m.type() === "error" && v.errors.push(m.text()));
    await v.page.goto(base + (opts.path ?? "/"));
  };
  const dialog = () => v.page.locator("[data-openrev-form] dialog");
  const shown = () => dialog().waitFor({ timeout: 5000 });
  const hidden = async (ms = 700) => {
    await v.page.waitForTimeout(ms);
    expect(await dialog().count()).toBe(0);
  };
  /** The forms are loaded, and whatever would open has opened. */
  const ready = () => vi.waitFor(() => expect(v.asked.some((a) => a.startsWith("GET /api/forms"))).toBe(true), { timeout: 5000 });
  const go = (path: string) => v.page.evaluate((p) => history.pushState(null, "", p), path);
  const button = (name: string) => dialog().getByRole("button", { name });
  const answers = () => v.sent.filter((s) => s.type === "answer");
  const tell = (...args: unknown[]) => v.page.evaluate((a) => (window as unknown as { openrev: (...x: unknown[]) => void }).openrev(...a), args);
  const stored = () => v.page.evaluate("[localStorage.openrev_forms || null, sessionStorage.openrev_forms || null]") as Promise<(string | null)[]>;
  const end = async () => {
    await v.page?.context().close();
    server.close();
  };
  return Object.assign(v, { base, open, dialog, shown, hidden, ready, go, button, answers, tell, stored, end });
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

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("forms on a website", () => {
  beforeAll(async () => {
    files["/js/script.js"] = build("script");
    files["/js/script.consent.js"] = build("script", true);
    for (const name of ["forms", "replay", "heatmap"]) files[`/js/script.${name}.js`] = build(name);
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(async () => browser?.close());

  test.concurrent("a website without a live form loads nothing for it", async ({ v }) => {
    await v.open();
    await v.page.waitForTimeout(800);
    expect(v.asked.filter((a) => /forms/.test(a))).toEqual([]);
  });

  test.concurrent("shows a question, sends the answer once, and doesn't ask again", async ({ v }) => {
    v.forms = [form("f1")];
    await v.open({ path: "/pricing?token=secret-token" });
    await v.shown();
    expect(await v.button("Send").isDisabled()).toBe(true);
    await v.dialog().getByText("Secret friend").click();
    await v.button("Send").click();
    await v.dialog().getByText("Thank you!").waitFor();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    const [seen, answer] = v.sent;
    const visit = await v.page.evaluate("[openrev.visitorId(), openrev.sessionId()]");
    expect(seen).toMatchObject({ type: "shown", websiteId: "site", formId: "f1", version: 3 });
    expect(answer).toMatchObject({ type: "answer", websiteId: "site", formId: "f1", version: 3, href: `${v.base}/pricing`, completed: true, answers: [{ q: "heard", choices: ["friend"] }] });
    expect([answer.visitorId, answer.sessionId]).toEqual(visit);
    expect(answer.ms).toBeGreaterThan(0);
    expect(answer.website).toBe("");
    // It goes away by itself, and doesn't come back on the next page or after a reload.
    await v.dialog().waitFor({ state: "detached", timeout: 6000 });
    await v.page.reload();
    await v.hidden(1500);
    expect(v.sent).toHaveLength(2);
    expect(v.errors).toEqual([]);
  });

  test.concurrent("asks several questions, with text and a skip, and says what was given", async ({ v }) => {
    v.forms = [form("f1", { questions: [HEARD, { id: "stars", type: "stars", title: "How easy?" }, { id: "score", type: "score", title: "Recommend?" }, { id: "many", type: "many", title: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }, { id: "skip", type: "short", title: "Name?", optional: true }, { id: "more", type: "long", title: "More?" }] })];
    await v.open();
    await v.shown();
    const next = async () => v.button("Next").click();
    await v.dialog().getByText("Other").click();
    await v.page.keyboard.type("A billboard");
    await next();
    await v.dialog().getByRole("radio", { name: "4 / 5" }).check({ force: true });
    expect(await v.dialog().getByText("★").count()).toBe(4);
    await next();
    await v.dialog().getByRole("radio", { name: "10" }).check({ force: true });
    await next();
    await v.dialog().getByText("B", { exact: true }).click();
    await v.dialog().getByText("A", { exact: true }).click();
    await next();
    await v.button("Skip").click();
    await v.dialog().getByRole("textbox").fill("Two\nlines");
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    expect(v.answers()[0]).toMatchObject({ completed: true, answers: [{ q: "heard", choices: ["other"], text: "A billboard" }, { q: "stars", score: 4 }, { q: "score", score: 10 }, { q: "many", choices: ["a", "b"] }, { q: "more", text: "Two\nlines" }] });
  });

  test.concurrent.for([
    ["Stripe's address", "/done?session_id=cs_test_123"],
    ["a checkout's address", "/done?checkout_id=abc"],
    ["a payment's address", "/done?payment_id=pay_1&status=succeeded"],
    ["a page the owner named", "/thank-you/today"],
  ])("opens after a sale: %s", async ([, path], { v }) => {
    v.forms = [form("f1", { when: { on: "sale", seconds: 0, pages: ["/thank-you*"] } })];
    await v.open({ path });
    await v.shown();
    // The page knows, so nobody asks the server.
    await vi.waitFor(() => expect(v.sent.map((s) => s.type)).toEqual(["shown"]));
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    // Not again on the way back, or after the next sale.
    await v.page.goto(v.base + path);
    await v.hidden(1200);
  });

  test.concurrent("opens after a sale the website tells about, and not before", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "sale", seconds: 0 } })];
    await v.open();
    await v.ready();
    await v.hidden(800);
    await v.tell("payment", { email: "ann@example.com" });
    await v.shown();
  });

  test.concurrent("asks the server about other sales, not on every page", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "sale", seconds: 0 } })];
    const asked = () => v.sent.filter((s) => s.type === "sale");
    await v.open({ path: "/done?session_id=other&payment_id=pay_1&status=failed" });
    await vi.waitFor(() => expect(asked()).toHaveLength(1));
    expect(asked()[0]).toMatchObject({ formId: "f1", websiteId: "site", sessionId: expect.any(String), visitorId: expect.any(String) });
    v.bought = true;
    await v.page.goto(v.base + "/two");
    await v.hidden(1200);
    expect(asked()).toHaveLength(1);
    // Some minutes later the shop has told OpenRev about it.
    await v.page.evaluate(() => (localStorage.openrev_forms = localStorage.openrev_forms.replace(/\d{13}/, (at: string) => String(Number(at) - 301_000))));
    await v.page.goto(v.base + "/three");
    await v.shown();
    expect(asked()).toHaveLength(2);
    await v.button("Close").click();
    await v.page.goto(v.base + "/four");
    await v.hidden(1200);
    expect(asked()).toHaveLength(2);
  });

  test.concurrent("knows pages in the hash, also with an ad's click id behind them", async ({ v }) => {
    v.forms = [form("f1", { include: ["/#/pricing"], exclude: ["/#/pricing/old"], when: { on: "seconds", seconds: 0 } })];
    await v.open({ path: "/#/about" });
    await v.hidden(800);
    await v.page.evaluate("location.hash = '#/pricing/old?oppref=abc'");
    await v.hidden(800);
    await v.page.evaluate("location.hash = '#/pricing?oppref=abc'");
    await v.page.reload();
    await v.shown();
    await vi.waitFor(() => expect(v.sent[0]).toMatchObject({ type: "shown", href: expect.stringContaining("#/pricing") }));
  });

  test.concurrent("doesn't ask about sales with Do Not Track", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "sale", seconds: 0 } })];
    v.bought = true;
    await v.open({ init: "Object.defineProperty(Navigator.prototype, 'doNotTrack', { value: '1' })" });
    await v.ready();
    await v.hidden(1000);
    expect(v.sent).toEqual([]);
  });

  test.concurrent("works with the keyboard alone, and gives the focus back", async ({ v }) => {
    v.forms = [form("f1", { questions: [HEARD, { id: "why", type: "short", title: "Why?" }], when: { on: "click", selector: "#ask" } })];
    await v.open({ body: `<button id="ask">Feedback</button><input id="search">`, init: `window.keys = 0; addEventListener("keydown", () => keys++);` });
    await v.ready();
    await v.page.waitForTimeout(100);
    await v.page.focus("#ask");
    await v.page.keyboard.press("Enter");
    await v.shown();
    const focused = () => v.page.evaluate(`(() => { const e = document.querySelector("[data-openrev-form]")?.shadowRoot.activeElement; return e ? e.type || e.localName : document.activeElement.id; })()`);
    expect(await focused()).toBe("radio");
    const before = await v.page.evaluate("keys");
    await v.page.keyboard.press("Space");
    await v.page.keyboard.press("ArrowDown");
    await v.page.keyboard.press("Enter");
    await v.dialog().getByText("Why?").waitFor();
    expect(await focused()).toBe("text");
    await v.page.keyboard.type("s/");
    await v.page.keyboard.press("Enter");
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    expect(v.answers()[0].answers).toEqual([{ q: "heard", choices: ["friend"] }, { q: "why", text: "s/" }]);
    // The page's own shortcuts don't hear any of it.
    expect(await v.page.evaluate("keys")).toBe(before);
    await v.page.keyboard.press("Escape");
    expect(await v.dialog().count()).toBe(0);
    expect(await focused()).toBe("ask");
  });

  test.concurrent("over the whole page, Tab stays inside; a card in the corner takes no focus and is announced", async ({ v }) => {
    v.forms = [form("f1", { look: { shape: "full" } })];
    await v.open({ body: `<a href="#x" id="behind">Behind</a>` });
    await v.shown();
    for (let i = 0; i < 8; i++) {
      await v.page.keyboard.press("Tab");
      expect(await v.page.evaluate("document.activeElement.id")).not.toBe("behind");
    }
    await v.page.keyboard.press("Escape");
    expect(await v.dialog().count()).toBe(0);
    v.forms = [form("f2")];
    await v.page.reload();
    await v.shown();
    expect(await v.page.evaluate("document.activeElement === document.body")).toBe(true);
    await vi.waitFor(async () => expect(await v.page.locator("[data-openrev-form] [aria-live]").textContent()).toBe("Secret question?"));
  });

  test.concurrent("closing it is an answer too: it isn't shown again, and what was given is sent", async ({ v }) => {
    v.forms = [form("f1", { questions: [HEARD, { id: "b", type: "short", title: "Why?" }] })];
    await v.open();
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Next").click();
    await v.dialog().getByRole("textbox").fill("never sent");
    await v.button("Close").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    expect(v.answers()[0]).toMatchObject({ completed: false, answers: [{ q: "heard", choices: ["pod"] }] });
    expect(JSON.stringify(v.sent)).not.toContain("never sent");
    await v.page.reload();
    await v.hidden(1200);
  });

  test.concurrent("sends what was given when the visitor leaves in the middle", async ({ v }) => {
    v.forms = [form("f1", { questions: [HEARD, { id: "b", type: "short", title: "Why?" }] })];
    await v.open();
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Next").click();
    await v.page.goto("about:blank");
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    expect(v.answers()[0]).toMatchObject({ completed: false });
  });

  test.concurrent("shown and ignored, it comes again until it's answered or closed, unless it's for one time", async ({ v }) => {
    v.forms = [form("f1", { repeat: "until" })];
    await v.open();
    await v.shown();
    await v.page.reload();
    await v.shown();
    v.forms = [form("f2", { repeat: "once" })];
    await v.page.reload();
    await v.shown();
    await v.page.reload();
    await v.hidden(1200);
  });

  test.concurrent("opens after some seconds, but not over someone who's writing", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "seconds", seconds: 1 } })];
    await v.open({ body: `<input id="address"><p id="p">text</p>` });
    await v.page.focus("#address");
    await v.hidden(1800);
    await v.page.evaluate("document.activeElement.blur()");
    await v.shown();
  });

  test.concurrent.for([
    ["the page", `<div style="height:4000px">x</div>`, "document.scrollingElement"],
    ["one big element", `<div id="app" style="height:600px;overflow:auto"><div style="height:4000px">x</div></div>`, "document.getElementById('app')"],
  ])("opens at a place further down: %s", async ([, body, scroller], { v }) => {
    v.forms = [form("f1", { when: { on: "scroll", percent: 50 } })];
    await v.open({ body, head: "<style>body{margin:0}</style>" });
    await v.ready();
    await v.hidden(1200);
    await v.page.evaluate(`${scroller}.scrollTop = 900`);
    await v.hidden(300);
    await v.page.evaluate(`${scroller}.scrollTop = 1500`);
    await v.shown();
  });

  test.concurrent("opens when the mouse leaves over the top", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "leave" } })];
    await v.open();
    await v.ready();
    const leave = (y: number) => v.page.evaluate((clientY) => document.documentElement.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, clientY, relatedTarget: null })), y);
    await leave(-1);
    await v.hidden(100);
    await v.page.waitForTimeout(3000);
    await leave(300);
    await v.hidden(100);
    await leave(-1);
    await v.shown();
  });

  test.concurrent("opens with a click, as often as wanted, and thanks who answered already", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "click", selector: "a.feedback" } })];
    await v.open({ body: `<div style="height:2000px">x</div><a class="feedback" href="#"><b>Feedback</b></a>` });
    await v.ready();
    await v.page.waitForTimeout(100);
    await v.page.click("b");
    await v.shown();
    // The page didn't jump to the top.
    expect(await v.page.evaluate("scrollY")).toBeGreaterThan(500);
    await v.button("Close").click();
    await v.page.click("b");
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Send").click();
    await v.dialog().getByText("Thank you!").waitFor();
    await v.button("Close").click();
    await v.page.click("b");
    await v.dialog().getByText("Thank you!").waitFor();
    expect(v.answers()).toHaveLength(1);
  });

  test.concurrent("opens from the website's code, also from before anything was loaded, and is no goal", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "code" } }), form("f2", { when: { on: "code" }, include: ["/other"] })];
    await v.open({ head: `<script>window.openrev = window.openrev || function () { (openrev.q = openrev.q || []).push(arguments); }; openrev("showForm", "f2"); openrev("showForm", "f1");</script>` });
    await v.shown();
    await v.button("Close").click();
    await v.tell("showForm", "nope");
    await v.hidden(200);
    await v.tell("showForm", "f1");
    await v.shown();
    expect(v.rest.filter((r) => r.includes('"goal"'))).toEqual([]);
    await vi.waitFor(() => expect(v.sent.map((s) => s.formId)).toEqual(["f1", "f1"]));
  });

  test.concurrent("follows a single-page app: only on its pages, and it stays while someone answers", async ({ v }) => {
    v.forms = [form("f1", { include: ["/a*"], exclude: ["/a/secret"] })];
    await v.open({ path: "/" });
    await v.page.waitForTimeout(500);
    expect(v.asked.filter((a) => /forms/.test(a))).toEqual([]);
    await v.go("/a/secret");
    await v.hidden(800);
    await v.go("/a/b");
    await v.shown();
    // Nobody touched it: it goes with the page, and may come again.
    await v.go("/");
    await v.hidden(200);
    await v.go("/a");
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    await v.go("/");
    await v.page.waitForTimeout(300);
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    expect(v.answers()[0].href).toBe(`${v.base}/a`);
  });

  test.concurrent("tries again while the visit isn't stored yet", async ({ v }) => {
    v.forms = [form("f1")];
    await v.open();
    await v.shown();
    // Or that one takes the answer that's meant for the first try.
    await vi.waitFor(() => expect(v.sent).toHaveLength(1));
    v.early = 1;
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(2), { timeout: 5000 });
    expect(v.answers()[0]).toEqual(v.answers()[1]);
  });

  test.concurrent("lets a page with a strict policy and rude styles alone, and the other way around", async ({ v }) => {
    v.forms = [form("f1", { questions: [{ ...HEARD, title: `<img src=x onerror="window.hacked=1">` }] })];
    await v.open({
      headers: { "Content-Security-Policy": "default-src 'none'; script-src 'nonce-abc'; connect-src 'self'; require-trusted-types-for 'script'" },
      head: "",
      body: `<h1>Hello</h1>`,
    });
    await v.shown();
    expect(await v.dialog().getByText("<img").count()).toBe(1);
    expect(await v.dialog().evaluate((d) => getComputedStyle(d.querySelector(".g")!).backgroundColor)).toBe("rgb(79, 70, 229)");
    expect(await v.page.evaluate("window.hacked")).toBeUndefined();
    expect(v.errors.filter((e) => !/favicon/.test(e))).toEqual([]);
    await v.page.context().close();
    await v.open({ head: `<style>div,div *{display:none!important;color:red!important;font-size:99px!important;transform:rotate(9deg)!important}</style>` });
    await v.shown();
    // It has moved up into its place.
    await v.page.waitForTimeout(400);
    const box = (await v.dialog().locator(".c").boundingBox())!;
    expect([box.width, Math.round(box.x + box.width), Math.round(box.y + box.height)]).toEqual([360, 880, 580]);
    expect(await v.dialog().evaluate((d) => getComputedStyle(d.querySelector("h2")!).fontSize)).toBe("17px");
  });

  test.concurrent("fits a small phone with long words, in the dark, from right to left, without motion", async ({ v }) => {
    const long = "Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft";
    v.forms = [form("f1", { questions: [{ type: "one", title: `كيف سمعت عنا؟ ${long}`, hint: long, options: Array.from({ length: 12 }, (_, i) => ({ label: `${i} ${long}` })) }] })];
    await v.open({ context: { viewport: { width: 360, height: 560 }, colorScheme: "dark", reducedMotion: "reduce", hasTouch: true, isMobile: true } });
    await v.shown();
    const look = await v.dialog().evaluate((d) => {
      const card = d.querySelector(".c")!;
      const wide = Array.from(card.querySelectorAll("*")).filter((e) => !e.closest(".z") && e.getBoundingClientRect().right > innerWidth + 1).length;
      const { width, bottom, top } = card.getBoundingClientRect();
      return { wide, width, bottom, top, page: document.documentElement.scrollWidth, direction: getComputedStyle(card).direction, background: getComputedStyle(card).backgroundColor, animation: getComputedStyle(card).animationName };
    });
    expect(look).toMatchObject({ wide: 0, width: 360, bottom: 560, page: 360, direction: "rtl", background: "rgb(28, 28, 31)", animation: "none" });
    expect(look.top).toBeGreaterThan(50);
    // The last option and the button can be reached.
    await v.dialog().getByText(`11 ${long}`).tap();
    await v.button("Send").tap();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
  });

  test.concurrent.for([["Do Not Track", { doNotTrack: "1" }], ["Global Privacy Control", { globalPrivacyControl: true }]] as const)("with %s nothing opens by itself, only with a click", async ([, signal], { v }) => {
    v.forms = [form("f1"), form("f2", { when: { on: "code" } }), form("f3", { when: { on: "click", selector: "#ask" } })];
    const [[name, value]] = Object.entries(signal);
    await v.open({ body: `<button id="own" onclick="openrev('showForm', 'f1'); openrev('showForm', 'f2')">Feedback</button><button id="ask">Ask</button>`, init: `Object.defineProperty(navigator, "${name}", { value: ${JSON.stringify(value)} }); addEventListener("load", () => setTimeout(() => (openrev("showForm", "f2"), document.getElementById("ask").click()), 600));` });
    // Nothing is run in the page meanwhile: for the browser that would be the visitor.
    await v.ready();
    await v.hidden(1500);
    await v.page.click("#own");
    await v.shown();
    // Not "f1": the server would refuse the answer.
    await vi.waitFor(() => expect(v.sent.map((s) => s.formId)).toEqual(["f2"]));
    await v.button("Close").click();
    await v.page.click("#ask");
    await v.shown();
    await vi.waitFor(() => expect(v.sent.map((s) => s.formId)).toEqual(["f2", "f3"]));
  });

  // ---- what the browser keeps ----------------------------------------------------------

  test.concurrent("before consent it's remembered in the tab only; withdrawn, it's gone", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "code" } })];
    await v.open({ script: "/js/script.consent.js" });
    await v.ready();
    await v.page.waitForTimeout(100);
    await v.tell("showForm", "f1");
    await v.shown();
    expect(await v.stored()).toEqual([null, expect.stringContaining("f1")]);
    await vi.waitFor(() => expect(v.sent[0].visitorId).toBeNull());
    await v.button("Close").click();
    await v.tell("consent", true);
    expect(await v.stored()).toEqual([expect.stringContaining('"c"'), null]);
    await v.tell("showForm", "f1");
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    // The visit it was answered in is over: it closes, and nothing of it is sent.
    v.sent = [];
    await v.tell("consent", false);
    expect(await v.stored()).toEqual([null, null]);
    await v.hidden(200);
    await v.tell("showForm", "f1");
    await v.hidden(100);
    await v.page.goto("about:blank");
    await v.page.waitForTimeout(200);
    expect(v.sent).toEqual([]);
  });

  test.concurrent("what waits for another try isn't sent after consent is withdrawn", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "code" } })];
    await v.open({ script: "/js/script.consent.js" });
    await v.tell("consent", true);
    await v.ready();
    await v.page.waitForTimeout(100);
    await v.tell("showForm", "f1");
    await v.shown();
    await vi.waitFor(() => expect(v.sent).toHaveLength(1));
    v.early = 1;
    // Withdrawn while the first try is on its way.
    v.slow = 400;
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    await v.tell("consent", false);
    await v.page.waitForTimeout(3200);
    expect(v.answers()).toHaveLength(1);
  });

  test.concurrent("two tabs know what was answered in the other", async ({ v }) => {
    v.forms = [form("f1", { when: { on: "code" } }), form("f2", { when: { on: "code" } })];
    await v.open();
    await v.ready();
    const other = await v.page.context().newPage();
    await other.goto(v.base);
    await vi.waitFor(() => expect(v.asked.filter((a) => a.startsWith("GET /api/forms"))).toHaveLength(2));
    await other.waitForTimeout(100);
    const card = other.locator("[data-openrev-form] dialog");
    const tell = (id: string) => other.evaluate((f) => (window as unknown as { openrev: (...x: unknown[]) => void }).openrev("showForm", f), id);
    // Open in both, answered in the first.
    await tell("f1");
    await card.waitFor();
    await v.tell("showForm", "f1");
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    await card.getByRole("button", { name: "Close" }).click();
    await tell("f2");
    await card.waitFor();
    const kept = JSON.parse((await v.stored())[0]!);
    expect([kept.f1[0], kept.f2[0]]).toEqual(["a", "s"]);
  });

  test.concurrent("consent given in a second tab keeps what the first one remembered", async ({ v }) => {
    v.forms = ["f1", "f2", "f3"].map((id) => form(id, { when: { on: "code" } }));
    await v.open({ script: "/js/script.consent.js" });
    await v.ready();
    const other = await v.page.context().newPage();
    await other.goto(v.base);
    await vi.waitFor(() => expect(v.asked.filter((a) => a.startsWith("GET /api/forms"))).toHaveLength(2));
    await other.waitForTimeout(100);
    const tell = (...args: unknown[]) => other.evaluate((a) => (window as unknown as { openrev: (...x: unknown[]) => void }).openrev(...a), args);
    const card = other.locator("[data-openrev-form] dialog");
    // Before consent, the second tab saw one form and answered another.
    await tell("showForm", "f1");
    await card.getByRole("button", { name: "Close" }).click();
    await tell("showForm", "f2");
    await card.getByText("Secret podcast").click();
    await card.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    // The first tab consents and answers the one the second only saw.
    await v.tell("consent", true);
    await v.tell("showForm", "f1");
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(2));
    await tell("consent", true);
    const kept = JSON.parse((await v.stored())[0]!);
    expect([kept.f1[0], kept.f2[0]]).toEqual(["a", "a"]);
  });

  test.concurrent("consent withdrawn where no form is loaded takes it away too", async ({ v }) => {
    await v.open({ script: "/js/script.consent.js", init: `if (!sessionStorage.once) { sessionStorage.once = 1; localStorage.openrev_forms = '{"f1":["a","s"]}'; document.cookie = "openrev_consent=1"; }` });
    expect((await v.stored())[0]).not.toBeNull();
    await v.tell("consent", false);
    expect(await v.stored()).toEqual([null, null]);
    expect(v.asked.filter((a) => /forms/.test(a))).toEqual([]);
  });

  test.concurrent("works where the browser keeps nothing", async ({ v }) => {
    v.forms = [form("f1")];
    await v.open({ init: `for (const s of ["localStorage", "sessionStorage"]) Object.defineProperty(window, s, { get() { throw new Error("no"); } });` });
    await v.shown();
    await v.dialog().getByText("Secret podcast").click();
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
  });

  // ---- recordings and heatmaps ------------------------------------------------------------

  test.concurrent("no recording and no heatmap has the question, the answer, or where it was clicked", async ({ v }) => {
    v.load = ["replay", "heatmap"];
    v.forms = [form("f1", { questions: [HEARD, { id: "why", type: "long", title: "Secret why?" }], when: { on: "click", selector: "#ask" } })];
    await v.open({ body: `<h1>Hello page</h1><button id="ask">Feedback</button><p id="typed">nothing</p>` });
    await vi.waitFor(() => expect(v.rest.some((r) => r.startsWith("/api/replay"))).toBe(true), { timeout: 8000 });
    await v.ready();
    await v.page.waitForTimeout(700);
    await v.page.click("#ask");
    await v.shown();
    await v.page.waitForTimeout(700);
    await v.dialog().getByText("Other").click();
    await v.page.keyboard.type("hidden-words-1");
    await v.dialog().getByText("Other").hover();
    // In anger: three clicks in one place.
    for (let i = 0; i < 4; i++) await v.dialog().getByText("Secret friend").click();
    await v.button("Next").click();
    await v.dialog().getByRole("textbox").fill("hidden-words-2");
    await v.page.waitForTimeout(700);
    await v.button("Send").click();
    await vi.waitFor(() => expect(v.answers()).toHaveLength(1));
    // Afterwards the page is recorded as before.
    await v.page.evaluate(`document.getElementById("typed").textContent = "a new text"`);
    await v.page.waitForTimeout(500);
    await v.page.goto("about:blank");
    await vi.waitFor(() => expect(v.rest.some((r) => r.startsWith("/api/heat ") && r.includes('"click"'))).toBe(true));
    await v.page.waitForTimeout(300);
    const all = v.rest.join("\n");
    expect(all).toContain("Hello page");
    expect(all).toContain("a new text");
    expect(all).not.toMatch(/secret|hidden-words|podcast/i);
    const summary = JSON.parse(v.rest.filter((r) => r.startsWith("/api/heat ") && r.includes('"click"')).at(-1)!.slice(10));
    expect(summary).toMatchObject({ rage: [], dead: [] });
    // Only the page's own button.
    expect(summary.click.map(([place, n]: [string, number]) => [place.split("@")[0], n])).toEqual([["#ask", 1]]);
    // Nothing says where on the form the mouse was: no place without an element that's in the recording.
    const events = v.rest.filter((r) => /^\/api\/replay\//.test(r)).flatMap((r) => JSON.parse(r.slice(r.indexOf(" ") + 1)).events);
    expect(events.length).toBeGreaterThan(5);
    const list = JSON.stringify(events);
    expect(list).not.toMatch(/"id":-1/);
    expect(list).not.toContain('"rage"');
  });
});
