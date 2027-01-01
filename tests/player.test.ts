// The phone apps' player in a real browser, as an app shows it: one file without an address, and the app at the other end.
// BROWSER=webkit runs it in the engine that iPhones have (.github/workflows/ci.yml).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import playwright, { type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
  (path) => path && existsSync(path),
);
const BROWSER = (process.env.BROWSER || "chromium") as "chromium" | "webkit";
const T = 1_700_000_000_000;
type Node = Record<string, unknown>;

let id = 1;
const tag = (tagName: string, attributes: Node = {}, ...childNodes: Node[]) => ({ type: 2, id: ++id, tagName, attributes, childNodes });
const text = (textContent: string) => ({ type: 3, id: ++id, textContent });
const pageOf = (...body: Node[]) => ({ type: 0, id: 1, childNodes: [{ type: 1, id: ++id, name: "html", publicId: "", systemId: "" }, tag("html", {}, tag("head"), tag("body", { style: "margin:0" }, ...body))] });
const size = (at: number) => ({ type: 4, timestamp: at, data: { href: "https://shop.example.com/", width: 390, height: 800 } });
const full = (at: number, node: Node) => ({ type: 2, timestamp: at, data: { node, initialOffset: { top: 0, left: 0 } } });
const part = (events: unknown[], n = 1) => gzipSync(JSON.stringify({ v: 1, page: "p1", n, events })).toString("base64");

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(BROWSER === "chromium" && !CHROME && !process.env.CI)(`the phone apps' player in ${BROWSER}`, () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let server: Server;
  let html: string;
  /** What the page told the app, and every request that left the page. */
  let told: { type: string; name?: string }[];
  let requests: { url: string; headers: Record<string, string> }[];
  let errors: string[];

  beforeAll(async () => {
    html = await (await import("../scripts/build-player.mjs" as string)).playerPage();
    server = createServer((_req, res) => res.setHeader("Content-Type", "text/html").end("")).listen(0, "127.0.0.1");
    browser = await playwright[BROWSER].launch(BROWSER === "chromium" ? { executablePath: CHROME, args: ["--no-sandbox"] } : {});
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.close();
  });
  beforeEach(async () => {
    id = 1;
    told = [];
    requests = [];
    errors = [];
    context = await browser.newContext({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true });
    page = await context.newPage();
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.exposeFunction("tellApp", (message: string) => void told.push(JSON.parse(message)));
    await page.addInitScript(() => {
      if (window.top === window) (window as never as { openrevApp: object }).openrevApp = { postMessage: (m: string) => (window as never as { tellApp: (m: string) => void }).tellApp(m) };
    });
    await context.route(/^https?:/, async (route) => {
      requests.push({ url: route.request().url(), headers: await route.request().allHeaders() });
      if (route.request().url().endsWith("broken.png")) return route.fulfill({ status: 404 });
      await route.fulfill({ status: 200, contentType: "image/svg+xml", headers: { "Set-Cookie": "seen=1" }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' });
    });
    // No address, as an app loads it: nothing it does can be on the same origin as anything.
    await page.goto(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
    await vi.waitFor(() => expect(told).toEqual([{ type: "ready", version: 1 }]));
  });
  afterEach(async () => {
    await context.close();
    expect(errors).toEqual([]);
  });

  const app = (method: string, ...args: unknown[]) => page.evaluate(([method, args]) => (window as never as { openrevPlayer: Record<string, (...a: unknown[]) => void> }).openrevPlayer[method as string](...(args as unknown[])), [method, args] as const);
  const open = (kind: string, data: unknown, more: object = {}) => app("open", { kind, data, currency: "USD", theme: "light", address: "https://stats.example.com", ...more });
  const asked = (name: string) => vi.waitFor(() => expect(told).toContainEqual({ type: "file", name }));
  const frame = () => page.frames().find((f) => f !== page.mainFrame())!;
  const recording = (parts = 1, more: object = {}) => ({ recording: { started_at: T, parts }, events: [{ ts: T, type: "pageview", name: null, path: "/" }, { ts: T + 2000, type: "goal", name: "<b>signup</b>", path: "/" }], payments: [{ ts: T + 3000, type: "new", revenue: 4900 }], others: [], ...more });
  const visit = (...body: Node[]) => [size(T), full(T, pageOf(tag("h1", {}, text("Hello")), ...body)), { type: 3, timestamp: T + 1000, data: { source: 3, id: 1, x: 0, y: 40 } }, { type: 3, timestamp: T + 60_000, data: { source: 3, id: 1, x: 0, y: 0 } }];
  const clockNow = async () => (await page.textContent(".time"))!;

  it("asks the app for the parts, plays them, and lists what happened", async () => {
    await open("recording", recording(2));
    await asked("1");
    await asked("2");
    const events = visit();
    await app("file", "1", part(events.slice(0, 2), 1));
    await app("file", "2", part(events.slice(2), 2));
    await page.waitForSelector(".time");
    expect(await frame().textContent("h1")).toBe("Hello");
    // It plays by itself, and skips the quiet part after three seconds.
    await vi.waitFor(async () => expect(await clockNow()).toMatch(/^(0:5\d|1:00) \/ 1:00$/), { timeout: 15_000, interval: 50 });
    await page.click("text=What happened (3)");
    expect(await page.locator(".list li").allInnerTexts()).toEqual([expect.stringMatching(/^0:00\s+\/$/), expect.stringMatching(/^0:02\s+Goal <b>signup<\/b>$/), expect.stringMatching(/^0:03\s+Sale \$49$/)]);
    // A moment is where it says, a second before; and the app's pause stops it there.
    await app("pause");
    await page.click("text=Goal");
    expect(await clockNow()).toBe("0:01 / 1:00");
    await page.waitForTimeout(400);
    expect(await clockNow()).toBe("0:01 / 1:00");
    await page.uncheck("text=Skip quiet moments");
    for (const next of [2, 4]) {
      await page.click("[aria-label^=Speed]");
      expect(await page.textContent("[aria-label^=Speed]")).toBe(`${next}×`);
    }
    await page.click("[aria-label=Play]");
    await vi.waitFor(async () => expect(await clockNow()).toMatch(/^0:0[3-9]/), { timeout: 5000 });
    await app("pause");
    expect(await page.getAttribute(".play", "aria-label")).toBe("Play");
    // Everything to tap is big enough for a finger.
    for (const box of await page.locator("button:visible").all()) expect((await box.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  it.each([
    ["a computer's page on a phone", [1440, 900], [390, 740]],
    ["a computer's page on a tablet", [1440, 900], [1024, 1266]],
    ["a phone's page on a phone", [390, 844], [430, 800]],
    ["a phone's page on a tablet", [390, 844], [1024, 1266]],
    ["a phone's page on a phone on its side", [390, 844], [844, 250]],
  ])("draws all of %s that's on the screen, from the top to the end", async (_name, [width, height], [screen, high]) => {
    await page.setViewportSize({ width: screen, height: high });
    await open("heatmap", heatmap({ few: false, places: [{ kind: "click", target: "#last@0.0/1.1", all: 9, buyers: 0 }] }));
    const colour = (n: number) => `height:500px;background:rgb(${n * 20},0,200)`;
    const parts = [...Array(10)].map((_, n) => tag("div", { style: colour(n) }, ...(n === 9 ? [tag("button", { id: "last", style: "position:absolute;top:4950px;left:0;width:100px;height:50px" }, text("Last"))] : [])));
    await app("file", "picture", part([{ type: 4, data: { href: "https://example.com/", width, height }, timestamp: T }, full(T, pageOf(...parts))]));
    await page.waitForSelector("canvas");
    /** What's in the middle of the screen at the top and the bottom of what the page is drawn on, and how wide the page is there. */
    const look = () =>
      page.evaluate(() => {
        const [stage, frame, sheet] = [".stage", "iframe", ".sheet"].map((s) => document.querySelector(s)!.getBoundingClientRect());
        const held = document.querySelector(".held")!.getBoundingClientRect();
        const scale = frame.width / (document.querySelector("iframe") as HTMLIFrameElement).offsetWidth;
        const doc = (document.querySelector("iframe") as HTMLIFrameElement).contentWindow!;
        const from = (held.top - frame.top) / scale + doc.scrollY;
        return { isCovered: frame.top <= held.top + 1 && frame.bottom >= held.bottom - 1 && held.height > 50 && held.bottom >= stage.bottom - 1, top: Math.round(from), bottom: Math.round(from + held.height / scale), wide: Math.round(sheet.width) };
      });
    await vi.waitFor(async () => expect(await look()).toMatchObject({ isCovered: true, top: 0 }));
    const { wide } = await look();
    expect(wide).toBeLessThanOrEqual(screen);
    // All of a phone's screen can be seen on a tablet. On a phone, the page is as wide as the screen.
    if (high > 1000 && width < 500) expect((await look()).bottom).toBeGreaterThanOrEqual(height - 2);
    else if (high > 500) expect(wide).toBe(screen);
    await page.evaluate(() => document.querySelector(".stage")!.scrollTo(0, 99_999));
    await vi.waitFor(async () => {
      const end = await look();
      expect(end.isCovered).toBe(true);
      expect(Math.abs(end.bottom - 5000)).toBeLessThanOrEqual(4);
    });
    // A tap finds the place where it's seen.
    const box = await page.evaluate(() => {
      const [frame, el] = [document.querySelector("iframe")!, (document.querySelector("iframe") as HTMLIFrameElement).contentDocument!.getElementById("last")!];
      const [outer, inner] = [frame.getBoundingClientRect(), el.getBoundingClientRect()];
      const scale = outer.width / frame.offsetWidth;
      return { x: outer.left + (inner.left + 50) * scale, y: outer.top + (inner.top + 25) * scale };
    });
    await page.touchscreen.tap(box.x, box.y);
    await vi.waitFor(async () => expect(await page.textContent(".tip")).toBe("9 · Last"));
  });

  it("zooms into a computer's page on a phone, and keeps the place while it gets more room", async () => {
    await open("heatmap", heatmap({ places: [] }));
    await app("file", "picture", part([{ type: 4, data: { href: "https://example.com/", width: 1440, height: 900 }, timestamp: T }, full(T, pageOf(tag("div", { style: "height:4000px" })))]));
    await page.waitForSelector("canvas");
    await vi.waitFor(async () => expect(await page.evaluate(() => document.querySelector<HTMLElement>(".sheet")!.offsetWidth)).toBe(390));
    /** Which place of the page is at this point of the screen, and how high the part is that shows it. */
    const under = (x: number, y: number) =>
      page.evaluate(([x, y]) => {
        const box = document.querySelector(".sheet")!.getBoundingClientRect();
        return { x: ((x - box.left) / box.width) * 1440, y: ((y - box.top) / box.width) * 1440, high: document.querySelector(".stage")!.clientHeight };
      }, [x, y]);
    // Not from the very top: there's nothing above it that could move down.
    await page.evaluate(() => document.querySelector(".stage")!.scrollTo(0, 300));
    const [x, y] = [250, 300];
    const before = await under(x, y);
    for (let n = 0; n < 6; n++) await page.evaluate(([x, y]) => document.querySelector(".room")!.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -50, clientX: x, clientY: y, cancelable: true })), [x, y]);
    const after = await under(x, y);
    expect(after.high).toBeGreaterThan(before.high * 1.5);
    expect([Math.abs(after.x - before.x) < 12, Math.abs(after.y - before.y) < 12]).toEqual([true, true]);
  });

  it.each(["recording", "heatmap"])("has room for the controls of a %s on a phone on its side, below an app's header", async (kind) => {
    await open(kind, kind === "recording" ? recording() : heatmap());
    await app("file", kind === "recording" ? "1" : "picture", kind === "recording" ? part(visit()) : shop());
    await page.waitForSelector(".controls");
    for (const [width, height] of [[915, 270], [844, 240], [667, 230], [568, 220]]) {
      await page.setViewportSize({ width, height });
      const room = () =>
        page.evaluate(() => {
          const all = [...document.querySelectorAll<HTMLElement>(".controls, .controls button, .controls label")].filter((e) => e.offsetParent);
          return { below: Math.max(0, Math.ceil(Math.max(...all.map((e) => e.getBoundingClientRect().bottom)) - innerHeight)), isSeen: document.querySelector(".stage")!.clientHeight >= 60 };
        });
      await vi.waitFor(async () => expect([width, height, await room()]).toEqual([width, height, { below: 0, isSeen: true }]));
    }
  });

  it("doesn't start by itself when the app was left while it loaded", async () => {
    await open("recording", recording());
    await asked("1");
    await app("pause");
    await app("file", "1", part(visit()));
    await page.waitForSelector(".time");
    await page.waitForTimeout(400);
    expect([await clockNow(), await page.getAttribute(".play", "aria-label")]).toEqual(["0:00 / 1:00", "Play"]);
  });

  it("says what's missing", async () => {
    await open("recording", recording(3));
    const events = visit();
    await asked("3");
    await app("file", "1", part(events));
    await app("file", "2", null);
    await app("file", "3", "not base64!");
    await page.waitForSelector(".time");
    expect(await page.textContent(".note")).toBe("2 of 3 parts didn't arrive, so some moments are missing.");
  });

  it.each([
    ["no part came", 1, null, "The recording couldn't be loaded"],
    ["there's no picture in it", 1, part([size(T)]), "Nothing to play"],
    ["there are no parts", 0, null, "Nothing to play"],
  ])("says so when %s", async (_what, parts, file, title) => {
    await open("recording", recording(parts));
    if (parts) {
      await asked("1");
      await app("file", "1", file);
    }
    await page.waitForSelector("h1");
    await vi.waitFor(async () => expect(await page.textContent("h1")).toBe(title));
  });

  it("runs nothing of a recording, and sends nothing but what a page shows", async () => {
    await open("recording", recording());
    await asked("1");
    await app(
      "file",
      "1",
      part(
        visit(
          tag("script", {}, text("top.openrevApp.postMessage('{\"type\":\"bad\"}')")),
          tag("img", { src: "https://shop.example.com/a.png", onload: "top.hacked = 1", crossorigin: "use-credentials", referrerpolicy: "unsafe-url" }),
          tag("img", { src: "https://stats.example.com/api/v1/recordings" }),
          tag("img", { src: "http://shop.example.com/plain.png" }),
          tag("script", { src: "https://evil.example.com/x.js" }),
          tag("img", { src: "https://shop.example.com/broken.png", onerror: "top.hacked = 1" }),
          tag("svg", { onload: "top.hacked = 1" }),
          tag("iframe", { src: "https://evil.example.com/", srcdoc: "<script>top.hacked = 1</script>" }),
          tag("object", { data: "https://evil.example.com/" }),
          tag("a", { href: "javascript:top.hacked = 1", id: "link", target: "_top", style: "position:absolute;inset:0" }, text("Click")),
          tag("form", { action: "https://evil.example.com/", id: "form" }, tag("input", { autofocus: "", name: "a" }), tag("button", { type: "submit", formaction: "https://evil.example.com/" }, text("Send"))),
          tag("div", { style: "background: url(https://cdn.example.com/b.png); width: 50px; height: 50px" }),
          tag("meta", { "http-equiv": "refresh", content: "0;url=https://evil.example.com/" }),
        ),
      ),
    );
    await page.waitForSelector(".time");
    await vi.waitFor(() => expect(requests.map((r) => r.url).sort()).toEqual(["https://cdn.example.com/b.png", "https://shop.example.com/a.png", "https://shop.example.com/broken.png"]));
    // Links go nowhere, a form isn't sent, and a tap on the page only stops and starts the player.
    await frame().evaluate(() => {
      for (const el of document.querySelectorAll<HTMLElement>("a, button")) el.click();
      document.querySelector("form")!.submit();
    });
    await page.tap(".stage", { position: { x: 195, y: 200 } });
    await page.waitForTimeout(500);
    expect(requests).toHaveLength(3);
    for (const { headers } of requests) expect([headers.referer, headers.cookie, headers.origin]).toEqual([undefined, undefined, undefined]);
    expect(told.map((t) => t.type)).toEqual(["ready", "file"]);
    expect(await page.evaluate(() => "hacked" in window)).toBe(false);
    expect(await page.getAttribute("iframe", "sandbox")).toBe("allow-same-origin");
    expect(page.url()).toMatch(/^data:/);
    expect(context.pages()).toHaveLength(1);
  });

  it("is kept by its policy when something would get through all the same", async () => {
    await open("recording", recording());
    await asked("1");
    await app("file", "1", part(visit()));
    await page.waitForSelector(".time");
    // As if the cleaning had a mistake: a script in the frame, one in the page itself, and a call to another server.
    await page.evaluate(() => {
      for (const doc of [document.querySelector("iframe")!.contentDocument!, document]) {
        const script = doc.createElement("script");
        script.textContent = "top.hacked = 1";
        doc.body.append(script);
        const img = doc.createElement("img");
        img.setAttribute("onerror", "top.hacked = 1");
        img.src = "data:image/png;base64,x";
        doc.body.append(img);
        const frame = doc.createElement("iframe");
        frame.src = "https://evil.example.com/";
        doc.body.append(frame);
        const link = doc.createElement("a");
        link.href = "javascript:top.hacked = 1";
        doc.body.append(link);
        link.click();
        const form = doc.createElement("form");
        form.action = "https://evil.example.com/";
        doc.body.append(form);
        form.submit();
      }
    });
    const calls = await page.evaluate(async () => {
      const failed = (p: Promise<unknown>) => p.then(() => "sent", () => "refused");
      const beacon = (navigator.sendBeacon("https://evil.example.com/beacon"), "");
      return [await failed(fetch("https://stats.example.com/api")), await failed((document.querySelector("iframe")!.contentWindow as never as typeof window).fetch("https://evil.example.com")), beacon];
    });
    await page.waitForTimeout(300);
    expect(calls).toEqual(["refused", "refused", ""]);
    expect(await page.evaluate(() => "hacked" in window)).toBe(false);
    expect(requests).toEqual([]);
  });

  // Only Chromium takes two fingers from a test.
  it.skipIf(BROWSER !== "chromium")("zooms with two fingers and keeps the place under them", async () => {
    await open("recording", recording());
    await asked("1");
    await app("file", "1", part(visit()));
    await page.waitForSelector(".time");
    const cdp = await context.newCDPSession(page);
    const box = (await page.locator(".sheet").boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 4];
    const fingers = (apart: number) => [{ x: x - apart, y, id: 0 }, { x: x + apart, y, id: 1 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(20) });
    for (const apart of [30, 45, 60]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(apart) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const big = (await page.locator(".sheet").boundingBox())!;
    expect(big.width / box.width).toBeCloseTo(3, 1);
    expect((y - big.y) / big.height).toBeCloseTo(0.25, 1);
    // The app's page itself stays as it is.
    expect(await page.evaluate(() => visualViewport!.scale)).toBe(1);
  });

  const BUY = "#buy@0.0/1.1";
  const heatmap = (more: object = {}) => ({
    ...{ on: true, path: "/", device: "mobile", devices: {}, page_views: { all: 40, buyers: 9 }, few: true, picture: { id: "x", taken_at: T } },
    places: [{ kind: "click", target: BUY, all: 12, buyers: 5 }, { kind: "click", target: "#gone@0.0/1.1", all: 2, buyers: 0 }, { kind: "rage", target: "#low@0.0/1.1", all: 3, buyers: 0 }],
    depth: [{ kind: "depth", target: "10", all: 10, buyers: 9 }, { kind: "depth", target: "5", all: 30, buyers: 0 }],
    ...more,
  });
  const shop = () => part([size(T), full(T, pageOf(tag("button", { id: "buy", style: "position:absolute;top:100px;left:95px;width:200px;height:60px" }, text("Buy <now>")), tag("div", { style: "height:2400px" }), tag("button", { id: "low", style: "display:block;height:100px;width:390px" }, text("Down here"))))]);

  it("shows a heatmap with its places, for everyone and for buyers", async () => {
    await open("heatmap", heatmap());
    await asked("picture");
    await app("file", "picture", shop());
    await page.waitForSelector("canvas");
    await vi.waitFor(async () => expect(await page.textContent(".tip")).toBe("40 page views. Tap a spot to see its clicks."));
    expect(await page.textContent(".note")).toBe("Only 40 page views so far: don't conclude much from it.");
    // There's colour where the button is, and none elsewhere.
    const alpha = (x: number, y: number) => page.evaluate(([x, y]) => document.querySelector("canvas")!.getContext("2d")!.getImageData(x, y, 1, 1).data[3], [x, y]);
    expect([await alpha(195, 130), await alpha(195, 400)]).toEqual([expect.any(Number), 0]);
    expect(await alpha(195, 130)).toBeGreaterThan(100);
    await page.tap(".stage", { position: { x: 195, y: 130 } });
    await vi.waitFor(async () => expect(await page.textContent(".tip")).toBe("12 · Buy <now>"));
    await page.click("text=Buyers");
    await page.click("text=Most clicks");
    expect(await page.locator(".list li").allInnerTexts()).toEqual([expect.stringMatching(/^5\s+Buy <now>$/)]);
    // Places are found anew while the page moves. The list stays what it is then: a finger may be on it.
    await page.evaluate(() => {
      document.querySelector<HTMLElement>(".list li")!.dataset.same = "yes";
      document.querySelector(".stage")!.scrollTo(0, 30);
    });
    await page.waitForTimeout(400);
    expect(await page.getAttribute(".list li", "data-same")).toBe("yes");
    await page.click("text=Everyone");

    // Far down the page, from the list.
    await page.click("text=Rage clicks");
    await page.click("text=Most rage clicks");
    if (!(await page.isVisible(".list"))) await page.click("text=Most rage clicks");
    await page.click("text=Down here");
    expect(await page.textContent(".tip")).toBe("3 · Down here");
    const middle = await page.evaluate(() => {
      const canvas = document.querySelector("canvas")!;
      const data = canvas.getContext("2d")!.getImageData(Math.round(canvas.width / 2), 0, 1, canvas.height).data;
      return [...data].filter((_, i) => i % 4 === 3).some((a) => a > 100);
    });
    expect(middle).toBe(true);
    const shown = await page.evaluate(() => {
      const spot = document.querySelector("iframe")!.contentDocument!.getElementById("low")!.getBoundingClientRect();
      const frame = document.querySelector("iframe")!.getBoundingClientRect();
      const stage = document.querySelector(".stage")!.getBoundingClientRect();
      return frame.top + (spot.top + 50) * (frame.height / 800) - stage.top < stage.height;
    });
    expect(shown).toBe(true);

    await page.click("text=Scrolling");
    expect(await page.textContent(".tip")).toBe("40 page views");
    expect(await page.locator(".band span").allInnerTexts()).toEqual(["100% saw this", "25% saw this"]);
  });

  it("says nothing about buyers to people who can't see revenue, and says when there's no picture", async () => {
    await open("heatmap", heatmap({ page_views: { all: 400 }, few: false, places: [{ kind: "click", target: BUY, all: 12 }], depth: [] }));
    await asked("picture");
    await app("file", "picture", shop());
    await page.waitForSelector("canvas");
    expect(await page.locator("text=Buyers").count()).toBe(0);
    expect(await page.locator(".note").count()).toBe(0);
  });

  it.each([
    ["No picture of this page yet", { picture: null }],
    ["Nothing measured here", { picture: null, page_views: { all: 0 } }],
  ])("says: %s", async (title, more) => {
    await open("heatmap", heatmap(more));
    await vi.waitFor(async () => expect(await page.textContent("h1")).toBe(title));
    expect(told).toHaveLength(1);
  });

  it("plays the apps' demo, which asks nobody for anything", async () => {
    const at = "src/player/demo/demo-lumen";
    const read = (name: string) => JSON.parse(readFileSync(`${at}/${name}`, "utf8"));
    const list = read("recordings.json");
    expect(list.data.map((r: { device: string }) => r.device)).toEqual(["mobile", "mobile", "mobile"]);
    const show = async (kind: string, data: object, files: (name: string) => string) => {
      told = [];
      await page.goto(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
      await vi.waitFor(() => expect(told).toHaveLength(1));
      await open(kind, data);
      const given = new Set<string>();
      await vi.waitFor(
        async () => {
          for (const { name } of told) {
            if (!name || given.has(name)) continue;
            given.add(name);
            await app("file", name, readFileSync(`${at}/${files(name)}`).toString("base64"));
          }
          expect(await page.locator(".stage iframe").count()).toBe(1);
        },
        { timeout: 10_000 },
      );
    };
    const now = Date.now();
    for (const row of list.data as { id: string; parts: number; goals: number; paid: boolean }[]) {
      const { data } = read(`recordings/${row.id}.json`);
      const { revenue: _sum, ...same } = row as never as { revenue: number };
      expect(data.recording).toEqual(same);
      const shift = <T extends { ts: number }>(rows: T[]) => rows.map((r) => ({ ...r, ts: r.ts + now }));
      await show("recording", { ...data, recording: { ...data.recording, started_at: data.recording.started_at + now }, events: shift(data.events), payments: shift(data.payments) }, (name) => `recordings/${row.id}-${name}.gz`);
      await app("pause");
      expect(await page.locator(".note").count()).toBe(0);
      // Its goals are spread over the time line, though its parts were made long ago.
      expect(await page.locator(".sign[data-kind=goal]").count()).toBe(row.goals);
      expect(await page.locator(".sign[data-kind=sale]").count()).toBe(row.paid ? 1 : 0);
      const places = await page.locator(".dot").evaluateAll((dots) => dots.map((d) => (d as HTMLElement).style.left));
      expect(new Set(places).size).toBeGreaterThanOrEqual(places.length - 1);
    }
    for (const file of readdirSync(`${at}/heatmaps`)) {
      const { data } = read(`heatmaps/${file}`);
      await show("heatmap", data, () => `pictures/${data.picture.id}.gz`);
      await vi.waitFor(async () => expect([file, await page.textContent(".tip")]).toEqual([file, expect.stringContaining("Tap a spot")]), { timeout: 5000 });
      const asked = read("heatmaps.json").data.pages.find((p: { path: string }) => p.path === data.path);
      expect(data.devices.mobile + data.devices.desktop).toBe(asked.page_views);
    }
    expect(requests).toEqual([]);
  }, 60_000);

  it("has a light and a dark look", async () => {
    const back = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await open("heatmap", heatmap({ picture: null }), { theme: "dark" });
    expect(await back()).toBe("rgb(24, 24, 27)");
    await app("theme", "light");
    expect(await back()).toBe("rgb(255, 255, 255)");
  });
});
