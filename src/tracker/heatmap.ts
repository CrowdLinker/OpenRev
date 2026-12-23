/**
 * Heatmaps: script.heatmap.js. The tracker loads it once the page is done, only for the page views the server picked
 * (services/heatmap.ts). It counts where the visitor clicks and how far down they get, and sends one small summary when
 * the page is left. It sends places on the page ("the second button in #plans"), never a text or a value.
 */
import { optedOut, paths, watchClicks } from "./clicks";

interface OptionalApi {
  api: string;
  pages: [string, number, string, string][];
  /** Set when this runs, so that a page that loads it twice isn't counted twice. */
  heatmap?: boolean;
}

/** Different places per page view. */
const MAX_PLACES = 60;
/** The way from the body to an element is this long at most. */
const MAX_STEPS = 25;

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
    depth: number;
    click: Places;
    rage: Places;
    dead: Places;
    changed: boolean;
  }
  let now: View | null = null;
  /** The page scrolls inside an element of its own. */
  let inner = false;

  function begin() {
    now = {
      view: Math.random().toString(36).slice(2, 12).padEnd(6, "0"),
      session: tracker!.pages[tracker!.pages.length - 1][2],
      path: paths()[0],
      depth: 0,
      click: {},
      rage: {},
      dead: {},
      changed: true,
    };
    inner = false;
    measure(d.scrollingElement || d.documentElement, w.innerHeight);
  }

  function measure(el: Element, height: number) {
    if (!now || d.visibilityState === "hidden") return;
    const depth = Math.min(10, Math.max(1, Math.ceil(((el.scrollTop + height) / Math.max(el.scrollHeight, 1)) * 10 - 0.05)));
    if (depth > now.depth) {
      now.depth = depth;
      now.changed = true;
    }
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
    const part = `@${cell(e.clientX - box.left, box.width, cols)}.${cell(e.clientY - box.top, box.height, rows)}/${cols}.${rows}`;
    let way = "";
    for (let steps = 0; el && steps <= MAX_STEPS; steps++) {
      if (el === d.body || el === d.documentElement) return `body${way}${part}`;
      // Through the prototype: a form can have a field named "id". An id with a long number can be a customer's.
      const id: string = Element.prototype.getAttribute.call(el, "id") || "";
      if (/^[A-Za-z][\w-]{0,60}$/.test(id) && !/\d{3}/.test(id) && d.getElementById(id) === el) return `#${id}${way}${part}`;
      let n = 1;
      for (let s = el.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === el.localName) n++;
      way = `>${el.localName}:nth-of-type(${n})${way}`;
      el = el.parentElement;
    }
    return null;
  }

  function count(kind: "click" | "rage" | "dead", e: MouseEvent, view = now) {
    const place = placeOf(e);
    if (!view || !place || (!view[kind][place] && Object.keys(view[kind]).length >= MAX_PLACES)) return;
    view[kind][place] = (view[kind][place] || 0) + 1;
    view.changed = true;
  }

  /** Sent when the page is hidden, and again if more happens after: the server keeps the last. */
  function send() {
    const v = now;
    // Never looked at.
    if (!v || !v.changed || !v.depth) return;
    v.changed = false;
    const list = (places: Places) => Object.keys(places).map((k) => [k, places[k]]);
    const body = JSON.stringify({ sessionId: v.session, view: v.view, href: location.origin + v.path, hash: v.path.indexOf("#") > 0, depth: v.depth, click: list(v.click), rage: list(v.rage), dead: list(v.dead) });
    if (!navigator.sendBeacon(url, new Blob([body], { type: "text/plain" }))) v.changed = true;
  }

  // Watched only for a moment after a click: a page that changes a lot isn't slowed down.
  let effects = 0;
  let until = 0;
  let observer: MutationObserver | undefined;
  function watch(): number {
    until = Date.now() + 2600;
    if (!observer) {
      observer = new MutationObserver(() => {
        effects++;
      });
      observer.observe(d, { childList: true, subtree: true, attributes: true, characterData: true });
      const end = () => {
        const left = until - Date.now();
        if (left > 0) return void setTimeout(end, left);
        observer!.disconnect();
        observer = undefined;
      };
      setTimeout(end, 2600);
    }
    return effects;
  }

  watchClicks({
    active: () => !!now,
    effects: () => effects,
    click: (e) => {
      watch();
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
      const el = e.target;
      if (el === d) return inner ? undefined : measure(d.scrollingElement || d.documentElement, w.innerHeight);
      if (!(el instanceof Element) || !now || el.clientHeight < w.innerHeight * 0.6 || el.clientWidth < w.innerWidth * 0.5) return;
      if (!inner) now.depth = 0;
      inner = true;
      measure(el, el.clientHeight);
    },
    { capture: true, passive: true },
  );
  w.addEventListener("openrev", (e) => {
    const { type } = (e as CustomEvent<{ type: string }>).detail || {};
    // The visit gets another id, or mustn't be measured any more. The next page view starts again if it may.
    if (type === "consent") now = null;
    else if (type === "pageview") {
      send();
      begin();
    }
  });
  d.addEventListener("visibilitychange", () => (d.visibilityState === "hidden" ? send() : measure(d.scrollingElement || d.documentElement, w.innerHeight)));
  w.addEventListener("pagehide", send);
  begin();
})();
