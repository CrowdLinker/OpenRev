/**
 * Which tests a visitor saw: script.tests.js. The tracker loads it on pages with a test that counts
 * (src/server/services/optional-files.ts).
 *
 * It learns of a test in two ways. An element with data-openrev-test="pricing-headline:new", from a website that shows
 * its versions itself: whoever makes it leaves it out for a visitor who doesn't count. And `openrevTests.seen`, a list of
 * [key, version] from the code that shows versions in the browser. After adding one it sends an "openrev" event of the
 * type "test". `openrevTests.late` is 1 on the page where the versions came too late to show one, with the same event.
 *
 * It sends { type: "tests", tests: { "pricing-headline": "new" }, ago, late }, once per test and visit. To know that on
 * the next page, it keeps the test's key and where the visitor stands in it (0 to 9,999) in the tab. That's no id.
 */
import { isTestKey, placeOf } from "../shared/tests";
import { optedOut } from "./page";

interface OptionalApi {
  send: (type: string, data: Record<string, unknown>) => void;
  pages: [string, number, string, string][];
  check?: () => void;
  getVisitorId: () => string | null;
  /** How many of the pages were viewed before consent was withdrawn. */
  dropped?: number;
  /** Set when this runs, so that a page that loads it twice doesn't send everything twice. */
  tests?: boolean;
}

interface Tests {
  seen?: [string, string][];
  late?: number;
}

const STORE = "openrev_tests";
const ATTRIBUTE = "data-openrev-test";

(function () {
  const w = window as unknown as { openrev?: OptionalApi; openrevTests?: Tests };
  const api = w.openrev;
  if (!api || !api.pages || !api.pages.length || api.tests || optedOut()) return;
  api.tests = true;
  /** Without storage, once per page load. */
  let sent: Record<string, number> = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first = true;
  let told = false;
  let visit: string | undefined;

  function look() {
    timer = undefined;
    if (api!.check) api!.check();
    // Consent was withdrawn here: the page still shows the version of the visit that had it.
    if (api!.pages.length <= (api!.dropped || 0)) return;
    const tests = w.openrevTests || {};
    const seen: Record<string, string> = {};
    (tests.seen || []).forEach(([key, version]) => (seen[key] = version));
    document.querySelectorAll(`[${ATTRIBUTE}]`).forEach((el) => {
      const [key, version] = el.getAttribute(ATTRIBUTE)!.split(":");
      seen[key] = version;
    });
    try {
      sent = JSON.parse(sessionStorage.getItem(STORE)!) || sent;
    } catch {
      /* the browser keeps nothing, or something else is there */
    }
    const page = api!.pages[api!.pages.length - 1];
    // A new visit in an open tab: its first pageview has to be there before this.
    if (!first && page[2] !== visit && performance.now() - page[1] < 1000) return soon(1000);
    const age = first || page[2] !== visit ? Math.round(performance.now() - page[1]) : 0;
    visit = page[2];
    const unit = api!.getVisitorId() || visit;
    const news: Record<string, string | null> = {};
    let any = false;
    for (const key in seen) {
      const place = isTestKey(key) ? placeOf(key, unit) : -1;
      if (place < 0 || sent[key] === place) continue;
      sent[key] = place;
      news[key] = seen[key] || null;
      any = true;
    }
    const late = !told && tests.late === 1 ? 1 : undefined;
    if (any || late) {
      told = told || !!late;
      // What was there from the start was seen when the page was, and maybe already did its work.
      api!.send("tests", { tests: news, ago: age, late, referrer: undefined });
      try {
        sessionStorage.setItem(STORE, JSON.stringify(sent));
      } catch {
        /* then again on the next page: the server counts it once */
      }
    }
    first = false;
  }

  const soon = (ms = 200) => void (timer = timer || setTimeout(look, ms));
  window.addEventListener("openrev", (e) => (e as CustomEvent).detail.type === "test" && soon());
  look();
  // A single-page app, or a part of the page that comes later.
  new MutationObserver(() => soon()).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: [ATTRIBUTE] });
})();
