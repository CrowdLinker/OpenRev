// The live badge script (<openrev-badge>) finds its OpenRev instance from its own URL: everything before /js/badge.js.
// It runs here in a small fake DOM: enough for the custom element to fetch its numbers and build its link.
import { buildSync } from "esbuild";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const PAGE = "https://customer.example/about";
const TOKEN = "abcdefghij1234567890";

const badgeCode = buildSync({
  entryPoints: ["src/tracker/badge.ts"],
  bundle: true,
  write: false,
  format: "iife",
  target: ["es2017"],
}).outputFiles[0].text;

class FakeElement {
  attrs: Record<string, string> = {};
  children: FakeElement[] = [];
  className = "";
  textContent = "";
  href = "";
  target = "";
  rel = "";
  constructor(public tagName = "") {}
  getAttribute(n: string) {
    return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null;
  }
  setAttribute(n: string, v: string) {
    this.attrs[n] = v;
  }
  removeAttribute(n: string) {
    delete this.attrs[n];
  }
  appendChild(child: FakeElement) {
    this.children.push(child);
    return child;
  }
  querySelector(selector: string): FakeElement | null {
    for (const c of this.children) {
      if (selector === "." + c.className) return c;
      const found = c.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  attachShadow() {
    return new FakeElement("#shadow-root");
  }
}

/** Loads the badge script from `src` and connects one <openrev-badge>; returns what it fetched and its link. */
async function badge(src: string, opts: { host?: string; response?: Record<string, unknown> } = {}) {
  const script = Object.assign(new FakeElement("SCRIPT"), { src: new URL(src, PAGE).href });
  class HTMLScriptElement extends FakeElement {}
  Object.setPrototypeOf(script, HTMLScriptElement.prototype);
  class Document {
    get currentScript() {
      return script;
    }
    querySelector() {
      return script;
    }
    createElement(tag: string) {
      return new FakeElement(tag.toUpperCase());
    }
  }
  let Badge: (new () => FakeElement & { connectedCallback(): void; shadow?: FakeElement }) | undefined;
  const fetched: string[] = [];
  const g: Record<string, unknown> = {
    document: new Document(),
    Document,
    HTMLScriptElement,
    HTMLElement: FakeElement,
    customElements: { get: () => undefined, define: (_name: string, cls: typeof Badge) => void (Badge = cls) },
    location: new URL(PAGE),
    fetch: (url: string) => {
      fetched.push(url);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(opts.response ?? { online: 3, today: 1297 }) });
    },
    setInterval: () => 1,
    clearInterval: () => {},
    URL,
  };
  g.window = g;
  vm.runInNewContext(badgeCode, g);
  expect(Badge).toBeDefined();
  // attachShadow returns the root the badge fills; keep it to read the link.
  let root: FakeElement | null = null;
  const el = new Badge!();
  el.attachShadow = () => (root = new FakeElement("#shadow-root"));
  el.setAttribute("share", TOKEN);
  if (opts.host) el.setAttribute("host", opts.host);
  el.connectedCallback();
  const linkBefore = (root as FakeElement | null)?.children.find((c) => c.tagName === "A")?.href;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const link = (root as FakeElement | null)?.children.find((c) => c.tagName === "A")?.href;
  return { fetched, linkBefore, link, ready: el.getAttribute("data-ready") !== null };
}

describe("badge script address", () => {
  it("loads its numbers from the address the script came from", async () => {
    const res = await badge("https://app.openrev.example/t/or_x/js/badge.js");
    expect(res.fetched).toEqual([`https://app.openrev.example/t/or_x/api/badge/${TOKEN}`]);
    expect(res.linkBefore).toBe(`https://app.openrev.example/t/or_x/share/${TOKEN}?period=today`);
    expect(res.ready).toBe(true);
  });

  it("works at the root of a domain, as before", async () => {
    const res = await badge("https://openrev.example/js/badge.js");
    expect(res.fetched).toEqual([`https://openrev.example/api/badge/${TOKEN}`]);
    expect(res.link).toBe(`https://openrev.example/share/${TOKEN}?period=today`);
  });

  it("takes a host attribute with a path", async () => {
    const res = await badge("https://cdn.example/openrev/badge.js", { host: "https://stats.example.com/analytics/" });
    expect(res.fetched).toEqual([`https://stats.example.com/analytics/api/badge/${TOKEN}`]);
  });

  it("links to the public dashboard the instance names, if it's an http(s) URL", async () => {
    const url = `https://app.openrev.example/acme/share/${TOKEN}`;
    expect((await badge("https://app.openrev.example/t/or_x/js/badge.js", { response: { online: 1, today: 2, url } })).link).toBe(`${url}?period=today`);
    const bad = await badge("https://app.openrev.example/t/or_x/js/badge.js", { response: { online: 1, today: 2, url: "javascript:alert(1)" } });
    expect(bad.link).toBe(`https://app.openrev.example/t/or_x/share/${TOKEN}?period=today`);
  });
});
