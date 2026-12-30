/**
 * Page speed, measured in the visitor's browser: script.speed.js. The tracker loads it after the page is done, only when
 * the website's owner turned speed on and this visit is measured (docs/tracking/page-speed.md). The browser keeps what
 * happened before, except reactions under about 0.1 second, so loading late misses nothing that's slow.
 *
 * When the page is hidden, it sends what was viewed since the last time:
 * { type: "speed", pages: [{ href, age, restored, lcp, fcp, ttfb, inp, cls }] }. Times in ms; `age` is how long ago the
 * page was viewed. What the browser can't measure is left out.
 *
 * In a single-page app, LCP, FCP and TTFB belong to the page the visitor loaded; INP and CLS to the page they were on.
 * A page the browser brings back from its back/forward cache counts as a new load (`restored`).
 */

interface OptionalApi {
  send: (type: string, data: Record<string, unknown>, beacon?: boolean) => void;
  /** Every page viewed since the page loaded: its address, when (performance.now()), the visit's id, and visibilityState then. */
  pages: [string, number, string, string][];
  /** How many of the pages were viewed before consent was withdrawn. */
  dropped?: number;
  /** Notices a consent that was withdrawn in another tab. Only in the consent build. */
  check?: () => void;
  sessionId: () => string;
}

interface Entry extends PerformanceEntry {
  value?: number;
  hadRecentInput?: boolean;
  interactionId?: number;
}

interface Page {
  href?: string;
  age?: number;
  restored?: boolean;
  lcp?: number;
  fcp?: number;
  ttfb?: number;
  inp?: number;
  cls?: number;
}

/** What's known of a page that wasn't sent yet. */
interface Live {
  page: Page;
  /** The longest event of each interaction, by its id. */
  slow: Record<number, number>;
  /** The browser's count of interactions when the page was viewed. Unknown for a page viewed before this file loaded. */
  before?: number;
  /** The running group of layout shifts: its sum, first and last. */
  sum: number;
  first: number;
  last: number;
}

/** Requests hold this many pages. */
const MAX_PAGES = 10;
/** The browser reports reactions from this many ms. */
const REPORTED_FROM = 40;

(function () {
  const api = (window as unknown as { openrev?: OptionalApi }).openrev!;
  if (!api || !api.pages || !api.pages.length || !("PerformanceObserver" in window)) return;
  const d = document as Document & { prerendering?: boolean };
  // A page the browser prepares before the visitor opens it is measured from when they do.
  if (d.prerendering) d.addEventListener("prerenderingchange", measure, { once: true });
  else measure();

  function measure() {
    const perf = performance as Performance & { interactionCount?: number };
    const views = api.pages;
    const supported = PerformanceObserver.supportedEntryTypes || [];
    const entries = (type: string) => perf.getEntriesByType(type) as Entry[];

    const nav = entries("navigation")[0] as (Entry & { activationStart?: number; responseStart: number }) | undefined;
    const start = (nav && nav.activationStart) || 0;
    // What's painted after the page was hidden says nothing about its speed: the visitor wasn't looking.
    let hiddenAt = Infinity;
    const visibility = entries("visibility-state");
    visibility.forEach((e) => {
      if (e.name === "hidden" && e.startTime > start) hiddenAt = Math.min(hiddenAt, e.startTime);
    });
    // Opened in a background tab (a page prepared in advance is hidden too, until the visitor opens it), or the browser
    // doesn't say when it was hidden.
    if ((!start && views[0][3] === "hidden") || (!visibility.length && d.visibilityState === "hidden")) hiddenAt = 0;

    /** Views before this one were sent. */
    let sent = api.dropped || 0;
    // Whether an earlier visit is measured, or its consent was taken back, isn't known: start with this one.
    // Not the one of api.sessionId(): that can begin a new visit, and nobody may be there.
    const session = views[views.length - 1][2];
    while (sent < views.length && views[sent][2] !== session) sent++;
    /** By position in `views`. */
    const live: Record<number, Live> = { 0: { ...blank(), before: 0 } };
    let lcp: number | undefined;

    function blank(): Live {
      return { page: {}, slow: {}, sum: 0, first: 0, last: 0 };
    }
    /** The page that was viewed at a time, unless it was sent already. */
    function during(time: number): Live | undefined {
      let i = views.length - 1;
      // The first page began before the tracker saw it.
      while (i > 0 && views[i][1] > time) i--;
      return i < sent ? undefined : (live[i] = live[i] || blank());
    }

    const observers: [PerformanceObserver, (e: Entry) => void][] = [];
    const observe = (type: string, take: (e: Entry) => void) => {
      if (supported.indexOf(type) < 0) return;
      try {
        const o = new PerformanceObserver((list) => (list.getEntries() as Entry[]).forEach(take));
        o.observe({ type, buffered: true, durationThreshold: REPORTED_FROM } as PerformanceObserverInit);
        observers.push([o, take]);
      } catch {
        /* not supported */
      }
    };
    observe("largest-contentful-paint", (e) => {
      if (e.startTime < hiddenAt) lcp = Math.max(e.startTime - start, 0);
    });
    // The largest sum of shifts less than 1 second apart, within 5 seconds.
    observe("layout-shift", (e) => {
      const l = e.hadRecentInput ? undefined : during(e.startTime);
      if (!l) return;
      if (!l.sum || e.startTime - l.last >= 1000 || e.startTime - l.first >= 5000) {
        l.sum = 0;
        l.first = e.startTime;
      }
      l.sum += e.value!;
      l.last = e.startTime;
      l.page.cls = Math.max(l.page.cls || 0, l.sum);
    });
    const interaction = (e: Entry) => {
      const id = e.interactionId || 0;
      const l = id || e.entryType === "first-input" ? during(e.startTime) : undefined;
      if (l) l.slow[id] = Math.max(l.slow[id] || 0, e.duration);
    };
    observe("event", interaction);
    observe("first-input", interaction);

    /** The slowest interaction, leaving out one for every 50. `after`: the browser's count when the next page was viewed. */
    function slowest(l: Live, after?: number): number | undefined {
      const sorted = Object.keys(l.slow)
        .map((k) => l.slow[+k])
        .sort((a, b) => b - a);
      const count = after! - l.before! || 0;
      const skip = Math.floor(count / 50);
      // There were interactions, but none (left) that the browser found slow enough to report.
      if (count > sorted.length && skip >= sorted.length) return REPORTED_FROM;
      return sorted[Math.min(sorted.length - 1, skip)];
    }

    /** Sends the views that weren't sent yet. */
    function report() {
      api.check?.();
      observers.forEach(([o, take]) => (o.takeRecords() as Entry[]).forEach(take));
      while (sent < views.length) reportVisit(views[sent][2]);
    }
    /** Sends the next views, as far as they belong to one visit. */
    function reportVisit(visit: string) {
      const pages: Page[] = [];
      for (; sent < views.length && views[sent][2] === visit; sent++) {
        const l = live[sent] || blank();
        const next = live[sent + 1];
        const url = new URL(views[sent][0]);
        const page = l.page;
        // Without the query: it isn't needed, and it can be long.
        page.href = url.origin + url.pathname + url.hash;
        page.age = Math.round(perf.now() - views[sent][1]);
        page.inp = slowest(l, sent + 1 < views.length ? next && next.before : perf.interactionCount);
        if (supported.indexOf("layout-shift") >= 0) page.cls = page.cls || 0;
        if (!sent) {
          page.lcp = lcp;
          const paint = entries("paint").filter((e) => e.name === "first-contentful-paint")[0];
          if (paint && paint.startTime < hiddenAt) page.fcp = Math.max(paint.startTime - start, 0);
          // Nobody saw the page load, so nobody saw it hold still.
          else delete page.cls;
          if (nav && nav.responseStart > 0 && nav.responseStart <= perf.now()) page.ttfb = Math.max(nav.responseStart - start, 0);
        }
        pages.push(page);
        delete live[sent];
      }
      // The first page is the one with the load times, so it stays.
      if (pages.length > MAX_PAGES) pages.splice(1, pages.length - MAX_PAGES);
      // The visit's id from when it was measured; nothing else about the visitor is needed.
      api.send("speed", { pages, sessionId: visit, visitorId: undefined, referrer: undefined }, true);
    }

    addEventListener("openrev", (e) => {
      const { type } = (e as CustomEvent<{ type: string }>).detail;
      // The visitor took their consent back: what's left of the visit so far is dropped.
      if (type === "consent") sent = Math.max(sent, api.dropped || 0);
      if (type !== "pageview") return;
      const i = views.length - 1;
      (live[i] = live[i] || blank()).before = perf.interactionCount;
    });

    d.addEventListener("visibilitychange", () => d.visibilityState === "hidden" && report());
    addEventListener("pagehide", report);
    addEventListener("pageshow", (e) => {
      if (!e.persisted) return;
      const page: Page = { restored: true, ttfb: 0 };
      live[views.push([location.href, e.timeStamp, api.sessionId(), "visible"]) - 1] = { ...blank(), page, before: perf.interactionCount };
      // Two frames later, the page is on screen.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (d.visibilityState === "visible") page.lcp = page.fcp = perf.now() - e.timeStamp;
        }),
      );
    });
  }
})();
