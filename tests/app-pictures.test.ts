// The recorder in a single-page app, in a real browser: it takes pictures of pages while it records, and whatever goes
// wrong or changes meanwhile, nothing gets out that the owner's newest rules hide.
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
  pages: number;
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
    /** More of the page. */
    more: "",
    /** How many parts it fails to take. */
    failing: 0,
    /** How many times the recorder gets no answer it can read. */
    silent: 0,
    /** The server takes no more parts of this recording. */
    ended: "",
    /** Paths and visits it was asked about. */
    asked: [] as string[],
    parts: [] as Part[],
    pictures: [] as string[],
    /** How often a part arrived, taken or not. */
    tries: 0,
  };
  let html = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const raw = Buffer.concat(chunks);
      const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
      const json = (value: unknown, status = 200) => void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (url.pathname === "/recorder.js") return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(recorder);
      if (url.pathname === "/api/replay") {
        const { href, sessionId } = JSON.parse(text);
        v.asked.push(`${new URL(href).pathname} ${sessionId}`);
        if (v.silent-- > 0) return void res.writeHead(502).end("Bad gateway");
        return void setTimeout(json, v.delay, v.answer);
      }
      if (url.pathname.startsWith("/api/replay/")) {
        v.tries++;
        if (v.failing-- > 0) return json({}, 500);
        if (url.pathname.endsWith(v.ended || "/none")) return json({ ok: false, stop: true });
        v.parts.push({ id: url.pathname.slice(12), pages: Number(url.searchParams.get("p") ?? 0), text, query: url.search, events: JSON.parse(text).events });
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
    html = `<!doctype html><title>Shop</title><div id="app">first page</div>${v.more}`;
    v.page = await (await browser.newContext()).newPage();
    await v.page.addInitScript(`window.visit = "session-1"; window.openrev = { api: "${base}/api/events", pages: [[location.href, 1, visit, "visible"]] };
      window.tell = (type, value) => { if (type === "consent" && !value) openrev.dropped = openrev.pages.length; if (type === "consent") openrev.denied = !value; dispatchEvent(new CustomEvent("openrev", { detail: { type, value } })); };
      window.app = (html) => { document.getElementById("app").innerHTML = html; };
      window.go = (path, html, wanted) => { history.pushState(null, "", path); openrev.pages.push([location.href, performance.now(), visit, "visible"]); tell("pageview", location.href); if (html) app(html); if (wanted) tell("picture", 1); };`);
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
  /** Opens another page of the app. The tracker says that it needs a picture. */
  const next = (path: string, content: string) => v.page.evaluate(([path, content]) => (window as unknown as { go: (...a: unknown[]) => void }).go(path, content, true), [path, content]);
  /** Leaves the website, and gives everything that was ever sent. */
  const leave = async () => {
    await v.page.goto("about:blank");
    await v.page.waitForTimeout(500);
    return [...v.parts.map((p) => p.text), ...v.pictures].join("\n");
  };
  /** The kinds of events of a recording, in order: 4 and 2 are a copy of the whole page. */
  const kinds = () => v.parts.flatMap((p) => p.events.map((e) => e.type));
  return Object.assign(v, { end, open, asks, next, leave, kinds });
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

  // A rule that can't be used stops everything. It must not look like the rules in use the next time.
  const BROKEN = { mask: ["a:::b"], block: [".secret"], maskText: "all", excludedPaths: ["/account"] };
  test.concurrent.for([
    ["a recording", ON],
    ["a picture", { ...OFF, picture }],
  ] as [string, object][])("sends nothing with a selector the browser can't use, however often it's asked for %s", async ([, answer], { v }) => {
    v.answer = { ...answer, ...BROKEN };
    v.more = `<p class="secret">Marigold</p>`;
    await v.open();
    await v.page.evaluate(`tell("consent", true)`);
    await v.asks(2);
    await v.page.waitForTimeout(1500);
    await v.page.evaluate(`visit = "session-2"; go("/two", "second page")`);
    await v.asks(3);
    await v.page.waitForTimeout(1500);
    await v.page.evaluate(`go("/account", "Balance")`);
    await v.page.waitForTimeout(1500);
    expect(await v.leave()).toBe("");
  });

  test.concurrent.for(["session-1", "session-2"])("ends the recording when such a selector arrives with a picture, also on the next page: %s", async (visit, { v }) => {
    v.more = `<p class="secret">Marigold</p>`;
    await v.open();
    // Not sent yet when the rules change.
    v.answer = { ...ON, ...BROKEN, picture };
    await v.next("/two", "second page");
    await v.asks(2);
    await v.page.waitForTimeout(300);
    await v.page.evaluate(`visit = "${visit}"; go("/three", "third page")`);
    await v.page.waitForTimeout(2000);
    expect(await v.leave()).toBe("");
    // The next visit may ask, as the rules can be others by then.
    expect(v.asked).toHaveLength(visit === "session-1" ? 2 : 3);
  });

  test.concurrent("sends nothing of a page of which the server says that it's excluded, also not what it drew before", async ({ v }) => {
    await v.open();
    v.answer = { ok: false, reason: "excluded" };
    v.delay = 700;
    await v.next("/two", `Balance <i id="clock"></i>`);
    // The page goes on changing, so the last event is always a new one.
    await v.page.evaluate(`setInterval(() => (document.getElementById("clock").textContent = "tick " + Math.random()), 100); 0`);
    await v.asks(2);
    await v.page.waitForTimeout(1500);
    expect(await v.leave()).not.toMatch(/Balance|tick/);
    expect(v.pictures).toEqual([]);
  });

  test.concurrent("doesn't try a part again that was kept under older rules", async ({ v }) => {
    v.failing = 1;
    v.more = `<p class="name">Marigold</p>`;
    await v.open();
    await vi.waitFor(() => expect(v.tries).toBe(1), { timeout: 8000 });
    v.answer = { ...ON, picture, mask: [".name"] };
    await v.next("/two", "second page");
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    // The next part, which would have taken the other one along.
    await vi.waitFor(() => expect(v.parts.length).toBeGreaterThan(0), { timeout: 8000 });
    const text = await v.leave();
    expect(text).toContain("second page");
    expect(text).not.toContain("Marigold");
  });

  test.concurrent("follows newer rules also when no picture is needed any more", async ({ v }) => {
    await v.open();
    v.answer = { ...ON, mask: [".name"], excludedPaths: ["/three"] };
    await v.next("/two", `second page <p class="name">Marigold</p>`);
    await v.asks(2);
    await v.page.waitForTimeout(300);
    await v.page.evaluate(`document.body.insertAdjacentHTML("beforeend", "<p class=name>Petunia</p><p>and more</p>")`);
    await v.page.waitForTimeout(1300);
    // What the page did in the last second before an excluded one isn't sent either.
    await v.page.evaluate(`document.body.append("the last"); setTimeout(() => go("/three", "Balance"), 100)`);
    await v.page.waitForTimeout(1300);
    const text = await v.leave();
    expect(text).toContain("and more");
    expect(text).not.toMatch(/Marigold|Petunia|Balance/);
  });

  test.concurrent("goes on recording as it is when nothing is needed and the rules stay", async ({ v }) => {
    await v.open();
    await v.next("/two", "second page");
    await v.asks(2);
    await v.page.waitForTimeout(300);
    await v.page.evaluate(`document.body.append("and more")`);
    expect(await v.leave()).toContain("and more");
    expect(v.kinds().filter((type) => type === 2)).toHaveLength(1);
  });

  test.concurrent("begins the recording anew after each picture, and counts every page once", async ({ v }) => {
    await v.open();
    v.answer = { ...ON, picture };
    for (const [i, name] of ["shoes", "hats"].entries()) {
      await v.next(`/${name}`, `All our ${name}`);
      await vi.waitFor(() => expect(v.pictures).toHaveLength(i + 1), { timeout: 8000 });
      await v.page.evaluate((name) => document.body.append(`after the ${name}`), name);
    }
    const text = await v.leave();
    expect(text).toContain("after the shoes");
    expect(text).toContain("after the hats");
    expect(v.kinds().filter((type) => type === 2)).toHaveLength(3);
    expect(v.parts.reduce((n, p) => n + p.pages, 0)).toBe(3);
  });

  test.concurrent("takes no picture when another page was open while the server is asked", async ({ v }) => {
    await v.open();
    v.answer = { ...ON, picture };
    v.delay = 600;
    await v.next("/one", "page one");
    await v.asks(2);
    await v.page.evaluate(`go("/two", "Marigold"); go("/one")`);
    await v.page.waitForTimeout(3000);
    expect(v.pictures).toEqual([]);
  });

  test.concurrent("starts for the new visit when one begins while it waits", async ({ v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...ON, picture };
    await v.page.evaluate(`visit = "session-2"; go("/one", "page one")`);
    await v.asks(2);
    v.answer = { ...ON, id: "rec-00000003" };
    await v.page.evaluate(`visit = "session-3"; go("/two", "page two")`);
    await v.asks(3);
    await v.page.waitForTimeout(1500);
    await v.leave();
    expect(v.asked.slice(1)).toEqual(["/one session-2", "/two session-3"]);
    expect(new Set(v.parts.map((p) => p.id))).toEqual(new Set(["rec-00000003"]));
  });

  test.concurrent("stops when the masking fails as the recording begins, and the next visit's begins whole", async ({ v }) => {
    await v.open();
    v.answer = { ...ON, picture };
    // The second copy of the page is the one the recording goes on with. The first is the picture.
    await v.page.evaluate(`const text = JSON.stringify; let n = 0; JSON.stringify = (v, ...a) => { if (v && v.type === 2 && ++n === 2) throw new Error("broken"); return text(v, ...a); }; 0`);
    await v.next("/two", "second page");
    await v.asks(2);
    await v.page.waitForTimeout(1500);
    await v.page.evaluate(`document.body.append("Marigold"); document.body.lastChild.remove()`);
    await v.page.waitForTimeout(200);
    // Nor is it tried again in this visit.
    await v.next("/three", "third page");
    await v.page.waitForTimeout(1800);
    expect(v.asked).toHaveLength(2);
    v.answer = { ...ON, id: "rec-00000002" };
    await v.page.evaluate(`visit = "session-2"; go("/four", "fourth page")`);
    await v.asks(3);
    await v.page.waitForTimeout(1000);
    expect(await v.leave()).not.toContain("Marigold");
    expect(v.parts.filter((p) => p.id === "rec-00000002")[0].events.slice(0, 2).map((e) => e.type)).toEqual([4, 2]);
  });

  test.concurrent("asks for no more pictures once the masking failed in one", async ({ v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...OFF, picture };
    await v.page.evaluate(`const text = JSON.stringify; JSON.stringify = (v, ...a) => { if (v && v.type === 2) throw new Error("broken"); return text(v, ...a); }; 0`);
    await v.next("/two", "second page");
    await v.asks(2);
    await v.page.waitForTimeout(500);
    await v.next("/three", "third page");
    await v.page.waitForTimeout(2500);
    expect([v.asked.length, v.pictures]).toEqual([2, []]);
  });

  test.concurrent("asks once for a page a new visit begins with", async ({ v }) => {
    v.answer = OFF;
    await v.open();
    v.answer = { ...OFF, picture };
    await v.page.evaluate(`visit = "session-2"`);
    await v.next("/two", "second page");
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    await v.page.waitForTimeout(2000);
    expect([v.asked.length, v.pictures.length]).toEqual([2, 1]);
  });

  test.concurrent("doesn't lose the pages and clicks of a part it leaves out for newer rules", async ({ v }) => {
    v.failing = 1;
    await v.open();
    await v.page.click("#app");
    await v.page.click("#app");
    await vi.waitFor(() => expect(v.tries).toBe(1), { timeout: 8000 });
    v.answer = { ...ON, picture, mask: [".name"] };
    await v.next("/two", "second page");
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    await v.leave();
    const total = (name: string) => v.parts.reduce((n, p) => n + Number(new URLSearchParams(p.query).get(name) ?? 0), 0);
    expect([total("p"), total("c")]).toEqual([2, 2]);
  });

  test.concurrent("doesn't send a part that is being compressed when newer rules arrive", async ({ v }) => {
    v.more = `<p class="name">Marigold</p>`;
    // The first part takes long to compress, as on a slow phone.
    v.early = `const blob = Response.prototype.blob; let n = 0; Response.prototype.blob = async function () { const first = !n++; const b = await blob.call(this); if (first) { window.packing = true; await new Promise((done) => setTimeout(done, 3000)); } return b; }; 0`;
    await v.open();
    await v.page.waitForFunction("window.packing", undefined, { timeout: 8000 });
    v.answer = { ...ON, picture, mask: [".name"] };
    await v.next("/two", "second page");
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    await v.page.waitForTimeout(2000);
    const text = await v.leave();
    expect(text).toContain("second page");
    expect(text).not.toContain("Marigold");
    expect(v.parts.reduce((n, p) => n + p.pages, 0)).toBe(2);
  });

  test.concurrent("asks once for a new visit that begins while it asks for the last one", async ({ v }) => {
    v.answer = OFF;
    await v.open();
    v.delay = 500;
    await v.page.evaluate(`visit = "session-2"; go("/one", "page one"); setTimeout(() => { visit = "session-3"; go("/two", "page two"); }, 200)`);
    await v.page.waitForTimeout(2500);
    expect(v.asked.slice(1)).toEqual(["/one session-2", "/two session-3"]);
  });

  test.concurrent("asks again on a later page when it got no answer the first time", async ({ v }) => {
    v.silent = 1;
    v.answer = { ...ON, picture };
    await v.open();
    await v.next("/two", "second page");
    await vi.waitFor(() => expect(v.pictures).toHaveLength(1), { timeout: 8000 });
    expect(await v.leave()).toContain("second page");
    expect(v.parts.length).toBeGreaterThan(0);
  });

  // A picture is copied first and sent a second later.
  const BREAKS = (nth: number) => `const text = JSON.stringify; let n = 0; JSON.stringify = (v, ...a) => { if (v && v.type === 2) { if (++n === ${nth}) throw new Error("broken"); window.copied = n; } if (v && v.type === 3 && window.broken) throw new Error("broken"); return text(v, ...a); }; 0`;
  test.concurrent.for(["as it starts", "on a later page"])("sends no picture when the masking breaks after the copy: %s", async (when, { v }) => {
    if (when === "as it starts") {
      v.answer = { ...ON, picture };
      v.early = BREAKS(0);
      await v.open("/", 0);
    } else {
      await v.open();
      await v.page.evaluate(BREAKS(0));
      v.answer = { ...ON, picture };
      await v.next("/two", "second page");
    }
    // Both copies: the picture's and the recording's.
    await v.page.waitForFunction("window.copied === 2", undefined, { timeout: 8000, polling: 20 });
    await v.page.evaluate(`window.broken = true; document.body.append("and more")`);
    await v.page.waitForTimeout(2500);
    expect(v.pictures).toEqual([]);
  });

  test.concurrent.for(["as it starts", "on a later page"])("nor when it breaks as the recording begins after it: %s", async (when, { v }) => {
    if (when === "as it starts") {
      v.answer = { ...ON, picture };
      v.early = BREAKS(2);
      await v.open("/", 0);
    } else {
      await v.open();
      await v.page.evaluate(BREAKS(2));
      v.answer = { ...ON, picture };
      await v.next("/two", "second page");
    }
    await v.page.waitForFunction("window.copied === 1", undefined, { timeout: 8000, polling: 20 });
    await v.page.waitForTimeout(2500);
    expect(v.pictures).toEqual([]);
  });

  test.concurrent("nor when newer rules arrive after the copy", async ({ v }) => {
    v.more = `<p class="name">Marigold</p>`;
    v.early = BREAKS(0);
    v.answer = { ...OFF, reason: "not_sampled", picture };
    await v.open("/", 0);
    v.answer = { ...ON, mask: [".name"] };
    // A goal a moment ago: the server is asked again just after the copy.
    await v.page.evaluate(`const wait = setTimeout; window.setTimeout = (f, ms, ...a) => wait(f, ms === 1500 ? 0 : ms, ...a); const t = setInterval(() => { if (window.copied) { clearInterval(t); tell("goal", "signup"); } }, 5); 0`);
    await v.asks(2);
    await v.page.waitForTimeout(2500);
    expect(v.pictures).toEqual([]);
    expect(await v.leave()).not.toContain("Marigold");
    expect(v.parts.length).toBeGreaterThan(0);
  });

  test.concurrent("follows newer rules also from an answer that only wants a picture, of a page that was left", async ({ v }) => {
    await v.open();
    v.delay = 500;
    v.answer = { ...OFF, reason: "too_long", picture, mask: [".name"] };
    await v.next("/one", "page one");
    await v.asks(2);
    await v.page.evaluate(`go("/two", "page two")`);
    await v.page.waitForTimeout(1000);
    await v.page.evaluate(`document.body.insertAdjacentHTML("beforeend", "<p class=name>Marigold</p><p>and more</p>")`);
    const text = await v.leave();
    expect(text).toContain("and more");
    expect(text).not.toContain("Marigold");
  });

  test.concurrent("doesn't begin a recording again that the server ended, but still takes pictures", async ({ v }) => {
    v.ended = "rec-00000001";
    v.answer = { ...ON, picture };
    await v.open();
    await vi.waitFor(() => expect(v.tries).toBe(1), { timeout: 8000 });
    await v.page.waitForTimeout(500);
    for (const [i, path] of ["/two", "/three"].entries()) {
      await v.next(path, `page ${path}`);
      await vi.waitFor(() => expect(v.pictures).toHaveLength(i + 2), { timeout: 8000 });
    }
    await v.page.waitForTimeout(4500);
    expect(v.tries).toBe(1);
    // The next visit is another matter.
    v.answer = { ...ON, id: "rec-00000002" };
    await v.page.evaluate(`visit = "session-2"; go("/four", "fourth page")`);
    await v.asks(4);
    await v.page.waitForTimeout(1000);
    expect(await v.leave()).toContain("fourth page");
  });

  test.concurrent("shows the fields of the next recording as they are when the masking broke in a change of one", async ({ v }) => {
    v.more = `<input id="field" class="wide" type="email" placeholder="Your address">`;
    await v.open();
    // Breaks halfway through the change, and only there.
    await v.page.evaluate(`window.set = WeakMap.prototype.set; WeakMap.prototype.set = function (key, value) { if (value && value.class === "narrow") { window.broke = true; throw new Error("broken"); } return set.call(this, key, value); }; document.getElementById("field").className = "narrow"`);
    await v.page.waitForFunction("window.broke", undefined, { timeout: 5000 });
    await v.page.evaluate(`WeakMap.prototype.set = set; document.getElementById("field").className = "wide"`);
    v.answer = { ...ON, id: "rec-00000002" };
    await v.page.evaluate(`visit = "session-2"; go("/two", "second page")`);
    await v.asks(2);
    await v.page.waitForTimeout(1000);
    await v.leave();
    // Nothing of the one that failed.
    expect(new Set(v.parts.map((p) => p.id))).toEqual(new Set(["rec-00000002"]));
    const copy = JSON.stringify(v.parts[0].events.find((e) => e.type === 2));
    expect(copy).toContain('"class":"wide"');
    expect(copy).toContain('"type":"email"');
  });
});
