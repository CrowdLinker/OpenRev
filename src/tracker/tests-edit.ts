/**
 * The editor for tests in the browser: script.tests-edit.js. Only the owner's browser loads it, from a link in the
 * dashboard: with a key in it to change one draft, or to look at a version. They point at the page and say what should be
 * there. What they get to see is made by the same code as for visitors (changes.ts).
 *
 * It's drawn in a part of the page of its own, and everything from the page is put in as text.
 */
import { cleanChanges, isPlace, MAX_PLACES, mayChange, pictureAddress, squash, START, type Changes, type PartChange } from "../shared/test-changes";
import { CHANNEL, SIZES, withLink, type Checked, type EditAnswer, type EditRequest, type Size } from "../shared/tests-edit";
import type { TestsHead } from "../shared/tests-line";
import { change, changing, dataOf, find, isReact, startOf, takeBack, textsOf, watch } from "./changes";

const STYLE = `
:host{all:initial!important;display:block!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important}
*{box-sizing:border-box}
.bar,.panel{font:14px/1.45 system-ui,sans-serif;color:#18181b;pointer-events:auto;position:fixed;background:#fff;border:1px solid #d4d4d8;box-shadow:0 8px 30px rgba(0,0,0,.18)}
.bar{left:12px;right:12px;bottom:12px;border-radius:14px;padding:12px 14px;max-height:45vh;overflow:auto}
.panel{right:12px;top:12px;width:340px;max-width:calc(100vw - 24px);max-height:calc(55vh - 36px);overflow:auto;border-radius:14px;padding:14px}
.top .bar{top:12px;bottom:auto}
.top .panel{top:auto;bottom:12px}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.grow{flex:1;min-width:180px}
b{font-weight:600}
p{margin:6px 0}
.small{font-size:12px;color:#52525b}
.bad{color:#b91c1c}.good{color:#15803d}
button{font:inherit;border:1px solid #d4d4d8;background:#fff;color:#18181b;border-radius:8px;padding:6px 11px;cursor:pointer}
button:hover{background:#f4f4f5}
button.main{background:#18181b;border-color:#18181b;color:#fff}
button:disabled{opacity:.5;cursor:default}
button[aria-pressed=true]{background:#18181b;color:#fff}
button:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid #4f46e5;outline-offset:2px}
textarea,input[type=text]{font:inherit;width:100%;border:1px solid #a1a1aa;border-radius:8px;padding:7px 9px;color:#18181b;background:#fff}
textarea{min-height:64px;resize:vertical}
label{display:block;margin:8px 0}
ul{list-style:none;margin:8px 0 0;padding:0}
li{display:flex;gap:8px;align-items:center;padding:5px 0;border-top:1px solid #e4e4e7}
li span{flex:1;overflow-wrap:anywhere}
.box{position:fixed;border:2px solid #4f46e5;background:rgba(79,70,229,.1);border-radius:4px;display:none}
`;
/** How long a change has to stay. */
const STAY_MS = 5000;
/** React says it with a number in what websites ship: the page wasn't what it had drawn on the server. */
const MINDS = /#4(?:18|23|25)\b|hydrat/i;
const OLD_LINE = "The line for tests in the head of your website doesn't know this page yet, so visitors would never see the change here. Copy the line again from the test in OpenRev, put it in place of the old one, and load this page again.";
const SMALL_WINDOW = "The window has another size than asked for. Allow this website to open windows, or make it bigger, and try again.";

(function () {
  const w = window as unknown as Window & { openrevTests?: TestsHead; openrevEdit?: boolean };
  const d = document;
  const t = w.openrevTests;
  if (!t || (!t.key && !t.preview) || w.openrevEdit) return;
  w.openrevEdit = true;
  // Other scripts on the page have no business with it.
  const { key } = t;
  delete t.key;

  // ---- drawing --------------------------------------------------------------------

  type Child = Node | string | null | false | undefined;
  function h<K extends keyof HTMLElementTagNameMap>(name: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
    const el = d.createElement(name);
    for (const [key, value] of Object.entries(props)) {
      if (key.startsWith("on")) el.addEventListener(key.slice(2), value as EventListener);
      else if (key.startsWith("aria-") || key === "class" || key === "role") el.setAttribute(key, String(value));
      else (el as unknown as Record<string, unknown>)[key] = value;
    }
    el.append(...children.filter((child): child is Node | string => !!child));
    return el;
  }
  const button = (label: string, onclick: () => void, props: Record<string, unknown> = {}) => h("button", { type: "button", onclick, ...props }, label);
  const short = (text: string, max = 70) => (text.length > max ? `${text.slice(0, max)}…` : text);

  const host = d.createElement("openrev-editor");
  const root = host.attachShadow({ mode: "open" });
  // Not a style element: a page's strict policy may forbid those.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  root.adoptedStyleSheets = [sheet];
  const bar = h("div", { class: "bar", role: "region", "aria-label": "OpenRev test" });
  const box = h("div", { class: "box" });
  const all = h("div", {}, box, bar);
  root.append(all);
  /** It lies over the end of the page, or over its start. */
  const mover = () => button(all.className ? "Move down" : "Move up", () => {
    all.className = all.className ? "" : "top";
    const next = mover();
    root.activeElement?.replaceWith(next);
    next.focus();
  });
  const begin = (run: () => void) => {
    // At the end of the body: React minds an element that isn't its own beside it, and throws it out. In there it doesn't.
    const stay = () => host.isConnected || d.body?.append(host);
    const go = () => {
      stay();
      // Some pages draw everything again.
      new MutationObserver(stay).observe(d, { childList: true, subtree: true });
      run();
    };
    if (d.readyState === "loading") d.addEventListener("DOMContentLoaded", go);
    else go();
  };

  // ---- looking at a version -------------------------------------------------------

  function look(preview: string) {
    const [key, version, secret] = preview.split(":");
    const start = sessionStorage.openrev_preview_at || location.href;
    const open = (next: string) => {
      const href = withLink(new URL(start), `openrev_test=${[key, next, secret].filter(Boolean).join(":")}`);
      // The same address but for what's after the # doesn't load the page again.
      if (href.split("#")[0] === location.href.split("#")[0]) {
        history.replaceState(history.state, "", href);
        location.reload();
      } else location.href = href;
    };
    const close = () => {
      ["openrev_preview", "openrev_preview_at", "openrev_jumps", "openrev_tries"].forEach((name) => sessionStorage.removeItem(name));
      if (w.name.startsWith("openrev-")) w.close();
      location.href = start;
    };
    const result = h("p", { class: "small", role: "status" }, "This look at the page isn't counted.");
    bar.append(
      h("div", { class: "row" }, h("b", { class: "grow" }, "You're looking at a test"), ...[["original", "Original"], ["new", "New version"]].map(([name, label]) => button(label, () => open(name), { "aria-pressed": String(name === version) })), mover(), button("Close", close)),
      result,
    );
    const size = (Object.keys(SIZES) as Size[]).find((name) => w.name === `openrev-${name}`);
    if (!size || version !== "new") return;
    result.textContent = "Checking for 5 seconds whether the change is there and stays…";
    setTimeout(async () => {
      const live = (await t!.data) as { tests?: { key: string; changes?: Changes }[] } | undefined;
      const changes = live?.tests?.find((test) => test.key === key)?.changes;
      // Only a text can be what React minds. Errors that the page has anyway aren't about this test.
      const texts = changes && "parts" in changes ? changes.parts.filter((part) => part.is === "text") : [];
      const wide = w.innerWidth >= 1000;
      const errors = t!.errors ?? [];
      const drawn = texts.some((part) => part.at.some((place) => isReact(find(place))));
      const tries = Number(sessionStorage.openrev_tries || 0);
      let problem: string | null = null;
      if (size === "phone" ? w.innerWidth > 600 : !wide) problem = SMALL_WINDOW;
      else if (texts.length && errors.some((message) => MINDS.test(message)))
        problem = "This page is drawn by React, and React minds when a text changes before it starts: it reports an error and draws the page again. Hide or show parts instead, use a second page, or let your developer build the new version with OpenRev's function for tests.";
      else if (!t!.found) problem = "The change isn't there, or it didn't stay. The page may have changed since, or it draws this part in another way at this size.";
      else if (drawn && t!.early === false) {
        // React was first. A visitor whose files come faster could still see it mind.
        if (tries < 3) {
          sessionStorage.openrev_tries = tries + 1;
          return open("new");
        }
        problem = "This page is drawn by React, and it was always faster than the check. So nobody can say whether it minds the change. Try again, or let your developer build the new version.";
      }
      sessionStorage.removeItem("openrev_tries");
      const canonical = d.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href;
      const pageOf = (address: string) => address.split(/[?#]/)[0];
      const note = changes && "page" in changes && (!canonical || pageOf(canonical) !== pageOf(start)) ? "Search engines may show this page too. Give it a canonical link to the first page." : undefined;
      result.className = problem ? "bad" : "good";
      result.textContent = problem ?? `The change is there, and it stays. ${note ?? "You can close this window."}`;
      const answer: Checked = { preview, size, problem, ...(note ? { note } : {}) };
      new BroadcastChannel(CHANNEL).postMessage(answer);
    }, STAY_MS);
  }

  // ---- changing the page ----------------------------------------------------------

  /** The way to an element, as heatmaps note it. Null when it can't be changed. */
  function placeOf(el: Element): string | null {
    let steps = "";
    for (let e: Element | null = el; e; e = e.parentElement) {
      const id = e.getAttribute("id") ?? "";
      let from = "";
      if (e === d.body) from = "body";
      // An id with a long number can be another one tomorrow.
      else if (/^[A-Za-z][\w-]{0,60}$/.test(id) && !/\d{3}/.test(id) && d.getElementById(id) === e && d.querySelectorAll(`[id="${id}"]`).length === 1) from = `#${id}`;
      if (from) return isPlace(from + steps) && find(from + steps) === el ? from + steps : null;
      let n = 1;
      for (let before = e.previousElementSibling; before; before = before.previousElementSibling) if (before.localName === e.localName) n++;
      steps = `>${e.localName}:nth-of-type(${n})${steps}`;
    }
    return null;
  }

  function edit(key: string) {
    let saved: EditAnswer | null = null;
    let parts: PartChange[] = [];
    let page: string | null = null;
    let run = changing(parts, true, 0);
    let panel: HTMLElement | null = null;
    let message = "";
    let bad = false;
    let busy = false;
    let dirty = false;
    /** How often something was changed: an answer of the server is about what it was asked for, not about what came after. */
    let edits = 0;
    /** Clicks reach the page: to close a cookie banner, or to open a menu. */
    let using = false;
    const checks: Partial<Record<Size, Checked>> = {};

    async function call(body: Omit<EditRequest, "key">): Promise<EditAnswer> {
      const res = await fetch(`${t!.base}/api/tests/${t!.website}/edit`, { method: "POST", credentials: "omit", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ key, ...body }) });
      const answer = (await res.json().catch(() => null)) as (EditAnswer & { error?: string }) | null;
      if (!res.ok || !answer) throw new Error(answer?.error ?? "The server didn't answer. Try again");
      return answer;
    }
    const changes = (): Changes | null => (page !== null ? { page } : parts.length ? { parts } : null);

    /** Shows the page with what's changed so far. */
    function show() {
      takeBack(run);
      run = changing(parts, true, 1000);
      change(run);
    }
    function changed() {
      dirty = true;
      edits++;
      checks.phone = checks.laptop = undefined;
      message = "";
      show();
      draw();
    }

    async function save(): Promise<boolean> {
      if (!dirty) return true;
      busy = true;
      draw();
      const before = edits;
      try {
        const next = changes();
        saved = await call({ changes: next && cleanChanges(next) });
        dirty = edits !== before;
        bad = false;
        message = dirty ? "Saved, but without what you've changed since. Save again." : "Saved. Now look at it in both sizes: a test can only start when the change was found in both.";
      } catch (err) {
        [message, bad] = [(err as Error).message, true];
      }
      busy = false;
      draw();
      return !dirty;
    }

    async function open(size: Size) {
      if (t!.waits === false) {
        [message, bad] = [OLD_LINE, true];
        return draw();
      }
      const { width, height } = SIZES[size];
      // Right at the click, or the browser doesn't allow the window. The page comes once it's saved.
      const win = w.open("about:blank", `openrev-${size}`, `popup,width=${width},height=${height}`);
      if (!win) {
        [message, bad] = ["Your browser didn't open the window. Allow this website to open windows, and try again", true];
        return draw();
      }
      if (!(await save()) || !saved) return win.close();
      checks[size] = undefined;
      win.location.href = withLink(new URL(location.href), `openrev_test=${saved.preview}`);
      message = `Checking in the ${size} window…`;
      draw();
    }
    new BroadcastChannel(CHANNEL).addEventListener("message", (e: MessageEvent<Checked>) => {
      if (dirty || !saved || e.data.preview !== saved.preview) return;
      checks[e.data.size] = e.data;
      [message, bad] = [e.data.problem ?? e.data.note ?? "", !!e.data.problem];
      if (!checks.phone || !checks.laptop || checks.phone.problem || checks.laptop.problem) return draw();
      const before = edits;
      call({ checked: saved.changes! })
        .then((answer) => {
          if (edits !== before) return;
          saved = answer;
          message = `It works in both sizes. Go back to OpenRev to start the test. ${e.data.note ?? ""}`.trim();
        })
        .catch((err: Error) => ([message, bad] = [err.message, true]))
        .finally(draw);
    });

    const nameOf = (part: PartChange) =>
      part.is === "text" ? `“${short(part.was)}” → “${short(part.to!)}”` : part.is === "picture" ? `Picture → ${short(part.to!)}` : `${part.is === "hide" ? "Hidden" : "Shown"}: ${short(part.was) || "a part without text"}`;

    function draw() {
      const state = (size: Size) => (checks[size] ? (checks[size].problem ? " ✗" : " ✓") : saved?.checked && !dirty ? " ✓" : "");
      const list = parts.map((part) =>
        h(
          "li",
          {},
          h("span", {}, nameOf(part), part.at.length > 1 && h("span", { class: "small" }, ` in ${part.at.length} places`)),
          button("Remove", () => {
            parts = parts.filter((other) => other !== part);
            changed();
          }),
        ),
      );
      bar.replaceChildren(
        h(
          "div",
          { class: "row" },
          h("div", { class: "grow" }, h("b", {}, saved ? `Changing: ${saved.name}` : "OpenRev"), h("div", { class: "small" }, using ? "Open or close what's in the way. Links and forms do nothing. Then go back to changing." : page === null ? "Click a text, a picture or a part of the page." : `Half of the visitors go to ${page}.`)),
          mover(),
          ...([["Change the page", false], ["Use the page", true]] as const).map(([label, on]) =>
            button(label, () => {
              using = on;
              close();
              draw();
            }, { "aria-pressed": String(using === on), disabled: page !== null }),
          ),
          button("Hidden parts", pickHidden, { disabled: page !== null }),
          button("Second page", pickPage),
          button(`Phone${state("phone")}`, () => void open("phone"), { disabled: busy || !changes() }),
          button(`Laptop${state("laptop")}`, () => void open("laptop"), { disabled: busy || !changes() }),
          button(busy ? "Saving…" : dirty ? "Save" : "Saved", () => void save(), { class: "main", disabled: busy || !dirty }),
        ),
        h("ul", {}, ...list),
        h("p", { class: bad ? "bad" : "small", role: "status" }, message),
      );
    }

    // ---- the panel at the side ------------------------------------------------------

    function close() {
      panel?.remove();
      panel = null;
      box.style.display = "none";
    }
    function side(title: string, ...children: Child[]) {
      panel?.remove();
      panel = h("div", { class: "panel", role: "dialog", "aria-label": title }, h("b", {}, title), ...children);
      all.append(panel);
      panel.querySelector<HTMLElement>("textarea,input,button")?.focus();
    }
    function outline(el: Element) {
      const at = el.getBoundingClientRect();
      Object.assign(box.style, { display: "block", left: `${at.left}px`, top: `${at.top}px`, width: `${at.width}px`, height: `${at.height}px` });
    }
    const without = (is: PartChange["is"][], place: string, n?: number, from = parts) => from.filter((part) => !(is.includes(part.is) && part.at.includes(place) && (n === undefined || (part.n ?? 0) === n)));

    function pick(el: Element) {
      // As it was: that's what visitors will be compared with.
      takeBack(run);
      const place = placeOf(el);
      const texts = place ? textsOf(el).map((node) => squash(dataOf(node))) : [];
      const start = place ? startOf(el) : "";
      const src = el.localName === "img" ? el.getAttribute("src") : null;
      const same = Array.from(d.querySelectorAll(el.localName)).filter((other) => other !== el);
      const places = texts.map((was, n) =>
        same
          .filter((other) => textsOf(other)[n] && squash(dataOf(textsOf(other)[n])) === was)
          .map(placeOf)
          // One that has a change of its own keeps it.
          .filter((other): other is string => !!other && !parts.some((part) => part.is === "text" && (part.n ?? 0) === n && part.at.includes(other) && !part.at.includes(place!))),
      );
      show();
      outline(el);
      const around = el.parentElement && el.parentElement !== d.body && el.parentElement !== d.documentElement ? el.parentElement : null;
      const wider = around && button("Choose what's around it", () => pick(around));
      if (!place) return side("This part can't be changed", h("p", { class: "small" }, "It's code, a field, or too deep in the page."), h("div", { class: "row" }, wider, button("Close", close)));

      const fields = texts.map((was, n) => {
        const now = parts.find((part) => part.is === "text" && part.at.includes(place) && (part.n ?? 0) === n);
        const others = places[n];
        const input = h("textarea", { value: now?.to ?? was, maxLength: 1000, "aria-label": "The new text" });
        const all = h("input", { type: "checkbox", checked: now ? now.at.length > 1 : others.length < MAX_PLACES });
        return { was, n, others: others.slice(0, MAX_PLACES - 1), total: others.length, input, all };
      });
      const address = src !== null ? h("input", { type: "text", value: parts.find((part) => part.is === "picture" && part.at.includes(place))?.to ?? src, "aria-label": "The address of the new picture" }) : null;
      const problem = h("p", { class: "bad", role: "alert" });
      const done = () => {
        let next = parts;
        const put = (part: PartChange) => {
          next = without([part.is], place, part.n ?? 0, next);
          if (part.to !== part.was) next = [...next, part];
        };
        for (const { was, n, others, input, all } of fields) put({ is: "text", at: [place, ...(all.checked ? others : [])], was, to: squash(input.value), ...(n ? { n } : {}) });
        if (address) put({ is: "picture", at: [place], was: src!, to: address.value.trim() });
        try {
          if (next.length) cleanChanges({ parts: next });
          if (address && !pictureAddress(address.value.trim(), src!, location.href)) throw new Error("Use a picture from your website, or from where the picture is now, with https");
        } catch (err) {
          problem.textContent = (err as Error).message.replace(/^Change \d+:? ?/, "");
          return;
        }
        parts = next;
        page = null;
        close();
        changed();
      };
      side(
        address ? "Picture" : fields.length ? "Text" : "Part of the page",
        ...fields.map((field) => h("div", {}, h("label", {}, field.input), field.others.length > 0 && h("label", { class: "small" }, field.all, field.total > field.others.length ? ` Also in ${field.others.length} of the ${field.total} other places with the same text. A test can change ${MAX_PLACES}.` : ` Also in the ${field.total} other place${field.total > 1 ? "s" : ""} with the same text`))),
        address && h("label", {}, "Its address", address),
        address && h("p", { class: "small" }, "From your website, or from where the picture is now."),
        problem,
        h(
          "div",
          { class: "row" },
          (fields.length > 0 || address) && button("Change", done, { class: "main" }),
          button("Hide it", () => {
            parts = [...without(["hide", "show"], place), { is: "hide", at: [place], was: start }];
            page = null;
            close();
            changed();
          }),
          wider,
          button("Cancel", close),
        ),
      );
    }

    function pickHidden() {
      const hidden: Element[] = [];
      const walk = (el: Element) => {
        for (const child of Array.from(el.children)) {
          if (hidden.length >= 30) return;
          if (child === host || !mayChange(child.localName)) continue;
          if (getComputedStyle(child).display === "none") {
            if (startOf(child) || child.querySelector("img")) hidden.push(child);
          } else walk(child);
        }
      };
      takeBack(run);
      walk(d.body);
      const found = hidden.map((el) => ({ place: placeOf(el), was: startOf(el) })).filter((one): one is { place: string; was: string } => !!one.place);
      show();
      side(
        "Hidden parts",
        h("p", { class: "small" }, found.length ? "The new version can show one of them. Everybody else goes on not seeing it." : "This page has none. Build the part in your website builder, hide it there, and come back."),
        h("ul", {}, ...found.map(({ place, was }) => h("li", {}, h("span", {}, short(was) || "A part without text"), button("Show", () => {
          parts = [...without(["hide", "show"], place), { is: "show", at: [place], was }];
          page = null;
          close();
          changed();
        })))),
        button("Close", close),
      );
    }

    function pickPage() {
      const input = h("input", { type: "text", value: page ?? "", placeholder: "/pricing-b", "aria-label": "The path of the second page" });
      const problem = h("p", { class: "bad", role: "alert" });
      side(
        "Second page",
        h("p", { class: "small" }, "Half of the visitors are sent to another page of your website instead. Build that page first. It replaces the changes on this one."),
        input,
        h("p", { class: "small" }, "Tell search engines that it's a copy: give it a canonical link to this page. While the test runs, keep both pages. If you want to delete or redirect the second one, stop the test first."),
        problem,
        h(
          "div",
          { class: "row" },
          button("Use this page", () => {
            const next = input.value.trim();
            try {
              cleanChanges({ page: next });
              if (next === location.pathname) throw new Error("That's this page");
            } catch (err) {
              problem.textContent = (err as Error).message;
              return;
            }
            [page, parts] = [next, []];
            close();
            changed();
          }, { class: "main" }),
          page !== null && button("Take it away", () => {
            page = null;
            close();
            changed();
          }),
          button("Cancel", close),
        ),
      );
    }

    // ---- pointing ---------------------------------------------------------------------

    /** The page does nothing while it's being changed: a click on a link must not leave it. */
    const catchAll = (e: Event) => {
      if (e.target === host || !saved) return;
      if (using) {
        // The page gets the click, so that a menu made of links opens. Only what would leave the page doesn't happen.
        const link = e.composedPath().find((el): el is HTMLAnchorElement => el instanceof Element && el.matches("a[href],area[href]"));
        const away = link && String(link.getAttribute("href")).charAt(0) !== "#";
        if (e.type === "submit" || (away && /click$/.test(e.type))) e.preventDefault();
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type === "click" && page === null && e.target instanceof Element && e.target !== d.documentElement && e.target !== d.body) {
        const { clientX, clientY } = e as MouseEvent;
        // Often an empty link lies over a whole card. They mean the text or picture they see through it.
        const seen = d.elementsFromPoint(clientX, clientY).find((el) => el.localName === "img" || (textsOf(el).length && getComputedStyle(el).opacity !== "0"));
        const el = textsOf(e.target).length ? e.target : (seen ?? e.target);
        // A drawing counts as one thing.
        pick(el instanceof SVGElement ? (el.closest("svg")?.parentElement ?? d.body) : el);
      }
    };
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click", "auxclick", "dblclick", "submit"]) w.addEventListener(type, catchAll, { capture: true, passive: false });
    w.addEventListener("mousemove", (e) => !panel && !using && saved && page === null && (e.target instanceof Element && e.target !== host && e.target !== d.body && e.target !== d.documentElement ? outline(e.target) : (box.style.display = "none")), true);
    w.addEventListener("keydown", (e) => e.key === "Escape" && close(), true);
    w.addEventListener("beforeunload", (e) => dirty && e.preventDefault());

    message = "Loading…";
    draw();
    call({})
      .then((answer) => {
        saved = answer;
        if (answer.changes && "page" in answer.changes) page = answer.changes.page;
        else parts = answer.changes?.parts ?? [];
        [message, bad] = t!.waits === false ? [OLD_LINE, true] : ["", false];
        show();
        watch(() => change(run), true);
      })
      .catch((err: Error) => ([message, bad] = [err.message, true]))
      .finally(draw);
  }

  begin(() => (key ? edit(key) : look(t.preview!)));
})();
