// script.tests-edit.js in a real browser, as the owner uses it: the link from the dashboard, pointing at the page, and the
// check in both sizes.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { buildSync } from "esbuild";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanChanges, type Changes } from "../src/shared/test-changes";
import type { EditAnswer, EditRequest } from "../src/shared/tests-edit";
import { testsLine } from "../src/shared/tests-line";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
const bundle = (options: object) => buildSync({ bundle: true, write: false, format: "iife", target: ["es2020"], minify: true, legalComments: "none", ...options }).outputFiles![0].text;

const SECRET = "a-secret-of-this-draft";
const KEY = "key-for-an-hour";
const APP = `
import React, { useEffect, useState } from "react";
export function App() {
  const [n, setN] = useState(0);
  useEffect(() => { window.started = true; }, []);
  return <main><h1 id="top">Old headline</h1><button onClick={() => setN(n + 1)}>Clicked {n} times</button></main>;
}`;
const PAGE = `<nav><a href="/other">Prices</a></nav><h1>Save 20% today</h1><p>From $49 <b>a month</b></p><img src="/a.png" width="40" height="40" alt="A bike"><section><h2>What customers say</h2><p>Great</p></section><section style="display:none"><h2>Free returns</h2></section><footer><a href="/other">Prices</a></footer>`;

const until = <T>(get: () => T | Promise<T>, check: (got: T) => void, timeout = 6000) => vi.waitFor(async () => check(await get()), { timeout, interval: 50 });

async function newOwner(browser: Browser, files: Record<string, string>) {
  const o = {
    page: undefined as unknown as Page,
    context: undefined as unknown as BrowserContext,
    saved: null as Changes | null,
    checked: false,
    said: [] as EditRequest[],
    asked: [] as string[],
    bodies: {} as Record<string, string>,
    csp: "",
    /** The pages that the line knows. */
    line: ["/"],
    /** A line from before it said whether it knows the page. */
    old: false,
    /** How long the server takes for the editor, and for the tests of a page. */
    slow: { edit: 0, tests: 0 },
    /** Other tests on the website. */
    others: [] as unknown[],
    errors: [] as string[],
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      o.asked.push(req.url!);
      const json = (value: unknown, status = 200, wait = 0) => void setTimeout(() => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value)), wait);
      if (url.pathname === "/api/tests/site/edit") {
        const said = JSON.parse(Buffer.concat(chunks).toString()) as EditRequest;
        o.said.push(said);
        if (said.key !== KEY) return json({ error: "This link is over. Open the page again from the test in OpenRev" }, 403);
        if (said.changes !== undefined) [o.saved, o.checked] = [said.changes && cleanChanges(said.changes), false];
        if (said.checked) o.checked = JSON.stringify(said.checked) === JSON.stringify(o.saved);
        return json({ name: "Bigger <b>promise</b>", preview: `promise:new:${SECRET}`, changes: o.saved, checked: o.checked } satisfies EditAnswer, 200, o.slow.edit);
      }
      if (url.pathname === "/api/tests/site") {
        const draft = { key: "promise", kind: "test", versions: [["original", 5000], ["new", 5000]], otherwise: "original", pages: ["/"], changes: o.saved };
        return json({ v: 1, domain: "", visits: false, tests: [...(url.searchParams.get("preview") === SECRET ? [draft] : []), ...o.others] }, 200, o.slow.tests);
      }
      if (url.pathname.startsWith("/api/")) return json({ ok: true });
      if (files[url.pathname]) return void res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "max-age=60" }).end(files[url.pathname]);
      if (url.pathname.endsWith(".png")) return void res.writeHead(404).end();
      const line = testsLine("", "site", o.line).replace("<script>", '<script nonce="abc">').replace(/^ *waits: .*\n/m, (waits) => (o.old ? "" : waits));
      res.writeHead(200, { "Content-Type": "text/html", ...(o.csp ? { "Content-Security-Policy": o.csp } : {}) });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop</title><meta name="viewport" content="width=device-width"><script defer src="/js/script.js" data-website-id="site" data-allow-localhost="true"></script>${line}</head><body>${o.bodies[url.pathname] ?? PAGE}</body></html>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async (link: string, path = "/") => {
    o.context ??= await browser.newContext({ viewport: { width: 1280, height: 800 }, userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
    o.context.setDefaultTimeout(6000);
    await o.context.addInitScript("Object.defineProperty(navigator, 'webdriver', { value: false })");
    o.page = await o.context.newPage();
    o.page.on("pageerror", (e) => o.errors.push(e.message));
    await o.page.goto(`${base}${path}#${link}`);
  };
  const button = (name: string | RegExp) => o.page.locator("openrev-editor").getByRole("button", { name, exact: typeof name === "string" });
  const bar = () => o.page.locator("openrev-editor .bar");
  /** Opens a window from the bar, and gives it the size a headless browser doesn't. */
  const window = async (name: "Phone" | "Laptop") => {
    const [win] = await Promise.all([o.page.waitForEvent("popup"), button(new RegExp(`^${name}`)).click()]);
    await win.setViewportSize(name === "Phone" ? { width: 390, height: 780 } : { width: 1280, height: 800 });
    return win;
  };
  const end = async () => {
    await o.context?.close();
    server.closeAllConnections();
    server.close();
  };
  return Object.assign(o, { base, open, button, bar, window, end });
}

const test = it.extend<{ o: Awaited<ReturnType<typeof newOwner>> }>({
  o: async ({}, use) => {
    const o = await newOwner(browser, files);
    await use(o);
    await o.end();
  },
});
let browser: Browser;
let onServer = "";
const files: Record<string, string> = {};

describe.skipIf(!CHROME && !process.env.CI)("the editor on the page", () => {
  beforeAll(async () => {
    const jsx = (contents: string, more: object = {}) => bundle({ stdin: { contents, loader: "jsx", resolveDir: process.cwd() }, define: { "process.env.NODE_ENV": '"production"' }, ...more });
    files["/js/script.js"] = bundle({ entryPoints: ["src/tracker/script.ts"], define: { __HASH_MODE__: "false", __COOKIELESS__: "false", __CONSENT__: "false" } });
    for (const name of ["tests-head", "tests-edit"]) files[`/js/script.${name}.js`] = bundle({ entryPoints: [`src/tracker/${name}.ts`] });
    // A page as frameworks make them: drawn on the server, and taken over by React in the browser.
    files["/react-now.js"] = jsx(`${APP}\nimport { hydrateRoot } from "react-dom/client";\nhydrateRoot(document.getElementById("root"), <App />);`);
    files["/react.js"] = jsx(`${APP}\nimport { hydrateRoot } from "react-dom/client";\nsetTimeout(() => hydrateRoot(document.getElementById("root"), <App />), 1000);`);
    const { createElement } = await import("react");
    const { renderToString } = await import("react-dom/server");
    onServer = renderToString(createElement("main", null, createElement("h1", { id: "top" }, "Old headline"), createElement("button", null, "Clicked ", 0, " times")));
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(async () => browser?.close());

  test.concurrent("the key is gone from the address, and the visit isn't tracked", async ({ o }) => {
    await o.open(`openrev_edit=${KEY}`);
    await o.button("Second page").waitFor();
    expect(o.page.url()).toBe(`${o.base}/`);
    expect(await o.page.evaluate("JSON.stringify(openrevTests)")).not.toContain(KEY);
    await o.page.waitForTimeout(500);
    expect(o.asked.filter((url) => url.includes("/api/events") || url.includes(KEY))).toEqual([]);
    expect(await o.context.cookies()).toEqual([]);
    // The name of the test is text.
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing: Bigger <b>promise</b>"));
    expect(o.errors).toEqual([]);
  });

  test.concurrent.for(["another page", "older, and doesn't say"])("says when the line in the head doesn't know the page yet: visitors would never see the change (%s)", async (which, { o }) => {
    o.line = ["/old"];
    o.old = which !== "another page";
    await o.open(`openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toMatch(/Changing.*Copy the line again/));
    await o.page.locator("h1").click();
    await o.page.locator("openrev-editor textarea").fill("New");
    await o.button("Change").click();
    await o.button(/^Phone/).click();
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Copy the line again"));
    expect(o.context.pages()).toHaveLength(1);
    expect(o.checked).toBe(false);
  });

  test.concurrent("keeps the page that a website has after the #", async ({ o }) => {
    await o.open(`/pricing&openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));
    expect(o.page.url()).toBe(`${o.base}/#/pricing`);
    await o.page.locator("h1").click();
    await o.page.locator("openrev-editor textarea").fill("New");
    await o.button("Change").click();
    const win = await o.window("Phone");
    await win.locator("h1").getByText("New", { exact: true }).waitFor();
    expect(win.url()).toBe(`${o.base}/#/pricing`);
  });

  test.concurrent("a link that's over changes nothing", async ({ o }) => {
    await o.open("openrev_edit=old");
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("This link is over"));
    // The page is an ordinary page again.
    await o.page.locator("nav a").click();
    await o.page.waitForURL("**/other");
  });

  test.concurrent("texts, a picture, hiding and showing, saved and checked in both sizes", async ({ o }) => {
    o.csp = "default-src 'self'; script-src 'nonce-abc' 'self'; style-src 'self' 'unsafe-inline'";
    await o.open(`openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));
    const area = o.page.locator("openrev-editor textarea");
    await o.page.locator("h1").click();
    expect(await area.inputValue()).toBe("Save 20% today");
    // Nothing that a website could read as code.
    for (const code of ["Save <i>30%</i> today", "Save {{ 30 }}% today"]) {
      await area.fill(code);
      await o.button("Change").click();
      expect(await o.page.locator("openrev-editor [role=alert]").innerText()).toMatch(/can't have .* some websites would read that as code/);
      expect(await o.page.locator("h1").innerText()).toBe("Save 20% today");
    }
    await area.fill("Save 30% & more today");
    await o.button("Change").click();
    expect(await o.page.locator("h1").innerText()).toBe("Save 30% & more today");
    // Another one can be put in its place: what's compared stays the original.
    await o.page.locator("h1").click();
    await area.fill("Save 40% today");
    await o.button("Change").click();
    // A link doesn't lead away. The same text elsewhere changes too.
    await o.page.locator("nav a").click();
    await area.fill("Plans");
    await o.button("Change").click();
    expect(await o.page.locator("footer a").innerText()).toBe("Plans");
    await o.page.locator("img").click();
    await o.page.locator("openrev-editor input").fill("https://evil.example/b.png");
    await o.button("Change").click();
    await o.page.locator("openrev-editor input").fill("/b.png");
    await o.button("Change").click();
    await o.page.locator("section h2").first().click();
    await o.button("Choose what's around it").click();
    await o.button("Hide it").click();
    expect(await o.page.locator("section").first().isVisible()).toBe(false);
    await o.button("Hidden parts").click();
    await o.button("Show").click();
    expect(await o.page.locator("section").nth(1).isVisible()).toBe(true);
    await o.button("Save").click();
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Saved."));
    expect(o.saved).toEqual({
      parts: [
        { is: "text", at: ["body>h1:nth-of-type(1)"], was: "Save 20% today", to: "Save 40% today" },
        { is: "text", at: ["body>nav:nth-of-type(1)>a:nth-of-type(1)", "body>footer:nth-of-type(1)>a:nth-of-type(1)"], was: "Prices", to: "Plans" },
        { is: "picture", at: ["body>img:nth-of-type(1)"], was: "/a.png", to: "/b.png" },
        { is: "hide", at: ["body>section:nth-of-type(1)"], was: "What customers say Great" },
        { is: "show", at: ["body>section:nth-of-type(2)"], was: "Free returns" },
      ],
    });
    for (const size of ["Phone", "Laptop"] as const) {
      expect(o.checked).toBe(false);
      const win = await o.window(size);
      await win.locator("h1").getByText("Save 40% today").waitFor();
      await until(() => win.locator("openrev-editor .bar").textContent(), (text) => expect(text).toContain("it stays"), 9000);
    }
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("It works in both sizes"));
    expect(o.checked).toBe(true);
    expect(o.asked.filter((url) => url.includes("/api/events"))).toEqual([]);
    // Without one of the changes it's another test, and has to be checked again.
    await o.page.locator("openrev-editor li").first().getByRole("button").click();
    expect(await o.page.locator("h1").innerText()).toBe("Save 20% today");
    expect(await o.bar().textContent()).not.toContain("✓");
    expect(o.errors).toEqual([]);
  }, 40_000);

  /** As many shops are: a header over everything, a cookie banner at the end, a popup after a while, and the same button often. */
  const shop = `<style>body{margin:0}header{position:sticky;top:0;z-index:2147483647;background:#fff}.cookie{position:fixed;bottom:0;left:0;right:0;height:60px;background:#eee}.pop{position:fixed;inset:0;background:#fff;z-index:9;padding-top:100px}.menu{display:none}</style>
    <header><a href="/other" id="menu">Menu</a><div class="menu">Bikes</div><a href="/other" id="leave">Leave</a></header><h1>Bikes</h1>
    ${Array.from({ length: 24 }, (_, i) => `<div><h2>Bike ${i}</h2><p><button>Add to cart</button></p></div>`).join("")}
    <form action="/other"><button id="send">Send</button></form><button id="last">The last button</button>
    <div class="cookie"><button id="ok">Fine</button></div><div class="pop" style="display:none"><button id="shut">Close popup</button></div>
    <script nonce="abc">
      const by = (id) => document.getElementById(id), pop = document.querySelector(".pop");
      setTimeout(() => (pop.style.display = "block"), 300);
      by("shut").onclick = () => pop.remove();
      by("ok").onclick = () => document.querySelector(".cookie").remove();
      by("menu").onclick = () => (document.querySelector(".menu").style.display = "block");
    </script>`;

  test.concurrent("using the page: a popup closes and a menu opens, but nothing leads away", async ({ o }) => {
    o.bodies["/"] = shop;
    await o.open(`openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));
    await o.page.locator("#shut").click();
    expect(await o.page.locator("openrev-editor .panel").count()).toBe(1);
    await o.button("Use the page").click();
    expect(await o.page.locator("openrev-editor .panel").count()).toBe(0);
    await o.page.locator("#shut").click();
    expect(await o.page.locator(".pop").count()).toBe(0);
    await o.page.locator("#menu").click();
    expect(await o.page.locator(".menu").isVisible()).toBe(true);
    await o.page.locator("#leave").click();
    await o.page.locator("#send").press("Enter");
    await o.page.waitForTimeout(300);
    expect(o.page.url()).toBe(`${o.base}/`);
    expect(o.asked.filter((url) => url.startsWith("/other"))).toEqual([]);
    await o.button("Change the page").click();
    await o.page.locator("#leave").click();
    expect(await o.page.locator("openrev-editor textarea").inputValue()).toBe("Leave");
  });

  test.concurrent("the same text in more places than a test can change: it says so", async ({ o }) => {
    o.bodies["/"] = shop.replace("setTimeout(", "(() => {})(");
    await o.open(`openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));
    const buy = o.page.getByRole("button", { name: "Add to cart" });
    const change = async (all: boolean) => {
      await buy.first().click();
      const box = o.page.locator("openrev-editor input[type=checkbox]");
      expect(await box.isChecked()).toBe(false);
      expect(await o.page.locator("openrev-editor .panel").textContent()).toContain("Also in 9 of the 23 other places with the same text. A test can change 10.");
      if (all) await box.check();
      await o.page.locator("openrev-editor textarea").fill("Buy it");
      await o.button("Change").click();
    };
    await change(false);
    expect(await buy.count()).toBe(23);
    await o.page.locator("openrev-editor li").getByRole("button", { name: "Remove" }).click();
    await change(true);
    expect(await buy.count()).toBe(14);
    // Opened again, it still knows that the others belong to it.
    await o.page.getByRole("button", { name: "Buy it" }).first().click();
    expect(await o.page.locator("openrev-editor input[type=checkbox]").isChecked()).toBe(true);
  });

  const ready = (o: { bar: () => { textContent: () => Promise<string | null> } }) => until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));

  test.concurrent("a text around another one: each piece by itself", async ({ o }) => {
    o.bodies["/"] = "<p>From $49 <b>today</b> per month</p>";
    await o.open(`openrev_edit=${KEY}`);
    await ready(o);
    await o.page.locator("body > p").click({ position: { x: 5, y: 5 } });
    const areas = o.page.locator("openrev-editor textarea");
    expect(await areas.count()).toBe(2);
    await areas.first().fill("From $39");
    await o.button("Change").click();
    expect(await o.page.locator("body > p").innerText()).toBe("From $39 today per month");
    await o.page.locator("body > p").click({ position: { x: 5, y: 5 } });
    await areas.nth(1).fill("per year");
    await o.button("Change").click();
    expect(await o.page.locator("body > p").innerText()).toBe("From $39 today per year");
  });

  test.concurrent("a text changed in two places, opened again: both change. One with a change of its own keeps it", async ({ o }) => {
    o.bodies["/"] = `${["nav", "section", "footer"].map((name) => `<${name}><a href="/other">Prices</a></${name}>`).join("")}`;
    await o.open(`openrev_edit=${KEY}`);
    await ready(o);
    const change = async (at: string, to: string, all: boolean) => {
      await o.page.locator(`${at} a`).click();
      await o.page.locator("openrev-editor input[type=checkbox]").setChecked(all);
      await o.page.locator("openrev-editor textarea").fill(to);
      await o.button("Change").click();
    };
    await change("section", "Offers", false);
    await change("nav", "Plans", true);
    const texts = () => o.page.locator("a").allInnerTexts();
    expect(await texts()).toEqual(["Plans", "Offers", "Plans"]);
    await o.page.locator("footer a").click();
    expect(await o.page.locator("openrev-editor input[type=checkbox]").isChecked()).toBe(true);
    await o.page.locator("openrev-editor textarea").fill("Costs");
    await o.button("Change").click();
    expect(await texts()).toEqual(["Costs", "Offers", "Costs"]);
  });

  test.concurrent("a change made while the last one is being saved isn't lost", async ({ o }) => {
    await o.open(`openrev_edit=${KEY}`);
    await ready(o);
    const change = async (to: string) => {
      await o.page.locator("h1").click();
      await o.page.locator("openrev-editor textarea").fill(to);
      await o.button("Change").click();
    };
    await change("First");
    o.slow.edit = 1000;
    await o.button("Save").click();
    await change("Second");
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("without what you've changed since"));
    o.slow.edit = 0;
    await o.button("Save").click();
    await until(() => o.saved, (saved) => expect(saved).toMatchObject({ parts: [{ to: "Second" }] }));
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Saved. Now look at it"));
  });

  test.concurrent("a preview has what everyone gets from another test, and the original of one that's running", async ({ o }) => {
    o.bodies["/"] = "<h1>Old headline</h1><h2>Old offer</h2><p>Old price</p>";
    const to = (name: string, was: string) => ({ parts: [{ is: "text", at: [`body>${name}:nth-of-type(1)`], was, to: "New" }] });
    o.saved = to("h1", "Old headline") as Changes;
    const other = { kind: "test", otherwise: "original", pages: ["/"] };
    o.others = [
      { ...other, key: "decided", versions: [["new", 10000]], changes: to("h2", "Old offer") },
      { ...other, key: "running", versions: [["original", 1], ["new", 9999]], changes: to("p", "Old price") },
    ];
    await o.open(`openrev_test=promise:new:${SECRET}`);
    await until(() => o.page.locator("h1,h2,body>p").allInnerTexts(), (texts) => expect(texts).toEqual(["New", "New", "Old price"]));
  });

  test.concurrent("the bar stays, whatever the page does with what's in its body", async ({ o }) => {
    o.bodies["/"] = "<style>body > * { display: none !important; opacity: 0 !important; transform: scale(0) !important }</style><h1>Hidden</h1>";
    await o.open(`openrev_edit=${KEY}`);
    await ready(o);
    await o.button("Second page").click();
    await o.button("Cancel").click();
    await o.page.evaluate("document.body.innerHTML = '<h1>Drawn again</h1>'");
    await o.button("Second page").click();
    expect(await o.page.locator("openrev-editor input").isVisible()).toBe(true);
  });

  test.concurrent("the bar moves away from the end of the page", async ({ o }) => {
    o.bodies["/"] = shop.replace("setTimeout(", "(() => {})(");
    await o.open(`openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));
    const top = async (el: string) => (await o.page.locator(`openrev-editor ${el}`).boundingBox())!;
    await o.button("Move up").click();
    expect((await top(".bar")).y).toBeLessThan(20);
    // The cookie banner is free now, and so is the bar when the panel opens.
    await o.page.locator("#ok").click();
    const [bar, panel] = [await top(".bar"), await top(".panel")];
    expect(panel.y).toBeGreaterThan(bar.y + bar.height);
    await o.button("Cancel").click();
    await o.button("Move down").click();
    expect((await top(".bar")).y).toBeGreaterThan(400);
  });

  test.concurrent("a text under an empty link", async ({ o }) => {
    o.bodies["/"] = `<div style="position:relative;width:400px;height:200px"><h2>Winter sale</h2><a href="/other" style="position:absolute;inset:0"></a></div>`;
    await o.open(`openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));
    const at = (await o.page.locator("h2").boundingBox())!;
    await o.page.mouse.click(at.x + 20, at.y + at.height / 2);
    expect(await o.page.locator("openrev-editor textarea").inputValue()).toBe("Winter sale");
    expect(o.page.url()).toBe(`${o.base}/`);
  });

  test.concurrent("a page that puts its own text back doesn't pass", async ({ o }) => {
    o.bodies["/"] = `<h1>Old headline</h1><script nonce="abc">setTimeout(() => setInterval(() => (document.querySelector("h1").textContent = "Price " + Date.now()), 100), 1500)</script>`;
    o.saved = { parts: [{ is: "text", at: ["body>h1:nth-of-type(1)"], was: "Old headline", to: "New" }] };
    await o.open(`openrev_edit=${KEY}`);
    await o.window("Phone");
    await until(() => o.bar().textContent(), (text) => expect(text).toMatch(/Phone ✗.*didn't stay/), 9000);
    expect(o.checked).toBe(false);
  }, 20_000);

  test.concurrent("a page that puts the original back again and again doesn't pass", async ({ o }) => {
    o.bodies["/"] = `<h1>Old headline</h1><script nonce="abc">setTimeout(() => {
      const h1 = document.querySelector("h1"), back = () => h1.innerText !== "Old headline" && (h1.textContent = "Old headline");
      new MutationObserver(back).observe(h1, { childList: true, characterData: true, subtree: true });
      back();
    }, 1500)</script>`;
    o.saved = { parts: [{ is: "text", at: ["body>h1:nth-of-type(1)"], was: "Old headline", to: "New" }] };
    await o.open(`openrev_edit=${KEY}`);
    await o.window("Phone");
    await until(() => o.bar().textContent(), (text) => expect(text).toMatch(/Phone ✗.*didn't stay/), 9000);
  }, 20_000);

  test.concurrent("React was faster than the check: it looks again, whatever else is on the page", async ({ o }) => {
    o.bodies["/"] = `<a href="/other">Not React's</a><div id="root">${onServer}</div><script src="/react-now.js" nonce="abc"></script>`;
    o.saved = { parts: [{ is: "text", at: ["#top"], was: "Old headline", to: "New" }] };
    o.slow.tests = 700;
    await o.open(`openrev_edit=${KEY}`);
    const win = await o.window("Laptop");
    await until(() => win.evaluate("sessionStorage.openrev_tries").catch(() => null), (tries) => expect(tries).toBe("1"), 9000);
  }, 20_000);

  test.concurrent("a text on a page that React takes over: fine. When React minds after all, it's refused, but hiding a part isn't", async ({ o }) => {
    o.bodies["/"] = `<div id="root">${onServer}</div><script src="/react.js" nonce="abc"></script>`;
    o.saved = { parts: [{ is: "text", at: ["#top"], was: "Old headline", to: "New" }] };
    await o.open(`openrev_edit=${KEY}`);
    await o.window("Laptop");
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Laptop ✓"), 9000);
    // A script of the page writes what it sees, before React starts.
    o.bodies["/"] += `<script nonce="abc">setTimeout(() => { const h1 = document.querySelector("h1"); h1.textContent = h1.innerText; }, 800)</script>`;
    await o.open(`openrev_edit=${KEY}`);
    await o.window("Laptop");
    await until(() => o.bar().textContent(), (text) => expect(text).toMatch(/Laptop ✗.*drawn by React, and React minds/), 9000);
    o.saved = { parts: [{ is: "hide", at: ["#top"], was: "Old headline" }] };
    // An error of the page itself, about something else.
    o.bodies["/"] += `<script nonce="abc">setTimeout(() => { throw new Error("Minified React error #418"); }, 500)</script>`;
    await o.open(`openrev_edit=${KEY}`);
    await o.window("Laptop");
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Laptop ✓"), 9000);
  }, 40_000);

  test.concurrent("a second page", async ({ o }) => {
    // To the same path, but of another website.
    o.bodies["/b"] = `<h1>Second page</h1><link rel="canonical" href="https://other.example/">`;
    await o.open(`openrev_edit=${KEY}`);
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Changing"));
    await o.button("Second page").click();
    const input = o.page.locator("openrev-editor input");
    for (const wrong of ["https://evil.example/", "//evil.example", "/"]) {
      await input.fill(wrong);
      await o.button("Use this page").click();
      expect(await o.page.locator("openrev-editor [role=alert]").textContent()).not.toBe("");
    }
    await input.fill("/b");
    await o.button("Use this page").click();
    // It saves by itself before it opens a window.
    const win = await o.window("Phone");
    await win.waitForURL("**/b");
    await until(() => o.bar().textContent(), (text) => expect(text).toContain("Phone ✓"), 12_000);
    expect(o.saved).toEqual({ page: "/b" });
    expect(await o.bar().textContent()).toContain("canonical link");
    // And back to the original from there.
    await win.locator("openrev-editor").getByRole("button", { name: "Original" }).click();
    await win.waitForURL(`${o.base}/`);
    await win.locator("h1").getByText("Save 20% today").waitFor();
  }, 30_000);
});
