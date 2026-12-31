/**
 * Tests in the browser: script.tests-head.js. A line in the page's head asks for it (shared/tests-line.ts), because it has
 * to run before the page shows; the tracker's other files come too late for that. It works out the visitor's version and
 * changes the page as it arrives, before the browser paints it. If the page draws a part again, it's changed again.
 *
 * Both versions count at the same moment and under the same condition: every part of the test was found, and was what the
 * owner had seen. Otherwise one side would miss visitors that the other has.
 */
import { onPage } from "../shared/forms";
import { isOwnPath, isPlace, mayChange, pictureAddress, squash, START, type Changes, type PartChange } from "../shared/test-changes";
import type { TestsHead } from "../shared/tests-line";
import { isUnit, pickVersion, type LiveTest } from "../shared/tests";
import { pathOf } from "./page";

/** What this file can do, as in `needs` of a test. */
const KNOWN = ["page", "text", "picture", "hide", "show"];
/** A page can fight back: some set their text again whenever it changes. Then it has its way. */
const MAX_CHANGES = 200;
/** A visitor can look at a tested page again, and gets the second one again. A page that always sends them back ends here. */
const MAX_JUMPS = 10;
const BACK_MS = 3000;
const VISIT_MS = 30 * 60_000;

/** A test that's on this page. */
interface Running {
  test: LiveTest;
  version: string;
  counted: boolean;
  /** This visitor gets the changes. */
  on: boolean;
  parts: PartChange[];
  /** What puts the page back, for a single-page website that goes on to another page. */
  undo: (() => void)[];
  left: number;
  /** Texts and pictures as this test changed them: what's there now, what was, and by which change. */
  known: WeakMap<Node, [now: string, was: string, part: PartChange]>;
  /** Elements to hide or show that were what the owner had seen, and the change that found them. */
  met: WeakMap<Node, PartChange>;
}

(function () {
  const w = window as unknown as Window & { openrevTests?: TestsHead };
  const d = document;
  const t = w.openrevTests;
  if (!t || t.seen) return;
  t.seen = [];
  /** The tracker's file for tests sends what's in the list, and listens for more (script.tests.js). */
  t.saw = (key, version) => {
    if (t.seen!.some((s) => s[0] === key)) return;
    t.seen!.push([key, version]);
    w.dispatchEvent(new CustomEvent("openrev", { detail: { type: "test", value: key } }));
  };
  const quietly = <T>(run: () => T): T | undefined => {
    try {
      return run();
    } catch {
      /* the browser keeps nothing */
    }
  };

  // ---- who it is ------------------------------------------------------------------

  const cookie = (name: string) => {
    const m = d.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? m[1] : null;
  };
  // Pages without https have no randomUUID.
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => (n + 256).toString(16).slice(1)).join("");

  /**
   * The id the tracker counts this visitor or visit by. The tracker runs after this file, so on a first page the id is made
   * here, where and how the tracker would, and it goes on with it. Null when the browser keeps none, or when it isn't
   * certain that cookies are allowed: without the tracker's tag nobody can tell.
   */
  function unit(visits: boolean): string | null {
    const el = Document.prototype.querySelector.call(d, "script[data-website-id]");
    const tag = el instanceof HTMLScriptElement ? el : null;
    const { cookieless, domain = "" } = tag?.dataset ?? {};
    const src = tag?.src ?? "";
    // An id from another website of the owner. The tracker takes it over, so it's only read here.
    const given = (name: string) => {
      const query = new URLSearchParams(location.search);
      const id = query.get("_or_" + name) || query.get("_df_" + name);
      return isUnit(id) ? id : null;
    };
    if (visits || cookieless === "true" || /\.cookieless\./.test(src) || (/\.consent\./.test(src) && cookie("openrev_consent") !== "1")) {
      const key = "openrev_session_id";
      return (
        quietly(() => {
          let id = given("sid") || (Date.now() - Number(sessionStorage.getItem(key + "_t")) < VISIT_MS ? sessionStorage.getItem(key) : null);
          if (!isUnit(id)) {
            id = newId();
            sessionStorage.setItem(key, id);
            sessionStorage.setItem(key + "_t", String(Date.now()));
          }
          return id;
        }) || null
      );
    }
    const name = "openrev_visitor_id";
    const known = cookie(name) || cookie("datafast_visitor_id");
    if (isUnit(known)) return known;
    const from = given("vid");
    if (from || !tag) return from;
    const id = newId();
    const set = `${name}=${id}; max-age=31536000; path=/; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
    const root = domain.replace(/^www\./, "");
    if (root.indexOf(".") > 0 && ("." + location.hostname).slice(-root.length - 1) === "." + root) d.cookie = `${set}; domain=.${root}`;
    if (!cookie(name)) d.cookie = set;
    return cookie(name) === id ? id : null;
  }

  // ---- the page -------------------------------------------------------------------

  function find(place: string): Element | null {
    if (!isPlace(place)) return null;
    const [start, ...steps] = place.split(">");
    let el: Element | null = start === "body" ? d.body : d.getElementById(start.slice(1));
    for (const step of steps) {
      const [name, nth] = step.split(":");
      let left = parseInt(nth.slice(12), 10);
      let child: Element | null = el && el.firstElementChild;
      while (child && !(child.localName === name && !--left)) child = child.nextElementSibling;
      el = child;
    }
    return el && mayChange(el.localName) ? el : null;
  }

  /** How the text of a part begins, without what this test changed in it. */
  function startOf(el: Element, { known }: Running): string {
    const walker = d.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = "";
    while (squash(text).length < START && walker.nextNode()) {
      const { data } = walker.currentNode as Text;
      const mine = known.get(walker.currentNode);
      text += " " + (mine && mine[0] === data ? mine[1] : data);
    }
    return squash(text).slice(0, START).trim();
  }

  /** Only the start of a tested text has arrived. The page stays hidden, or that would be seen before the new one. */
  let arriving = false;
  function isWas(text: string, part: PartChange): boolean {
    if (text && d.readyState === "loading" && text !== part.was && part.was.indexOf(text) === 0) arriving = true;
    return text === part.was;
  }

  /** Whether a part is there as the owner saw it. Then this puts the change in place. */
  function match(run: Running, part: PartChange, place: string): (() => void) | null {
    const { known, met, undo } = run;
    /** This change was made here, and it's still there. */
    const isMine = (node: Node, now: string) => {
      const mine = known.get(node);
      return !!mine && mine[0] === now && mine[2] === part;
    };
    const el = find(place);
    if (!el) return null;
    const to = part.to || "";
    if (part.is === "text") {
      const node = Array.from(el.childNodes).filter((n) => n.nodeType === 3 && squash((n as Text).data))[part.n || 0] as Text | undefined;
      if (!node) return null;
      const old = node.data;
      if (isMine(node, old)) return () => {};
      if (!isWas(squash(old), part)) return null;
      // Only the characters: the text itself stays, because the page may still hold on to it.
      const next = old.replace(/\S(?:[\s\S]*\S)?/, () => to);
      return () => {
        known.set(node, [next, old, part]);
        node.data = next;
        undo.push(() => node.data === next && (node.data = old));
      };
    }
    if (part.is === "picture") {
      const src = el.getAttribute("src") || "";
      if (el.localName !== "img" || (src !== part.was && !isMine(el, src))) return null;
      const next = pictureAddress(to, part.was, location.href);
      if (!next) return null;
      const box = el.parentElement;
      const all = [el, ...(box && box.localName === "picture" ? Array.from(box.querySelectorAll("source")) : [])];
      return () => {
        // Other sizes of the old picture would win.
        for (const one of all) {
          const set = one.getAttribute("srcset");
          if (set === null) continue;
          one.removeAttribute("srcset");
          undo.push(() => one.setAttribute("srcset", set));
        }
        if (src === next) return;
        known.set(el, [next, src, part]);
        el.setAttribute("src", next);
        undo.push(() => el.getAttribute("src") === next && el.setAttribute("src", part.was));
      };
    }
    const { style } = el as HTMLElement;
    const display = part.is === "hide" ? "none" : "block";
    const [old, priority] = [style.display, style.getPropertyPriority("display")];
    const mine = met.get(el) === part;
    if (old === display && priority && mine) return () => {};
    if (mine) {
      // Closed by the visitor, or by the page: it stays closed.
      if (part.is === "show" && run.on) return null;
    } else if (!isWas(startOf(el, run), part)) return null;
    met.set(el, part);
    return () => {
      style.setProperty("display", display, "important");
      // Safari doesn't report that a page removes a style that nobody has read as an attribute.
      el.getAttribute("style");
      undo.push(() => style.setProperty("display", old, priority));
    };
  }

  type Put = () => void;
  const lookFor = (run: Running) => run.parts.map((part) => part.at.map((place) => match(run, part, place)).filter((put): put is Put => !!put));
  function apply(run: Running, found: Put[][]) {
    if (run.on && run.left > 0) {
      const before = run.undo.length;
      for (const places of found) for (const put of places) put();
      run.left -= run.undo.length - before;
    }
    if (run.counted && found.every((places) => places.length)) t!.saw!(run.test.key, run.version);
  }

  // ---- the tests ------------------------------------------------------------------

  let tests: LiveTest[] = [];
  let running: Running[] = [];
  let address = "";

  // ---- the second page ------------------------------------------------------------

  /** Where the visitor was sent: the test, the version if it counts, and the path. Only for the next page. */
  const JUMP = "openrev_jump";
  /** By test: how often this visit was sent on, and when. */
  const JUMPS = "openrev_jumps";
  const keep = (key: string, value: unknown) =>
    quietly(() => {
      sessionStorage.setItem(key, JSON.stringify(value));
      return true;
    });
  const read = <T>(key: string) => quietly(() => JSON.parse(sessionStorage.getItem(key)!) as T | null);
  const jumps = read<Record<string, [times: number, at: number]>>(JUMPS) || {};
  /** This test's second page sends visitors back, or away. The rest of the visit gets the original. */
  function giveUp(key: string) {
    jumps[key] = [MAX_JUMPS, 0];
    keep(JUMPS, jumps);
  }

  /** Nobody is sent on from a page they were just sent to: two tests could send them in a circle. */
  let sent = read<[key: string, version: string | null, path: string]>(JUMP);
  if (sent) {
    quietly(() => sessionStorage.removeItem(JUMP));
    const [key, version, path] = sent;
    if (path !== pathOf(location.pathname)) giveUp(key);
    else if (version) t.saw(key, version);
  }

  /**
   * Whether the visitor can be sent to the second page. The browser has to remember it, or a page that sends them back
   * would never end. The same goes for the original, so that both versions count under the same condition.
   */
  function mayJump(key: string): boolean {
    const [times, at] = jumps[key] || [0, 0];
    if (times >= MAX_JUMPS || !keep(JUMPS, jumps)) return false;
    // Nobody reads a page and comes back that fast. The second page has sent them.
    if (Date.now() - at > BACK_MS) return true;
    giveUp(key);
    return false;
  }

  /** Sends the visitor to the second page. Campaign tags and the rest of the address go with them. False when the browser can't remember it. */
  function leave(run: Running, url: URL): boolean {
    const { key } = run.test;
    url.search = location.search;
    url.hash = location.hash;
    jumps[key] = [(jumps[key] || [0])[0] + 1, Date.now()];
    if (!keep(JUMPS, jumps) || !keep(JUMP, [key, run.counted ? run.version : null, pathOf(url.pathname)])) return false;
    // The browser will say that they came from here. The tracker needs to know where they really came from.
    quietly(() => sessionStorage.setItem("openrev_from", [location.href.split("#")[0], d.referrer, pathOf(url.pathname)].join(" ")));
    clearTimeout(t!.timer);
    d.documentElement.style.setProperty("opacity", "0", "important");
    t!.timer = w.setTimeout(t!.show, 3000);
    location.replace(url.href);
    return true;
  }

  const paths = () => {
    const path = pathOf(location.pathname);
    return location.hash ? [path, path + location.hash.split("?")[0]] : [path];
  };
  const isHere = (test: LiveTest) => onPage({ include: test.pages || [], exclude: test.not || [] }, ...paths());

  /** Tests of the page before, whose changes are still there. */
  let left: Running[] = [];
  const putBack = () => left.splice(0).forEach((run) => run.undo.reverse().forEach((undo) => undo()));

  /** The tests of the page the visitor is on now. True when they're on their way to a second one. */
  function choose(): boolean {
    address = location.pathname + location.hash;
    const here = tests.filter(isHere);
    left = left.concat(running.filter((run) => here.indexOf(run.test) < 0));
    const next: Running[] = [];
    for (const test of here) {
      const now = running.filter((run) => run.test === test)[0];
      if (now) {
        next.push(now);
        continue;
      }
      const changes = test.changes as Changes;
      const page = "page" in changes ? changes.page : null;
      const url = new URL(page || "", location.href);
      // Someone who came to the second page by themselves isn't part of the test.
      if (page !== null && (!isOwnPath(page) || pathOf(url.pathname) === paths()[0] || sent || !mayJump(test.key))) continue;
      const { version, counted } = pickVersion({ ...test, needs: (test.needs || []).filter((need) => KNOWN.indexOf(need) < 0) }, t!.unit, Date.now());
      const run: Running = { test, version, counted, on: version !== test.otherwise, parts: "parts" in changes ? changes.parts : [], undo: [], left: MAX_CHANGES, known: new WeakMap(), met: new WeakMap() };
      if (page !== null && run.on) {
        if (leave(run, url)) return true;
        run.on = run.counted = false;
      }
      next.push(run);
    }
    running = next;
    sent = null;
    return false;
  }

  let waiting = true;
  /** With `early`, the next page may not be drawn yet: what the last one had is only put back when it is, or it would be seen. */
  function look(early?: boolean) {
    if (t!.late) {
      // The time ran out while a text was still arriving: this visit gets the original. Nothing is changed or counted yet.
      running = tests = [];
      return;
    }
    if (address !== location.pathname + location.hash && choose()) return;
    if (!early) putBack();
    arriving = false;
    // First look at all of them, then change: one part can be inside another, and the time can still run out.
    const found = running.map(lookFor);
    if (waiting && arriving) return running.forEach((run) => (run.met = new WeakMap()));
    running.forEach((run, i) => apply(run, found[i]));
    if (waiting) t!.show();
    waiting = false;
  }

  Promise.resolve(t.data)
    .then((answer) => {
      const { tests: live, visits } = (answer || {}) as { tests?: LiveTest[]; visits?: boolean };
      if (!live) return t.show(!!t.timer);
      // It came too late, or this browser's owner doesn't want to be counted.
      if (t.late || quietly(() => localStorage.getItem("openrev_ignore") === "true")) return t.show();
      if (live.length) t.unit = unit(!!visits);
      tests = live.filter((test) => test.changes);
      if (!tests.length) return t.show();
      // The page is there already, and nobody waited: the line doesn't know this page yet.
      if (!t.timer && tests.some(isHere)) return t.show(true);
      if (choose()) return;
      look();
      const hides = tests.some(({ changes }) => ((changes as { parts?: PartChange[] }).parts || []).some((part) => part.is === "hide"));
      new MutationObserver(() => look()).observe(d, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["src", "srcset"].concat(hides ? "style" : []) });
      d.addEventListener("DOMContentLoaded", () => look());
      // Some websites draw the next page first and change the address after that.
      for (const name of ["pushState", "replaceState"] as const) {
        const change = history[name];
        history[name] = function (this: History, ...args) {
          change.apply(this, args);
          quietly(() => look(true));
          if (left.length) setTimeout(look, 300);
        };
      }
      ["popstate", "hashchange"].forEach((type) => w.addEventListener(type, () => setTimeout(look)));
    })
    .catch(() => t.show(!!t.timer));
})();
