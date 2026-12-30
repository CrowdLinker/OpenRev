/**
 * Forms: script.forms.js. The tracker loads it once the page is done, only on pages where a live form may open
 * (src/server/services/optional-files.ts). It asks for the live forms, waits for what opens one, shows it, and sends
 * what the visitor answers (src/server/services/form-answers.ts).
 *
 * What it remembers, so that nobody is asked twice, is in one entry of localStorage. Without cookies, and before the
 * visitor consents, it's in the tab only. script.ts deletes it when consent is withdrawn.
 */
import type { FormConfig } from "../shared/forms";
import { askedFor, onPage } from "../shared/forms";
import { showForm, type FormView, type GivenAnswer, type ShownForm } from "../shared/form-view";
import { optedOut, pathOf } from "./page";

interface OptionalApi {
  api: string;
  site: string;
  pages: [string, number, string, string][];
  paid?: number;
  dropped?: number;
  check?: () => void;
  visitorId: () => string | null;
  /** openrev("showForm", id), from before this file was there. */
  forms?: unknown[];
  /** Set when this runs, so that a page that loads it twice doesn't show everything twice. */
  form?: boolean;
}
type LiveForm = FormConfig & ShownForm & { id: string; version: number };
/** The form that's on the page now. */
interface Open {
  form: LiveForm;
  view: FormView;
  visit: string;
  at: number;
  href: string;
  /** The visitor got to the end. */
  sent?: boolean;
}
/** By form: shown, closed or answered, and in which visit. Under "": when the server last said that nothing was bought. */
type Seen = Record<string, ["s" | "c" | "a", string | number]>;

const KEY = "openrev_forms";
/** Someone who just came isn't leaving yet. */
const LEAVE_MS = 3000;
/** The server is asked this often at most whether the visitor bought something. */
const ASK_MS = 300_000;

(function () {
  const w = window;
  const d = document;
  const tracker = (w as unknown as { openrev?: OptionalApi }).openrev;
  if (!tracker || !tracker.pages || !tracker.pages.length || tracker.form) return;
  tracker.form = true;
  const url = new URL("forms", tracker.api).href;
  // For a page with a strict policy: the tracker gave this file its own nonce.
  const nonce = (d.currentScript as HTMLScriptElement | null)?.nonce;

  let forms: LiveForm[] = [];
  /** The last one that was shown. */
  let open = null as Open | null;
  const isOpen = () => !!open && open.view.host.isConnected;
  /** Goes up with each page: what waited for something on the last one gives up. */
  let turn = 0;
  let onLeave: LiveForm[] = [];
  let onScroll: LiveForm[] = [];
  /** One form a page opens by itself is enough. */
  let opened = false;
  /** How often consent was withdrawn here. What waits for another try to be sent isn't sent any more then. */
  let refused = 0;
  /** Also when the browser keeps nothing. */
  let seen: Seen = {};

  // ---- what was seen --------------------------------------------------------------

  const storage = () => (tracker.visitorId() ? localStorage : sessionStorage);
  /** Some browsers keep nothing. Then it's known on this page only. */
  function quietly(run: () => void) {
    try {
      run();
    } catch {
      /* nothing to do */
    }
  }
  /** Another tab may have shown or answered a form since. What was answered here stays answered. */
  const load = () =>
    quietly(() => {
      const mine = seen;
      // An empty object where nothing is stored.
      seen = Object(JSON.parse(storage().getItem(KEY)!));
      for (const id in mine) if (!seen[id] || mine[id][0] === "a") seen[id] = mine[id];
    });
  const keep = () => quietly(() => storage().setItem(KEY, JSON.stringify(seen)));
  // Consent that was withdrawn on another part of the website, such as another subdomain.
  if (!tracker.visitorId()) quietly(() => localStorage.removeItem(KEY));
  /** What other tabs did since: they may have withdrawn consent too. */
  function current() {
    tracker!.check?.();
    load();
  }
  function remember(id: string, state: "s" | "c" | "a", visit: string | number) {
    load();
    seen[id] = [state, visit];
    keep();
  }

  const page = () => tracker.pages[tracker.pages.length - 1];
  const visit = () => page()[2];
  /** Consent was withdrawn on this page. The visit it was for is over, and the next one begins with the next page. */
  const stopped = () => tracker.dropped === tracker.pages.length;
  /** Nothing that was done with it counts any more, or nothing was. */
  const anew = (form: LiveForm) => !seen[form.id] || (form.repeat === "visit" && seen[form.id][1] !== visit());
  const answered = (form: LiveForm) => !anew(form) && seen[form.id][0] === "a";
  /** Whether it may open by itself. */
  const wanted = (form: LiveForm) => anew(form) || (form.repeat === "until" && seen[form.id][0] === "s");

  // ---- sending ----------------------------------------------------------------------

  /** Tries a few times: the visit may not be stored yet, or the server busy. */
  async function send(body: Record<string, unknown>, attempt = 1): Promise<boolean | undefined> {
    const before = refused;
    let answer: { ok?: boolean; reason?: string } = {};
    try {
      // Text is sent as text/plain, which needs no question to the server first.
      answer = await (await fetch(url, { method: "POST", keepalive: true, body: JSON.stringify(body) })).json();
    } catch {
      /* offline */
    }
    if (answer.ok || attempt > 3 || (answer.reason && !/^(no_visit|busy)$/.test(answer.reason))) return answer.ok;
    await new Promise((go) => setTimeout(go, 2000 * attempt));
    current();
    if (before === refused) return send(body, attempt + 1);
  }
  /** Some websites have their pages in the hash. A click id of an ad can come after its "?", so it counts without that too. */
  const here = (form: Pick<LiveForm, "include" | "exclude">) => {
    const { pathname, hash } = location;
    const path = pathOf(pathname);
    return onPage(form, path, path + hash, path + hash.split("?")[0]);
  };
  const about = (o: Open, more: Record<string, unknown>) => Object.assign({ websiteId: tracker.site, formId: o.form.id, version: o.form.version, href: o.href, sessionId: o.visit, visitorId: tracker.visitorId() }, more);
  function answer(o: Open, answers: GivenAnswer[], completed: boolean, trap = "") {
    return about(o, { type: "answer", ms: Math.round(performance.now() - o.at), website: trap, completed, answers });
  }

  const now = (form: LiveForm) => ({ form, visit: visit(), at: performance.now(), href: location.href.replace(/\?[^#]*/, "") }) as Open;
  /**
   * The visitor came back from paying: the address says so, or the website's code or its owner. Otherwise the server
   * knows of a sale in the last weeks, for checkouts that don't come back to the website.
   */
  async function bought(form: LiveForm) {
    const { pages } = form.when;
    if (tracker!.paid === tracker!.pages.length || (pages.length && here({ include: pages, exclude: [] }))) return true;
    if (seen[""] && Date.now() - (seen[""][1] as number) < ASK_MS) return;
    const yes = await send(about(now(form), { type: "sale" }));
    if (!yes) remember("", "s", Date.now());
    return yes;
  }

  // ---- opening -----------------------------------------------------------------------

  /** `asked`: the visitor clicked for it, or the website's code opened it. */
  function show(form: LiveForm, asked = false) {
    current();
    if (isOpen() || stopped() || !d.body || (!asked && (opened || !wanted(form)))) return;
    opened = opened || !asked;
    const o = now(form);
    const done = answered(form);
    o.view = showForm(form, {
      parent: d.body,
      nonce,
      focus: asked,
      // It can't be answered again, so a button for it says thank you.
      step: done ? form.questions.length : 0,
      done: (answers, trap) => {
        o.sent = true;
        remember(form.id, "a", o.visit);
        if (answers.length) void send(answer(o, answers, true, trap));
      },
      closed: () => {
        if (o.sent || done) return;
        load();
        // It may have been answered in another tab meanwhile.
        if (!answered(form)) remember(form.id, "c", o.visit);
        const answers = o.view.answers();
        // What's left of a form that somebody closed halfway.
        if (answers.length) void send(answer(o, answers, false));
      },
    });
    open = o;
    if (done) return;
    remember(form.id, "s", o.visit);
    void send(about(o, { type: "shown" }));
  }

  /** Whoever is writing something, perhaps their address at a checkout, isn't interrupted. Nor is a page nobody looks at. */
  const busy = () => {
    const at = d.activeElement as HTMLElement | null;
    return d.hidden || isOpen() || (!!at && (at.isContentEditable || /^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(at.tagName)));
  };
  function soon(form: LiveForm, mine = turn) {
    if (mine !== turn || opened) return;
    if (busy()) setTimeout(() => soon(form, mine), 1000);
    else show(form);
  }

  const isBig = (el: Element) => el.clientHeight > w.innerHeight * 0.6;
  /** What scrolls: the page, or in some pages one big element in it. */
  function scroller(): Element {
    let el = d.elementFromPoint(w.innerWidth / 2, w.innerHeight / 2);
    while (el && !(isBig(el) && el.scrollHeight > el.clientHeight + 1)) el = el.parentElement;
    return el || d.documentElement;
  }

  function reset() {
    turn++;
    opened = false;
    onLeave = [];
    onScroll = [];
  }

  /** What's to do on the page that's shown now. */
  function begin() {
    reset();
    load();
    if (isOpen()) {
      // In a single-page app it stays while somebody answers it, or if it may be here too.
      if (open!.view.touched() || here(open!.form)) opened = true;
      else open!.view.close(true);
    }
    // The visitor asked not to be tracked: nothing opens by itself.
    if (optedOut() || stopped()) return;
    const mine = turn;
    for (const form of forms) {
      if (!here(form) || !wanted(form)) continue;
      const { on, seconds } = form.when;
      // A time that has passed already is no wait for setTimeout.
      const since = performance.now() - page()[1];
      if (on === "seconds") setTimeout(() => soon(form, mine), seconds * 1000 - since);
      if (on === "leave") setTimeout(() => mine === turn && onLeave.push(form), LEAVE_MS - since);
      if (on === "scroll") onScroll.push(form);
      if (on === "sale") void bought(form).then((yes) => yes && setTimeout(() => soon(form, mine), seconds * 1000));
    }
    // The page may be at that place already, after "back" or on a short page. Later, when a new page has been drawn.
    if (onScroll.length) setTimeout(() => mine === turn && scrolled(scroller()), 1000);
  }

  function scrolled(at: Element) {
    onScroll = onScroll.filter((form) => {
      // Rounding: at the very bottom it can be a pixel less.
      if (at.scrollTop + Math.min(at.clientHeight, w.innerHeight) + 1 < (at.scrollHeight * form.when.percent) / 100) return true;
      soon(form);
    });
  }
  d.addEventListener(
    "scroll",
    (e) => {
      const at = e.target === d ? d.scrollingElement || d.documentElement : (e.target as Element);
      if (isBig(at)) scrolled(at);
    },
    true,
  );

  // The mouse goes over the top edge, to the tabs or the address. Phones have no such sign.
  d.addEventListener("mouseout", (e) => {
    if (e.relatedTarget || e.clientY > 0 || !onLeave.length || busy()) return;
    if (w.matchMedia("(hover:hover)").matches) show(onLeave[0]);
  });

  d.addEventListener(
    "click",
    (e) => {
      const at = e.composedPath()[0];
      // Not a click in the form itself. And with an opt-out, a script that clicks isn't the visitor.
      if (!(at instanceof Element) || e.target === open?.view.host || (optedOut() && !e.isTrusted)) return;
      for (const form of forms) {
        if (form.when.on !== "click" || !here(form)) continue;
        let hit: Element | null = null;
        try {
          hit = at.closest(form.when.selector);
        } catch {
          /* not a selector */
        }
        if (!hit) continue;
        // A link to "#" only stands for a button: the page mustn't jump to the top.
        if (/^#/.test(hit.getAttribute("href")!)) e.preventDefault();
        return show(form, true);
      }
    },
    true,
  );

  /** openrev("showForm", id): from the website's own code. */
  function byCode(id: unknown) {
    const form = forms.find((f) => f.id === id);
    // Who asked not to be tracked only gets a form that's meant to be asked for, and only after a click of theirs.
    if (form && here(form) && (!optedOut() || (askedFor(form.when.on) && ((navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation || {}).isActive))) show(form, true);
  }

  w.addEventListener("openrev", (e) => {
    const { type, value } = (e as CustomEvent<{ type: string; value: unknown }>).detail || {};
    if (type === "showForm") byCode(value);
    // "pageview" or "payment".
    if (/^pa/.test(type) && forms.length) begin();
    if (type === "consent") {
      // The visit that had consent is over, and what was answered in it isn't sent any more.
      if (!value) {
        if (open) open.view.close(true);
        seen = {};
        refused++;
        reset();
      }
      quietly(() => sessionStorage.removeItem(KEY));
      // With consent it's remembered for longer than the tab. Another tab may have begun with that.
      if (value) {
        load();
        keep();
      }
    }
  });
  // Someone leaves with the form half answered. If they come back, they can finish it.
  w.addEventListener("pagehide", () => {
    current();
    if (!open || !isOpen() || open.sent) return;
    const answers = open.view.answers();
    if (answers.length) navigator.sendBeacon(url, JSON.stringify(answer(open, answers, false)));
  });

  void (async () => {
    try {
      const list = (await (await fetch(url + "?website=" + encodeURIComponent(tracker.site))).json()).forms;
      if (Array.isArray(list)) forms = list;
    } catch {
      return;
    }
    if (!forms.length) return;
    begin();
    // What the page asked for before the forms were here.
    tracker.forms?.forEach(byCode);
  })();
})();
