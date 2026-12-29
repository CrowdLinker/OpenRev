/**
 * Forms: script.forms.js. The tracker loads it once the page is done, only on pages where a live form may open
 * (src/server/services/optional-files.ts). It asks for the live forms, waits for what opens one, shows it, and sends
 * what the visitor answers (src/server/services/form-answers.ts).
 *
 * What it remembers, so that nobody is asked twice, is in one entry of localStorage. Without cookies, and before the
 * visitor consents, it's in the tab only. script.ts deletes it when consent is withdrawn.
 */
import type { FormConfig } from "../shared/forms";
import { onPage } from "../shared/forms";
import { FORM_MARK } from "../shared/form-mark";
import { showForm, type FormView, type GivenAnswer, type ShownForm } from "../shared/form-view";
import { optedOut, paths } from "./clicks";

interface OptionalApi {
  api: string;
  site: string;
  pages: [string, number, string, string][];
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
/** Shown, closed or answered, and in which visit. */
type Seen = Record<string, ["s" | "c" | "a", string]>;

const KEY = "openrev_forms";
/** Someone who just came isn't leaving yet. */
const LEAVE_MS = 3000;

(function () {
  const w = window;
  const d = document;
  const tracker = (w as unknown as { openrev?: OptionalApi }).openrev;
  if (!tracker || !tracker.pages || !tracker.pages.length || tracker.form) return;
  tracker.form = true;
  const url = new URL("forms", tracker.api).href;
  // A script that has a nonce hides it from the page's markup, but not from the page's scripts.
  const nonce = (d.querySelector("script[nonce]") as HTMLScriptElement | null)?.nonce;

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
  /** Also when the browser keeps nothing. */
  let seen: Seen = {};

  // ---- what was seen --------------------------------------------------------------

  const storage = () => (tracker.visitorId() ? localStorage : sessionStorage);
  try {
    // Consent that was withdrawn on another part of the website, such as another subdomain.
    if (!tracker.visitorId()) localStorage.removeItem(KEY);
    seen = JSON.parse(storage().getItem(KEY) || "{}") || {};
  } catch {
    /* the browser keeps nothing */
  }
  function keep() {
    try {
      storage().setItem(KEY, JSON.stringify(seen));
    } catch {
      /* the browser keeps nothing */
    }
  }
  function remember(o: Open, state: "s" | "c" | "a") {
    seen[o.form.id] = [state, o.visit];
    keep();
  }

  const visit = () => tracker.pages[tracker.pages.length - 1][2];
  /** Consent was withdrawn on this page. The visit it was for is over, and the next one begins with the next page. */
  const stopped = () => tracker.dropped === tracker.pages.length;
  const answered = (form: LiveForm) => !!seen[form.id] && seen[form.id][0] === "a" && (form.repeat !== "visit" || seen[form.id][1] === visit());
  /** Whether it may open by itself. */
  const wanted = (form: LiveForm) => {
    const last = seen[form.id];
    return !last || (form.repeat === "visit" ? last[1] !== visit() : form.repeat === "until" && last[0] === "s");
  };

  // ---- sending ----------------------------------------------------------------------

  /** Tries a few times: the visit may not be stored yet, or the server busy. */
  async function send(body: Record<string, unknown>, attempt = 1): Promise<void> {
    let answer: { ok?: boolean; reason?: string } = {};
    try {
      answer = await (await fetch(url, { method: "POST", keepalive: true, headers: { "Content-Type": "text/plain" }, body: JSON.stringify(body) })).json();
    } catch {
      /* offline */
    }
    if (!answer.ok && attempt < 4 && (!answer.reason || /^(no_visit|busy)$/.test(answer.reason))) setTimeout(() => send(body, attempt + 1), 2000 * attempt);
  }
  const about = (o: Open) => ({ websiteId: tracker.site, formId: o.form.id, version: o.form.version, href: o.href, hash: paths().length > 1 || undefined, sessionId: o.visit, visitorId: tracker.visitorId() });
  function answer(o: Open, answers: GivenAnswer[], completed: boolean, trap = "") {
    return Object.assign(about(o), { type: "answer", ms: Math.round(performance.now() - o.at), website: trap || undefined, completed, answers });
  }

  // ---- opening -----------------------------------------------------------------------

  /** `asked`: the visitor clicked for it, or the website's code opened it. */
  function show(form: LiveForm, asked = false) {
    tracker!.check?.();
    if (isOpen() || stopped() || !d.body || (!asked && (opened || !wanted(form)))) return;
    opened = opened || !asked;
    const now = { form, visit: visit(), at: performance.now(), href: location.origin + location.pathname + location.hash } as Open;
    const done = answered(form);
    now.view = showForm(form, {
      parent: d.body,
      nonce,
      focus: asked,
      // It can't be answered again, so a button for it says thank you.
      step: done ? form.questions.length : 0,
      done: (answers, trap) => {
        now.sent = true;
        remember(now, "a");
        if (answers.length) void send(answer(now, answers, true, trap));
      },
      closed: () => {
        if (now.sent || done) return;
        remember(now, "c");
        const answers = now.view.answers();
        // What's left of a form that somebody closed halfway.
        if (answers.length) void send(answer(now, answers, false));
      },
    });
    open = now;
    if (done) return;
    remember(now, "s");
    void send(Object.assign(about(now), { type: "shown" }));
  }

  /** Whoever is writing something, perhaps their address at a checkout, isn't interrupted. Nor is a page nobody looks at. */
  const busy = () => {
    const at = d.activeElement as HTMLElement | null;
    return d.visibilityState !== "visible" || isOpen() || (!!at && (at.isContentEditable || /^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(at.tagName)));
  };
  function soon(form: LiveForm, mine = turn) {
    if (mine !== turn || opened) return;
    if (busy()) setTimeout(() => soon(form, mine), 1000);
    else show(form);
  }

  const isBig = (el: Element) => el.clientHeight > w.innerHeight * 0.6;
  /** What scrolls: the page, or in some pages one big element in it. */
  function page(): Element {
    let el = d.elementFromPoint(w.innerWidth / 2, w.innerHeight / 2);
    while (el && !(isBig(el) && el.scrollHeight > el.clientHeight + 1)) el = el.parentElement;
    return el || d.documentElement;
  }
  const here = (form: LiveForm) => onPage(form, ...paths());

  function reset() {
    turn++;
    opened = false;
    onLeave = [];
    onScroll = [];
  }

  /** What's to do on the page that's shown now. */
  function begin() {
    reset();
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
      const since = performance.now() - tracker!.pages[tracker!.pages.length - 1][1];
      if (on === "seconds") setTimeout(() => soon(form, mine), Math.max(0, seconds * 1000 - since));
      if (on === "leave") setTimeout(() => mine === turn && onLeave.push(form), Math.max(0, LEAVE_MS - since));
      if (on === "scroll") onScroll.push(form);
    }
    // The page may be at that place already, after "back" or on a short page. Later, when a new page has been drawn.
    if (onScroll.length) setTimeout(() => mine === turn && scrolled(page()), 1000);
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
    { capture: true, passive: true },
  );

  // The mouse goes over the top edge, to the tabs or the address. Phones have no such sign.
  d.addEventListener("mouseout", (e) => {
    if (e.relatedTarget || e.clientY > 0 || !onLeave.length || busy()) return;
    if (w.matchMedia("(hover: hover) and (pointer: fine)").matches) show(onLeave[0]);
  });

  d.addEventListener(
    "click",
    (e) => {
      const at = e.composedPath()[0];
      if (!(at instanceof Element) || (e.target instanceof Element && e.target.hasAttribute(FORM_MARK))) return;
      for (const form of forms) {
        if (form.when.on !== "click" || !here(form)) continue;
        let hit: Element | null = null;
        try {
          hit = Element.prototype.closest.call(at, form.when.selector);
        } catch {
          /* not a selector */
        }
        if (!hit) continue;
        // A link to "#" only stands for a button: the page mustn't jump to the top.
        if (/^#/.test(hit.getAttribute("href") || "")) e.preventDefault();
        return show(form, true);
      }
    },
    true,
  );

  /** openrev("showForm", id): from the website's own code. */
  function byCode(id: unknown) {
    const form = forms.filter((f) => f.id === id)[0];
    if (!form || !here(form)) return;
    // Who asked not to be tracked only gets a form they clicked for.
    if (!optedOut() || (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive) show(form, true);
  }

  w.addEventListener("openrev", (e) => {
    const { type, value } = (e as CustomEvent<{ type: string; value: unknown }>).detail || {};
    if (type === "showForm") byCode(value);
    if (type === "pageview" && forms.length) begin();
    if (type === "consent") {
      // The visit that had consent is over, and what was answered in it isn't sent any more.
      if (!value) {
        if (open) open.view.close(true);
        seen = {};
        reset();
      }
      try {
        sessionStorage.removeItem(KEY);
      } catch {
        /* the browser keeps nothing */
      }
      // With consent it's remembered for longer than the tab.
      if (value) keep();
    }
  });
  // Someone leaves with the form half answered. If they come back, they can finish it.
  w.addEventListener("pagehide", () => {
    tracker.check?.();
    if (!open || !isOpen() || open.sent) return;
    const answers = open.view.answers();
    if (answers.length) navigator.sendBeacon(url, new Blob([JSON.stringify(answer(open, answers, false))], { type: "text/plain" }));
  });

  void (async () => {
    try {
      const list = (await (await fetch(`${url}?website=${encodeURIComponent(tracker.site)}`)).json()).forms;
      if (Array.isArray(list)) forms = list;
    } catch {
      return;
    }
    if (!forms.length) return;
    begin();
    // What the page asked for before the forms were here.
    (tracker.forms || []).forEach(byCode);
  })();
})();
