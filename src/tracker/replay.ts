/**
 * Session replay's recorder: script.replay.js. The tracker loads it once the page is done, only for visits the server
 * picked (services/optional-files.ts). It asks the server to start, records with rrweb, hides what it must (mask.ts),
 * and sends a compressed part every now and then. If anything goes wrong it stops: the page and the counting of visits
 * never depend on it.
 */
import { record } from "@rrweb/record";
import { matchPath } from "../server/lib/validate";
import { optedOut, paths, watchClicks } from "./clicks";
import { typedWords } from "./typed";
import { BadSelector, createMasker, typed, type Masker, type MaskRules, type RecordedEvent } from "./mask";

interface OptionalApi {
  /** Where events go, such as https://openrev.example/api/events. */
  api: string;
  /** Every page viewed since the page loaded: its address, when, the visit's id, and visibilityState then. */
  pages: [string, number, string, string][];
  /** How many of the pages were viewed before consent was withdrawn. */
  dropped?: number;
  /** The visitor said no, and not yes since. */
  denied?: boolean;
  /** Notices a consent that was withdrawn in another tab. Only in the consent build. */
  check?: () => void;
  /** Set when the recorder runs, so that a page that loads it twice isn't recorded twice. */
  recorder?: boolean;
}

/** `picture`: the page's heatmap needs a picture of it (services/heat-pictures.ts), also when the visit isn't recorded. */
type Rules = { excludedPaths: string[] } & MaskRules;
type Answer = ({ ok: true; id: string; picture?: string } & Rules) | ({ ok: false; reason?: string; picture: string } & Rules) | { ok: false; reason?: string; picture?: undefined };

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
/** How long a single-page app has to draw its next page before it is copied for a picture. */
const SETTLE_MS = 1000;

(function () {
  const w = window;
  const d = document;
  const tracker = (w as unknown as { openrev?: OptionalApi }).openrev;
  if (!tracker || !tracker.pages || !tracker.pages.length || tracker.recorder || !("CompressionStream" in w)) return;
  tracker.recorder = true;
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
  /** The visit that was asked about once more, as the server didn't know it yet. */
  let early = "";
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

  /** When a single-page app opened its last page. */
  let viewed = 0;
  let checked = "";
  let isOut = false;
  function isExcluded() {
    if (checked !== location.href) {
      checked = location.href;
      isOut = isOutside(paths());
    }
    return isOut;
  }
  const isOutside = (list: string[]) => list.some((path) => excluded.some((pattern) => matchPath(pattern, path)));

  /**
   * Every address this page has had: not each of them is a page view, such as those after a #, and what an excluded page
   * showed can still be there.
   */
  const addresses = new Set(paths());
  const own = (w as unknown as { navigation?: EventTarget & { entries(): { url: string | null; sameDocument: boolean }[] } }).navigation;
  // A page can have something else of that name: <nav id="navigation"> is enough.
  const navigation = Object.prototype.toString.call(own) === "[object Navigation]" ? own : undefined;
  // Of those before this file loaded, the browser knows more than the tracker. After a reload, or on the way back from
  // another page, it also names those from before that, which this page never showed.
  if ((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type === "navigate") {
    for (const { url, sameDocument } of navigation?.entries() ?? []) {
      if (sameDocument && url) for (const path of paths(new URL(url))) addresses.add(path);
    }
  }
  const wasOutside = () => isOutside([...addresses, ...tracker.pages.flatMap(([href]) => paths(new URL(href, location.href)))]);
  function moved() {
    for (const path of paths()) addresses.add(path);
    if (isExcluded()) exclude();
  }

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
    tracker!.check?.();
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
    tracker!.check?.();
    if (!id) return;
    if (isExcluded()) exclude();
    clearTimeout(timer);
    timer = setTimeout(flush, HOLD_MS);
    const next = take(true);
    if (!next) return;
    const body = new Blob([next.text], { type: "text/plain" });
    // Too big, or the browser won't take it.
    if (body.size >= LAST_SIZE || !navigator.sendBeacon(`${url}/${id}?${next.query}`, body)) void pack(next, true);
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
    const mine = run;
    const end = record({
      ...options(),
      emit(event) {
        if (!alive) return;
        try {
          if (event.type === 3 && (event.data.source === 0 || event.data.source === 3 || event.data.source === 5)) effects++;
          keep(event as unknown as RecordedEvent);
        } catch {
          // Something about this page breaks the masking, so nothing of it is sent.
          alive = false;
          stop();
        }
      },
    });
    // That can be over before it's all there: the copy of the page comes first.
    if (mine !== run) return end?.();
    stopRecording = () => {
      alive = false;
      end?.();
    };
    counts.p++;
    timer = setTimeout(flush, FIRST_PART_MS);
  }

  function options() {
    return {
      blockSelector: masker.blockSelector,
      // mask.ts does this again, and more. Here it keeps rrweb from making an event of every key.
      maskAllInputs: true,
      maskInputOptions: { input: true, textarea: true, select: true, password: true } as object,
      maskInputFn: typed,
      slimDOMOptions: "all" as const,
      recordCanvas: false,
      recordCrossOriginIframes: false,
      inlineImages: false,
      collectFonts: false,
      sampling: { mousemove: 100, scroll: 150, media: 1000, input: "last" as const },
    };
  }

  /** Sends the page as it is now, with the same things hidden as in a recording. */
  function takePicture(to: string, path: string) {
    if (left || isExcluded() || paths()[0] !== path) return;
    const events: string[] = [];
    try {
      masker.sawAll(d);
      record({
        ...options(),
        emit(event) {
          if (event.type !== 4 && event.type !== 2) return;
          const kept = masker.maskEvent(event as unknown as RecordedEvent);
          if (kept) events.push(JSON.stringify(kept));
        },
      })?.();
    } catch {
      return;
    }
    const mine = run;
    const views = tracker!.pages.length;
    // Some apps draw a page a moment before the address changes.
    setTimeout(async () => {
      if (mine !== run || views !== tracker!.pages.length || left || isExcluded() || paths()[0] !== path) return;
      const text = `{"v":1,"page":"${page}","n":0,"events":[${events.join(",")}]}`;
      if (events.length < 2 || text.length > PAGE_SIZE) return;
      const body = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
      if (mine === run) fetch(new URL(`heat/${to}`, tracker!.api).href, { method: "POST", body, signal: requests.signal, headers: { "Content-Type": "text/plain" } }).catch(() => {});
    }, HOLD_MS);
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
    counts = { p: 0, c: 0, e: 0, r: 0, d: 0 };
    buffer = [];
    size = 0;
    again = null;
  }

  async function start() {
    // Consent was withdrawn. Given again, it's for the next page viewed: the last one's visit is the one before.
    if (tracker!.denied || tracker!.dropped === tracker!.pages.length) return;
    if (busy || id || left || optedOut()) return;
    busy = true;
    const mine = ++run;
    visit = session();
    const { pages } = tracker!;
    const views = pages.length;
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
      reason = answer.ok ? "" : answer.reason || "";
      left ||= reason === "excluded";
      // The page view that begins the visit can still be on its way.
      if (reason === "no_visit" && early !== visit) {
        early = visit;
        clearTimeout(waiting);
        waiting = setTimeout(start, 2000);
      }
      if (answer.ok || answer.picture) {
        masker = createMasker(answer, nodeOf, words);
        excluded = answer.excludedPaths;
        // The address may have been checked before there were any rules.
        checked = "";
        if (answer.ok) id = answer.id;
        // What an excluded page showed can still be there.
        left ||= wasOutside();
        // Copying a big page takes a slow phone some tenths of a second: not while it's busy.
        await new Promise<void>((done) => (w.requestIdleCallback ? w.requestIdleCallback(() => done(), { timeout: 2000 }) : setTimeout(done, 200)));
        // In a single-page app the last page can still be on the screen.
        const wait = answer.picture ? viewed + SETTLE_MS - Date.now() : 0;
        if (wait > 0) await new Promise((done) => setTimeout(done, wait));
        // Unless consent was withdrawn meanwhile.
        if (mine !== run) return;
        // Another page was opened meanwhile. Also when it's this address again: the other one can still be on the screen,
        // and the recording has gone on with that page view.
        if (answer.picture && views === pages.length) takePicture(answer.picture, path);
        if (answer.ok) resume();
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
  watchClicks({
    active: () => !!stopRecording,
    effects: () => effects,
    click: () => counts.c++,
    rage: ({ clientX: x, clientY: y }) => {
      counts.r++;
      add("rage", { x, y });
    },
    dead: ({ clientX: x, clientY: y }) => {
      counts.d++;
      add("dead", { x, y });
    },
  });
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
      viewed = Date.now();
      if (id && session() !== visit) stop();
      // Also without a recording: a picture can be under way.
      if (isExcluded()) return exclude();
      if (!id) {
        if (session() !== visit) void start();
        return;
      }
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
  for (const type of ["hashchange", "popstate"]) w.addEventListener(type, moved);
  // Neither of them tells of pushState and replaceState.
  if (navigation) navigation.addEventListener("currententrychange", moved);
  else {
    for (const name of ["pushState", "replaceState"] as const) {
      const change = history[name];
      history[name] = function (...args) {
        const result = change.apply(this, args);
        try {
          moved();
        } catch {
          /* never the site's problem */
        }
        return result;
      };
    }
  }
  d.addEventListener("visibilitychange", () => d.visibilityState === "hidden" && leave());
  w.addEventListener("pagehide", leave);

  void start();
})();
