// The optional files of the tracker: how script.js loads one, and what script.speed.js measures. Both run in a fake
// browser, with the performance entries a real one would keep.
import { buildSync } from "esbuild";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const build = (file: string, consent = false) =>
  buildSync({
    entryPoints: [`src/tracker/${file}.ts`],
    bundle: true,
    write: false,
    format: "iife",
    target: ["es2017"],
    define: { __HASH_MODE__: "false", __COOKIELESS__: "false", __CONSENT__: String(consent) },
  }).outputFiles[0].text;
const trackerCode = build("script");
const consentCode = build("script", true);
const speedCode = build("speed");

/** Lets everything that's ready run: turns of the event loop, not a fixed time, which a busy machine can overrun. */
const tick = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

// ---- loading ----------------------------------------------------------------------------------------------

async function track(answer: unknown, opts: { src?: string; readyState?: string; trustedTypes?: boolean | "refuses"; webdriver?: boolean; code?: string; http?: boolean; loaded?: string; status?: number } = {}) {
  class HTMLScriptElement {
    src: unknown = "";
    nonce = "";
    attrs: Record<string, string> = {};
    getAttribute(n: string) {
      return this.attrs[n] ?? null;
    }
  }
  const own = Object.assign(new HTMLScriptElement(), { src: opts.src ?? "https://openrev.example/js/script.js", nonce: "n0nce", attrs: { "data-website-id": "site-1" } });
  const added: HTMLScriptElement[] = [];
  class Document {
    jar = new Map<string, string>();
    get cookie() {
      return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
    }
    set cookie(text: string) {
      const [, name, value, age] = /^([^=]+)=([^;]*).*?max-age=(\d+)/.exec(text)!;
      if (age === "0") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    referrer = "";
    visibilityState = "visible";
    readyState = opts.readyState ?? "complete";
    documentElement = {};
    head = { appendChild: (el: HTMLScriptElement) => added.push(el) };
    get currentScript() {
      return own;
    }
    querySelector() {
      return own;
    }
    querySelectorAll() {
      return [];
    }
    createElement() {
      return new HTMLScriptElement();
    }
    addEventListener() {}
  }
  const listeners: Record<string, () => void> = {};
  const told: unknown[] = [];
  const bodies: { type: string; href: string; status?: number }[] = [];
  const location = new URL("https://shop.test/pricing");
  const g: Record<string, unknown> = {
    document: new Document(),
    Document,
    HTMLScriptElement,
    location,
    navigator: { userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36", language: "en", webdriver: !!opts.webdriver },
    history: { state: null, pushState: (_s: unknown, _t: string, url: string) => void (location.href = new URL(url, location.href).href), replaceState() {} },
    localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    crypto: opts.http ? { getRandomValues: (a: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(a) } : { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
    Uint8Array,
    performance: { now: () => 12, ...(opts.status === undefined ? {} : { getEntriesByType: () => [{ name: opts.loaded ?? "https://shop.test/pricing?x=1", responseStatus: opts.status }] }) },
    fetch: async (_url: string, init: { body: string }) => (bodies.push(JSON.parse(init.body)), new Response(typeof answer === "string" ? answer : JSON.stringify(answer))),
    console: { log() {} },
    URL,
    Blob,
    setTimeout,
    clearTimeout,
    addEventListener: (type: string, fn: () => void) => void (listeners[type] = fn),
    CustomEvent,
    dispatchEvent: (e: CustomEvent) => told.push([e.type, e.detail.type, e.detail.value]),
    ...(opts.trustedTypes ? { trustedTypes: {
            createPolicy: (_n: string, r: { createScriptURL: (u: string) => string }) => {
              if (opts.trustedTypes === "refuses") throw new TypeError("Policy disallowed");
              return { createScriptURL: (u: string) => ({ trusted: r.createScriptURL(u) }) };
            },
          },
        } : {}),
  };
  g.window = g.parent = g;
  vm.runInNewContext(opts.code ?? trackerCode, g);
  await tick();
  return { added, bodies, listeners, told, g, history: g.history as History };
}

describe("the page's status", () => {
  it("goes with the page that was loaded, not with those a single-page app shows after it", async () => {
    const { bodies, history } = await track({ ok: true }, { status: 404 });
    history.pushState(null, "", "/next");
    await tick();
    expect(bodies.filter((b) => b.type === "pageview").map((b) => [new URL(b.href).pathname, b.status])).toEqual([["/pricing", 404], ["/next", undefined]]);
  });
  it("is left out where the browser doesn't tell it, and the pageview still counts", async () => {
    expect((await track({ ok: true })).bodies[0]).toMatchObject({ type: "pageview" });
    // Safari, and pages from its cache.
    expect((await track({ ok: true }, { status: 0 })).bodies[0]).not.toHaveProperty("status");
    // An app moved on before the script ran.
    expect((await track({ ok: true }, { status: 404, loaded: "https://shop.test/old" })).bodies[0]).not.toHaveProperty("status");
  });
});

describe("loading an optional file", () => {
  it("loads what the answer to the pageview names, from next to the script, with its nonce", async () => {
    const { added, g } = await track({ ok: true, load: ["speed"] });
    expect(added.map((s) => [s.src, s.nonce])).toEqual([["https://openrev.example/js/script.speed.js", "n0nce"]]);
    expect({ ...(g.openrev as object) }).toMatchObject({ pages: [["https://shop.test/pricing", 12, "00000000-0000-4000-8000-000000000000", "visible"]], api: "https://openrev.example/api/events" });
  });

  it("loads what the answer to a later event names", async () => {
    const answer: { ok: boolean; load?: string[] } = { ok: true };
    const { added, g } = await track(answer);
    expect(added).toEqual([]);
    answer.load = ["speed"];
    (g.openrev as (name: string) => void)("signup");
    await tick();
    expect(added).toHaveLength(1);
  });

  it("tells the files about pages and goals", async () => {
    const { told, history, g } = await track({ ok: true, load: ["speed"] });
    history.pushState(null, "", "/checkout");
    await tick();
    (g.openrev as (name: string, props?: object) => void)("signup", { plan: "pro" });
    expect(told).toEqual([
      ["openrev", "pageview", "https://shop.test/pricing"],
      ["openrev", "pageview", "https://shop.test/checkout"],
      ["openrev", "goal", "signup"],
    ]);
  });

  it("tells them that this page needs a picture, and sends nothing more for it", async () => {
    const answer: { ok: boolean; load: string[]; picture?: boolean } = { ok: true, load: ["replay"] };
    const { told, added, bodies, history } = await track(answer);
    answer.picture = true;
    history.pushState(null, "", "/checkout");
    await tick();
    expect(told.map((t) => (t as unknown[])[1])).toEqual(["pageview", "pageview", "picture"]);
    expect([added.length, bodies.filter((b) => b.type === "pageview").length]).toEqual([1, 2]);
  });

  it("tells them about consent once the visitor's ids have changed", async () => {
    const { told, g } = await track({ ok: true }, { code: consentCode });
    const openrev = g.openrev as { (name: string, value: unknown): void; visitorId: () => string | null };
    const ids: unknown[] = [];
    g.dispatchEvent = (e: CustomEvent) => ids.push([e.detail.value, openrev.visitorId() !== null]);
    openrev("consent", true);
    openrev("consent", true);
    openrev("consent", false);
    expect(told).toHaveLength(1);
    expect(ids).toEqual([[true, true], [false, false]]);
  });

  it("makes proper ids on a page without https too", async () => {
    const ids = [(await track({ ok: true }, { http: true })).g, (await track({ ok: true }, { http: true })).g].map((g) => (g.openrev as { sessionId: () => string }).sessionId());
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("follows a proxied script to its folder", async () => {
    expect((await track({ ok: true, load: ["speed"] }, { src: "https://shop.test/stats/js/script.hash.js" })).added[0].src).toBe("https://shop.test/stats/js/script.speed.js");
  });

  it("loads nothing when the answer names nothing, isn't JSON, or tracking is off", async () => {
    for (const answer of [{ ok: true }, { ok: false, reason: "excluded" }, "<html>", null]) expect((await track(answer)).added).toEqual([]);
    expect((await track({ ok: true, load: ["speed"] }, { webdriver: true })).added).toEqual([]);
  });

  it("waits until the page has loaded", async () => {
    const { added, listeners } = await track({ ok: true, load: ["speed"] }, { readyState: "interactive" });
    expect(added).toEqual([]);
    listeners.load();
    await tick();
    expect(added).toHaveLength(1);
  });

  it("loads a file once, however many pages a single-page app shows", async () => {
    const { added, history, g } = await track({ ok: true, load: ["speed"] });
    history.pushState(null, "", "/checkout");
    await tick();
    expect((g.openrev as { pages: [string, number][] }).pages.map((p) => p[0])).toEqual(["https://shop.test/pricing", "https://shop.test/checkout"]);
    expect(added).toHaveLength(1);
  });

  it("works where the page requires Trusted Types", async () => {
    expect((await track({ ok: true, load: ["speed"] }, { trustedTypes: true })).added[0].src).toEqual({ trusted: "https://openrev.example/js/script.speed.js" });
  });

  it("loads nothing, and raises no error, where the page doesn't allow its policy", async () => {
    const errors: unknown[] = [];
    const caught = (e: unknown) => errors.push(e);
    process.on("uncaughtException", caught);
    try {
      expect((await track({ ok: true, load: ["speed"] }, { trustedTypes: "refuses" })).added).toEqual([]);
    } finally {
      process.off("uncaughtException", caught);
    }
    expect(errors).toEqual([]);
  });
});

// ---- measuring --------------------------------------------------------------------------------------------

type Entry = { entryType: string; startTime: number } & Record<string, unknown>;

function browser(entries: Entry[], opts: { pages?: [string, number][]; background?: boolean; hidden?: boolean; supported?: string[]; interactions?: number; prerendering?: boolean; loadedIn?: string } = {}) {
  const sent: { type: string; data: Record<string, unknown>; beacon: boolean }[] = [];
  const on: Record<string, (e: unknown) => void> = {};
  const frames: (() => void)[] = [];
  const supported = opts.supported ?? ["largest-contentful-paint", "layout-shift", "event", "first-input"];
  class PerformanceObserver {
    static supportedEntryTypes = supported;
    private type = "";
    observe(o: { type: string }) {
      this.type = o.type;
    }
    // The buffered entries wait here until the script asks for them, as they do when the page is hidden right away.
    takeRecords() {
      return entries.filter((e) => e.entryType === this.type && !e.taken).map((e) => Object.assign(e, { taken: true }));
    }
  }
  const state = { now: 60_000, visibilityState: opts.hidden || opts.prerendering ? "hidden" : "visible", session: "session-1", interactions: opts.interactions };
  const pages = (opts.pages ?? [["https://shop.test/", 100]]).map(([href, at]): [string, number, string, string] => [href, at, state.session, opts.background || opts.prerendering ? "hidden" : "visible"]);
  const g: Record<string, unknown> = {
    openrev: { pages, sessionId: () => state.session, send: (type: string, data: Record<string, unknown>, beacon: boolean) => sent.push({ type, data, beacon }) },
    URL,
    document: {
      prerendering: !!opts.prerendering,
      get visibilityState() {
        return state.visibilityState;
      },
      addEventListener: (type: string, fn: () => void) => (on[type] = fn),
    },
    location: { href: "https://shop.test/" },
    performance: {
      get interactionCount() {
        return state.interactions;
      },
      now: () => state.now,
      getEntriesByType: (t: string) => entries.filter((e) => e.entryType === t),
    },
    PerformanceObserver,
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    addEventListener: (type: string, fn: () => void) => (on[type] = fn),
  };
  g.window = g;
  // The visit of the last page: the ones before it belong to an earlier one.
  if (opts.loadedIn) state.session = pages.at(-1)![2] = opts.loadedIn;
  vm.runInNewContext(speedCode, g);
  return {
    sent,
    pages,
    state,
    /** The visitor opens a page the browser prepared. */
    open() {
      state.visibilityState = "visible";
      on.prerenderingchange({});
    },
    view(path: string, at: number) {
      state.now = at;
      pages.push([`https://shop.test${path}`, at, state.session, "visible"]);
      on.openrev({ detail: { type: "pageview", value: pages.at(-1)![0] } });
    },
    withdraw() {
      (g.openrev as { dropped?: number }).dropped = pages.length;
      on.openrev({ detail: { type: "consent", value: false } });
    },
    hide() {
      state.visibilityState = "hidden";
      on.visibilitychange({});
      on.pagehide({});
      return sent.at(-1)?.data.pages as Record<string, unknown>[] | undefined;
    },
    restore(at: number, painted: number) {
      state.visibilityState = "visible";
      on.pageshow({ persisted: true, timeStamp: at });
      state.now = painted;
      while (frames.length) frames.shift()!();
    },
  };
}

const nav = (o: object = {}) => ({ entryType: "navigation", startTime: 0, responseStart: 180, ...o });
const fcp = (t: number) => ({ entryType: "paint", name: "first-contentful-paint", startTime: t });
const lcp = (t: number) => ({ entryType: "largest-contentful-paint", startTime: t });
const shift = (t: number, value: number, hadRecentInput = false) => ({ entryType: "layout-shift", startTime: t, value, hadRecentInput });
const click = (t: number, duration: number, interactionId: number) => ({ entryType: "event", startTime: t, duration, interactionId });

describe("measuring page speed", () => {
  it("sends one request when the page is hidden, with the visit's id and nothing else about the visitor", () => {
    const b = browser([nav(), fcp(700), lcp(700), lcp(1900), shift(500, 0.04), click(3000, 120, 7)]);
    expect(b.hide()).toEqual([{ href: "https://shop.test/", age: 59_900, lcp: 1900, fcp: 700, ttfb: 180, inp: 120, cls: 0.04 }]);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]).toMatchObject({ type: "speed", beacon: true, data: { sessionId: "session-1", visitorId: undefined, referrer: undefined } });
    expect(b.hide() && b.sent).toHaveLength(1);
  });

  it("counts from when the visitor opened a page prepared in advance", () => {
    expect(browser([nav({ activationStart: 1000 }), fcp(400), lcp(1300)]).hide()).toEqual([expect.objectContaining({ lcp: 300, fcp: 0, ttfb: 0 })]);
    // Also when this file loaded before the visitor opened it.
    const navigation: Entry = nav({ activationStart: 0 });
    const b = browser([navigation, fcp(3040), lcp(3050)], { prerendering: true });
    navigation.activationStart = 3000;
    b.open();
    expect(b.hide()).toEqual([expect.objectContaining({ lcp: 50, fcp: 40, ttfb: 0 })]);
  });

  it("leaves out what was painted while the visitor wasn't looking", () => {
    const [page] = browser([nav(), fcp(700), lcp(900)], { hidden: true }).hide()!;
    expect([page.lcp, page.fcp, page.cls]).toEqual([undefined, undefined, undefined]);
    const [later] = browser([nav(), fcp(700), lcp(900), lcp(8000), { entryType: "visibility-state", name: "hidden", startTime: 2000 }]).hide()!;
    expect([later.lcp, later.fcp]).toEqual([900, 700]);
    // Hidden after it was painted, but before this file loaded.
    const seen = [{ entryType: "visibility-state", name: "visible", startTime: 0 }, { entryType: "visibility-state", name: "hidden", startTime: 2000 }];
    expect(browser([nav(), fcp(700), lcp(900), ...seen], { hidden: true }).hide()![0]).toMatchObject({ lcp: 900, fcp: 700, cls: 0 });
    // Opened in a background tab, and looked at before this file loaded: the wait was the visitor's.
    const tab = [{ entryType: "visibility-state", name: "hidden", startTime: 0 }, { entryType: "visibility-state", name: "visible", startTime: 3017 }];
    for (const known of [tab, []]) {
      const [page] = browser([nav(), fcp(3032), lcp(3032), ...known], { background: true }).hide()!;
      expect([page.lcp, page.fcp, page.ttfb]).toEqual([undefined, undefined, 180]);
    }
  });

  it("takes the worst five seconds of layout shifts, without the ones the visitor caused", () => {
    const [page] = browser([fcp(50), shift(100, 0.1), shift(600, 0.1), shift(900, 5, true), shift(3000, 0.15), shift(3900, 0.1)]).hide()!;
    expect(page.cls).toBeCloseTo(0.25);
  });

  it("takes the slowest interaction, and forgives one in fifty", () => {
    expect(browser([click(1, 80, 7), click(2, 90, 14), click(3, 300, 14)]).hide()![0].inp).toBe(300);
    expect(browser([click(1, 900, 7), click(2, 300, 14), click(3, 60, 21)], { interactions: 103 }).hide()![0].inp).toBe(60);
    expect(browser([click(1, 900, 7), click(2, 300, 14)], { interactions: 49 }).hide()![0].inp).toBe(900);
    expect(browser([click(1, 80, 0)]).hide()![0].inp).toBeUndefined();
  });

  it("counts a page whose interactions were all too quick to report", () => {
    expect(browser([nav()], { interactions: 0 }).hide()![0].inp).toBeUndefined();
    const b = browser([nav(), click(200, 300, 7)], { interactions: 1 });
    b.view("/two", 5000);
    b.state.interactions = 6;
    b.view("/three", 6000);
    expect(b.hide()!.map((p) => p.inp)).toEqual([300, 40, undefined]);
  });

  it("keeps the page that has the load times when a visit has many", () => {
    const pages = Array.from({ length: 14 }, (_, i): [string, number] => [`https://shop.test/${i}?q=${"x".repeat(4000)}#top`, i * 100]);
    const sent = browser([nav(), fcp(700), lcp(900)], { pages }).hide()!;
    expect(sent.map((p) => p.href)).toEqual([0, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((i) => `https://shop.test/${i}#top`));
    expect(sent[0].lcp).toBe(900);
  });

  it("sends the pages of a visit under that visit's id, and none after consent is taken back", () => {
    const b = browser([nav(), fcp(700), lcp(900)]);
    b.state.session = "session-2";
    b.view("/later", 50_000);
    b.hide();
    expect(b.sent.map((s) => [s.data.sessionId, (s.data.pages as { href: string }[]).map((p) => p.href)])).toEqual([
      ["session-1", ["https://shop.test/"]],
      ["session-2", ["https://shop.test/later"]],
    ]);
    const c = browser([nav(), fcp(700), lcp(900)]);
    c.withdraw();
    expect(c.hide()).toBeUndefined();
    // Coming back afterwards doesn't bring the old id back.
    c.state.session = "session-3";
    c.restore(70_000, 70_032);
    c.hide();
    expect(c.sent.map((x) => x.data.sessionId)).toEqual(["session-3"]);
  });

  it("starts with the visit it was loaded in", () => {
    const b = browser([nav(), fcp(700), lcp(900)], { pages: [["https://shop.test/", 100], ["https://shop.test/again", 50_000]], loadedIn: "session-2" });
    b.view("/later", 70_000);
    expect(b.hide()!.map((p) => p.href)).toEqual(["https://shop.test/again", "https://shop.test/later"]);
    expect(b.sent.map((x) => x.data.sessionId)).toEqual(["session-2"]);
  });

  it("counts the interactions of the last page before a new visit", () => {
    const b = browser([nav(), click(1, 900, 7), click(2, 60, 14)], { interactions: 120 });
    b.state.session = "session-2";
    b.view("/later", 50_000);
    b.hide();
    expect((b.sent[0].data.pages as { inp: number }[])[0].inp).toBe(40);
  });

  it("gives each page of a single-page app its own shifts and interactions", () => {
    const pages: [string, number][] = [["https://shop.test/", 100], ["https://shop.test/cart", 5000]];
    const b = browser([nav(), fcp(300), lcp(900), shift(200, 0.02), shift(6000, 0.3), click(4900, 200, 7), click(7000, 500, 14)], { pages });
    expect(b.hide()).toEqual([
      { href: "https://shop.test/", age: 59_900, lcp: 900, fcp: 300, ttfb: 180, inp: 200, cls: 0.02 },
      { href: "https://shop.test/cart", age: 55_000, inp: 500, cls: 0.3 },
    ]);
  });

  it("counts a page from the back/forward cache as a new load", () => {
    const b = browser([nav(), lcp(900)]);
    b.hide();
    b.restore(70_000, 70_032);
    expect(b.hide()).toEqual([{ href: "https://shop.test/", age: 32, restored: true, ttfb: 0, lcp: 32, fcp: 32, inp: undefined, cls: 0 }]);
    expect(b.sent).toHaveLength(2);
  });

  it("leaves out what the browser can't measure", () => {
    expect(browser([nav(), fcp(700)], { supported: [] }).hide()).toEqual([{ href: "https://shop.test/", age: 59_900, lcp: undefined, fcp: 700, ttfb: 180, inp: undefined }]);
  });
});
