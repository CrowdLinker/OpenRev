// script.tests-head.js and its line in a real browser, with every frame watched: the old text must never be seen first.
// BROWSER=firefox or webkit runs it in another one (.github/workflows/ci.yml).
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import * as playwright from "playwright-core";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Changes, PartChange } from "../src/shared/test-changes";
import { testsLine, WAIT_MS } from "../src/shared/tests-line";
import { pickVersion, type LiveTest } from "../src/shared/tests";

const BROWSER = (process.env.BROWSER ?? "chromium") as "chromium" | "firefox" | "webkit";
const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
const build = (file: string, define: Record<string, string> = {}, loader?: string) =>
  buildSync({
    ...(loader ? { stdin: { contents: loader, loader: "jsx" as const, resolveDir: process.cwd() } } : { entryPoints: [`src/tracker/${file}.ts`] }),
    bundle: true,
    write: false,
    format: "iife",
    // As scripts/build-tracker.mjs does.
    target: [file === "script" ? "es2017" : "es2020"],
    minify: true,
    legalComments: "none",
    define,
  }).outputFiles![0].text;
const tracker = (consent = false, cookieless = false) => build("script", { __HASH_MODE__: "false", __COOKIELESS__: String(cookieless), __CONSENT__: String(consent) });

it("stays small", () => {
  // Raise it only on purpose: a page waits for this file.
  expect(gzipSync(build("tests-head"), { level: 9 }).length).toBeLessThanOrEqual(4865);
});

const OLD = "Old headline";
const NEW = 'New & "better" <3 headline';
const H1 = "body>h1:nth-of-type(1)";
const text = (extra: Partial<PartChange> = {}): PartChange => ({ is: "text", at: [H1], was: OLD, to: NEW, ...extra });
/** Everyone gets the new version, and is counted: nobody counts in a version with the whole share, so it has two parts. */
const live = (changes: Changes, extra: Partial<LiveTest> = {}): LiveTest => ({ key: "headline", kind: "test", versions: [["original", 0], ["new", 9999], ["new", 1]], otherwise: "original", pages: ["/"], changes, ...extra });
const ORIGINAL: LiveTest["versions"] = [["original", 9999], ["original", 1], ["new", 0]];
const PAGE = `<h1>${OLD}</h1><p>More</p>`;

const REACT = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
function App() {
  const [ready, setReady] = useState(false);
  const [n, setN] = useState(0);
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    setTimeout(() => setReady(true), 700);
    window.again = () => setN((x) => x + 1);
    window.go = (to) => { history.pushState(null, "", to); setPath(to); };
  }, []);
  return ready ? <main><h1 key={n} id="top">{path === "/" ? "${OLD}" : "Another page"}</h1><p>{n}</p></main> : <p>Loading</p>;
}
createRoot(document.getElementById("root")).render(<App />);`;

/** Asks again until it's so. (expect.poll doesn't know tests that run side by side.) */
const until = <T>(get: () => T | Promise<T>, check: (got: T) => void) => vi.waitFor(async () => check(await get()), { timeout: 6000, interval: 50 });

const LIMIT = `${WAIT_MS});`;
it("has one limit in the line, which the tests here can change", () => expect(testsLine("", "site", ["/"]).split(LIMIT)).toHaveLength(2));

type Frame = [at: number, text: string | null];
interface Options {
  path?: string;
  body?: string | string[];
  pages?: string[];
  headers?: Record<string, string>;
  script?: string | null;
  attributes?: string;
  line?: boolean;
  /** The longest wait. Longer than in life, except where that's what is tested: a busy computer isn't a slow server. */
  limit?: number;
  /** The rest of the page only comes with `more()`. */
  held?: boolean;
}

/** A visitor with a browser context, and a server of their own. */
async function newVisitor(browser: Browser, files: Record<string, string>) {
  const v = {
    page: undefined as unknown as Page,
    context: undefined as unknown as BrowserContext,
    tests: [live({ parts: [text()] })] as LiveTest[],
    visits: false,
    /** How long the file and the tests take, or that they fail or never come. */
    answer: 100 as number | "fails" | "hangs",
    bodies: {} as Record<string, string>,
    events: [] as { type: string; href: string; referrer: string | null; visitorId: string | null; sessionId: string }[],
    redirects: {} as Record<string, [status: number, to: string]>,
    asked: [] as string[],
    errors: [] as string[],
    /** What a failed test should tell: requests that failed, and how the file ended on the last page. */
    notes: [] as string[],
  };
  let html: Options = {};
  let more = () => {};
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      v.asked.push(url.pathname);
      const cors = { "Access-Control-Allow-Origin": "*" };
      const ours = url.pathname === "/api/tests/site" ? JSON.stringify({ v: 1, visits: v.visits, tests: v.tests }) : url.pathname === "/js/script.tests-head.js" ? files[url.pathname] : null;
      if (ours !== null) {
        if (v.answer === "hangs") return;
        if (v.answer === "fails") return void res.writeHead(500, cors).end("no");
        return void setTimeout(() => res.writeHead(200, { ...cors, "Content-Type": url.pathname.endsWith(".js") ? "text/javascript" : "application/json" }).end(ours), v.answer);
      }
      if (url.pathname === "/api/events") {
        v.events.push(JSON.parse(Buffer.concat(chunks).toString()));
        return void res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      }
      if (files[url.pathname]) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(files[url.pathname]);
      if (/\.png$|favicon/.test(url.pathname)) return void res.writeHead(404).end();
      const to = v.redirects[url.pathname];
      if (to) return void res.writeHead(to[0], { Location: to[1] }).end();
      if (url.pathname === "/slow") return void setTimeout(() => res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Slow</h1>"), 600);
      const { script = "/js/script.js", attributes = "", pages = ["/"], line = true, limit = 8000, headers = {}, held } = html;
      const body = v.bodies[url.pathname] ?? html.body ?? PAGE;
      const [first, ...rest] = Array.isArray(body) ? body : [body];
      const tag = script ? `<script defer src="${script}" data-website-id="site" data-allow-localhost="true" ${attributes}></script>` : "";
      res.writeHead(200, { "Content-Type": "text/html", ...headers });
      res.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop</title>${tag}${line ? testsLine("", "site", pages).replace("<script>", '<script nonce="abc">').replace(LIMIT, `${limit});`) : ""}</head><body>${first}`);
      more = () => void res.end(rest.join("") + "</body></html>");
      if (held) return;
      rest.forEach((part, i) => setTimeout(() => res.write(part), 150 * (i + 1)));
      setTimeout(() => res.end("</body></html>"), 150 * rest.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const open = async (options: Options = {}) => {
    html = options;
    if (!v.context) {
      v.context = await browser.newContext({ viewport: { width: 900, height: 600 }, ...(BROWSER === "chromium" ? { userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" } : {}) });
      await v.context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { value: false });
        const frames: [number, string | null][] = ((window as unknown as { frames_: unknown }).frames_ = []);
        const look = () => {
          const root = document.documentElement;
          const h1 = document.querySelector<HTMLElement>("h1");
          // What people see. Scripts get another answer for a while: see `cover` in changes.ts.
          const text = !root || getComputedStyle(root).opacity === "0" || !h1 || !h1.getClientRects().length ? null : h1.innerText;
          if (!frames.length || frames[frames.length - 1][1] !== text) frames.push([Math.round(performance.now()), text]);
          requestAnimationFrame(look);
        };
        look();
      });
      v.context.setDefaultTimeout(6000);
      v.page = await v.context.newPage();
      v.page.on("pageerror", (e) => v.errors.push(e.message));
      v.page.on("requestfailed", (r) => v.notes.push(`${new URL(r.url()).pathname} from ${new URL(r.frame().url()).pathname}: ${r.failure()?.errorText}`));
    }
    await v.page.goto(base + (options.path ?? "/"), { waitUntil: "commit" });
  };
  /** What the next pages are like, without opening one. */
  const set = async (options: Options) => void (html = options);
  const wait = (ms: number) => v.page.waitForTimeout(ms);
  /** The file is there and the page shows. And then a moment, for what would still go wrong. */
  const ready = async () => {
    // Not with waitForFunction: a page's strict policy forbids that.
    await until(() => v.page.evaluate("!!window.openrevTests && !!openrevTests.seen && document.readyState === 'complete' && !document.documentElement.style.opacity").catch(() => false), (got) => expect(got).toBe(true));
    // A busy browser can take longer than that moment to draw the page for the first time.
    await v.page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))").catch(() => {});
    await wait(200);
  };
  const event = () => until(() => v.events.filter((e) => e.type === "pageview").length, (got) => expect(got).toBeGreaterThan(0));
  /** What was to be read, one after the other. */
  const texts = async () => ((await v.page.evaluate("frames_")) as Frame[]).filter(([, text]) => text).map(([, text]) => text);
  /** The time has run out. Then the rest of the page comes. */
  const late = async () => {
    await until(() => v.page.evaluate("openrevTests.late"), (got) => expect(got).toBe(1));
    more();
    await ready();
  };
  const seen = () => v.page.evaluate("openrevTests.seen || null") as Promise<[string, string][] | null>;
  const end = async () => {
    v.notes.push(await v.page?.evaluate("JSON.stringify([location.pathname, document.readyState, window.openrevTests || null])").catch(String) as string);
    await v.context?.close();
    server.closeAllConnections();
    server.close();
  };
  return Object.assign(v, { base, open, set, wait, ready, event, texts, late, seen, end });
}

const test = it.extend<{ v: Awaited<ReturnType<typeof newVisitor>> }>({
  v: async ({ onTestFailed }, use) => {
    const v = await newVisitor(browser, files);
    onTestFailed(() => console.log(v.notes.join("\n")));
    await use(v);
    await v.end();
  },
});
let browser: Browser;
const files: Record<string, string> = {};
const YES = [["headline", "new"]];

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(BROWSER === "chromium" && !CHROME && !process.env.CI)(`tests in ${BROWSER}`, () => {
  beforeAll(async () => {
    files["/js/script.js"] = tracker();
    files["/js/script.consent.js"] = tracker(true);
    files["/js/script.cookieless.js"] = tracker(false, true);
    for (const name of ["/or.js", "/js/myscript.js", "/js/script.min.js"]) files[name] = tracker(true);
    files["/js/script.tests-head.js"] = build("tests-head");
    files["/react.js"] = build("react", { "process.env.NODE_ENV": '"production"' }, REACT);
    browser = await playwright[BROWSER].launch(BROWSER === "chromium" ? { executablePath: CHROME, args: ["--no-sandbox"] } : {});
  }, 60_000);
  afterAll(async () => browser?.close());

  test.concurrent("the new text is there from the first moment, as text", async ({ v }) => {
    await v.open();
    await v.ready();
    expect(await v.texts()).toEqual([NEW]);
    expect(await v.page.locator("h1 b").count()).toBe(0);
    expect(await v.seen()).toEqual(YES);
    expect(v.errors).toEqual([]);
  });

  test.concurrent("a page that arrives in pieces, with a strict policy", async ({ v }) => {
    await v.open({ body: ["<header>Shop</header><h1>Old head", "line</h1>", "<p>More</p>"], headers: { "Content-Security-Policy": "default-src 'self'; script-src 'nonce-abc' 'self'; style-src 'self'" } });
    await v.ready();
    expect(await v.texts()).not.toContain(OLD);
    expect((await v.texts()).at(-1)).toBe(NEW);
    expect(await v.seen()).toEqual(YES);
  });

  test.concurrent("the original counts under the same condition", async ({ v }) => {
    v.tests = [live({ parts: [text()] }, { versions: ORIGINAL })];
    await v.open();
    await v.ready();
    expect(await v.texts()).toEqual([OLD]);
    expect(await v.seen()).toEqual([["headline", "original"]]);
    // The page isn't what the owner had seen: neither version counts, and nothing changes.
    for (const versions of [ORIGINAL, live({ parts: [] }).versions]) {
      v.tests = [live({ parts: [text(), text({ at: ["body>p:nth-of-type(1)"], was: "Something else" })] }, { versions })];
      await v.open();
      await v.ready();
      expect(await v.seen()).toEqual([]);
    }
    v.tests = [live({ parts: [text({ was: "Older headline" })] })];
    await v.open();
    await v.ready();
    expect(await v.texts()).toEqual([OLD]);
  });

  test.concurrent("too slow: the original after half a second, for the rest of the visit, not counted", async ({ v }) => {
    v.answer = 3000;
    await v.open({ limit: WAIT_MS });
    await v.wait(3500);
    expect(await v.texts()).toEqual([OLD]);
    const shown = ((await v.page.evaluate("frames_")) as Frame[]).find(([, text]) => text)![0];
    expect(shown).toBeGreaterThan(400);
    expect(shown).toBeLessThan(2500);
    expect([await v.seen(), await v.page.evaluate("openrevTests.late")]).toEqual([[], 1]);
    v.answer = 0;
    v.asked.length = 0;
    await v.open();
    await until(v.texts, (got) => expect(got).toEqual([OLD]));
    await v.wait(300);
    expect(v.asked.filter((path) => /tests/.test(path))).toEqual([]);
    expect(await v.page.evaluate("openrevTests.late")).toBe(2);
  });

  test.concurrent("a server that's gone shows the original", async ({ v }) => {
    v.answer = "fails";
    await v.open();
    await until(v.texts, (got) => expect(got).toEqual([OLD]));
    expect(v.errors).toEqual([]);
  });
  // Someone who blocks or removes OpenRev sees the original, with nothing hidden, and doesn't wait for it.
  for (const [what, blocked, headers] of [
    ["the file", /tests-head/, {}],
    ["the tests", /api\/tests/, {}],
    ["everything", /\/(js|api)\//, {}],
    ["the file by the page's policy", null, { "Content-Security-Policy": "script-src 'unsafe-inline'" }],
  ] as [string, RegExp | null, Record<string, string>][])
    test.concurrent(`blocked: ${what}`, async ({ v }) => {
      v.answer = 0;
      await v.open({ path: "/about", line: false, script: null });
      if (blocked) await v.context.route(blocked, (route) => route.abort());
      await v.open({ headers });
      // Long before the limit, which is 8 s here.
      await until(v.texts, (got) => expect(got).toEqual([OLD]));
      expect(await v.page.evaluate("document.documentElement.style.opacity")).toBe("");
      expect(v.errors).toEqual([]);
    });
  test.concurrent("a server that never answers shows the original", async ({ v }) => {
    v.answer = "hangs";
    await v.open({ limit: WAIT_MS });
    await until(v.texts, (got) => expect(got).toEqual([OLD]));
  });

  test.concurrent("other pages don't wait, and an old line changes nothing", async ({ v }) => {
    v.answer = "hangs";
    await v.open({ path: "/about" });
    await until(v.texts, (got) => expect(got).toEqual([OLD]));
    v.answer = 100;
    // The line names another page than the test.
    await v.open({ pages: ["/pricing"] });
    await v.ready();
    expect(await v.texts()).toEqual([OLD]);
    expect(await v.seen()).toEqual([]);
  });

  test.concurrent("someone who leaves before the answer is still in the test", async ({ v }) => {
    v.answer = 300;
    await v.open();
    await v.wait(100);
    await v.open();
    await v.ready();
    expect(await v.texts()).toEqual([NEW]);
    expect(await v.seen()).toEqual(YES);
  });

  test.concurrent("what fails on a page that doesn't wait changes nothing for the next one", async ({ v }) => {
    await v.open({ path: "/about", line: false, script: null });
    await v.context.route(/tests-head/, (route) => route.abort());
    await v.open({ path: "/about" });
    await v.wait(600);
    await v.context.unroute(/tests-head/);
    // Slow to come, so that the page before lives on for a while.
    v.answer = "hangs";
    await v.open({ path: "/about" });
    await v.wait(300);
    v.answer = 100;
    await v.page.evaluate("setTimeout(() => (location.href = '/slow'))");
    await v.page.waitForURL("**/slow");
    await v.open();
    await v.ready();
    expect(await v.texts()).toEqual([NEW]);
    expect(await v.seen()).toEqual(YES);
  });

  test.concurrent("a page that draws itself, draws again, and goes on to another page", async ({ v }) => {
    v.tests = [live({ parts: [text({ at: ["#top"] })] })];
    await v.open({ body: '<div id="root"></div><script src="/react.js"></script>' });
    await v.page.waitForSelector("h1");
    await v.ready();
    expect(await v.texts()).toEqual([NEW]);
    for (let i = 0; i < 5; i++) {
      await v.page.evaluate("again()");
      await v.wait(40);
    }
    expect(await v.texts()).toEqual([NEW]);
    await v.page.evaluate("go('/other')");
    await v.ready();
    await v.page.evaluate("go('/')");
    await v.ready();
    expect(await v.texts()).toEqual([NEW, "Another page", NEW]);
    expect(await v.seen()).toEqual(YES);
    expect(v.errors).toEqual([]);
  });

  test.concurrent("from a page without a test to one with a test, without a reload", async ({ v }) => {
    await v.open({ path: "/about", body: PAGE });
    await v.ready();
    await v.page.evaluate("history.pushState(null, '', '/'); document.querySelector('p').textContent = 'x'");
    await v.ready();
    expect(await v.texts()).toEqual([OLD, NEW]);
    expect(await v.seen()).toEqual(YES);
    // And back: the headline belongs to every page.
    await v.page.evaluate("history.back()");
    await v.ready();
    expect((await v.texts()).at(-1)).toBe(OLD);
  });

  test.concurrent("a page that sets its text again at once has its way", async ({ v }) => {
    await v.open({ body: `<script nonce="abc">new MutationObserver(() => { const h = document.querySelector("h1"); if (h && h.innerText !== "${OLD}") h.textContent = "${OLD}"; }).observe(document, { childList: true, subtree: true, characterData: true });</script>${PAGE}` });
    await v.ready();
    expect(await v.page.evaluate("document.querySelector('p').textContent")).toBe("More");
  });

  test.concurrent("pictures, and parts that are hidden or shown", async ({ v }) => {
    const parts: PartChange[] = [
      { is: "picture", at: ["body>picture:nth-of-type(1)>img:nth-of-type(1)"], was: "/a.png", to: "/b.png" },
      { is: "picture", at: ["body>img:nth-of-type(1)"], was: "/c.png", to: "https://evil.example/d.png" },
      { is: "hide", at: ["body>section:nth-of-type(1)"], was: "Our customers" },
      { is: "show", at: ["body>section:nth-of-type(2)"], was: "Free returns" },
      { is: "hide", at: ["body>section:nth-of-type(3)"], was: "Something else" },
    ];
    const body = `<picture><source srcset="/a2.png 2x"><img src="/a.png" srcset="/a3.png 3x"></picture><img src="/c.png"><section>Our <i>customers</i></section><section style="display:none">Free returns</section><section>Prices</section>${PAGE}`;
    const state = () => v.page.evaluate("[...document.querySelectorAll('source,img')].map((e) => [e.getAttribute('src'), e.getAttribute('srcset')].join()).concat([...document.querySelectorAll('section')].map((e) => getComputedStyle(e).display))");
    v.tests = [live({ parts })];
    await v.open({ body });
    await v.ready();
    expect(await state()).toEqual([",", `${v.base}/b.png,`, "/c.png,", "none", "block", "block"]);
    // The strange address and the wrong part weren't changed, so nobody counts.
    expect(await v.seen()).toEqual([]);
    v.tests = [live({ parts: [parts[0], parts[2], parts[3]] })];
    await v.open({ body });
    await v.ready();
    expect(await v.seen()).toEqual(YES);
    await v.page.evaluate("history.pushState(null, '', '/other'); document.querySelector('p').textContent = 'x'");
    await v.ready();
    expect(await state()).toEqual([",/a2.png 2x", "/a.png,/a3.png 3x", "/c.png,", "block", "none", "block"]);
  });

  test.concurrent("a second page: counted there, with the real source and the campaign", async ({ v }) => {
    v.tests = [live({ page: "/b" })];
    v.bodies = { "/b": "<h1>Second</h1>", "/from": `<a href="${v.base}/?utm_source=news#top">Go</a>` };
    await v.open({ path: "/about" });
    // Another website: the same server under another name.
    const other = v.base.replace("127.0.0.1", "localhost");
    await v.page.goto(`${other}/from`);
    await v.page.click("a");
    await v.page.waitForURL("**/b?utm_source=news#top");
    await v.ready();
    expect(await v.texts()).toEqual(["Second"]);
    expect(await v.seen()).toEqual(YES);
    // The first page counts too when the tracker was faster than the tests. The source is the real one either way.
    const all = () => v.events.filter((e) => e.type === "pageview" && e.href.includes("utm_source"));
    await until(() => all().at(-1)?.href, (got) => expect(got).toBe(`${v.base}/b?utm_source=news#top`));
    const views = all();
    expect(views.map((e) => e.referrer)).toEqual(views.map(() => `${other}/`));
    // It's over with this page: the next one has its own source, and someone who comes by themselves isn't counted.
    await v.page.reload();
    await v.ready();
    expect(await v.seen()).toEqual([]);
    expect(await v.page.evaluate("Object.keys(sessionStorage)")).toEqual(["openrev_jumps"]);
  });

  test.concurrent("a second page when the tests are faster than the tracker", async ({ v }) => {
    v.answer = 0;
    v.tests = [live({ page: "/b" })];
    v.bodies = { "/b": "<h1>Second</h1>" };
    await v.open({ path: "/", body: ["<header>Shop</header>", ...Array<string>(12).fill("<p>Slow</p>")] });
    await v.page.waitForURL("**/b");
    await v.ready();
    expect(await v.seen()).toEqual(YES);
    await v.event();
    expect(v.events.filter((e) => e.type === "pageview").map((e) => [new URL(e.href).pathname, e.referrer])).toEqual([["/b", null]]);
  });

  /** How often the page was asked for, and that it has come to rest. */
  const loads = async (v: { asked: string[]; wait: (ms: number) => Promise<void> }, path: string) => {
    const count = () => v.asked.filter((p) => p === path).length;
    await v.wait(1500);
    const before = count();
    await v.wait(500);
    expect(count()).toBe(before);
    return before;
  };
  for (const [what, status, to] of [["for good", 301, "/"], ["with another query", 302, "/?from=b"]] as [string, number, string][])
    test.concurrent(`a second page that's sent back ${what}: one jump, then the original, not counted`, async ({ v }) => {
      v.tests = [live({ page: "/b" })];
      v.redirects["/b"] = [status, to];
      await v.open();
      expect(await loads(v, "/")).toBe(2);
      await v.ready();
      expect([await v.texts(), await v.seen()]).toEqual([[OLD], []]);
      // And so for the rest of the visit.
      await v.open();
      expect(await loads(v, "/")).toBe(3);
      expect([await v.texts(), await v.seen()]).toEqual([[OLD], []]);
      expect(v.asked.filter((path) => path === "/b")).toHaveLength(1);
    });

  test.concurrent("a second page that goes back by itself", async ({ v }) => {
    v.tests = [live({ page: "/b" })];
    v.bodies["/b"] = '<h1>Second</h1><script nonce="abc">setTimeout(() => (location.href = "/"), 600)</script>';
    await v.open();
    await v.wait(2500);
    expect(await loads(v, "/")).toBe(2);
    expect(await v.texts()).toEqual([OLD]);
  });

  test.concurrent("two tests that send visitors to each other", async ({ v }) => {
    v.tests = [live({ page: "/b" }), live({ page: "/" }, { key: "back", pages: ["/b"] })];
    v.bodies["/b"] = "<h1>Second</h1>";
    await v.open({ pages: ["/", "/b"] });
    expect([await loads(v, "/"), await loads(v, "/b")]).toEqual([1, 1]);
    expect([await v.texts(), await v.seen()]).toEqual([["Second"], YES]);
  });

  test.concurrent("no second page where the browser keeps nothing, for neither version", async ({ v }) => {
    await v.open({ path: "/about", line: false, script: null });
    await v.context.addInitScript("Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('blocked'); } })");
    for (const versions of [ORIGINAL, live({ page: "/b" }).versions]) {
      v.tests = [live({ page: "/b" }, { versions })];
      await v.open();
      await v.ready();
      expect([new URL(v.page.url()).pathname, await v.texts(), await v.seen()]).toEqual(["/", [OLD], []]);
    }
  });

  test.concurrent("back on the first page later, the visitor gets the second one again", async ({ v }) => {
    v.tests = [live({ page: "/b" })];
    v.bodies["/b"] = "<h1>Second</h1>";
    await v.open();
    await v.page.waitForURL("**/b");
    await v.wait(3200);
    await v.open();
    await v.page.waitForURL("**/b");
    await v.ready();
    expect(await v.texts()).toEqual(["Second"]);
  });

  test.concurrent("the real source is only for the page after the jump", async ({ v }) => {
    v.answer = 0;
    v.tests = [live({ page: "/b" })];
    v.bodies = { "/b": '<h1>Second</h1><a href="/c">Next</a>', "/from": `<a href="${v.base}/">Go</a>` };
    await v.open({ path: "/about", script: null });
    await v.page.evaluate("document.cookie = 'openrev_visitor_id=somebody-1; path=/'");
    await v.page.goto(`${v.base.replace("127.0.0.1", "localhost")}/from`);
    // The second page has no tracker, the one after it has.
    await v.page.click("a");
    await v.page.waitForURL("**/b");
    await v.set({});
    await v.page.click("a");
    await v.page.waitForURL("**/c");
    await v.event();
    expect(v.events[0]).toMatchObject({ href: `${v.base}/c`, referrer: `${v.base}/b` });
  });

  // ---- what a review found ----

  test.concurrent("a page behind a #, opened directly", async ({ v }) => {
    v.tests = [live({ parts: [text()] }, { pages: ["/#/plans"] })];
    await v.open({ path: "/#/plans", pages: ["/#/plans"] });
    await v.ready();
    expect([await v.texts(), await v.seen()]).toEqual([[NEW], YES]);
  });

  test.concurrent("the tests fail while the file is still on its way", async ({ v }) => {
    await v.open({ path: "/about", line: false, script: null });
    let go = () => {};
    await v.context.route(/tests-head/, async (route) => {
      await new Promise<void>((done) => (go = done));
      await route.continue();
    });
    await v.context.route(/api\/tests/, (route) => route.fulfill({ status: 500, json: { v: 1, tests: v.tests } }));
    await v.open();
    // Long before the limit, which is 8 s here.
    await until(v.texts, (got) => expect(got).toEqual([OLD]));
    go();
    await v.ready();
    expect([await v.texts(), await v.seen()]).toEqual([[OLD], []]);
  });

  test.concurrent("a text that arrives in halves is never seen", async ({ v }) => {
    v.answer = 0;
    const body = ["<h1>Old head", "", "", "line</h1>", "<p>More</p>"];
    await v.open({ body });
    await v.ready();
    expect([await v.texts(), await v.seen()]).toEqual([[NEW], YES]);
  });
  test.concurrent("a text that arrives in halves when the time runs out: the original, not counted", async ({ v }) => {
    v.answer = 0;
    await v.open({ body: ["<h1>Old head", "line</h1><p>More</p>"], limit: 300, held: true });
    await v.late();
    expect((await v.texts()).at(-1)).toBe(OLD);
    expect([await v.texts(), await v.seen()]).toEqual([expect.not.arrayContaining([NEW]), []]);
  });

  const second = text({ at: ["body>p:nth-of-type(1)"], was: "More text", to: "x" });
  for (const [name, tests] of [
    ["one test", [live({ parts: [text(), second] })]],
    ["two tests", [live({ parts: [text()] }), live({ parts: [second] }, { key: "second" })]],
  ] as [string, LiveTest[]][])
    test.concurrent(`${name}: a text is there and another only half when the time runs out: nothing was changed or counted`, async ({ v }) => {
      v.answer = 0;
      v.tests = tests;
      await v.open({ body: [`<h1>${OLD}</h1><p>More`, " text</p><p>End</p>"], limit: 300, held: true });
      await v.late();
      expect([await v.texts(), await v.page.locator("p").first().textContent(), await v.seen()]).toEqual([[OLD], "More text", []]);
    });
  test.concurrent("a part to show is there while another text is still arriving", async ({ v }) => {
    v.answer = 0;
    v.tests = [live({ parts: [{ is: "show", at: ["body>aside:nth-of-type(1)"], was: "Banner" }, text()] })];
    await v.open({ body: ['<aside style="display:none">Banner</aside><h1>Old head', "", "", "line</h1>", "<p>More</p>"] });
    await v.ready();
    expect([await v.texts(), await v.page.locator("aside").isVisible(), await v.seen()]).toEqual([[NEW], true, YES]);
  });

  test.concurrent("a part that's shown, with a text in it that changes, in pieces", async ({ v }) => {
    v.answer = 0;
    v.tests = [live({ parts: [text({ at: ["body>section:nth-of-type(1)>h1:nth-of-type(1)"] }), { is: "show", at: ["body>section:nth-of-type(1)"], was: `${OLD} More` }] })];
    await v.open({ body: [`<section style="display:none"><h1>${OLD}</h1>`, "", "", "<p>More</p></section>"] });
    await v.ready();
    expect([await v.page.locator("section").isVisible(), await v.seen()]).toEqual([true, YES]);
  });

  test.concurrent("the website's address changes after the page is drawn", async ({ v }) => {
    await v.open({ path: "/about", body: "<h1>About</h1>" });
    await v.ready();
    await v.page.evaluate(`document.querySelector("h1").textContent = "${OLD}"; setTimeout(() => history.pushState(null, "", "/"))`);
    await v.wait(200);
    expect([await v.texts(), await v.seen()]).toEqual([expect.arrayContaining(["About", NEW]), YES]);
  });

  test.concurrent("leaving for a page that takes a moment to draw: the old text isn't seen in between", async ({ v }) => {
    await v.open();
    await v.ready();
    await v.page.evaluate(`history.pushState(null, "", "/other"); setTimeout(() => (document.querySelector("h1").textContent = "Another page"), 150)`);
    await v.wait(500);
    expect(await v.texts()).toEqual([NEW, "Another page"]);
  });

  const offer = "body>section:nth-of-type(1)";
  const display = (v: { page: Page }) => v.page.evaluate("getComputedStyle(document.querySelector('section')).display");

  test.concurrent("another test doesn't trust what the one before had found", async ({ v }) => {
    v.tests = [live({ parts: [{ is: "hide", at: [offer], was: "Winter" }] }), live({ parts: [{ is: "hide", at: [offer], was: "Spring" }] }, { key: "spring", pages: ["/b"] })];
    await v.open({ body: "<section>Winter</section>" });
    await v.ready();
    expect(await display(v)).toBe("none");
    await v.page.evaluate(`history.pushState(null, "", "/b"); document.querySelector("section").textContent = "Prices"`);
    await v.wait(200);
    expect([await display(v), await v.seen()]).toEqual(["block", YES]);
  });

  test.concurrent("two changes for one element: each has to be right", async ({ v }) => {
    const hide = (was: string): PartChange => ({ is: "hide", at: [offer], was });
    for (const [parts, seen] of [
      [[hide("Winter"), hide("Spring")], []],
      [[text(), text({ was: "Another", to: "x" })], []],
      [[hide("Winter"), text()], YES],
    ] as [PartChange[], unknown][]) {
      v.tests = [live({ parts })];
      await v.open({ body: `<section>Winter</section>${PAGE}` });
      await v.ready();
      // Another look, now that the first change is there.
      await v.page.evaluate(`document.querySelector("p").textContent = "x"`);
      await v.wait(100);
      expect(await v.seen()).toEqual(seen);
    }
  });

  test.concurrent("what's hidden stays hidden, what was closed stays closed, and leaving the page puts it all back", async ({ v }) => {
    v.tests = [live({ parts: [{ is: "hide", at: [offer], was: "Offer" }, { is: "show", at: ["body>aside:nth-of-type(1)"], was: "Banner" }] })];
    await v.open({ body: '<section>Offer</section><aside style="display:none!important">Banner</aside><p>More</p>' });
    await v.ready();
    const aside = () => v.page.evaluate("getComputedStyle(document.querySelector('aside')).display");
    expect([await display(v), await aside()]).toEqual(["none", "block"]);
    await v.page.evaluate(`document.querySelector("section").setAttribute("style", "color: red")`);
    await v.wait(100);
    expect(await display(v)).toBe("none");
    await v.page.evaluate(`document.querySelector("aside").style.display = "none"; document.querySelector("p").textContent = "x"`);
    await v.wait(100);
    expect(await aside()).toBe("none");
    await v.page.evaluate(`history.pushState(null, "", "/other")`);
    await v.wait(500);
    expect([await display(v), await v.page.evaluate("document.querySelector('aside').style.getPropertyPriority('display')")]).toEqual(["block", "important"]);
  });

  test.concurrent("hiding a part doesn't set itself off again, and ends when the page fights back", async ({ v }) => {
    v.tests = [live({ parts: [{ is: "hide", at: [offer], was: "Offer" }] })];
    await v.open({ path: "/about", line: false, script: null });
    await v.context.addInitScript(() => {
      const set = CSSStyleDeclaration.prototype.setProperty;
      const w = window as unknown as { writes: number };
      w.writes = 0;
      CSSStyleDeclaration.prototype.setProperty = function (name, value, priority) {
        if (name === "display") w.writes++;
        set.call(this, name, value, priority);
      };
    });
    const writes = () => v.page.evaluate("writes");
    await v.open({ body: "<section>Offer</section>" });
    await v.ready();
    expect([await display(v), await writes()]).toEqual(["none", 1]);
    // An animation on another part of the page changes its style all the time.
    await v.page.evaluate(`for (let i = 0; i < 50; i++) setTimeout(() => (document.body.style.top = i + "px"), i)`);
    await v.wait(200);
    expect(await writes()).toBe(1);
    await v.page.evaluate(`new MutationObserver(() => { const s = document.querySelector("section"); if (s.style.display) s.removeAttribute("style"); }).observe(document, { attributes: true, subtree: true }); document.querySelector("section").removeAttribute("style")`);
    await v.wait(300);
    expect([await display(v), await writes()]).toEqual(["block", 200]);
  });

  for (const policy of ["origin", "no-referrer"]) {
    test.concurrent(`a second page without the tracker, and Referrer-Policy: ${policy}: the page after it doesn't get the source`, async ({ v }) => {
      v.tests = [live({ page: "/b" }, { pages: ["/a"] })];
      const headers = { "Referrer-Policy": policy };
      await v.open({ path: "/about", line: false, script: null });
      await v.context.route("**/b", (route) => route.fulfill({ headers, contentType: "text/html", body: '<h1>Second</h1><a href="/c">On</a>' }));
      await v.set({ headers, pages: ["/a"] });
      await v.page.goto(`${v.base}/a`, { referer: `${v.base.replace("127.0.0.1", "localhost")}/`, waitUntil: "commit" });
      await v.page.waitForURL("**/b");
      await v.page.click("a");
      const onC = () => v.events.filter((e) => e.type === "pageview" && e.href.endsWith("/c")).map((e) => e.referrer || "");
      await until(onC, (got) => expect(got).toEqual([policy === "origin" ? `${v.base}/` : ""]));
    });

    test.concurrent(`the real source with Referrer-Policy: ${policy}`, async ({ v }) => {
      v.tests = [live({ page: "/b" }, { pages: ["/a"] })];
      v.bodies = { "/b": "<h1>Second</h1>" };
      await v.open({ path: "/about", line: false, script: null });
      const other = v.base.replace("127.0.0.1", "localhost");
      await v.set({ headers: { "Referrer-Policy": policy }, pages: ["/a"] });
      await v.page.goto(`${v.base}/a`, { referer: `${other}/`, waitUntil: "commit" });
      await v.page.waitForURL("**/b");
      await v.ready();
      const last = () => v.events.filter((e) => e.type === "pageview" && e.href.endsWith("/b")).at(-1)?.referrer;
      await until(last, (got) => expect(got).toBe(`${other}/`));
    });
  }

  test.concurrent("a second page whose address has dots", async ({ v }) => {
    v.tests = [live({ page: "/offer/../b" })];
    v.bodies = { "/b": "<h1>Second</h1>" };
    await v.open();
    await v.page.waitForURL("**/b");
    await v.ready();
    expect(await v.seen()).toEqual(YES);
  });

  test.concurrent("no second page when the browser can't note the jump", async ({ v }) => {
    v.tests = [live({ page: "/b" })];
    v.bodies = { "/b": "<h1>Second</h1>" };
    await v.open({ path: "/about", line: false, script: null });
    await v.context.addInitScript(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "openrev_jump") throw new Error("full");
        set.call(this, key, value);
      };
    });
    await v.open();
    await v.ready();
    expect([new URL(v.page.url()).pathname, await v.texts(), await v.seen()]).toEqual(["/", [OLD], []]);
  });

  test.concurrent("the tracker goes on with the id that chose the version", async ({ v }) => {
    await v.open();
    await v.ready();
    const unit = await v.page.evaluate("openrevTests.unit");
    await v.event();
    expect(v.events[0]).toMatchObject({ type: "pageview", visitorId: unit });
    await v.open();
    await v.ready();
    expect(await v.page.evaluate("openrevTests.unit")).toBe(unit);
    expect((await v.context.cookies()).filter((c) => c.name === "openrev_visitor_id")).toHaveLength(1);
    // An id from another website of the owner goes first, as in the tracker.
    // The tracker writes its cookies once more when a page is left.
    await v.page.goto("about:blank");
    await v.context.clearCookies();
    await v.open({ path: "/?_or_vid=visitor-from-elsewhere&_or_sid=visit-from-elsewhere" });
    await v.ready();
    expect(await v.page.evaluate("openrevTests.unit")).toBe("visitor-from-elsewhere");
    await until(() => v.events.at(-1), (got) => expect(got).toMatchObject({ visitorId: "visitor-from-elsewhere", sessionId: "visit-from-elsewhere" }));
  });

  for (const script of ["/js/script.consent.js", "/js/script.cookieless.js"])
    test.concurrent(`no cookie with ${script}: the visit's id`, async ({ v }) => {
      await v.open({ script });
      await v.ready();
      expect(await v.context.cookies()).toEqual([]);
      expect(await v.seen()).toEqual(YES);
      await v.event();
      expect(v.events[0]).toMatchObject({ visitorId: null, sessionId: await v.page.evaluate("openrevTests.unit") });
    });

  test.concurrent("no cookie with a file that has another name: it could be the consent build", async ({ v }) => {
    for (const script of ["/or.js", "/js/myscript.js", "/js/script.min.js", "/or.js?from=/js/script.js"]) {
      await v.open({ script });
      await v.ready();
      expect([await v.context.cookies(), await v.texts(), await v.seen()], script).toEqual([[], [OLD], []]);
    }
    // An id that's there was allowed.
    await v.context.addCookies([["openrev_visitor_id", "visitor-who-agreed"], ["openrev_consent", "1"]].map(([name, value]) => ({ name, value, url: v.base })));
    await v.open({ script: "/or.js" });
    await v.ready();
    expect([await v.page.evaluate("openrevTests.unit"), await v.seen()]).toEqual(["visitor-who-agreed", YES]);
    await v.event();
    expect(v.events.at(-1)).toMatchObject({ visitorId: "visitor-who-agreed" });
  });

  test.concurrent("nobody who can't be told apart, or doesn't want to be counted", async ({ v }) => {
    // Without the tracker's tag it isn't certain that cookies are allowed.
    await v.open({ script: null });
    await v.ready();
    expect([await v.context.cookies(), await v.texts(), await v.seen()]).toEqual([[], [OLD], []]);
    await v.context.addInitScript("Object.defineProperty(document, 'cookie', { get: () => '', set: () => {} })");
    await v.open();
    await v.ready();
    expect([await v.texts(), await v.seen()]).toEqual([[OLD], []]);
    await v.page.evaluate("localStorage.openrev_ignore = 'true'");
    v.visits = true;
    await v.open();
    await v.ready();
    expect([await v.texts(), await v.seen()]).toEqual([[OLD], []]);
  });

  test.concurrent("a test that's over, or that this file can't do, is the original. A version for everyone isn't counted", async ({ v }) => {
    for (const extra of [{ until: Date.now() - 1 }, { needs: ["text", "video"] }]) {
      v.tests = [live({ parts: [text()] }, extra)];
      await v.open();
      await v.ready();
      expect([await v.texts(), await v.seen()]).toEqual([[OLD], []]);
    }
    v.tests = [live({ parts: [text()] }, { versions: [["new", 10_000]], needs: ["text"] })];
    await v.open();
    await v.ready();
    expect([await v.texts(), await v.seen()]).toEqual([[NEW], []]);
  });

  test.concurrent("the version is the one the server calculates", async ({ v }) => {
    const half = live({ parts: [text()] }, { versions: [["original", 5000], ["new", 5000]] });
    v.tests = [half];
    for (let i = 0; i < 6; i++) {
      await v.page?.goto("about:blank");
      await v.context?.clearCookies();
      await v.open();
      await v.ready();
      const { version } = pickVersion({ ...half }, (await v.page.evaluate("openrevTests.unit")) as string, Date.now());
      expect(await v.seen()).toEqual([["headline", version]]);
      expect(await v.texts()).toEqual([version === "new" ? NEW : OLD]);
    }
  });
});
