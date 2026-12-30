/**
 * Errors on the website's pages: script.errors.js. The tracker loads it once the page is done, only when the website's
 * owner turned it on (src/server/services/optional-files.ts). What failed before that isn't seen.
 *
 * It sends uncaught errors, promises nobody caught, and scripts and styles that didn't load:
 * { type: "errors", href, errors: [{ kind, message, file, line }], left }. Without what looks like personal data, and
 * never the whole stack. `left` is how many more there were than it sends. It stores nothing in the browser.
 */
import { cleanFile, cleanMessage, isBlocked, isNoise } from "../shared/error-text";
import { optedOut } from "./page";

interface OptionalApi {
  send: (type: string, data: Record<string, unknown>, beacon?: boolean) => void;
  /** Every page viewed: its address, when, the visit's id, and visibilityState then. */
  pages: [string, number, string, string][];
  /** How many of the pages were viewed before consent was withdrawn. */
  dropped?: number;
  /** Notices a consent that was withdrawn in another tab. Only in the consent build. */
  check?: () => void;
  /** Set when this runs, so that a page that loads it twice doesn't send everything twice. */
  errors?: boolean;
}

/**
 * Sent per page load, and remembered to tell the same one again. After that many nothing is counted or sent any more: a
 * page that makes up a new error all the time would otherwise send forever.
 */
const MAX = 10;
const MAX_KNOWN = 100;

(function () {
  const w = window;
  const api = (w as unknown as { openrev?: OptionalApi }).openrev;
  if (!api || !api.pages || !api.pages.length || api.errors || optedOut()) return;
  api.errors = true;
  const { pages } = api;
  /** What wasn't sent yet, by the page it happened on: its place in `pages`. */
  let waiting: Record<number, { errors: unknown[]; left: number }> = {};
  const known: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  function add(kind: string, text: string, address?: string, line?: number) {
    const page = pages.length - 1;
    // A script in the page itself has the page's address, in a single-page app that of the first one.
    let file = cleanFile(address || "");
    if (file === cleanFile(pages[0][0]) || file === cleanFile(location.href)) file = "";
    const message = cleanMessage(text);
    const key = [page, kind, message, file].join();
    // Without a message there's nothing to go by, except for a file.
    if ((kind === "error" && !message) || isNoise(message, file) || isBlocked(file.split("/")[2] || "") || known.indexOf(key) >= 0 || known.length >= MAX_KNOWN) return;
    const mine = (waiting[page] = waiting[page] || { errors: [], left: 0 });
    if (known.push(key) > MAX) mine.left++;
    else mine.errors.push({ kind, message, file, line });
    timer = timer || setTimeout(send, 1000);
  }

  function send() {
    clearTimeout(timer);
    timer = undefined;
    if (api!.check) api!.check();
    const now = waiting;
    waiting = {};
    for (const i in now) {
      // Consent was withdrawn since: what happened in the visit that had it isn't sent any more.
      if (+i < (api!.dropped || 0)) continue;
      const [href, , sessionId] = pages[i];
      api!.send("errors", Object.assign(now[i], { href: href.replace(/\?[^#]*/, ""), sessionId, visitorId: undefined, referrer: undefined }), true);
    }
  }

  /** The first place a stack names. */
  const place = (error?: { stack?: string }) => /([\w-]+:\/\/\S+?):(\d+):\d+/.exec((error && error.stack) + "") || [];

  w.addEventListener(
    "error",
    (e: ErrorEvent | Event) => {
      const at = e.target as (HTMLScriptElement & HTMLLinkElement) | null;
      const tag = at && at.tagName;
      if (tag === "SCRIPT") add("script", "", at!.src);
      else if (tag === "LINK" && /stylesheet/i.test(at!.rel)) add("style", "", at!.href);
      else if ("message" in e) {
        const [, file, line] = place(e.error);
        add("error", String(e.message), e.filename || file, e.lineno || +line);
      }
    },
    true,
  );
  w.addEventListener("unhandledrejection", (e) => {
    const { reason } = e;
    const [, file, line] = place(reason);
    // Of something that isn't an error, only its message: the rest can be anything.
    add("error", reason && reason.message ? (reason.name ? reason.name + ": " : "") + reason.message : typeof reason === "string" ? reason : "", file, +line);
  });
  w.addEventListener("pagehide", send);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && send());
})();
