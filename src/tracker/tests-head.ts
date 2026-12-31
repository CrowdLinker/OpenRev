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

  /** How the text of a part begins. */
  function startOf(el: Element): string {
    const walker = d.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = "";
    while (squash(text).length < START && walker.nextNode()) text += " " + (walker.currentNode as Text).data;
    return squash(text).slice(0, START).trim();
  }

  /** Elements and texts that were what the owner had seen, and what they became. */
  const known = new WeakMap<Node, string>();

  /** Whether a part is there as the owner saw it. Then this puts the change in place. */
  function match(part: PartChange, place: string): ((run: Running) => void) | null {
    const el = find(place);
    if (!el) return null;
    const to = part.to || "";
    if (part.is === "text") {
      const node = Array.from(el.childNodes).filter((n) => n.nodeType === 3 && squash((n as Text).data))[part.n || 0] as Text | undefined;
      if (!node) return null;
      const old = node.data;
      if (known.get(node) === old) return () => {};
      if (squash(old) !== part.was) return null;
      // Only the characters: the text itself stays, because the page may still hold on to it.
      const next = old.replace(/\S(?:[\s\S]*\S)?/, () => to);
      return (run) => {
        known.set(node, next);
        node.data = next;
        run.undo.push(() => node.data === next && (node.data = old));
      };
    }
    if (part.is === "picture") {
      const src = el.getAttribute("src") || "";
      if (el.localName !== "img" || (src !== part.was && known.get(el) !== src)) return null;
      const next = pictureAddress(to, part.was, location.href);
      if (!next) return null;
      const box = el.parentElement;
      const all = [el, ...(box && box.localName === "picture" ? Array.from(box.querySelectorAll("source")) : [])];
      return (run) => {
        // Other sizes of the old picture would win.
        for (const one of all) {
          const set = one.getAttribute("srcset");
          if (set === null) continue;
          one.removeAttribute("srcset");
          run.undo.push(() => one.setAttribute("srcset", set));
        }
        if (src === next) return;
        known.set(el, next);
        el.setAttribute("src", next);
        run.undo.push(() => el.getAttribute("src") === next && el.setAttribute("src", part.was));
      };
    }
    if (!known.has(el)) {
      if (startOf(el) !== part.was) return null;
      known.set(el, part.is);
    }
    const { style } = el as HTMLElement;
    const display = part.is === "hide" ? "none" : "block";
    return (run) => {
      const old = style.display;
      if (old === display && style.getPropertyPriority("display")) return;
      style.setProperty("display", display, "important");
      run.undo.push(() => (style.display = old));
    };
  }

  function apply(run: Running) {
    // First look at all of them, then change: one part can be inside another.
    const found = run.parts.map((part) => part.at.map((place) => match(part, place)).filter((put): put is (run: Running) => void => !!put));
    if (run.on && run.left > 0) {
      const before = run.undo.length;
      for (const places of found) for (const put of places) put(run);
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

  /** Sends the visitor to the second page. Campaign tags and the rest of the address go with them. */
  function leave(run: Running, page: string) {
    const { key } = run.test;
    const url = new URL(page, location.href);
    url.search = location.search;
    url.hash = location.hash;
    jumps[key] = [(jumps[key] || [0])[0] + 1, Date.now()];
    keep(JUMPS, jumps);
    keep(JUMP, [key, run.counted ? run.version : null, pathOf(page)]);
    // The browser will say that they came from here. The tracker needs to know where they really came from.
    quietly(() => sessionStorage.setItem("openrev_from", location.href.split("#")[0] + " " + d.referrer));
    clearTimeout(t!.timer);
    d.documentElement.style.setProperty("opacity", "0", "important");
    t!.timer = w.setTimeout(t!.show, 3000);
    location.replace(url.href);
  }

  const paths = () => {
    const path = pathOf(location.pathname);
    return location.hash ? [path, path + location.hash.split("?")[0]] : [path];
  };
  const isHere = (test: LiveTest) => onPage({ include: test.pages || [], exclude: test.not || [] }, ...paths());

  /** The tests of the page the visitor is on now. True when they're on their way to a second one. */
  function choose(): boolean {
    address = location.pathname + location.hash;
    const here = tests.filter(isHere);
    for (const run of running) if (here.indexOf(run.test) < 0) run.undo.reverse().forEach((undo) => undo());
    const next: Running[] = [];
    for (const test of here) {
      const now = running.filter((run) => run.test === test)[0];
      if (now) {
        next.push(now);
        continue;
      }
      const changes = test.changes as Changes;
      const page = "page" in changes ? changes.page : null;
      // Someone who came to the second page by themselves isn't part of the test.
      if (page !== null && (!isOwnPath(page) || pathOf(page) === paths()[0] || sent || !mayJump(test.key))) continue;
      const { version, counted } = pickVersion({ ...test, needs: (test.needs || []).filter((need) => KNOWN.indexOf(need) < 0) }, t!.unit, Date.now());
      const run: Running = { test, version, counted, on: version !== test.otherwise, parts: "parts" in changes ? changes.parts : [], undo: [], left: MAX_CHANGES };
      if (page !== null && run.on) {
        leave(run, page);
        return true;
      }
      next.push(run);
    }
    running = next;
    sent = null;
    return false;
  }

  function look() {
    if (address !== location.pathname + location.hash && choose()) return;
    running.forEach(apply);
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
      new MutationObserver(look).observe(d, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["src", "srcset"] });
      ["popstate", "hashchange"].forEach((type) => w.addEventListener(type, () => setTimeout(look)));
      t.show();
    })
    .catch(() => t.show(!!t.timer));
})();
