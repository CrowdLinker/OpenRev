// The recorder in a single-page app, in a real browser: what happens on other pages or goes wrong while it starts.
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
const recorder = buildSync({ entryPoints: ["src/tracker/replay.ts"], bundle: true, write: false, format: "iife", target: ["es2017"], minify: true }).outputFiles[0].text;

const OFF = { ok: false, reason: "off", maskText: "personal", mask: [] as string[], block: [] as string[], unmask: [] as string[], excludedPaths: [] as string[] };
const ON = { ...OFF, ok: true, id: "rec-00000001", reason: undefined };
const picture = "11111111-0000-4000-8000-000000000003";
interface Part {
  id: string;
  text: string;
  query: string;
  events: { type: number; data: { source?: number } }[];
}

/** A visitor with a browser context and a server of their own. */
async function newVisitor(browser: Browser) {
  const v = {
    page: undefined as unknown as Page,
    /** What the server says when the recorder asks. */
    answer: ON as object,
    delay: 0,
    /** Runs in the page before the recorder loads. */
    early: "",
    /** Paths and visits it was asked about. */
    asked: [] as string[],
    parts: [] as Part[],
    pictures: [] as string[],
  };
  let html = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const raw = Buffer.concat(chunks);
      const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
      const json = (value: unknown) => void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (url.pathname === "/recorder.js") return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(recorder);
      if (url.pathname === "/api/replay") {
        const { href, sessionId } = JSON.parse(text);
        v.asked.push(`${new URL(href).pathname} ${sessionId}`);
        return void setTimeout(json, v.delay, v.answer);
      }
      if (url.pathname.startsWith("/api/replay/")) {
        v.parts.push({ id: url.pathname.slice(12), text, query: url.search, events: JSON.parse(text).events });
        return json({ ok: true });
      }
      if (url.pathname.startsWith("/api/heat/")) return v.pictures.push(text), json({ ok: true });
      res.writeHead(200, { "Content-Type": "text/html" }).end(html);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const end = async () => {
    await v.page?.context().close();
    server.close();
  };

  const open = async (path = "/", wait = 500, first?: () => Promise<unknown>) => {
    html = `<!doctype html><title>Shop</title><div id="app">first page</div>`;
    v.page = await (await browser.newContext()).newPage();
    await v.page.addInitScript(`window.visit = "session-1"; window.openrev = { api: "${base}/api/events", pages: [[location.href, 1, visit, "visible"]] };
      window.tell = (type, value) => { if (type === "consent" && !value) openrev.dropped = openrev.pages.length; if (type === "consent") openrev.denied = !value; dispatchEvent(new CustomEvent("openrev", { detail: { type, value } })); };
      window.app = (html) => { document.getElementById("app").innerHTML = html; };
      window.go = (path, html) => { history.pushState(null, "", path); openrev.pages.push([location.href, performance.now(), visit, "visible"]); tell("pageview", location.href); if (html) app(html); };`);
    await v.page.goto(base + path);
    await first?.();
    if (v.early) {
      await v.page.evaluate(v.early);
      await v.page.waitForTimeout(300);
    }
    await v.page.addScriptTag({ url: "/recorder.js" });
    await asks(1);
    await v.page.waitForTimeout(wait);
  };
  const asks = (n: number) => vi.waitFor(() => expect(v.asked).toHaveLength(n), { timeout: 8000, interval: 20 });
  /** Leaves the website, and gives everything that was ever sent. */
  const leave = async () => {
    await v.page.goto("about:blank");
    await v.page.waitForTimeout(500);
    return [...v.parts.map((p) => p.text), ...v.pictures].join("\n");
  };
  return Object.assign(v, { end, open, asks, leave });
}

const test = it.extend<{ v: Awaited<ReturnType<typeof newVisitor>> }>({
  v: async ({}, use) => {
    const v = await newVisitor(browser);
    await use(v);
    await v.end();
  },
});
let browser: Browser;

// The recorder often waits, so these run side by side.
// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("the recorder in a single-page app", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(() => browser?.close());

  // Away and back again while it waits: the address is the same, and the page may not be.
  test.concurrent.for([true, false])("takes no picture of another page under this one's address, recorded: %s", async (recorded, { v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...(recorded ? ON : OFF), picture };
    await v.page.evaluate(`visit = "session-2"; go("/one", "page one"); setTimeout(() => go("/two", "Marigold"), 500); setTimeout(() => go("/one"), 850)`);
    await v.asks(2);
    await v.page.waitForTimeout(3500);
    await v.page.evaluate(`document.body.append("and more")`);
    const text = await v.leave();
    expect(v.pictures).toEqual([]);
    // The recording isn't broken by it.
    expect(text.includes("and more")).toBe(recorded);
  });

  test.concurrent.for([true, false])("sends nothing once a page the owner excluded was shown while it waits, recorded: %s", async (recorded, { v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...(recorded ? ON : OFF), picture, excludedPaths: ["/account"] };
    await v.page.evaluate(`visit = "session-2"; go("/one", "page one"); setTimeout(() => go("/account", "Balance"), 500); setTimeout(() => go("/one"), 850)`);
    await v.asks(2);
    await v.page.waitForTimeout(3500);
    await v.page.evaluate(`document.body.append("and more")`);
    expect(await v.leave()).toBe("");
  });

  test.concurrent("nor when the page was copied already, and showed the excluded one before the address changed", async ({ v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...OFF, picture, excludedPaths: ["/account"] };
    // It's copied a second after it was opened, and sent a second later.
    await v.page.evaluate(`visit = "session-2"; go("/one", "page one"); setTimeout(() => app("Balance"), 700); setTimeout(() => go("/account"), 1500); setTimeout(() => go("/one", "page one"), 1700)`);
    await v.asks(2);
    await v.page.waitForTimeout(3500);
    expect(v.pictures).toEqual([]);
  });

  /** A browser without the Navigation API. */
  const OLDER = "delete window.navigation; delete Window.prototype.navigation; if (window.navigation) throw new Error('still there')";
  // Addresses after a # that the tracker doesn't count as page views.
  const HASHES = (["pushState", "replaceState", "location.hash", "pushState, older browser", "a pushState kept from before"] as const).flatMap((how) => [true, false].map((recorded) => [how, recorded] as const));
  const to = (how: string, hash: string) => (how === "location.hash" ? `location.hash = "${hash}"` : how.startsWith("a ") ? `kept.call(history, null, "", "${hash}")` : `history.${how.split(",")[0]}(null, "", "${hash}")`);
  const before = (how: string) => (how.includes("older") ? OLDER : "window.kept = history.pushState");
  test.concurrent.for(HASHES)("nor of an excluded page that is no page view, while the server is asked: %s, recorded: %s", async ([how, recorded], { v }) => {
    v.answer = { ...(recorded ? ON : OFF), picture, excludedPaths: ["/#/account"] };
    v.delay = 1000;
    v.early = before(how);
    await v.open("/#/shop", 0);
    await v.page.evaluate(`${to(how, "#/account")}; app("Balance"); setTimeout(() => { ${to(how, "#/shop")}; }, 200)`);
    await v.page.waitForTimeout(3500);
    await v.page.evaluate(`document.body.append("and more")`);
    expect(await v.leave()).toBe("");
  });

  test.concurrent.for(HASHES)("nor when it was drawn before the page was copied, and its address came after: %s, recorded: %s", async ([how, recorded], { v }) => {
    v.answer = { ...(recorded ? ON : OFF), picture, excludedPaths: ["/#/account"] };
    v.early = before(how);
    await v.open("/#/shop", 0);
    // Copied within the first moments, and sent a second later.
    await v.page.evaluate(`app("Balance"); setTimeout(() => { ${to(how, "#/account")}; }, 600); setTimeout(() => { ${to(how, "#/shop")}; app("shop"); }, 800)`);
    await v.page.waitForTimeout(3000);
    expect(await v.leave()).not.toContain("Balance");
    expect(v.pictures).toEqual([]);
  });

  test.concurrent("nor of one that was shown before the recorder was there", async ({ v }) => {
    v.answer = { ...ON, picture, excludedPaths: ["/#/account"] };
    v.early = `location.hash = "#/account"; app("Balance"); setTimeout(() => history.pushState(null, "", "#/shop"), 100)`;
    await v.open("/#/shop");
    await v.page.waitForTimeout(2500);
    expect(await v.leave()).toBe("");
  });

  test.concurrent.for(["a reload", "another page and back"])("records after %s, though an excluded page was open before it", async (how, { v }) => {
    v.answer = { ...ON, picture, excludedPaths: ["/#/account"] };
    await v.open("/#/account", 0, async () => {
      await v.page.evaluate(`history.pushState(null, "", "#/shop")`);
      if (how === "a reload") await v.page.reload();
      else {
        await v.page.goto(new URL("/other", v.page.url()).href);
        await v.page.goBack();
      }
      expect(await v.page.evaluate("[location.hash, performance.getEntriesByType('navigation')[0].type]")).toEqual(["#/shop", how === "a reload" ? "reload" : "back_forward"]);
    });
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    await v.leave();
    expect(v.parts.length).toBeGreaterThan(0);
  });

  // An element's id is a global variable too, where the browser has none of that name.
  test.concurrent.for([
    ["an element", `${OLDER}; document.body.insertAdjacentHTML("beforeend", '<nav id="navigation"></nav>'); if (navigation.tagName !== "NAV") throw new Error("not the element")`],
    ["a list", `window.navigation = ["Home", "Shop"]; if (navigation.length !== 2) throw new Error("not the list")`],
    ["a class of its own", `window.Navigation = class {}; window.navigation = new Navigation(); if (navigation.entries) throw new Error("not its own")`],
  ])("isn't confused by a page's own navigation: %s", async ([, early], { v }) => {
    const errors: string[] = [];
    v.answer = { ...ON, picture, excludedPaths: ["/#/account"] };
    v.early = early;
    await v.open("/#/shop", 0, async () => void v.page.on("pageerror", (err) => errors.push(err.message)));
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    await v.page.evaluate(`document.body.append("and more")`);
    await v.page.waitForTimeout(4500);
    // And it still notices where the page goes.
    await v.page.evaluate(`history.pushState(null, "", "#/account"); app("Balance"); setTimeout(() => history.pushState(null, "", "#/shop"), 200)`);
    await v.page.waitForTimeout(500);
    const text = await v.leave();
    expect(text).toContain("and more");
    expect(text).not.toContain("Balance");
    expect(errors).toEqual([]);
  });

  test.concurrent("leaves the site's own pushState as it is", async ({ v }) => {
    v.answer = { ...ON, excludedPaths: ["/#/account"] };
    v.early = `${OLDER}; const push = history.pushState; history.pushState = function (...a) { push.apply(this, a); return "mine"; }`;
    await v.open("/#/shop");
    expect(await v.page.evaluate(`history.pushState(null, "", "#/account")`)).toBe("mine");
    expect(await v.page.evaluate(`try { history.pushState(null, "", "https://elsewhere.example/"); "" } catch (err) { err.name }`)).toBe("SecurityError");
  });

  test.concurrent("nor of the next page, drawn just before the copy", async ({ v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...OFF, picture };
    await v.page.evaluate(`visit = "session-2"; go("/one", "page one"); setTimeout(() => app("Marigold"), 700); setTimeout(() => go("/two"), 1500); setTimeout(() => go("/one", "page one"), 1700)`);
    await v.asks(2);
    await v.page.waitForTimeout(3500);
    expect(v.pictures).toEqual([]);
  });

  test.concurrent("goes on while the address changes to pages that aren't excluded", async ({ v }) => {
    v.answer = { ...ON, picture, excludedPaths: ["/#/account"] };
    await v.open("/#/shop");
    await v.page.evaluate(`history.replaceState({ a: 1 }, "", "#/shop?page=two"); history.pushState(null, "", "#/hats"); document.body.append("and more")`);
    expect(await v.page.evaluate("[location.hash, history.length > 1]")).toEqual(["#/hats", true]);
    await v.page.waitForTimeout(4500);
    expect(await v.leave()).toContain("and more");
  });

  test.concurrent("takes the picture when nothing comes between", async ({ v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...ON, picture };
    await v.page.evaluate(`visit = "session-2"; go("/one", "page one")`);
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    expect(v.pictures[0]).toContain("page one");
  });

  // A masking that fails as the page is copied ends the recording, and nothing of it is left for the next one.
  test.concurrent.for(["a new visit", "consent withdrawn and given again"])("keeps nothing for the next recording when the masking fails as one begins: %s", async (how, { v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = ON;
    await v.page.evaluate(`const text = JSON.stringify; let n = 0; JSON.stringify = (v, ...a) => { if (v && v.type === 2 && !n++) throw new Error("broken"); return text(v, ...a); }; visit = "session-2"; go("/one", "page one")`);
    await v.asks(2);
    await v.page.waitForTimeout(800);
    // Clicks aren't counted for the next one either.
    await v.page.click("#app");
    await v.page.evaluate(`document.body.append("Marigold")`);
    await v.page.waitForTimeout(100);
    await v.page.evaluate(`document.body.lastChild.remove()`);
    await v.page.waitForTimeout(100);
    v.answer = { ...ON, id: "rec-00000002" };
    if (how === "a new visit") await v.page.evaluate(`visit = "session-3"; go("/two", "page two")`);
    else await v.page.evaluate(`tell("consent", false); tell("consent", true); visit = "session-3"; go("/two", "page two")`);
    await v.asks(3);
    await v.page.waitForTimeout(1000);
    const text = await v.leave();
    expect(text).toContain("page two");
    expect(text).not.toContain("Marigold");
    expect(v.parts.map((p) => [p.id, p.query])).toEqual([["rec-00000002", "?p=1"]]);
    // It begins with a copy of the page.
    expect(v.parts[0].events.slice(0, 2).map((e) => e.type)).toEqual([4, 2]);
  });
});
