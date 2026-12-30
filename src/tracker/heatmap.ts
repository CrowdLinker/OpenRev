/**
 * Heatmaps: script.heatmap.js. The tracker loads it once the page is done, only for the page views the server picked
 * (services/heatmap.ts). It counts where the visitor clicks and how far down they get, and sends one small summary when
 * the page is left. It sends places on the page ("the second button in #plans"), never a text or a value. Of parts the
 * owner hides or leaves out it only says that they were clicked, not where: the keys of a keypad would spell the code.
 */
import { matchPath } from "../server/lib/validate";
import { paths, watchClicks } from "./clicks";
import { optedOut } from "./page";

interface OptionalApi {
  api: string;
  pages: [string, number, string, string][];
  /** How many of the pages were viewed before consent was withdrawn. */
  dropped?: number;
  /** The visitor said no, and not yes since. */
  denied?: boolean;
  /** Notices a consent that was withdrawn in another tab. Only in the consent build. */
  check?: () => void;
  /** Set when this runs, so that a page that loads it twice isn't counted twice. */
  heatmap?: boolean;
}

/** Different places per page view (services/heatmap.ts). */
const MAX_PLACES = { click: 30, rage: 10, dead: 10 };
/** In a single-page app, a page view starts with the last page still on the screen, or an empty one. */
const SETTLE_MS = 1000;
/** The way from the body to an element is this long at most. */
const MAX_STEPS = 25;
const MAX_WAY = 490;
const STEP = /^>[a-z][a-z0-9-]{0,40}:nth-of-type\(\d{1,4}\)$/;

(function () {
  const w = window;
  const d = document;
  const tracker = (w as unknown as { openrev?: OptionalApi }).openrev;
  if (!tracker || !tracker.pages || !tracker.pages.length || tracker.heatmap || optedOut()) return;
  tracker.heatmap = true;
  const url = new URL("heat", tracker.api).href;

  type Places = Record<string, number>;
  interface View {
    view: string;
    session: string;
    path: string;
    /** When it began. */
    at: number;
    /** The furthest pixel seen, and how tall the page was then. */
    seen: number;
    height: number;
    click: Places;
    rage: Places;
    dead: Places;
    changed: boolean;
    /** It was on the screen, not only in a tab behind. */
    shown: boolean;
  }
  let now: View | null = null;
  /** The element that was scrolled, in a page that scrolls inside one of its own. */
  let inner: Element | null = null;
  /** What `seen` is about. */
  let measured: Element | null = null;
  /** Elements to say nothing about, and pages to stop on. Null until the server has said so: until then nothing is measured. */
  let hide: string[] | null = null;
  let excluded: string[] = [];
  /** Consent was withdrawn. Given again, it's for the next page viewed: the last one's visit is the one before. */
  const stopped = () => tracker.denied || tracker.dropped === tracker.pages.length;
  let asking = false;
  let moved = false;

  async function start() {
    if (stopped()) return;
    if (asking) return void (moved = true);
    asking = true;
    moved = false;
    try {
      const { ok, hide: more, excludedPaths } = await (await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ sessionId: tracker!.pages[tracker!.pages.length - 1][2], href: location.origin + paths()[0], hash: paths().length > 1 }) })).json();
      if (!ok || !Array.isArray(more) || !Array.isArray(excludedPaths)) return;
      // One that isn't a selector: better nothing than what it should have hidden.
      for (const selector of more) d.createElement("p").matches(selector);
      excluded = excludedPaths;
      hide = ["[data-openrev-block]", "[data-openrev-mask]", ...more];
      begin(!moved);
    } catch {
      /* offline, or a rule that can't be used */
    } finally {
      asking = false;
    }
  }

  const isExcluded = () => paths().some((path) => excluded.some((pattern) => matchPath(pattern, path)));

  function begin(settled = false) {
    now = null;
    if (!hide || stopped() || isExcluded()) return;
    const view: View = (now = {
      view: Math.random().toString(36).slice(2, 12).padEnd(6, "0"),
      session: tracker!.pages[tracker!.pages.length - 1][2],
      path: paths()[0],
      at: settled ? 0 : Date.now(),
      seen: 0,
      height: 0,
      click: {},
      rage: {},
      dead: {},
      changed: true,
      shown: d.visibilityState !== "hidden",
    });
    inner = null;
    if (settled) measure();
    else setTimeout(() => now === view && measure(), SETTLE_MS);
  }

  /** A part of the page that takes up most of the window and scrolls. */
  const isScroller = (e: Element) => e.scrollHeight > e.clientHeight && e.clientHeight >= w.innerHeight * 0.6 && e.clientWidth >= w.innerWidth * 0.5 && /auto|scroll/.test(getComputedStyle(e).overflowY);

  /** What scrolls: the page, or in a page that doesn't, the big element in it that does. */
  function scroller(): Element {
    const whole = d.scrollingElement || d.documentElement;
    if (whole.scrollHeight > w.innerHeight + 1) return whole;
    if (inner && inner.isConnected && isScroller(inner)) return inner;
    for (let e = d.elementFromPoint(w.innerWidth / 2, w.innerHeight / 2); e && e !== whole; e = e.parentElement) if (isScroller(e)) return e;
    return whole;
  }

  function measure() {
    if (!now || d.visibilityState === "hidden" || isExcluded()) return;
    now.shown = true;
    if (Date.now() - now.at < SETTLE_MS) return;
    const el = scroller();
    if (el !== measured) now.seen = 0;
    measured = el;
    now.height = el.scrollHeight;
    const seen = el.scrollTop + (el === (d.scrollingElement || d.documentElement) ? w.innerHeight : el.clientHeight);
    if (seen <= now.seen) return;
    now.seen = seen;
    now.changed = true;
  }

  /** The outermost part around an element that the owner hides or leaves out. */
  function hidden(el: Element): Element | null {
    let found: Element | null = null;
    for (let e: Element | null = el; e; e = e.parentElement) if (hide!.some((selector) => Element.prototype.matches.call(e, selector))) found = e;
    return found;
  }

  /** The way to an element from the nearest one with an id, or from the body, and which part of it was clicked. */
  function placeOf(e: MouseEvent): string | null {
    let el = e.target as Element | null;
    if (!(el instanceof Element)) return null;
    // A drawing counts as one thing.
    while (el instanceof SVGElement && el.ownerSVGElement) el = el.ownerSVGElement;
    const box = el.getBoundingClientRect();
    const cells = (size: number) => Math.min(8, Math.max(1, Math.round(size / 40)));
    const cell = (at: number, size: number, n: number) => (e.detail && size ? Math.min(n - 1, Math.max(0, Math.floor((at / size) * n))) : Math.floor(n / 2));
    const [cols, rows] = [cells(box.width), cells(box.height)];
    const secret = hidden(el);
    // Of a component with its own insides only the outside is known: whether the part that was clicked is hidden isn't.
    const part = secret || el.shadowRoot || el.localName.indexOf("-") > 0 ? "@0.0/1.1" : `@${cell(e.clientX - box.left, box.width, cols)}.${cell(e.clientY - box.top, box.height, rows)}/${cols}.${rows}`;
    if (secret) el = secret;
    const steps: string[] = [];
    let from = "";
    for (; el && !from; el = el.parentElement) {
      // Through the prototype: a form can have a field named "id". An id with a long number can be a customer's.
      const id: string = Element.prototype.getAttribute.call(el, "id") || "";
      if (el === d.body || el === d.documentElement) from = "body";
      else if (/^[A-Za-z][\w-]{0,60}$/.test(id) && !/\d{3}/.test(id) && d.getElementById(id) === el) from = `#${id}`;
      else {
        let n = 1;
        for (let s = el.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === el.localName) n++;
        steps.unshift(`>${el.localName}:nth-of-type(${n})`);
      }
    }
    if (!from) return null;
    // Only as far as the server takes it: too deep, or a name it doesn't know, and the click counts for the part around it.
    let way = from;
    let taken = 0;
    while (taken < Math.min(steps.length, MAX_STEPS) && STEP.test(steps[taken]) && way.length + steps[taken].length <= MAX_WAY) way += steps[taken++];
    return way + (taken < steps.length ? "@0.0/1.1" : part);
  }

  function count(kind: "click" | "rage" | "dead", e: MouseEvent, view = now) {
    const place = view && placeOf(e);
    if (!view || !place || (!view[kind][place] && Object.keys(view[kind]).length >= MAX_PLACES[kind])) return;
    view[kind][place] = (view[kind][place] || 0) + 1;
    view.changed = true;
  }

  /** Sent when the page is hidden, and again if more happens after: the server keeps the last. */
  function send() {
    tracker!.check?.();
    const v = now;
    if (!v || !v.changed || !v.shown) return;
    v.changed = false;
    // Left before it was all there: only its top counts.
    const depth = !v.seen ? 1 : Math.min(10, Math.max(1, Math.ceil((v.seen / Math.max(v.height, 1)) * 10 - 0.05)));
    const list = (places: Places) => Object.keys(places).map((k) => [k, places[k]]);
    const body = JSON.stringify({ sessionId: v.session, view: v.view, href: location.origin + v.path, hash: v.path.indexOf("#") > 0, depth, click: list(v.click), rage: list(v.rage), dead: list(v.dead) });
    if (!navigator.sendBeacon(url, new Blob([body], { type: "text/plain" }))) v.changed = true;
  }

  // Watched only for a moment after a click: a page that changes a lot isn't slowed down.
  let effects = 0;
  let until = 0;
  let observer: MutationObserver | undefined;
  const CHANGES = { childList: true, subtree: true, attributes: true, characterData: true };
  function watch(e: Event) {
    until = Date.now() + 2600;
    if (!observer) {
      observer = new MutationObserver(() => {
        effects++;
      });
      observer.observe(d, CHANGES);
      const end = () => {
        const left = until - Date.now();
        if (left > 0) return void setTimeout(end, left);
        observer!.disconnect();
        observer = undefined;
      };
      setTimeout(end, 2600);
    }
    // What changes inside a component isn't seen from outside it.
    for (const node of e.composedPath()) if (node instanceof ShadowRoot) observer.observe(node, CHANGES);
  }

  watchClicks({
    // A change of the address after the # needn't be a page view.
    active: () => !!now && !isExcluded(),
    effects: () => effects,
    click: (e) => {
      watch(e);
      measure();
      count("click", e);
    },
    rage: (e) => count("rage", e),
    dead: (e) => count("dead", e),
  });
  d.addEventListener("input", () => effects++, true);
  d.addEventListener(
    "scroll",
    (e) => {
      effects++;
      if (e.target instanceof Element && isScroller(e.target)) inner = e.target;
      else if (e.target !== d) return;
      measure();
    },
    { capture: true, passive: true },
  );
  w.addEventListener("openrev", (e) => {
    const { type } = (e as CustomEvent<{ type: string }>).detail || {};
    if (type === "consent") now = null;
    else if (type === "pageview") {
      send();
      now = null;
      if (hide) begin();
      else void start();
    }
  });
  d.addEventListener("visibilitychange", () => (d.visibilityState === "hidden" ? send() : measure()));
  w.addEventListener("pagehide", send);
  void start();
})();
