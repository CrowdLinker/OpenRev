/**
 * The line that a website has in its head, after the tracker, while it tests changes in the browser. It asks for the live
 * tests and for the file that shows them (tracker/tests-head.ts) at the same moment, and hides the page until they're
 * there: a visitor who sees the old text first and then the new one is what it's for to avoid. After WAIT_MS it shows the
 * page whatever happens, and that visit gets the original and doesn't count.
 *
 * Only the pages it names wait. On others the file comes once they're loaded, for single-page websites.
 */
export const WAIT_MS = 500;

/** What the line and the file tell each other: window.openrevTests. */
export interface TestsHead {
  /** The answer of /api/tests/<website>, or nothing when it failed. */
  data?: Promise<unknown>;
  /** The page is hidden until this runs. */
  timer?: number;
  /** Shows the page. With true, the rest of the visit gets the original: only where they saw it instead of the other version. */
  show: (late?: boolean) => void;
  /** 1: this page had to be shown before the answer was there. 2: an earlier page of the visit. */
  late?: 1 | 2;
  /** The tests this page showed, with the version: from then on they count. */
  seen?: [key: string, version: string][];
  saw?: (key: string, version: string) => void;
  /** The id the version is calculated from. */
  unit?: string | null;
}

/** A pattern as the line knows it: a path, or its start and a `*`, without what's after a `#`. A bit too many pages may wait, never too few. */
const forLine = (pattern: string) => encodeURI(pattern.replace(/\*.*$/, "*").replace(/#.*$/, "")).replace(/(.)\/$/, "$1");

/** Written for old browsers too, and to be read by whoever pastes it. */
export function testsLine(base: string, websiteId: string, pages: string[]): string {
  const value = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  const list = [...new Set(pages.length ? pages.map(forLine) : ["*"])];
  return `<script>
(function (w, d, openrev, website, pages) {
  var page = location.pathname.replace(/(.)\\/$/, "$1"), look = d.documentElement.style, nonce = d.currentScript && d.currentScript.nonce;
  var t = (w.openrevTests = {
    show: function (late) {
      clearTimeout(t.timer);
      look.removeProperty("opacity");
      if (late && !t.late) {
        t.late = 1;
        // Only if they stay: when a visitor leaves, Safari and Firefox call what was still loading failed.
        setTimeout(function () { try { sessionStorage.openrev_late = 1; } catch (e) {} }, 1000);
      }
    }
  });
  function load() {
    t.data = fetch(openrev + "/api/tests/" + website, { credentials: "omit" }).then(function (r) { if (!r.ok) throw r; return r.json(); }).catch(function () { t.show(!!t.timer); });
    var s = d.createElement("script");
    if (nonce) s.nonce = nonce;
    s.onerror = function () { t.show(!!t.timer); };
    s.src = openrev + "/js/script.tests-head.js";
    d.head.appendChild(s);
  }
  try { if (sessionStorage.openrev_late) t.late = 2; } catch (e) {}
  if (t.late) return;
  if (pages.some(function (p) { return p === page || (p.slice(-1) === "*" && page.indexOf(p.slice(0, -1)) === 0); })) {
    load();
    look.setProperty("opacity", "0", "important");
    t.timer = setTimeout(function () { t.show(true); }, ${WAIT_MS});
  } else w.addEventListener("load", load);
})(window, document, ${value(base)}, ${value(websiteId)}, ${value(list)});
</script>`;
}
