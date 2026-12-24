// Session replay's recorder in a real browser: what it sends, and above all what it must not send.
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const recorder = buildSync({ entryPoints: ["src/tracker/replay.ts"], bundle: true, write: false, format: "iife", target: ["es2017"], minify: true }).outputFiles[0].text;

/** What matches, with a little around it. */
const leaks = (text: string, pattern: RegExp) => [...text.matchAll(new RegExp(pattern.source, pattern.flags + "g"))].slice(0, 5).map((m) => text.slice(Math.max(0, m.index - 60), m.index + 40));

interface Sent {
  text: string;
  query: string;
  gzip: boolean;
}

// On GitHub a missing browser is a failure, not a reason to skip the privacy tests.
describe.skipIf(!CHROME && !process.env.CI)("the recorder", () => {
  let browser: Browser;
  let server: Server;
  let base: string;
  let html = "";
  let csp = "";
  let rules: Record<string, unknown> = {};
  let answer: (() => unknown) | null = null;
  let partAnswer: () => [number, unknown] = () => [202, { ok: true }];
  let starts: Record<string, unknown>[] = [];
  let sent: Sent[] = [];
  let page: Page;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url!, "http://x");
        const json = (status: number, value: unknown) => res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }).end(JSON.stringify(value));
        if (url.pathname === "/api/replay") {
          starts.push(JSON.parse(body.toString()));
          return json(200, answer ? answer() : { ok: true, id: "rec-00000001", maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [], ...rules });
        }
        if (url.pathname.startsWith("/api/replay/")) {
          const [status, value] = partAnswer();
          const gzip = body[0] === 0x1f;
          if (status < 300) sent.push({ text: (gzip ? gunzipSync(body) : body).toString(), query: url.search, gzip });
          return json(status, value);
        }
        if (url.pathname === "/recorder.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(recorder);
        if (url.pathname === "/frame") return res.writeHead(200, { "Content-Type": "text/html" }).end("<p>secret-frame</p><input value='secret-frame-field'>");
        if (/\.(png|css)$/.test(url.pathname)) return res.writeHead(404).end();
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...(csp ? { "Content-Security-Policy": csp } : {}) }).end(html);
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
    [html, csp, rules, answer, starts, sent] = ["", "", {}, null, [], []];
    partAnswer = () => [202, { ok: true }];
  });

  /** Opens a page with a stand-in for the tracker, as the recorder sees it. */
  const open = async (body: string, opts: { path?: string; head?: string; init?: string } = {}) => {
    html = `<!doctype html><html><head><title>Shop</title>${opts.head ?? ""}</head><body>${body}</body></html>`;
    page = await (await browser.newContext()).newPage();
    await page.addInitScript(`window.openrev = { api: "${base}/api/events", pages: [[location.href, 1, "session-1", "visible"]] };
      window.tell = (type, value) => { if (type === "consent" && !value) openrev.dropped = openrev.pages.length; if (type === "consent") openrev.denied = !value; dispatchEvent(new CustomEvent("openrev", { detail: { type, value } })); };
      window.go = (path) => { history.pushState(null, "", path); openrev.pages.push([location.href, 1, openrev.pages.at(-1)[2], "visible"]); setTimeout(() => tell("pageview", location.href)); };
      ${opts.init ?? ""}`);
    await page.goto(base + (opts.path ?? "/"));
    const before = starts.length;
    // As the tracker does it, so that it works with Trusted Types.
    await page.evaluate(() => {
      const w = window as unknown as { trustedTypes?: { createPolicy: (name: string, rules: object) => { createScriptURL: (url: string) => string } } };
      const script = document.createElement("script");
      script.src = w.trustedTypes ? w.trustedTypes.createPolicy("openrev", { createScriptURL: (url: string) => url }).createScriptURL("/recorder.js") : "/recorder.js";
      return new Promise((resolve) => ((script.onload = resolve), document.head.append(script)));
    });
    if (!opts.init) await vi.waitFor(() => expect(starts.length).toBeGreaterThan(before));
    await page.waitForTimeout(150);
  };
  /** Hides the page, which sends what's waiting. */
  const leave = async (wait = 250) => {
    await page.waitForTimeout(wait);
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(250);
    return sent.map((s) => s.text).join("\n");
  };
  const events = () => sent.flatMap((s) => JSON.parse(s.text).events as { type: number; data: Record<string, never> }[]);
  const custom = (tag: string) => events().filter((e) => e.type === 5 && (e.data.tag as unknown) === tag);

  it("never sends what was typed, in any kind of field, before or after it began", async () => {
    await open(`
      <input id="a" value="secret-initial"><input id="cleared" value="secret-default"><input type="hidden" name="csrf" value="secret-hidden">
      <input id="pw" type="password" value="secret-pw"><input id="cc" name="cardnumber"><input id="otp" autocomplete="one-time-code">
      <input type="radio" name="r" id="r1" value="secret-radio"><input type="checkbox" id="c1" value="secret-check">
      <select id="s"><option value="secret-opt1">One</option><option value="secret-opt2">Two</option></select>
      <textarea id="t">secret-area</textarea><div id="e" contenteditable><b>secret-edit</b></div>
      <div role="textbox" id="rt">secret-role</div><input type="search" id="q"><input type="range" id="range" min="0" max="99999" value="77345">
      <input type="submit" value="Buy now">`);
    await page.evaluate(() => ((document.getElementById("cleared") as HTMLInputElement).value = ""));
    for (const id of ["a", "cc", "otp", "q", "t"]) await page.type(`#${id}`, "secret-typed 4242");
    await page.click("#e");
    await page.keyboard.type("secret-keys");
    await page.keyboard.press("Tab");
    await page.click("#r1");
    await page.click("#c1");
    await page.selectOption("#s", "secret-opt2");
    await page.evaluate(() => {
      const d = document;
      (d.getElementById("a") as HTMLInputElement).value = "secret-script";
      d.getElementById("a")!.setAttribute("value", "secret-attribute");
      d.getElementById("t")!.textContent = "secret-area2";
      // A password shown by an eye button.
      d.getElementById("pw")!.setAttribute("type", "text");
      (d.getElementById("pw") as HTMLInputElement).value = "secret-pw2";
      const late = d.createElement("div");
      late.innerHTML = '<input value="secret-late"><textarea>secret-late-area</textarea><p contenteditable>secret-late-edit</p>';
      d.body.append(late);
    });
    const text = await leave();
    expect(text).toContain("Buy now");
    expect(text).toContain("••••••");
    expect(leaks(text, /secret|4242|77345/)).toEqual([]);
  });

  it("doesn't tell that something was typed in a password or card field, nor how long any text is", async () => {
    // As React does it: every key changes the attribute too.
    await open(`<input id="pw" type="password"><input id="cc" name="cardnumber"><input id="a"><div id="e" contenteditable>x</div>
      <script>addEventListener("input", (e) => e.target.value !== undefined && e.target.setAttribute("value", e.target.value))</script>`);
    const before = async (id: string) => {
      const n = events().length;
      sent = [];
      await page.type(`#${id}`, "hunter2 hunter2");
      await leave();
      return n;
    };
    for (const id of ["pw", "cc"]) {
      await before(id);
      expect(events().filter((e) => e.type === 3 && [0, 5].includes(e.data.source as unknown as number))).toEqual([]);
    }
    await before("a");
    expect(events().filter((e) => e.type === 3 && (e.data.source as unknown) === 0).length).toBeLessThan(2);
    sent = [];
    await before("e");
    expect(events().filter((e) => e.type === 3 && (e.data.source as unknown) === 0).length).toBeLessThan(3);
  });

  it("shows what was chosen, but not under a rule that hides", async () => {
    // Real fields, one that's ticked from the start, and buttons as component libraries make them.
    const form = (yes: boolean) => `<form id="health">
      <input type="radio" name="r" id="yes"${yes ? " checked" : ""}><input type="radio" name="r" id="no"${yes ? "" : " checked"}><input type="checkbox" id="box"${yes ? " checked" : ""}>
      <div role="radio" id="own" aria-checked="${yes}" data-state="${yes ? "checked" : "unchecked"}">Diabetes</div><button type="button" id="toggle" aria-pressed="false">Smoker</button></form>`;
    const record = async (yes: boolean) => {
      await open(form(yes));
      // Without the mouse: where it clicks is recorded either way.
      await page.evaluate((yes) => {
        const $ = (id: string) => document.getElementById(id)!;
        for (const id of yes ? ["no", "box", "yes"] : ["yes", "no"]) $(id).click();
        $("own").setAttribute("aria-checked", String(!yes));
        $("own").setAttribute("data-state", yes ? "unchecked" : "checked");
        if (yes) $("toggle").setAttribute("aria-pressed", "true");
        else $("toggle").removeAttribute("aria-pressed");
      }, yes);
      await leave();
      const kept = events().filter((e) => [2, 3].includes(e.type) && (e.data.source as unknown) !== 2);
      await page.context().close();
      sent = [];
      return JSON.stringify(kept.map((e) => e.data));
    };
    const shown = [await record(true), await record(false)];
    expect(shown[0]).toMatch(/"isChecked":true/);
    expect(shown[0]).toMatch(/"checked":true/);
    expect(shown[0]).not.toBe(shown[1]);
    rules = { mask: ["#health"] };
    const hidden = [await record(true), await record(false)];
    expect(hidden[0]).toBe(hidden[1]);
    expect(leaks(hidden[0], /isChecked|"checked"|aria-(checked|pressed)|data-state/)).toEqual([]);
  });

  it("hides typed words wherever the page repeats them", async () => {
    await open(`<div id="grow"><textarea id="t"></textarea></div><input id="q" value="Prefilled"><p id="results"></p><div id="mirror"></div><div id="boxes"></div>
      <div role="searchbox" id="role">Zebra</div><div class="monaco-editor"><span id="code"></span></div><div id="edit" contenteditable></div><p id="late"></p>`);
    await page.type("#t", "Hannah lives here");
    await page.press("#q", "End");
    await page.keyboard.type(" Marjorie");
    await page.evaluate(() => {
      const $ = (id: string) => document.getElementById(id)!;
      $("grow").setAttribute("data-replicated-value", ($("t") as HTMLTextAreaElement).value);
      $("grow").setAttribute("title", "HANNAH LIVES");
      $("grow").style.setProperty("--v", '"Hannah"');
      $("results").textContent = "No results for “prefilled marjorie”. Marjorie?";
      // What was typed a moment before, as a slow search shows it.
      $("mirror").textContent = "Suggestions for Marjo";
      $("code").textContent = "const zebra = 1";
    });
    await page.type("#t", "Q");
    await page.evaluate(() => {
      const b = document.createElement("b");
      b.textContent = "Q";
      document.getElementById("boxes")!.append(b);
    });
    await page.click("#edit");
    await page.keyboard.type("Ferdinand");
    await page.evaluate(() => {
      document.getElementById("edit")!.remove();
      document.getElementById("late")!.textContent = "Saved: Ferdinand";
    });
    const text = await leave();
    expect(text).toContain("No results for");
    expect(text).toContain("Saved: ••••••");
    expect(leaks(text, /hannah|lives|marjo|prefilled|zebra|ferdinand|>Q<|"textContent":"Q"/i)).toEqual([]);
  });

  it("cleans styles, unknown attributes, keys and pictures inside the page", async () => {
    const svg = `data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg'><text>secret</text></svg>")}`;
    await open(
      `<div id="s" style="--n:'jane@example.com 48151';background:url(/a.png?u=48151)"></div><div data-token="eyJabcdEFGHijkl" data-size="big" data-user="Jane Doe">sk_live_abcDEFghiJKL9xyz</div>
       <svg customer="secret48151" xlink:title="Nr 48151"><path d="M9 9" stroke-width="2"/></svg><img src="${svg}"><img src="data:image/png;base64,${"A".repeat(5000)}secret">
       <div data-openrev-mask style="background:url(/avatars/secret.png)">x</div>`,
      { head: `<style>.a::after{content:"jane@example.com 48151"} .b{background:url("/b.png?token=48151secret")} .i::before{content:"\\f101"} input[type="text"]{color:red} @font-face{font-family:X;src:url(/x.woff2) format("woff2")}</style>` },
    );
    await page.evaluate(() => {
      const sheet = document.styleSheets[0];
      sheet.insertRule('.c::after{content:"jane@example.com 48151"}');
      (sheet.cssRules[0] as CSSStyleRule).style.setProperty("content", '"48151"');
      const adopted = new CSSStyleSheet();
      adopted.replaceSync('.d::after{content:"48151"} .e{background:url(/e.png?u=48151)}');
      document.adoptedStyleSheets = [adopted];
      document.getElementById("s")!.style.background = "url(/c.png?u=48151)";
    });
    const text = await leave();
    expect(leaks(text, /48151|jane|secret|eyJ|sk_live|Doe/i)).toEqual([]);
    for (const kept of ["/a.png", "/b.png", "M9 9", '"data-size":"big"', "woff2", 'type=\\\"text']) expect(text).toContain(kept);
    expect(text).toMatch(/content: ?\\"(\\\\f101|\uf101)/);
  });

  it("isn't fooled by fields named like the browser's own properties", async () => {
    await open(`<form id="f"><input name="parentNode"><input name="localName"><input name="host"><input name="isContentEditable"><input name="assignedSlot"><input name="closest"><button type="button" id="b">Hello 48151</button></form>`);
    await page.evaluate("Element.prototype.setAttribute.call(document.getElementById('f'), 'title', 'Order 48151')");
    await page.evaluate("document.getElementById('b').click()");
    // Not page.click: Playwright walks up the page through parentNode itself, and never comes back.
    await page.mouse.click(20, 20);
    expect(await page.evaluate("1 + 1")).toBe(2);
    const text = await leave();
    expect(text).toContain("Order *****");
    expect(text).not.toContain("48151");
  });

  it("hides what's put in the slot of a hidden place, and what a blocked element gets later", async () => {
    rules = { block: ["#gone"] };
    await open(`<div id="host">Jane Light</div><div id="gone">Jane One</div>`, {
      head: `<script>addEventListener("DOMContentLoaded", () => { document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<div data-openrev-mask><slot></slot></div>" })</script>`,
    });
    await page.evaluate("window.root = document.getElementById('gone').attachShadow({ mode: 'open' }); root.innerHTML = '<p>Jane Two</p>'");
    await page.waitForTimeout(100);
    await page.evaluate("root.firstChild.firstChild.data = 'Jane Three'; root.append('Jane Four'); document.getElementById('host').firstChild.data = 'Jane Late'");
    expect(await leave()).not.toContain("Jane");
  });

  it("hides emails and digits in the page's text, wherever they are", async () => {
    await open(
      `<h1>Hello World</h1><p id="p">Order 48151 for jane.doe+x@example.com, call ٠١٢٣٤ or +1 (555) 010-9999</p>
       <img alt="Card 48151" title="jane.doe+x@example.com" src="/u.png?user=jane.doe+x@example.com&t=48151">
       <a href="/orders/48151?email=jane.doe%2Bx%40example.com" aria-label="Order 48151">Your order</a>
       <button data-email="jane.doe+x@example.com" data-id="48151" placeholder="48151">Go</button>
       <div style="background:url('/b.png?u=48151')"></div><svg width="10" height="10"><title>48151</title><text>48151</text><path d="M1 2 3 4"/></svg>
       <user-card email="jane.doe+x@example.com" number="48151"></user-card><div id="host"></div><noscript>48151</noscript><!-- jane.doe+x@example.com -->
       <table><tr><td>48151</td></tr></table><option value="48151">48151</option><meter value="0.48151"></meter>`,
      { path: "/orders/48151?email=jane.doe%2Bx%40example.com#48151", head: `<meta name="user" content="48151"><link rel="canonical" href="/orders/48151"><title>Order 48151</title>` },
    );
    await page.evaluate(() => {
      const root = document.getElementById("host")!.attachShadow({ mode: "open" });
      // Text right in a shadow root has no parent element.
      root.innerHTML = "48151 jane.doe+x@example.com<p>48151</p>";
      document.getElementById("p")!.firstChild!.nodeValue = "Now 48151 and jane.doe+x@example.com";
      document.getElementById("p")!.setAttribute("title", "48151");
      document.body.append("48151");
      const p = document.createElement("p");
      p.innerHTML = '<b title="48151">jane.doe+x@example.com</b>';
      document.body.append(p);
    });
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      const root = document.getElementById("host")!.shadowRoot!;
      root.firstChild!.nodeValue = "changed 48151";
      root.append("48151");
    });
    const text = await leave();
    expect(text).toContain("Hello World");
    expect(text).toContain("Your order");
    expect(text).toContain("M1 2 3 4");
    expect(leaks(text, /48151|jane|email=|example\.com|٠/)).toEqual([]);
    expect(events().find((e) => e.type === 4)!.data.href).toBe(`${base}/orders/*****`);
  });

  it("hides keys, digits and typed words in the page's own address", async () => {
    await open(`<input id="q">`, { path: "/reset/Zk8fQ2xLw9TtYb4RmN7c/caf%C3%A9" });
    const text = await leave();
    expect(leaks(text, /Zk8f|TtYb/)).toEqual([]);
    const address = String(events().find((e) => e.type === 4)!.data.href);
    expect(address.slice(0, base.length + 1)).toBe(`${base}/`);
    expect(address).toContain("***");
    // Typed words too, on the next page of an app.
    await page.type("#q", "Marigold");
    await page.evaluate(() => (window as unknown as { go: (p: string) => void }).go("/search/Marigold"));
    await page.waitForTimeout(300);
    expect(leaks(await leave(), /marigold/i)).toEqual([]);
  });

  it("follows the owner's rules, and the closest one counts", async () => {
    rules = { maskText: "personal", mask: [".private"], block: ["#gone"], unmask: [".prices"] };
    await open(`
      <div class="private">Jane Doe<span class="prices">$ 19</span><img src="/secret.png" alt="Jane"><div id="phost"></div></div>
      <div data-openrev-mask>Jane Roe</div><div id="gone">Jane Blocked</div><div data-openrev-block>Jane Attribute</div>
      <div class="prices">$ 1234 <i class="private">Jane Inner</i><input value="Jane Typed"></div><p data-openrev-unmask>Tel 5678</p>`);
    await page.evaluate(() => {
      // A rule on the outside holds for the shadow root inside.
      document.getElementById("phost")!.attachShadow({ mode: "open" }).innerHTML = "Jane Shadow<p>Jane Deep</p>";
      document.querySelector(".private")!.append("Jane Late");
      document.getElementById("gone")!.textContent = "Jane Changed";
    });
    const text = await leave();
    expect(text).toContain("$ 19");
    expect(text).toContain("$ 1234");
    expect(text).toContain("Tel 5678");
    expect(leaks(text, /Jane|Doe|Roe|Late|secret/)).toEqual([]);
  });

  it("can hide all text, and still shows how the page looks", async () => {
    rules = { maskText: "all" };
    await open(`<nav class="p-4 menu" data-state="open">Menu items</nav><input type="submit" value="Buy it"><img alt="Hat" src="/hat.png">`);
    // Neither in errors, goals and paths.
    await page.evaluate("tell('goal', 'Hat bought'); go('/Shop/jane-doe'); setTimeout(() => { throw new TypeError('No Hat for Jane') })");
    const text = await leave();
    expect(custom("error").map((e) => e.data.payload as unknown)).toEqual([{ message: "TypeError" }]);
    expect(leaks(text, /Menu items|Buy it|Hat|Shop|[Jj]ane/)).toEqual([]);
    for (const kept of ["p-4 menu", '"data-state":"open"', "/hat.png", "**** *****"]) expect(text).toContain(kept);
  });

  it("records nothing with a broken mask, and only ignores a broken unmask", async () => {
    // The browser closes what's open, which would swallow the rule after it, and :is() ignores what it doesn't know.
    for (const broken of ["div:::x", '[data-x="a', ".a:is(.b", ":is(.b", ":not([x", ".a/*", ":is(.private:::x)", ".a,", ""]) {
      for (const list of ["mask", "block"]) {
        rules = { [list]: [broken, ".private"] };
        await open("<p class=private>Hello</p>");
        expect([broken, list, await leave()]).toEqual([broken, list, ""]);
        await page.context().close();
      }
    }
    rules = { mask: ['a[title="]"], b:not(.c, [d])', ".private"] };
    await open("<p>Hello</p><p class=private>Secret</p>");
    expect(await leave()).toMatch(/^(?=[^]*Hello)(?![^]*Secret)/);
    await page.context().close();
    rules = { unmask: ["div:::x"] };
    await open("<p>Hello 123</p>");
    const text = await leave();
    expect(text).toContain("Hello ***");
  });

  it("never records frames, not even the page's own", async () => {
    await open(`<iframe src="/frame"></iframe><iframe srcdoc="<p>secret-srcdoc</p>"></iframe><object data="/frame"></object>`);
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const f = document.createElement("iframe");
      f.src = "/frame?secret-late";
      document.body.append(f);
      document.querySelector("iframe")!.setAttribute("src", "/frame?secret-changed");
    });
    await page.waitForTimeout(300);
    const text = await leave();
    expect(text).not.toContain("secret");
    expect(text).not.toContain("/frame");
  });

  it("does nothing for browsers that opt out", async () => {
    for (const init of ["Object.defineProperty(navigator, 'globalPrivacyControl', { value: true })", "Object.defineProperty(navigator, 'doNotTrack', { value: '1' })"]) {
      await open("<p>Hello</p>", { init });
      await leave();
      await page.context().close();
    }
    expect([starts, sent]).toEqual([[], []]);
  });

  it("stops at once when consent is withdrawn, and drops what wasn't sent", async () => {
    await open("<p>Hello</p>");
    await page.evaluate("tell('consent', false)");
    await page.evaluate("document.body.append('later')");
    expect(await leave()).toBe("");
  });

  it("doesn't begin when consent is withdrawn while it starts, or before it does", async () => {
    // While the server is asked.
    await open("<p>Hello</p>", { init: "const f = window.fetch; window.fetch = async (...a) => { const r = await f(...a); await new Promise((x) => setTimeout(x, 300)); return r; }" });
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    await page.evaluate("tell('consent', false)");
    await page.waitForTimeout(600);
    expect(await leave()).toBe("");
    // Given and taken back again, before the wait is over.
    await page.evaluate("tell('consent', true)");
    await page.waitForTimeout(300);
    await page.evaluate("tell('consent', false)");
    await page.waitForTimeout(3200);
    expect(starts).toHaveLength(1);
    await page.context().close();
    // A goal afterwards doesn't start it either.
    starts = [];
    answer = () => ({ ok: false, reason: "not_sampled" });
    await open("<p>Hello</p>");
    await page.evaluate("tell('consent', false); tell('goal', 'signup'); go('/next')");
    await page.waitForTimeout(1800);
    expect(starts).toHaveLength(1);
  }, 15_000);

  it("follows a single-page app, and leaves excluded pages out", async () => {
    rules = { excludedPaths: ["/account/*"] };
    await open("<main>Home</main>");
    // The new page is drawn in the same moment as the address changes, before anyone is told.
    await page.evaluate("go('/account/me'); document.querySelector('main').textContent = 'secret-account'");
    await page.waitForTimeout(150);
    await page.evaluate("document.querySelector('main').append('secret-more')");
    // The address is another one, and the old page still there: nothing more is recorded until a page loads.
    await page.evaluate("go('/pricing')");
    await page.waitForTimeout(150);
    await page.evaluate("document.querySelector('main').textContent = 'secret-or-not'");
    expect(await leave()).not.toContain("secret");
    await page.context().close();

    // The app draws the excluded page before it changes the address.
    sent = [];
    await open("<main>Home</main>");
    await page.waitForTimeout(1100);
    await page.evaluate("document.querySelector('main').textContent = 'secret-early'");
    await page.waitForTimeout(100);
    await page.evaluate("go('/account/me')");
    const text = await leave();
    expect(text).toContain("Home");
    expect(text).not.toContain("secret");
    await page.context().close();

    sent = [];
    await open("<main>Home</main>");
    await page.evaluate("go('/about'); document.querySelector('main').textContent = 'About'");
    expect(await leave(1150)).toContain("About");
    expect(custom("page").map((e) => (e.data.payload as { path: string }).path)).toEqual(["/about"]);
  });

  it("keeps back what the page just drew when it's hidden, but not the last clicks", async () => {
    rules = { excludedPaths: ["/account/*"] };
    await open("<main>Home</main><button>Go</button>");
    await page.waitForTimeout(1100);
    await page.evaluate("document.querySelector('main').textContent = 'secret-early'");
    await page.click("button");
    // The page is hidden before the address changes.
    const text = await leave(50);
    expect(text).toContain("Home");
    expect(text).not.toContain("secret");
    expect(events().some((e) => e.type === 3 && (e.data.source as unknown) === 2)).toBe(true);
    await page.evaluate("go('/account/me')");
    await page.waitForTimeout(1300);
    expect(sent.map((s) => s.text).join()).not.toContain("secret");
    await page.context().close();

    // Only another tab for a moment: it comes after all, once.
    sent = [];
    await open("<main>Home</main>");
    await page.waitForTimeout(1100);
    await page.evaluate("document.querySelector('main').textContent = 'About'");
    expect(await leave(50)).not.toContain("About");
    await vi.waitFor(() => expect(sent.map((s) => s.text).join().split("About")).toHaveLength(2), 4000);
  }, 20_000);

  it("knows what's in every editor and field from the start, also in shadow roots", async () => {
    await open(
      `<div contenteditable>Hannah <b>Smithson</b></div><div role="textbox">Rosalind</div><div data-openrev-block contenteditable>Blockhead</div>
      <x-field></x-field><x-editor role="textbox"></x-editor>${'<input value="one">'.repeat(600)}<input value="Lastfield"><form><input name="childNodes" value="x"><input name="shadowRoot"></form>
      <p>Preview: Hannah, Smithson, Rosalind, Blockhead, Shadowfield, Shadoweditor, Lastfield and Friend</p>
      <script>document.querySelector("x-field").attachShadow({ mode: "open" }).innerHTML = "<div><input value='Shadowfield'></div>";
        document.querySelector("x-editor").attachShadow({ mode: "open" }).innerHTML = "<p>Shadoweditor</p>";</script>`,
    );
    const text = await leave();
    expect(text).toMatch(/Preview: (•+, ){6}•+ and Friend/);
    expect(leaks(text, /Hannah|Smithson|Rosalind|Blockhead|Shadowfield|Shadoweditor|Lastfield/)).toEqual([]);
  });

  it("knows what a script puts into a field, and what editors draw themselves", async () => {
    await open(`<input id="i"><p id="p"></p><div id="e" contenteditable></div>
      <script>document.getElementById("e").addEventListener("beforeinput", (e) => { e.preventDefault(); e.target.append(e.data); document.getElementById("p").textContent = "Draft: " + e.target.textContent; });</script>`);
    await page.evaluate(() => {
      const say = (text: string) => (document.getElementById("p")!.textContent = text);
      (document.getElementById("i") as HTMLInputElement).value = "Hannah";
      say("Hello Hannah");
      return new Promise((done) => setTimeout(done, 50)).then(() => {
        const late = document.createElement("input");
        late.value = "Rosalind";
        document.body.append(late);
        say("Hello Rosalind");
      });
    });
    await page.click("#e");
    await page.keyboard.type("Smithson");
    const text = await leave();
    expect(text).toContain("Hello ••");
    expect(text).toContain("Draft: ••");
    expect(leaks(text, /Hannah|Rosalind|Smithson/)).toEqual([]);
  });

  it("still knows in a new recording what was typed before it began", async () => {
    answer = () => (starts.length > 1 ? { ok: true, id: "rec-00000002", maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] } : { ok: false, reason: "not_sampled" });
    await open(`<input id="i"><p id="p">Hello</p>`);
    await page.click("#i");
    await page.keyboard.type("Hannah");
    await page.evaluate("document.getElementById('i').value = ''; document.getElementById('p').textContent = 'Thanks, Hannah'; tell('goal', 'signup')");
    await vi.waitFor(() => expect(starts).toHaveLength(2), 4000);
    // And another one, for the next visit.
    await page.waitForTimeout(300);
    await page.evaluate("openrev.pages.push([location.href, 1, 'session-2', 'visible']); tell('pageview')");
    await vi.waitFor(() => expect(starts).toHaveLength(3));
    await page.waitForTimeout(300);
    const text = await leave();
    expect(text).toContain("Thanks, ••");
    expect(leaks(text, /Hannah/)).toEqual([]);
  });

  it("hides all text once more was typed than it can remember", async () => {
    await open(`<title>Shop</title><textarea></textarea><p data-openrev-unmask>Before</p><p id="p"></p>`);
    await page.waitForTimeout(1100);
    await page.evaluate(() => {
      const field = document.querySelector("textarea")!;
      field.value = "x ".repeat(25_001) + "Hannah";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("p")!.textContent = "Saved: Hannah";
      document.querySelector("p")!.textContent = "Hello Hannah";
      dispatchEvent(new ErrorEvent("error", { message: "No Hannah" }));
    });
    const text = await leave();
    expect(text).toContain("Before");
    expect(text).toContain("****** ******");
    expect(leaks(text, /Hannah|Saved|Hello/)).toEqual([]);
  });

  it("hides text that changes in the same moment as it becomes too much to remember", async () => {
    await open(`<input id="i"><p id="p">Hello</p><p data-openrev-unmask id="u">Hello</p>`);
    await page.evaluate(() => {
      // No event tells of it. The attribute makes the recorder look at the text's place before the field.
      (document.getElementById("i") as HTMLInputElement).value = "x ".repeat(25_001) + "Hannah";
      for (const at of ["p", "u"]) {
        document.getElementById(at)!.setAttribute("class", "saved");
        document.getElementById(at)!.firstChild!.nodeValue = "Saved: Hannah";
      }
    });
    const text = await leave();
    expect(text).toContain("****** ******");
    expect(leaks(text, /Hannah|Saved/)).toEqual([]);
  });

  it("hides all text once something was typed where it can't look", async () => {
    const closed = (tag: string, inside: string) => `<script>customElements.define("${tag}", class extends HTMLElement { connectedCallback() { const root = this.attachShadow({ mode: "closed" }); root.innerHTML = ${JSON.stringify(inside)};
      root.firstChild.oninput = (e) => (document.getElementById("p").textContent = "Preview: " + e.target.value); } });</script>`;
    await open(`<x-card></x-card><p id="p">Hello</p>${closed("x-card", "<input>")}`);
    await page.waitForTimeout(1100);
    await page.click("x-card");
    await page.keyboard.type("Hannah");
    let text = await leave();
    expect(text).toContain("Hello");
    expect(text).toContain("********");
    expect(leaks(text, /Hannah|Hann|Preview/)).toEqual([]);
    await page.context().close();

    // One that says it's an editor, with text in it from the start.
    sent = [];
    await open(`<x-editor role="textbox"></x-editor><p>Preview: Hannah</p>${closed("x-editor", "<p>Hannah</p>")}`);
    text = await leave();
    expect(text).toContain("********");
    expect(leaks(text, /Hannah|Preview/)).toEqual([]);
    await page.context().close();

    // Events the page makes up itself, and choices, are nothing typed.
    sent = [];
    await open(`<div id="d"></div><select id="s"><option>A<option>B</select><p id="p">Hello</p>`);
    await page.evaluate("document.getElementById('d').dispatchEvent(new Event('input', { bubbles: true, composed: true }))");
    await page.selectOption("#s", "B");
    await page.evaluate("document.getElementById('p').textContent = 'Welcome'");
    expect(await leave()).toContain("Welcome");
  }, 20_000);

  it("looks at the address again before it sends what was kept back", async () => {
    rules = { excludedPaths: ["/#/account/*"] };
    for (const change of ["location.hash = '#/account/me'", "history.replaceState(null, '', '#/account/me')", "location.hash = '#/account/me'; setTimeout(() => (location.hash = '#/'), 200)"]) {
      sent = [];
      await open("<main>Home</main>");
      await page.waitForTimeout(1100);
      await page.evaluate("document.querySelector('main').textContent = 'secret-early'");
      expect(await leave(50)).toContain("Home");
      // No page view: the tracker doesn't count hashes here.
      await page.evaluate(change);
      await page.waitForTimeout(1500);
      expect(leaks(sent.map((s) => s.text).join(), /secret/), change).toEqual([]);
      await page.context().close();
    }
  }, 30_000);

  it("isn't started by leaving an excluded page the visit began on", async () => {
    answer = () => ({ ok: false, reason: "excluded" });
    await open("<main>secret-account</main>", { path: "/account/me" });
    answer = null;
    await page.evaluate("go('/about')");
    await page.waitForTimeout(400);
    expect(starts).toHaveLength(1);
    expect(await leave()).toBe("");
    await page.context().close();

    // The tracker had told of it before the recorder was there.
    rules = { excludedPaths: ["/account/*"] };
    await open("<main>secret-account</main>", { init: "openrev.pages.unshift([location.origin + '/account/me', 1, 'session-1', 'visible'])" });
    await vi.waitFor(() => expect(starts).toHaveLength(2));
    await page.waitForTimeout(300);
    expect(await leave()).toBe("");
  });

  it("doesn't take clicked buttons, dialogs and hidden fields for typed text", async () => {
    await open(`<button id="b">Checkout basket now</button><input type="hidden" value="english products"><select id="s"><option>Germany</select>
      <div id="d" role="dialog" tabindex="-1">Choose your country</div><button id="c" role="combobox">France</button><p id="p"></p>`);
    await page.click("#b");
    for (const id of ["d", "s", "c"]) await page.focus(`#${id}`);
    await page.evaluate("document.getElementById('p').textContent = 'Checkout basket, country Germany or France, english products'");
    expect(await leave()).toContain("Checkout basket, country Germany or France, english products");
  });

  it("tells nothing of the typing in fields a framework sets again and again, or of what's selected in an editor", async () => {
    await open(`<input id="pw" type="password" name="password" class="x"><input id="a" name="who"><div id="e" contenteditable></div><p id="p"></p>
      <script>addEventListener("input", (e) => { const t = e.target; if (t.name === undefined) return; const n = t.name; t.removeAttribute("name"); t.setAttribute("value", t.value); setTimeout(() => t.setAttribute("name", n)); })</script>`);
    await page.click("#pw");
    await page.keyboard.type("hunter2", { delay: 30 });
    await page.waitForTimeout(100);
    await leave();
    const changes = () => events().filter((e) => e.type === 3 && [0, 5, 14].includes(e.data.source as unknown as number));
    // Only that a name went away, and not once per key.
    expect(JSON.stringify(changes())).not.toMatch(/password|value/);
    expect(changes().length).toBeLessThan(2);
    sent = [];
    await page.click("#e");
    await page.keyboard.type("hello");
    await page.keyboard.press("Enter");
    await page.keyboard.type("secretline there");
    await page.keyboard.press("ControlOrMeta+a");
    await page.evaluate("document.getElementById('p').textContent = 'You wrote secretline'");
    const text = await leave();
    expect(text).toContain("You wrote ••••••");
    expect(text).not.toMatch(/secretline|endOffset":[1-9]/);
  });

  it("keeps the addresses of files on a CDN, and hides emails in addresses", async () => {
    await open(`<img src="https://cdn.example/npm/@scope/icons@5.3.0/a.png"><img src="https://cdn.example/u/jane@example.com/b.png"><img src="https://cdn.example/u/jane%40example.com/c.png">`);
    const text = await leave();
    for (const kept of ["https://cdn.example/npm/@scope/icons@5.3.0/a.png", "/b.png", "/c.png"]) expect(text).toContain(kept);
    expect(text).not.toContain("jane");
  });

  it("sends a last part with letters that take more room, and records a page once", async () => {
    await open("<p>Hello</p>");
    await page.evaluate(() => {
      document.body.append("漢字仮名".repeat(9000));
      const script = document.createElement("script");
      script.src = "/recorder.js";
      document.head.append(script);
    });
    await page.waitForTimeout(200);
    expect(await leave()).toContain("漢字仮名");
    expect(starts).toHaveLength(1);
  });

  it("masks big changes deep in a page quickly", async () => {
    await open(`<div id="deep"></div><p>${"<i>text</i>".repeat(3000)}</p>`);
    const ms = await page.evaluate(async () => {
      let el = document.getElementById("deep")!;
      for (let i = 0; i < 200; i++) el = el.appendChild(document.createElement("div"));
      await new Promise((r) => setTimeout(r, 300));
      const start = performance.now();
      for (let i = 0; i < 3000; i++) el.appendChild(document.createElement("b")).textContent = "text " + i;
      await new Promise((r) => setTimeout(r));
      return performance.now() - start;
    });
    expect(ms).toBeLessThan(1500);
  });

  it("starts anew when the visit does", async () => {
    await open("<p>Hello</p>");
    await page.evaluate("openrev.pages.push([location.href, 1, 'session-2', 'visible']); tell('pageview')");
    await vi.waitFor(() => expect(starts.map((s) => s.sessionId)).toEqual(["session-1", "session-2"]));
  });

  it("starts at a goal when the visit wasn't in the sample", async () => {
    answer = () => (starts.length > 1 ? { ok: true, id: "rec-00000002", maskText: "personal", mask: [], block: [], unmask: [], excludedPaths: [] } : { ok: false, reason: "not_sampled" });
    await open("<p>Hello</p>");
    await page.evaluate("tell('goal', 'signup')");
    await vi.waitFor(() => expect(starts).toHaveLength(2), 4000);
    expect(await leave()).toContain("Hello");
  });

  it("isn't started by an earlier goal once consent is withdrawn", async () => {
    answer = () => ({ ok: false, reason: "not_sampled" });
    await open("<p>Hello</p>");
    await page.evaluate("tell('goal', 'one'); tell('goal', 'two'); tell('consent', false)");
    await page.waitForTimeout(2000);
    expect(starts).toHaveLength(1);
  });

  it("counts clicks, rage clicks, dead clicks and errors", async () => {
    await open(`<button id="dead">Nothing</button><button id="live" onclick="document.body.append('x')">Works</button>`);
    await page.click("#live");
    await page.waitForTimeout(100);
    for (let i = 0; i < 4; i++) await page.click("#dead");
    await page.evaluate("setTimeout(() => { throw new Error('Order 48151 failed for jane@example.com') })");
    await page.waitForTimeout(2700);
    const text = await leave();
    expect(custom("rage")).toHaveLength(1);
    expect(custom("dead").length).toBeGreaterThan(0);
    expect(custom("error")).toHaveLength(1);
    expect(text).toContain("Order ***** failed for ");
    expect(leaks(text, /48151|jane/)).toEqual([]);
    const total = sent.map((s) => new URLSearchParams(s.query)).reduce((n, q) => n + Number(q.get("c") ?? 0), 0);
    expect(total).toBe(5);
  });

  it("sends compressed parts, once more after a failure, and stops when it's told to", async () => {
    let calls = 0;
    partAnswer = () => (++calls === 1 ? [503, { ok: false }] : [202, { ok: true }]);
    await open(`<p>${"Hello world. ".repeat(6000)}</p>`);
    await vi.waitFor(() => expect(calls).toBe(1), 6000);
    await page.evaluate("document.body.append('later')");
    await page.waitForTimeout(100);
    await page.evaluate(`document.body.append('${"y".repeat(1_100_000)}')`);
    await vi.waitFor(() => expect(sent.length).toBe(2), 6000);
    expect(sent.every((s) => s.gzip)).toBe(true);
    expect(sent.map((s) => JSON.parse(s.text).n)).toEqual([0, 1]);
    let stops = 0;
    partAnswer = () => (stops++, [202, { ok: false, stop: true }]);
    await page.evaluate(`document.body.append('${"z".repeat(1_100_000)}')`);
    await vi.waitFor(() => expect(stops).toBe(1), 6000);
    await page.waitForTimeout(200);
    await page.evaluate("document.body.append('after')");
    await leave();
    expect(stops).toBe(1);
  }, 20_000);

  it("works under a strict Content Security Policy, and breaks nothing when the server is gone", async () => {
    csp = `default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; require-trusted-types-for 'script'`;
    const errors: string[] = [];
    await open("<p>Hello</p>");
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    expect(await leave()).toContain("Hello");
    expect(errors).toEqual([]);
    await page.context().close();
    csp = "";
    answer = () => "nonsense";
    sent = [];
    await open("<p>Hello</p>");
    page.on("pageerror", (e) => errors.push(e.message));
    await page.evaluate("document.body.append('x')");
    expect([await leave(), errors]).toEqual(["", []]);
  });
});
