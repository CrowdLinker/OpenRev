// A tab that's opened again after hours, with the real tracker and its optional files in a real browser: a new visit
// begins with one page view, everything goes on in it, and what brought the visitor the first time isn't counted again.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanForm } from "../src/shared/forms";
import { paint } from "../src/shared/form-colors";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const build = (file: string, define: Record<string, string> = {}) =>
  buildSync({ entryPoints: [`src/tracker/${file}.ts`], bundle: true, write: false, format: "iife", target: [file === "forms" ? "es2020" : "es2017"], minify: true, define }).outputFiles[0].text;
const FILES = ["speed", "heatmap", "replay", "forms", "errors"];
const MINUTE = 60_000;
const AD = "/?utm_source=google&gclid=x";
const RULES = { maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] };

interface Sent {
  /** Where it was sent. */
  to: string;
  type?: string;
  sessionId: string;
  href: string;
  referrer?: string | null;
  [key: string]: unknown;
}

async function newVisitor(browser: Browser, files: Record<string, string>, load: string[] = []) {
  const got: Sent[] = [];
  let n = 0;
  const config = cleanForm({ questions: [{ id: "q", type: "short", title: "Why?" }], when: { on: "seconds", seconds: 0 } }, () => `n${++n}`);
  const form = { id: "form-1", version: 1, ...config, paint: paint(config.look.color) };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = new URL(req.url!, "http://x").pathname;
      const raw = Buffer.concat(chunks);
      const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
      const json = (value: unknown) => void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (path.startsWith("/api/") && text.startsWith("{")) got.push({ to: path.slice(5), ...JSON.parse(text.split("\n")[0]) });
      if (path === "/api/events") return json({ ok: true, load });
      if (path === "/api/replay") return json({ ok: true, id: `rec-${got.filter((g) => g.to === "replay").length}`, ...RULES });
      if (path === "/api/heat") return json({ ok: true, hide: [], excludedPaths: [] });
      if (path === "/api/forms" && req.method === "GET") return json({ forms: [form] });
      if (path.startsWith("/api/")) return json({ ok: true });
      if (files[path]) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(files[path]);
      const kind = /cookieless|consent/.exec(req.headers["user-agent"]!)?.[0];
      res.writeHead(200, { "Content-Type": "text/html" }).end(
        `<!doctype html><body><button id="b">Hello</button><a id="next" href="/pricing">Pricing</a><div style="height:3000px"></div><p id="deep" data-openrev-scroll="read">End</p>` +
          `<script src="/js/script${kind ? "." + kind : ""}.js" data-website-id="site" data-allow-localhost="true"></script>`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let page!: Page;

  const open = async (kind = "", path = AD, hidden = false) => {
    const context = await browser.newContext({ userAgent: `Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36 ${kind}` });
    await context.addInitScript((hidden) => {
      Object.defineProperty(navigator, "webdriver", { value: false });
      Object.defineProperty(document, "referrer", { value: "https://www.google.com/" });
      let shown = !hidden;
      let ahead = 0;
      const now = Date.now;
      Date.now = () => now() + ahead;
      Object.defineProperty(document, "visibilityState", { get: () => (shown ? "visible" : "hidden") });
      Object.assign(window, {
        show(yes: boolean) {
          shown = yes;
          document.dispatchEvent(new Event("visibilitychange"));
        },
        later: (ms: number) => void (ahead += ms),
      });
    }, hidden);
    page = await context.newPage();
    await page.goto(base + path);
  };
  const run = (code: string) => page.evaluate(code);
  /** Time goes by. The browser's own clock doesn't, so its cookie is ended here. */
  const wait = async (minutes: number) => {
    await run(`later(${minutes * MINUTE})`);
    if (minutes > 30) await page.context().clearCookies({ name: "openrev_session_id" });
  };
  /** The tab is in the background for so long, and then in front again. */
  const away = async (minutes: number) => {
    await run("show(false)");
    await wait(minutes);
    await run("show(true)");
  };
  const events = () => got.filter((g) => g.to === "events");
  /** What was sent to /api/events, with the visits numbered: "1 pageview /". */
  const list = () => {
    const visits = [...new Set(events().map((g) => g.sessionId))];
    return events().map((g) => `${visits.indexOf(g.sessionId) + 1} ${g.type} ${g.href.slice(base.length)}`);
  };
  const views = () => list().filter((l) => l.includes("pageview"));
  const end = async () => {
    await page?.context().close();
    server.close();
  };
  return { got, open, run, wait, away, events, list, views, end, base, load, page: () => page };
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
const soon = { timeout: 8000 };

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("a tab opened again", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    const define = { __CONSENT__: "false", __COOKIELESS__: "false", __HASH_MODE__: "false" };
    files["/js/script.js"] = build("script", define);
    files["/js/script.cookieless.js"] = build("script", { ...define, __COOKIELESS__: "true" });
    files["/js/script.consent.js"] = build("script", { ...define, __CONSENT__: "true" });
    // The optional files are asked for next to the script, whichever that is.
    for (const name of FILES) files[`/js/script.${name}.js`] = build(name);
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(() => browser?.close());

  for (const kind of ["", "cookieless", "consent"]) {
    describe(kind || "cookies", () => {
      test.concurrent("begins a visit of its own after a few seconds, without the ad", async ({ v }) => {
        await v.open(kind);
        await v.away(20 * 60);
        await vi.waitFor(() => expect(v.views()).toEqual([`1 pageview ${AD}`, "2 pageview /"]), soon);
        await v.run(`openrev("signup")`);
        await vi.waitFor(() => expect(v.list().at(-1)).toBe("2 goal /"), soon);
        const [first, ...later] = v.events().filter((e) => e.type !== "engagement");
        expect(first.referrer).toBe("https://www.google.com/");
        expect(later.map((e) => e.referrer)).toEqual([null, null]);
        // The server needs to know that they came back: inside a social app, the browser names the app again.
        expect([first, ...later].map((e) => e.back)).toEqual([undefined, true, true]);
        // Nothing was loaded, so there's no status either: uptime goes by it.
        expect(first.status).toBe(200);
        expect(later[0]).not.toHaveProperty("status");
      });

      test.concurrent("begins it before what the visitor does", async ({ v }) => {
        await v.open(kind);
        await v.away(31);
        await v.run(`openrev("signup"); openrev("signup")`);
        await vi.waitFor(() => expect(v.list().filter((l) => !l.includes("engagement"))).toHaveLength(4), soon);
        // Sent at the same time, so they can arrive in any order.
        expect(v.list().slice(-3).sort()).toEqual(["2 goal /", "2 goal /", "2 pageview /"]);
      });

      test.concurrent("begins none for someone who goes through their tabs", async ({ v }) => {
        await v.open(kind);
        await v.away(31);
        await v.page().waitForTimeout(300);
        // On a slow computer, the page was in view for over a second before, and how long is sent when it's hidden.
        const before = v.list();
        expect(before.filter((l) => !l.includes("engagement"))).toEqual([`1 pageview ${AD}`]);
        for (let i = 0; i < 3; i++) {
          await v.page().waitForTimeout(1200);
          await v.away(1);
        }
        await v.run(`show(false); dispatchEvent(new PageTransitionEvent("pagehide"))`);
        await v.page().waitForTimeout(3500);
        expect(v.list()).toEqual(before);
        // The page itself does something, after the tab is hidden again. That's the old visit, as before they passed by.
        await v.run(`openrev("timer")`);
        await vi.waitFor(() => expect(v.list().slice(before.length)).toEqual([`1 goal ${AD}`]), soon);
        await v.wait(31);
        // And one once they stay.
        await v.run("show(true)");
        await vi.waitFor(() => expect(v.views()).toEqual([`1 pageview ${AD}`, "2 pageview /"]), soon);
      });

      test.concurrent("begins none when a file loads while someone passes by", async ({ v }) => {
        await v.open(kind);
        await v.away(31);
        await v.page().addScriptTag({ url: `${v.base}/js/script.speed.js` });
        await v.page().waitForTimeout(300);
        await v.run("show(false)");
        await v.page().waitForTimeout(3300);
        expect(v.views()).toEqual([`1 pageview ${AD}`]);
      });

      test.concurrent("goes on with the visit within 30 minutes, and while the page stays in view", async ({ v }) => {
        await v.open(kind);
        await v.away(29);
        await v.page().waitForTimeout(3300);
        // A long video, say.
        await v.wait(90);
        await v.run(`openrev("signup")`);
        await vi.waitFor(() => expect(v.list().at(-1)).toBe(`1 goal ${AD}`), soon);
        expect(v.views()).toHaveLength(1);
      });

      test.concurrent("counts a page opened in the background once", async ({ v }) => {
        await v.open(kind, AD, true);
        await v.wait(60);
        await v.run("show(true)");
        await v.page().click("#b");
        await v.page().waitForTimeout(3300);
        await v.run(`openrev("signup")`);
        await vi.waitFor(() => expect(v.list().filter((l) => !l.includes("engagement"))).toEqual([`1 pageview ${AD}`, `1 goal ${AD}`]), soon);
      });
    });
  }

  test.concurrent("begins it at the first click, touch or scroll, and with the page an app shows next", async ({ v }) => {
    await v.open();
    await v.away(31);
    await v.page().mouse.wheel(0, 200);
    await vi.waitFor(() => expect(v.views().at(-1)).toBe("2 pageview /"), { timeout: 1500 });
    await v.away(31);
    await v.page().click("#b");
    await vi.waitFor(() => expect(v.views().at(-1)).toBe("3 pageview /"), { timeout: 1500 });
    await v.away(31);
    await v.run(`history.pushState({}, "", "/app?utm_source=google&gclid=xyz")`);
    await vi.waitFor(() => expect(v.views().at(-1)).toBe("4 pageview /app"), { timeout: 1500 });
    // A longer query that begins like the old one is another one.
    await v.run(`history.pushState({}, "", "/app?utm_source=google&gclid=xyz2")`);
    await v.run(`history.pushState({}, "", "/b?utm_source=google&gclid=xyz2")`);
    await vi.waitFor(() => expect(v.views().at(-1)).toBe("4 pageview /b?utm_source=google&gclid=xyz2"), { timeout: 1500 });
    await v.page().waitForTimeout(3300);
    expect(v.views()).toHaveLength(5);
  });

  test.concurrent("doesn't count the ad again when they go back to the page it led to", async ({ v }) => {
    await v.open();
    await v.run(`history.pushState({}, "", "/pricing")`);
    await vi.waitFor(() => expect(v.views()).toHaveLength(2), soon);
    await v.away(31);
    await v.run("history.back()");
    await vi.waitFor(() => expect(v.views()).toEqual([`1 pageview ${AD}`, "1 pageview /pricing", "2 pageview /"]), { timeout: 1500 });
  });

  test.concurrent("a normal website: the next page is in the new visit", async ({ v }) => {
    await v.open();
    await v.away(31);
    await Promise.all([v.page().waitForURL("**/pricing"), v.page().click("#next")]);
    await vi.waitFor(() => expect(v.views()).toEqual([`1 pageview ${AD}`, "2 pageview /", "2 pageview /pricing"]), soon);
  });

  test.concurrent("joins the visit of another tab, and doesn't report a payment again", async ({ v }) => {
    await v.open("", "/thanks?session_id=cs_1");
    const paid = () => v.events().filter((e) => e.type === "payment").length;
    await vi.waitFor(() => expect(paid()).toBe(1), soon);
    await v.run("show(false)");
    await v.wait(60);
    await v.page().context().addCookies([{ name: "openrev_session_id", value: "other-tab-0001", url: v.base }]);
    await v.run("show(true)");
    await vi.waitFor(() => expect(v.events().at(-1)).toMatchObject({ type: "pageview", sessionId: "other-tab-0001", href: v.base + "/thanks" }), soon);
    expect(paid()).toBe(1);
  });

  test.concurrent("goes on with a visit that another tab kept going", async ({ v }) => {
    await v.open();
    await v.run("show(false); later(3600000); show(true)");
    await v.page().waitForTimeout(3500);
    expect(v.views()).toHaveLength(1);
  });

  test.concurrent("consent given there belongs to the new visit", async ({ v }) => {
    await v.open("consent");
    await v.away(31);
    await v.run(`openrev("consent", true)`);
    await vi.waitFor(() => expect(v.list().at(-1)).toBe("2 consent /"), soon);
    expect(v.views()).toEqual([`1 pageview ${AD}`, "2 pageview /"]);
  });

  test.concurrent("counts a scroll goal again, in the new visit", async ({ v }) => {
    await v.open();
    const read = () => v.list().filter((l) => l.includes("goal"));
    const scroll = (id: string) => v.run(`document.getElementById("${id}").scrollIntoView()`);
    await scroll("deep");
    await vi.waitFor(() => expect(read()).toHaveLength(1), soon);
    await scroll("b");
    await v.away(31);
    await v.page().waitForTimeout(300);
    await scroll("deep");
    await vi.waitFor(() => expect(read()).toEqual([`1 goal ${AD}`, "2 goal /"]), soon);
  });

  test.concurrent("recordings, heatmaps, forms, speed and errors go on in the new visit, and nothing is mixed", async ({ v }) => {
    v.load.push(...FILES);
    await v.open("", "/");
    const to = (name: string) => v.got.filter((g) => g.to === name);
    // The heatmap and the recorder ask first. The form shows at once.
    await vi.waitFor(() => expect([to("heat").length, to("replay").length, to("forms").length]).toEqual([1, 1, 1]), { timeout: 15_000 });
    await v.page().waitForTimeout(1500);
    await v.page().click("#b");
    await v.run("show(false)");
    const heat = () => to("heat").filter((g) => g.view);
    await vi.waitFor(() => expect([heat().length, v.events().filter((e) => e.type === "speed").length]).toEqual([1, 1]), soon);
    const old = v.events()[0].sessionId;
    expect(v.got.filter((g) => g.sessionId && g.sessionId !== old)).toEqual([]);

    // Passing by changes nothing for them either, and what fails meanwhile belongs to the page view before.
    const errors = () => v.events().filter((e) => e.type === "errors").map((e) => [e.sessionId, (e.errors as { message: string }[]).map((x) => x.message)]);
    const fail = (text: string) => v.run(`void setTimeout(() => { throw new Error("${text}"); })`);
    await v.wait(60);
    await v.run("show(true)");
    await fail("Early");
    await v.page().waitForTimeout(500);
    await v.run("show(false)");
    await vi.waitFor(() => expect(errors()).toEqual([[old, [expect.stringContaining("Early")]]]), soon);
    expect(v.got.filter((g) => g.sessionId && g.sessionId !== old)).toEqual([]);

    const before = v.got.length;
    await v.run("show(true)");
    await v.page().click("#b");
    await vi.waitFor(() => expect(v.views()).toHaveLength(2), soon);
    const visit = v.events().filter((e) => e.type === "pageview")[1].sessionId;
    expect(visit).not.toBe(old);
    await fail("Late");
    await vi.waitFor(() => expect(errors()[1]).toEqual([visit, [expect.stringContaining("Late")]]), soon);
    // The recorder starts another recording, for the new visit.
    await vi.waitFor(() => expect(to("replay").map((g) => g.sessionId)).toEqual([old, visit]), { timeout: 15_000 });
    await v.page().waitForTimeout(2500);
    await v.page().click("#b");
    await v.run("show(false)");
    await vi.waitFor(() => expect(heat().at(-1)!.sessionId).toBe(visit), soon);
    await vi.waitFor(() => expect(v.events().filter((e) => e.type === "speed").at(-1)!.sessionId).toBe(visit), soon);
    expect(new Set(heat().map((g) => g.view)).size).toBe(2);
    // This view loaded nothing, so it has no load times.
    const speed = v.events().filter((e) => e.type === "speed").at(-1)!.pages as Record<string, unknown>[];
    expect(speed).toHaveLength(1);
    expect(Object.keys(speed[0]).filter((k) => ["lcp", "fcp", "ttfb"].includes(k))).toEqual([]);
    // Nothing that began in the new visit is under the old one's id.
    const mixed = v.got.slice(before).filter((g) => g.sessionId === old && g.type !== "speed");
    expect(mixed).toEqual([]);
  });

  test.concurrent("a page from the browser's back/forward cache: one page view, and its speed is in the new visit", async ({ v }) => {
    v.load.push("speed");
    await v.open("", "/");
    await v.page().waitForTimeout(1500);
    await v.run(`dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })); show(false)`);
    await v.wait(60);
    await v.run(`show(true); dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`);
    await v.page().waitForTimeout(3500);
    expect(v.views()).toEqual(["1 pageview /", "2 pageview /"]);
    await v.run("show(false)");
    const speed = () => v.events().filter((e) => e.type === "speed");
    await vi.waitFor(() => expect(speed()).toHaveLength(2), soon);
    expect(speed()[1].sessionId).toBe(v.events().filter((e) => e.type === "pageview")[1].sessionId);
    expect((speed()[1].pages as { restored?: boolean }[]).filter((p) => p.restored)).toHaveLength(1);
  });
});
