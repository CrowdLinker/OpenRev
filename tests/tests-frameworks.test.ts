// Pages that React or Vue draws on the server and takes over in the browser. They compare each text with their own, and mind
// when a test has changed it: with the real frameworks in a real browser. BROWSER=webkit or firefox works too.
import { existsSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { buildSync, type BuildOptions } from "esbuild";
import * as playwright from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PartChange } from "../src/shared/test-changes";
import { testsLine, WAIT_MS } from "../src/shared/tests-line";

const BROWSER = (process.env.BROWSER || "chromium") as "chromium" | "webkit" | "firefox";
const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));

type Name = "React 18" | "React 19" | "Vue" | Splits | Templates;
/** Pages with a script that splits the headline into letters, and one where React goes away again. */
type Splits = "no framework" | "React beside it" | "Vue beside it, on scroll" | "Vue beside it" | "React 18, its own" | "React 19, its own" | "React 19, on a click" | "React goes";
const SPLITS: Splits[] = ["no framework", "React beside it", "Vue beside it, on scroll", "Vue beside it", "React 18, its own", "React 19, its own", "React 19, on a click", "React goes"];
/** Pages whose own HTML is read as a template, or whose text a script puts back as HTML. What's in there can be code. */
const TEMPLATES = ["Vue, its HTML is the template", "Vue with [[ ]]", "AngularJS", "text put back as HTML"] as const;
type Templates = (typeof TEMPLATES)[number];
const FRAMEWORKS: Name[] = ["React 18", "React 19", "Vue"];

const REACT = `
import * as React from "react";
const { Suspense, useEffect, useState } = React;
// Comes later: from the server in a second piece, and in the browser when \`code\` is there.
function Later({ later }) {
  if (!later.done) throw later.promise;
  const [n, setN] = useState(0);
  return <section><h2>Old second</h2><button id="second" onClick={() => setN(n + 1)}>Second {n}</button></section>;
}
export function App({ later, whole, line }) {
  const [n, setN] = useState(0);
  const [title, setTitle] = useState("Old headline");
  useEffect(() => { window.started = true; window.setTitle = setTitle; window.setN = setN; }, []);
  const main = (
    <main>
      <h1 id="top">{title}</h1>
      <p>Hello {"Bo"}, welcome</p>
      <button id="add" onClick={() => setN(n + 1)}>Added {n}</button>
      {later && <Suspense fallback={<i>Wait</i>}><Later later={later} /></Suspense>}
    </main>
  );
  if (!whole) return main;
  return <html lang="en"><head><meta charSet="utf-8" /><title>Shop</title><script data-website-id="site" /><script dangerouslySetInnerHTML={{ __html: line }} /></head><body>{main}</body></html>;
}`;
const REACT_CLIENT = `${REACT}
import { hydrateRoot } from "react-dom/client";
const { whole, slow, at } = window.options;
const later = slow === undefined ? undefined : { done: !slow };
if (slow) later.promise = new Promise((go) => setTimeout(() => { later.done = true; go(); }, slow));
const line = whole && document.querySelector("head script:not([data-website-id])").textContent;
setTimeout(() => hydrateRoot(whole ? document : document.getElementById("root"), <App later={later} whole={whole} line={line} />, { onRecoverableError: (e) => window.problems.push(String(e.message)) }), at);`;
const REACT_SERVER = `${REACT}
import { renderToPipeableStream } from "react-dom/server";
export const draw = ({ whole, line, slow }, out) => {
  const later = slow === undefined ? undefined : { done: false };
  if (later) later.promise = new Promise((go) => setTimeout(() => { later.done = true; go(); }, 300));
  const { pipe } = renderToPipeableStream(<App later={later} whole={whole} line={line} />, { onShellReady: () => pipe(out) });
};`;
const VUE = `
import { createSSRApp, h, onMounted, ref } from "vue";
export const app = () => createSSRApp({
  setup() {
    const [n, title] = [ref(0), ref("Old headline")];
    onMounted(() => { window.started = true; window.setTitle = (to) => (title.value = to); });
    return () => h("main", [h("h1", { id: "top" }, title.value), h("p", ["Hello ", h("b", "you"), " Bo"]), h("button", { id: "add", onClick: () => n.value++ }, "Added " + n.value)]);
  },
});`;
/** A headline that no framework draws, and a script that reads it and writes it back in letters, as many animations do. */
const SPLIT = `
const h1 = document.querySelector("h1");
window.read = [h1.textContent, h1.firstChild.data, h1.firstChild.nodeValue];
h1.textContent = "";
for (const letter of read[0]) h1.append(Object.assign(document.createElement("span"), { textContent: letter }));
window.started = true;`;
const PLAIN = `<main><h1 id="top">Old headline</h1><div id="widget"><i>Chat</i></div></main>`;

interface Options {
  /** React draws the whole document, and not only a part of the body. */
  whole?: boolean;
  /** With a part that the server sends later. Its code takes this long in the browser. */
  slow?: number;
  /** When the framework starts, after its file has come. */
  at?: number;
  /** OpenRev's file comes this much later, and the page's own script doesn't wait for it. */
  late?: number;
  /** What's after the # in the owner's own link. */
  link?: string;
}

const text = (at: string, was: string, to: string, n = 0): PartChange => ({ is: "text", at: [at], was, to, ...(n ? { n } : {}) });
const TITLE = text("#top", "Old headline", "New headline");
const CODE = "constructor('window.hacked=1')()";
// In an address, the browser encodes the quotes. It works without them too.
const ATTACKS: Record<(typeof TEMPLATES)[number], PartChange[][]> = {
  "Vue, its HTML is the template": [[text("#top", "Old headline", `{{ $emit.${CODE} }} New headline`)]],
  "Vue with [[ ]]": [[text("#top", "Old headline", `[[ $emit.${CODE} ]] New headline`)]],
  AngularJS: [[text("#top", "Old headline", `{{ constructor.${CODE} }} New headline`)], [{ is: "picture", at: ["#picture"], was: "/a.png", to: `/b.png?{{constructor.constructor(toString().constructor.fromCharCode(${[..."window.hacked=1"].map((c) => c.charCodeAt(0))}))()}}` }]],
  "text put back as HTML": [[text("#top", "Old headline", "New <img/src/onerror=window.hacked=1> headline")], [text("#widget>i:nth-of-type(1)", "Chat", "Chat <"), text("#widget>b:nth-of-type(1)", "now", "img/src/onerror=window.hacked=1>")]],
};
const LIMIT = `${WAIT_MS});`;
const until = <T>(get: () => T | Promise<T>, check: (got: T) => void, timeout = 8000) => vi.waitFor(async () => check(await get()), { timeout, interval: 50 });

const client: Record<string, string> = {};
const server = {} as Record<Name, (options: Options & { line: string }, out: PassThrough) => void>;
let browser: playwright.Browser;

async function newPage(name: Name) {
  const o = { page: undefined as unknown as playwright.Page, parts: [TITLE], close: async () => {}, open: async (_: Options = {}) => {} };
  let options: Options = {};
  const line = testsLine("", "site", ["/"]).replace(LIMIT, "8000);");
  const http = createServer((req, res: ServerResponse) => {
    const { pathname } = new URL(req.url!, "http://x");
    if (pathname === "/api/tests/site") return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ v: 1, domain: "", visits: false, tests: [{ key: "headline", kind: "test", versions: [["original", 1], ["new", 9999]], otherwise: "original", pages: ["/"], changes: { parts: o.parts } }] }));
    const script = (code: string) => void res.writeHead(200, { "Content-Type": "text/javascript" }).end(code);
    if (options.late && pathname === "/js/script.tests-head.js") return void setTimeout(() => script(client[pathname]), options.late);
    // The page's own script begins once OpenRev shows the page. On a busy computer that can take longer than `at`.
    if (!options.late && pathname === `/${encodeURIComponent(name)}.js`) return script(`(function go() { if (document.documentElement.style.opacity) return void setTimeout(go, 10); ${client[pathname]}\n})();`);
    if (client[pathname]) return script(client[pathname]);
    if (pathname !== "/") return void res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "text/html" });
    const { whole } = options;
    if (!whole) res.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop</title><script data-website-id="site"></script>${line}</head><body><div id="root">`);
    const out = new PassThrough();
    out.on("data", (chunk) => res.write(chunk));
    // React's own pieces come after the first part. The framework starts before them.
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      if (!whole) res.write("</div>");
      res.write(`<script src="/${encodeURIComponent(name)}.js" async></script>`);
    };
    out.once("data", () => setTimeout(begin, 50));
    out.on("end", () => {
      begin();
      res.end();
    });
    server[name]({ ...options, line: line.slice("<script>".length, -"</script>".length) }, out);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const context = await browser.newContext({ ...(BROWSER === "chromium" ? { userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" } : {}) });
  context.setDefaultTimeout(8000);
  o.open = async (to = {}) => {
    options = to;
    await context.addInitScript((given) => {
      Object.defineProperty(navigator, "webdriver", { value: false });
      const w = window as unknown as Record<string, unknown> & { problems: string[]; texts: string[] };
      w.options = given;
      w.problems = [];
      w.texts = [];
      addEventListener("error", (e) => w.problems.push(e.message));
      const { error } = console;
      console.error = (...args: unknown[]) => {
        w.problems.push(args.join(" "));
        error(...args);
      };
      const look = () => {
        const h1 = document.querySelector<HTMLElement>("h1");
        const text = h1 && getComputedStyle(document.documentElement).opacity !== "0" ? h1.innerText : "";
        if (text && w.texts[w.texts.length - 1] !== text) w.texts.push(text);
        requestAnimationFrame(look);
      };
      look();
    }, { at: 600, ...to });
    // Always the same visitor, who gets the new version. One in 10,000 would get the original.
    await context.addCookies([{ name: "openrev_visitor_id", value: "somebody-1", domain: "127.0.0.1", path: "/" }]);
    o.page = await context.newPage();
    await o.page.goto(`http://127.0.0.1:${(http.address() as AddressInfo).port}/#${to.link ?? ""}`);
  };
  o.close = async () => {
    await context.close();
    http.closeAllConnections();
    http.close();
  };
  const state = async () => (await o.page.evaluate("({ problems, texts, seen: openrevTests.seen, started: !!window.started })")) as { problems: string[]; texts: string[]; seen: unknown; started: boolean };
  /** The framework has started, and then a moment for what would still go wrong. */
  const started = async () => {
    await until(state, (got) => expect(got.started || got.problems.length > 0).toBe(true));
    // A browser that has just started can take seconds for its first picture.
    await until(state, (got) => expect(got.texts).not.toEqual([]));
    await o.page.waitForTimeout(500);
    return state();
  };
  return Object.assign(o, { started, state });
}

const test = it.extend<{ on: (name: Name) => ReturnType<typeof newPage> }>({
  on: async ({}, use) => {
    const pages: { close: () => Promise<void> }[] = [];
    await use(async (name) => {
      const page = await newPage(name);
      pages.push(page);
      return page;
    });
    for (const page of pages) await page.close();
  },
});

const FINE = { problems: [] as string[], texts: ["New headline"], seen: [["headline", "new"]], started: true };
/** Vue says it once in the console. Visitors don't notice. */
const VUE_SAYS = { ...FINE, problems: ["Hydration completed but contains mismatches."] };
const fine = (name: Name) => (name === "Vue" ? VUE_SAYS : FINE);

describe.skipIf(BROWSER === "chromium" && !CHROME && !process.env.CI)(`pages of frameworks in ${BROWSER}`, () => {
  beforeAll(async () => {
    const build = (contents: string, more: BuildOptions) => buildSync({ stdin: { contents, loader: "jsx", resolveDir: process.cwd() }, bundle: true, write: false, format: "iife", target: ["es2020"], minify: true, define: { "process.env.NODE_ENV": '"production"', __VUE_OPTIONS_API__: "true", __VUE_PROD_DEVTOOLS__: "false", __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false" }, ...more }).outputFiles![0].text;
    const require = createRequire(import.meta.url);
    const node = (code: string) => {
      const module = { exports: {} as Record<string, unknown> };
      new Function("module", "exports", "require", code)(module, module.exports, require);
      return module.exports;
    };
    const forNode: BuildOptions = { platform: "node", format: "cjs" };
    for (const [name, alias] of [["React 18", { react: "react-18", "react-dom": "react-dom-18" }], ["React 19", {}]] as [Name, Record<string, string>][]) {
      client[`/${encodeURIComponent(name)}.js`] = build(REACT_CLIENT, { alias });
      server[name] = node(build(REACT_SERVER, { ...forNode, alias })).draw as (typeof server)[Name];
    }
    client["/Vue.js"] = build(`${VUE}\nsetTimeout(() => app().mount("#root"), window.options.at);`, {});
    const { app, renderToString } = node(build(`${VUE}\nexport { renderToString } from "vue/server-renderer";`, forNode)) as { app: () => unknown; renderToString: (app: unknown) => Promise<string> };
    client["/no%20framework.js"] = `setTimeout(() => {${SPLIT}}, options.at);`;
    client["/React%20beside%20it.js"] = build(`import * as React from "react"; const { useEffect } = React; import { hydrateRoot } from "react-dom/client";
function Chat() { useEffect(() => {${SPLIT}}, []); return <i>Chat</i>; }
setTimeout(() => hydrateRoot(document.getElementById("widget"), <Chat />), options.at);`, {});
    client[`/${encodeURIComponent("Vue beside it, on scroll")}.js`] = build(`import { createApp, h } from "vue";
createApp({ render: () => h("i", "Chat") }).mount("#widget");
document.querySelector("h1").style.marginTop = "3000px";
new IntersectionObserver(([seen], me) => { if (!seen.isIntersecting) return; me.disconnect(); ${SPLIT} }).observe(document.querySelector("h1"));
setTimeout(() => scrollTo(0, 3000), options.at);`, {});
    client[`/${encodeURIComponent("Vue beside it")}.js`] = build(`import { createApp, h, onMounted } from "vue";
setTimeout(() => createApp({ setup() { onMounted(() => {${SPLIT}}); return () => h("i", "Chat"); } }).mount("#widget"), options.at);`, {});
    const own = (split: string) => `import * as React from "react"; import { hydrateRoot } from "react-dom/client";
function App() { ${split} return <main><h1 id="top">Old headline</h1><div id="widget"><i>Chat</i></div></main>; }
setTimeout(() => hydrateRoot(document.getElementById("root"), <App />, { onRecoverableError: (e) => problems.push(String(e.message)) }), options.at);`;
    const effect = own(`React.useEffect(() => {${SPLIT}}, []);`);
    client[`/${encodeURIComponent("React 18, its own")}.js`] = build(effect, { alias: { react: "react-18", "react-dom": "react-dom-18" } });
    client[`/${encodeURIComponent("React 19, its own")}.js`] = build(effect, {});
    client[`/${encodeURIComponent("React 19, on a click")}.js`] = build(`${own("")} setTimeout(() => { document.addEventListener("click", () => {${SPLIT}}); document.querySelector("i").click(); }, options.at + 500);`, {});
    // What comes into the same place later gets the change too.
    client[`/${encodeURIComponent("React goes")}.js`] = build(`import * as React from "react"; import { createRoot } from "react-dom/client";
const place = document.getElementById("widget"); const root = createRoot(place); root.render(<i>Chat</i>);
setTimeout(() => { root.unmount(); place.append(document.querySelector("h1")); setTimeout(() => {${SPLIT}}); }, options.at);`, {});
    const [vue, angular] = ["vue/dist/vue.global.prod.js", "angular/angular.min.js"].map((file) => readFileSync(require.resolve(file), "utf8"));
    const mount = (more: string) => `${vue};window.Vue = Vue;setTimeout(() => { const app = Vue.createApp({ mounted() { window.started = true; } }); ${more} app.mount("#root"); }, options.at);`;
    client[`/${encodeURIComponent("Vue, its HTML is the template")}.js`] = mount("");
    client[`/${encodeURIComponent("Vue with [[ ]]")}.js`] = mount('app.config.compilerOptions.delimiters = ["[[", "]]"];');
    client["/AngularJS.js"] = `${angular};setTimeout(() => { angular.module("shop", []); angular.bootstrap(document.getElementById("root"), ["shop"]); window.started = true; }, options.at);`;
    // As scripts for animated headlines do it.
    client[`/${encodeURIComponent("text put back as HTML")}.js`] = `setTimeout(() => { for (const place of document.querySelectorAll("h1, #widget")) place.innerHTML = place.textContent.split(" ").map((word) => "<span>" + word + "</span>").join(" "); window.started = true; }, options.at);`;
    for (const name of TEMPLATES) server[name] = (_, out) => void out.end(PLAIN.replace("</i>", "</i><b>now</b>").replace("</main>", '<img id="picture" src="/a.png" alt=""></main>'));
    for (const name of SPLITS) server[name] = (_, out) => void out.end(PLAIN);
    server.Vue = (_, out) => void renderToString(app()).then((html) => out.end(html));
    for (const file of ["tests-head", "tests-edit"]) client[`/js/script.${file}.js`] = buildSync({ entryPoints: [`src/tracker/${file}.ts`], bundle: true, write: false, format: "iife", target: ["es2020"], minify: true }).outputFiles[0].text;
    client["/record.js"] = build(`import { record } from "@rrweb/record"; window.recorded = []; record({ emit: (event) => recorded.push(event) });`, {});
    browser = await playwright[BROWSER].launch(BROWSER === "chromium" ? { executablePath: CHROME, args: ["--no-sandbox"] } : {});
  }, 60_000);
  afterAll(async () => browser?.close());

  for (const name of FRAMEWORKS) {
    test.concurrent(`${name}: a changed text stays. Clicks work, and the page can still change it`, async ({ on }) => {
      const o = await on(name);
      await o.open();
      expect(await o.started()).toEqual(fine(name));
      await o.page.click("#add");
      await until(() => o.page.innerText("#add"), (got) => expect(got).toBe("Added 1"));
      expect(await o.page.innerText("h1")).toBe("New headline");
      await o.page.evaluate("setTitle('From the page')");
      await until(() => o.page.innerText("h1"), (got) => expect(got).toBe("From the page"));
      // For scripts too.
      expect(await o.page.evaluate("document.querySelector('h1').textContent + document.querySelector('h1').firstChild.data")).toBe("From the pageFrom the page");
    });

    test.concurrent(`${name}: a text among others`, async ({ on }) => {
      const o = await on(name);
      o.parts = [TITLE, text("body>div:nth-of-type(1)>main:nth-of-type(1)>p:nth-of-type(1)", "Bo", "friend", 1)];
      await o.open();
      expect(await o.started()).toEqual(fine(name));
      expect(await o.page.innerText("p")).toMatch(/friend/);
    });

    test.concurrent(`${name}: scripts get the new text, before and after the framework starts, and nothing stays on the page`, async ({ on }) => {
      const o = await on(name);
      await o.open({ at: 1200 });
      const own = () => o.page.evaluate("[document.querySelector('h1'), document.querySelector('h1').firstChild].flatMap((node) => Object.getOwnPropertyNames(node).filter((key) => /^(data|nodeValue|textContent)$/.test(key)))");
      await until(own, (got) => expect(got).toHaveLength(4));
      const read = () => o.page.evaluate("document.querySelector('h1').textContent");
      expect(await read()).toBe("New headline");
      await o.started();
      expect(await read()).toBe("New headline");
      await until(own, (got) => expect(got).toEqual([]), 9000);
      expect(await read()).toBe("New headline");
      expect(await o.state()).toEqual(fine(name));
    }, 20_000);
  }

  for (const name of ["React 18", "React 19"] as Name[]) {
    const second = text("body>div:nth-of-type(1)>main:nth-of-type(1)>section:nth-of-type(1)>h2:nth-of-type(1)", "Old second", "New second");
    test.concurrent(`${name}: a part that the server sends later`, async ({ on }) => {
      const o = await on(name);
      o.parts = [TITLE, second];
      await o.open({ slow: 0 });
      await until(() => o.page.innerText("h2"), (got) => expect(got).toBe("New second"));
      expect(await o.started()).toEqual(FINE);
      await o.page.click("#second");
      await until(() => o.page.innerText("#second"), (got) => expect(got).toBe("Second 1"));
      expect(await o.page.innerText("h2")).toBe("New second");
    });

    test.concurrent(`${name}: a part whose code comes later, while the page changes something else`, async ({ on }) => {
      const visit = async (parts: PartChange[]) => {
        const o = await on(name);
        o.parts = parts;
        await o.open({ slow: 1500 });
        await o.started();
        // React had begun with this part, and has to start with it again.
        for (let i = 0; i < 3; i++) {
          await o.page.click("#add");
          await o.page.click("#second");
          await o.page.waitForTimeout(100);
        }
        await until(() => o.page.innerText("#second"), (got) => expect(got).toMatch(/Second [1-9]/));
        const { problems, ...state } = await o.state();
        // React 18 can draw such a part again when something else changes, whether there's a test or not. React 19 doesn't.
        expect(problems.filter((message) => name === "React 19" || !message.includes("error #421;"))).toEqual([]);
        return { ...state, second: await o.page.innerText("h2"), added: await o.page.innerText("#add") };
      };
      expect(await visit([])).toMatchObject({ second: "Old second", added: "Added 3" });
      const { problems: _, ...fine } = FINE;
      expect(await visit([TITLE, second])).toEqual({ ...fine, second: "New second", added: "Added 3" });
    });

    test.concurrent(`${name}: draws the whole document. It doesn't mind the bar of the editor either`, async ({ on }) => {
      const o = await on(name);
      await o.open({ whole: true });
      expect(await o.started()).toEqual(FINE);
      const owner = await on(name);
      await owner.open({ whole: true, link: "openrev_test=headline:new:a-secret-of-this-draft" });
      expect(await owner.started()).toEqual({ ...FINE, seen: [] });
      expect(await owner.page.locator("openrev-editor .bar").isVisible()).toBe(true);
    });
  }

  for (const name of TEMPLATES) {
    test.concurrent(`${name}: a changed text stays`, async ({ on }) => {
      const o = await on(name);
      await o.open();
      expect(await o.started()).toEqual(FINE);
      expect(await o.page.innerText("h1")).toBe("New headline");
    });

    test.concurrent(`${name}: nothing that a test can change is run as code`, async ({ on }) => {
      const o = await on(name);
      for (const parts of ATTACKS[name]) {
        o.parts = parts;
        await o.open();
        await until(o.state, (got) => expect(got.started).toBe(true));
        await o.page.waitForTimeout(300);
        // The original, and nobody counts.
        expect([await o.page.evaluate("window.hacked"), await o.page.innerText("h1"), (await o.state()).seen], parts[0].to).toEqual([undefined, "Old headline", []]);
      }
    });
  }

  for (const name of SPLITS) {
    test.concurrent(`${name}: a script that splits the headline into letters gets the new one`, async ({ on }) => {
      const o = await on(name);
      await o.open();
      expect(await o.started()).toEqual(fine(name));
      expect(await o.page.evaluate("read")).toEqual(["New headline", "New headline", "New headline"]);
      expect(await o.page.locator("h1 span").count()).toBe(12);
    });
  }

  for (const name of ["no framework", "React 19, its own"] as Name[]) {
    test.concurrent(`${name}: a script that's faster than OpenRev keeps the original, and nobody counts`, async ({ on }) => {
      const o = await on(name);
      await o.open({ late: 1500 });
      await until(() => o.page.evaluate("!!window.openrevTests.seen && !document.documentElement.style.opacity"), (got) => expect(got).toBe(true));
      expect(await o.started()).toEqual({ ...FINE, texts: ["Old headline"], seen: [] });
      expect(await o.page.locator("h1 span").count()).toBe(12);
    });
  }

  test.concurrent("a recording has the new text", async ({ on }) => {
    const o = await on("React 19");
    await o.open({ at: 1500 });
    await until(() => o.page.innerText("h1"), (got) => expect(got).toBe("New headline"));
    await o.page.addScriptTag({ url: "/record.js" });
    await until(() => o.page.evaluate("recorded.length"), (got) => expect(got).toBeGreaterThan(1));
    await o.started();
    const recorded = await o.page.evaluate("JSON.stringify(recorded)");
    expect(recorded).toContain("New headline");
    expect(recorded).not.toContain("Old headline");
  });
});
