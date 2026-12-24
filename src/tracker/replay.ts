/**
 * Session replay's recorder: script.replay.js. The tracker loads it once the page is done, only for visits the server
 * picked (services/optional-files.ts). It asks the server to start, records with rrweb, hides what it must (mask.ts),
 * and sends a compressed part every now and then. If anything goes wrong it stops: the page and the counting of visits
 * never depend on it.
 */
import { record } from "@rrweb/record";
import { matchPath } from "../server/lib/validate";
import { typedWords } from "./typed";
import { BadSelector, createMasker, typed, type Masker, type MaskRules, type RecordedEvent } from "./mask";

interface OptionalApi {
  /** Where events go, such as https://openrev.example/api/events. */
  api: string;
  /** Every page viewed since the page loaded: its address, when, the visit's id, and visibilityState then. */
  pages: [string, number, string, string][];
  /** Set when the recorder runs, so that a page that loads it twice isn't recorded twice. */
  recorder?: boolean;
}

type Answer = ({ ok: true; id: string; excludedPaths: string[] } & MaskRules) | { ok: false; reason?: string };

const FIRST_PART_MS = 4000;
const PART_MS = 25_000;
/** Sent earlier when this much is waiting (characters of JSON). */
const PART_SIZE = 1_000_000;
/** A page that changes more than this isn't worth the visitor's data. */
const PAGE_SIZE = 20_000_000;
/** What may still be sent while the page closes. Browsers share 64 KB between all such requests, the visit's too. */
const LAST_SIZE = 40_000;
/** Some apps draw an excluded page a moment before the address changes: what the page shows isn't sent this fresh. */
const HOLD_MS = 1000;
/** A click without any effect for this long is a dead one. */
const DEAD_MS = 2500;

(function () {
  const w = window;
  const d = document;
  const tracker = (w as unknown as { openrev?: OptionalApi }).openrev;
  if (!tracker || !tracker.pages || !tracker.pages.length || tracker.recorder || !("CompressionStream" in w)) return;
  tracker.recorder = true;
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  const optedOut = () => nav.globalPrivacyControl === true || nav.doNotTrack === "1" || (w as unknown as { doNotTrack?: string }).doNotTrack === "1";
  const url = new URL("replay", tracker.api).href;
  const session = () => tracker.pages[tracker.pages.length - 1][2];

  /** This page load, so that a player can tell the parts of two tabs apart. */
  const page = Math.random().toString(36).slice(2, 12);
  let part = 0;

  let id = "";
  let visit = "";
  /** Goes up when a recording ends. What was under way for the last one then knows that it's over. */
  let run = 0;
  let busy = false;
  /** An excluded page was shown since the page loaded. */
  let left = false;
  let reason = "";
  let excluded: string[] = [];
  /** What was typed on this page: a second recording of it hides that too, and so does one that begins after it. */
  const words = typedWords();
  const nodeOf = (node: number) => record.mirror.getNode(node);
  let masker: Masker = createMasker({ maskText: "personal", mask: [], block: [], unmask: [] }, nodeOf, words);
  let stopRecording: (() => void) | undefined;
  /** `plain`: only where something happened, nothing of what the page shows. */
  let buffer: { at: number; json: string; plain: boolean }[] = [];
  let size = 0;
  let total = 0;
  let counts = { p: 0, c: 0, e: 0, r: 0, d: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let soon = false;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let requests = new AbortController();
  /** A part that didn't get through, for one more try. */
  let again: { body: Blob; query: string } | null = null;

  /** The page's path as OpenRev counts it. A path in the hash (#/account) counts too. */
  function paths(at: { pathname: string; hash: string } = location): string[] {
    let path = at.pathname;
    try {
      path = decodeURI(path);
    } catch {
      /* stays encoded */
    }
    if (path.length > 1 && path.slice(-1) === "/") path = path.slice(0, -1);
    return /^#!?\//.test(at.hash) ? [path + at.hash, path] : [path];
  }
  let checked = "";
  let isOut = false;
  function isExcluded() {
    if (checked !== location.href) {
      checked = location.href;
      isOut = isOutside(location);
    }
    return isOut;
  }
  const isOutside = (at: { pathname: string; hash: string }) => paths(at).some((path) => excluded.some((pattern) => matchPath(pattern, path)));

  // ---- sending ------------------------------------------------------------------

  function take(plain = false): { text: string; query: string } | null {
    const until = excluded.length ? Date.now() - HOLD_MS : Infinity;
    const isReady = (e: (typeof buffer)[number]) => e.at <= until || (plain && e.plain);
    const ready = buffer.filter(isReady);
    if (!ready.length) return null;
    const text = `{"v":1,"page":"${page}","n":${part++},"events":[${ready.map((e) => e.json).join(",")}]}`;
    const query = Object.entries(counts)
      .filter(([, n]) => n)
      .map(([name, n]) => `${name}=${n}`)
      .join("&");
    buffer = buffer.filter((e) => !isReady(e));
    size = buffer.reduce((n, e) => n + e.json.length, 0);
    counts = { p: 0, c: 0, e: 0, r: 0, d: 0 };
    return { text, query };
  }

  async function send(body: Blob, query: string, last: boolean) {
    const to = id;
    try {
      const res = await fetch(`${url}/${to}?${query}`, { method: "POST", body, signal: requests.signal, keepalive: last && body.size < LAST_SIZE, headers: { "Content-Type": "text/plain" } });
      const answer = (await res.json()) as { ok?: boolean; stop?: boolean };
      if (answer.stop && to === id) stop();
      if (answer.ok || answer.stop) return true;
    } catch {
      /* offline, or the server is */
    }
    return false;
  }

  async function flush() {
    clearTimeout(timer);
    soon = false;
    if (!id) return;
    // Not every change of the address is a page view.
    if (isExcluded()) exclude();
    if (stopRecording) timer = setTimeout(flush, PART_MS);
    const retry = again;
    again = null;
    if (retry) await send(retry.body, retry.query, false);
    const next = take();
    if (next) await pack(next, false);
  }

  async function pack({ text, query }: { text: string; query: string }, last: boolean) {
    const to = id;
    const body = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
    if (to === id && !(await send(body, query, last)) && to === id) again = { body, query };
  }

  /**
   * When the page is hidden it may be gone in a moment. A small part goes as it is, a big one is tried. On a website with
   * excluded pages, what the page drew in its last second waits as always, and is lost if the page is gone. The clicks of
   * that second aren't.
   */
  function leave() {
    if (!id) return;
    if (isExcluded()) exclude();
    clearTimeout(timer);
    timer = setTimeout(flush, HOLD_MS);
    const next = take(true);
    if (!next) return;
    const body = new Blob([next.text], { type: "text/plain" });
    // Too big, or the browser won't take it.
    if (body.size >= LAST_SIZE || !nav.sendBeacon(`${url}/${id}?${next.query}`, body)) void pack(next, true);
  }

  // ---- recording ----------------------------------------------------------------

  function keep(event: RecordedEvent) {
    // Checked for every event: in a single-page app the address changes before the tracker says so.
    if (isExcluded()) return exclude();
    const kept = masker.maskEvent(event);
    if (!kept) return;
    const json = JSON.stringify(kept);
    const { type, data } = kept;
    const plain = type === 3 ? [1, 2, 3, 6].includes(data.source as number) : type === 5 && /^(rage|dead)$/.test(String(data.tag));
    buffer.push({ at: Date.now(), json, plain });
    size += json.length;
    total += json.length;
    if (total > PAGE_SIZE) {
      void flush();
      pause();
    } else if (size > PART_SIZE && !soon) {
      soon = true;
      clearTimeout(timer);
      timer = setTimeout(flush, HOLD_MS);
    }
  }

  const add = (tag: string, payload: Record<string, unknown> = {}) => stopRecording && keep({ type: 5, timestamp: Date.now(), data: { tag, payload } });

  /** An excluded page is on, or was a moment ago: it can still be on the screen when the address is another one. */
  function exclude() {
    if (left) return;
    left = true;
    pause();
    // The address may have changed a while ago, but not before the last event: each one looks at it.
    const before = (buffer.length ? buffer[buffer.length - 1].at : 0) - HOLD_MS;
    buffer = buffer.filter((e) => e.at < before);
  }

  function resume() {
    if (isExcluded()) left = true;
    if (stopRecording || left) return;
    masker.sawAll(d);
    let alive = true;
    const end = record({
      emit(event) {
        if (!alive) return;
        try {
          if (event.type === 3 && (event.data.source === 0 || event.data.source === 3 || event.data.source === 5)) effects++;
          keep(event as unknown as RecordedEvent);
        } catch {
          // Something about this page breaks the masking, so nothing of it is sent.
          stop();
        }
      },
      blockSelector: masker.blockSelector,
      // mask.ts does this again, and more. Here it keeps rrweb from making an event of every key.
      maskAllInputs: true,
      maskInputOptions: { input: true, textarea: true, select: true, password: true } as object,
      maskInputFn: typed,
      slimDOMOptions: "all",
      recordCanvas: false,
      recordCrossOriginIframes: false,
      inlineImages: false,
      collectFonts: false,
      sampling: { mousemove: 100, scroll: 150, media: 1000, input: "last" },
    });
    stopRecording = () => {
      alive = false;
      end?.();
    };
    counts.p++;
    timer = setTimeout(flush, FIRST_PART_MS);
  }

  function pause() {
    const end = stopRecording;
    stopRecording = undefined;
    end?.();
  }

  /** Ends the recording and drops what wasn't sent. */
  function stop() {
    run++;
    busy = false;
    reason = "";
    pause();
    clearTimeout(timer);
    clearTimeout(waiting);
    id = "";
    buffer = [];
    size = 0;
    again = null;
  }

  async function start() {
    if (busy || id || left || optedOut()) return;
    busy = true;
    const mine = ++run;
    visit = session();
    try {
      const [path] = paths();
      const res = await fetch(url, {
        method: "POST",
        signal: requests.signal,
        body: JSON.stringify({ sessionId: visit, href: location.origin + path, hash: path.indexOf("#") > 0 }),
        headers: { "Content-Type": "text/plain" },
      });
      const answer = (await res.json()) as Answer;
      if (mine !== run) return;
      if (session() !== visit) {
        // A new visit began meanwhile.
        busy = false;
        return void start();
      }
      if (answer.ok) {
        masker = createMasker(answer, nodeOf, words);
        excluded = answer.excludedPaths;
        id = answer.id;
        // What an excluded page showed can still be there.
        left ||= tracker!.pages.some(([href]) => isOutside(new URL(href, location.href)));
        // Copying a big page takes a slow phone some tenths of a second: not while it's busy.
        await new Promise<void>((done) => (w.requestIdleCallback ? w.requestIdleCallback(() => done(), { timeout: 2000 }) : setTimeout(done, 200)));
        // Unless consent was withdrawn meanwhile.
        if (mine === run) resume();
      } else {
        reason = answer.reason || "";
        left ||= reason === "excluded";
      }
    } catch (err) {
      if (mine !== run) return;
      if (err instanceof BadSelector) console.warn(`[OpenRev] Session replay is off: "${err.message}" can't be used as a selector`);
      stop();
      reason = "failed";
    }
    busy = false;
  }

  // ---- what happened ------------------------------------------------------------

  let effects = 0;
  let clicks: { x: number; y: number; at: number }[] = [];
  let raged = 0;
  /** Through the prototype: a form's fields can have any name, such as "closest". */
  const closest = (el: Element, selector: string) => Element.prototype.closest.call(el, selector);
  const CLICKABLE = 'a,button,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[onclick]';

  d.addEventListener(
    "click",
    (e) => {
      if (!stopRecording || !e.isTrusted) return;
      counts.c++;
      const at = Date.now();
      const { clientX: x, clientY: y } = e;
      clicks = clicks.filter((c) => at - c.at < 1000 && Math.abs(c.x - x) < 30 && Math.abs(c.y - y) < 30).concat({ x, y, at });
      const target = e.composedPath()[0] as Element;
      const el = target instanceof Element ? target : null;
      // Three quick clicks in one place, except where that's how it's used: steppers, players, selecting text.
      if (clicks.length >= 3 && at - raged > 2000 && !(el && closest(el, "input,textarea,select,video,audio,canvas,[contenteditable]")) && !String(getSelection())) {
        raged = at;
        counts.r++;
        add("rage", { x, y });
      }
      if (!el || !(closest(el, CLICKABLE) || getComputedStyle(el).cursor === "pointer") || closest(el, "label,input,select,textarea,[download],[target=_blank],a[href^='mailto:'],a[href^='tel:']")) return;
      const before = effects;
      const href = location.href;
      setTimeout(() => {
        if (!stopRecording || effects !== before || location.href !== href || d.visibilityState !== "visible") return;
        counts.d++;
        add("dead", { x, y });
      }, DEAD_MS);
    },
    true,
  );
  let errors = 0;
  function onError(message: unknown) {
    // "Script error." is all a browser tells about other websites' scripts.
    if (!stopRecording || errors >= 50 || !message || message === "Script error.") return;
    errors++;
    counts.e++;
    const text = String(message).slice(0, 1000);
    add("error", { message: masker.hide(text).slice(0, 200) || (/\b[A-Z]\w*Error\b/.exec(text) || ["Error"])[0] });
  }
  w.addEventListener("error", (e) => onError(e.message));
  w.addEventListener("unhandledrejection", (e) => onError((e.reason && e.reason.message) || e.reason));

  w.addEventListener("openrev", (e) => {
    const { type, value } = (e as CustomEvent<{ type: string; value: unknown }>).detail || {};
    if (type === "consent") {
      requests.abort();
      requests = new AbortController();
      stop();
      // This visit had consent and doesn't any more. A visit without cookies gets an id of its own.
      visit = session();
      // The visit first has to move to the visitor's new id.
      if (value) waiting = setTimeout(start, 3000);
    } else if (type === "pageview") {
      if (id && session() !== visit) stop();
      if (!id) {
        if (session() !== visit) void start();
        return;
      }
      if (isExcluded()) return exclude();
      if (!stopRecording) return total < PAGE_SIZE ? resume() : undefined;
      counts.p++;
      add("page", { path: masker.hide(paths()[0]) });
    } else if (type === "goal") {
      if (id) add("goal", { name: masker.hide(String(value).slice(0, 100)) });
      // The server may record it now.
      else if (reason === "not_sampled") {
        clearTimeout(waiting);
        waiting = setTimeout(start, 1500);
      }
    }
  });
  // Before the page hears of it, so that nothing it shows of the text gets by.
  for (const type of ["input", "focusin"]) {
    w.addEventListener(
      type,
      (e) => {
        const field = e.composedPath()[0];
        if (field instanceof Element) masker.sawTyped(field, type === "input" && e.isTrusted);
      },
      true,
    );
  }
  w.addEventListener("hashchange", () => id && isExcluded() && exclude());
  d.addEventListener("visibilitychange", () => d.visibilityState === "hidden" && leave());
  w.addEventListener("pagehide", leave);

  void start();
})();
