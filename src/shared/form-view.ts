/**
 * Draws a form: on a website (src/tracker/forms.ts) and in the editor's preview. In a shadow root, so that the page's
 * styles and the form's don't touch each other. Made of elements, never of HTML text: what an owner writes can't become
 * code on their website, and pages with a strict Content Security Policy or Trusted Types allow it.
 *
 * It's a part of script.forms.js, which has to stay under 6 KB (tests/tracker-size.test.ts).
 */
import type { Paint } from "./form-colors";
import { FORM_MARK } from "./form-mark";
import { OTHER_OPTION, type FormConfig, type Question } from "./forms";

export interface GivenAnswer {
  q: string;
  choices?: string[];
  score?: number;
  text?: string;
}

/** A form as the website gets it: with its colours (form-colors.ts). */
export type ShownForm = Pick<FormConfig, "questions" | "words" | "look"> & { paint: Paint };

export interface FormView {
  host: HTMLElement;
  /** Takes it away. `quiet`: nobody closed it, so nothing is said about it. */
  close: (quiet?: boolean) => void;
  /** The visitor answered something, or began to. */
  touched: () => boolean;
  /** What was answered so far, with "Next" pressed. */
  answers: () => GivenAnswer[];
}

export interface ViewOptions {
  parent: Element;
  /** The visitor opened it: it takes the focus. */
  focus?: boolean;
  nonce?: string;
  /** Begins at this question. The number of questions: at the thank-you. */
  step?: number;
  /** In the editor: inside `parent`, as on a big or a small screen. */
  preview?: "wide" | "phone";
  /** The visitor got to the end. `trap` is what a program wrote where people see nothing. */
  done: (answers: GivenAnswer[], trap: string) => void;
  closed: () => void;
}

/** a: the owner's colour, b: for areas, i: on those, c: the card, t: text, m: less important, l: lines, h: under the mouse. */
const LIGHT = "--c:#fff;--t:#18181b;--m:#52525b;--l:#8a8a93;--h:#f4f4f5;--s:light;";
const DARK = "--c:#1c1c1f;--t:#f4f4f5;--m:#b0b0b8;--l:#7d7d87;--h:#2a2a2f;--s:dark;";
const CSS =
  // The page's own rules for the host lose against these, also those with !important.
  ":host{all:initial!important;display:block!important;position:fixed!important;z-index:2147483647!important;inset:0!important;pointer-events:none!important}" +
  "*{box-sizing:border-box;margin:0;font:inherit;color:inherit}" +
  "dialog{position:absolute;inset:0;width:100%;height:100%;max-width:none;max-height:none;border:0;background:none;display:flex;align-items:flex-end;justify-content:flex-end;padding:20px;font:16px/1.45 system-ui,sans-serif;color:var(--t);color-scheme:var(--s)}" +
  ".left{justify-content:flex-start}" +
  ".full{align-items:center;justify-content:center;background:rgba(0,0,0,.55);pointer-events:auto}" +
  ".c{position:relative;display:flex;flex-direction:column;width:360px;max-width:100%;max-height:100%;background:var(--c);border:1px solid rgba(128,128,128,.3);border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.25);pointer-events:auto;overflow:hidden;overflow-wrap:anywhere;text-align:start;outline:0!important}" +
  ".full .c{width:520px}" +
  ".p{height:4px;flex:none;background:var(--h)}.p i{display:block;height:100%;background:var(--b)}" +
  "form,.y{display:flex;flex-direction:column;gap:14px;padding:20px;overflow:auto;overscroll-behavior:contain}" +
  ".y{padding:32px 20px;align-items:center;text-align:center;font-weight:600}.y .v{color:var(--a)}" +
  "h2{font-size:17px;line-height:1.35;font-weight:600;padding-inline-end:36px}" +
  ".n,.e,.r{color:var(--m);font-size:14px}.n{margin-top:-8px}" +
  ".v{display:block;width:44px;font-size:34px;line-height:44px;text-align:center;font-weight:400}" +
  "button{cursor:pointer;border:0;background:none;border-radius:10px;color:var(--m)}button:hover,label:hover{background:var(--h)}" +
  ".x{position:absolute;top:8px;inset-inline-end:8px}.x .v{font-size:26px}" +
  ":focus-visible,.s label:has(:focus-visible),.k label:has(:focus-visible){outline:2px solid var(--a);outline-offset:2px}" +
  "label{position:relative;cursor:pointer;border:1px solid var(--l);border-radius:10px}" +
  ".o,.k{display:grid;gap:8px}" +
  ".o label{display:flex;gap:10px;align-items:center;padding:10px 12px}" +
  ".o .on{border-color:var(--a);box-shadow:inset 0 0 0 1px var(--a)}" +
  ".o input[type]{flex:none;width:18px;height:18px;accent-color:var(--a)}" +
  ".f{width:100%;padding:10px 12px;border:1px solid var(--l);border-radius:10px;background:none;resize:vertical}" +
  ".s{display:flex;justify-content:center}.s label{border:0;background:none;color:var(--l)}.s .on{color:var(--a)}" +
  ".k{grid-template-columns:repeat(11,1fr);gap:4px}.k label{display:grid;place-items:center;height:40px}.k .on{background:var(--b);border-color:var(--a);color:var(--i);font-weight:600}" +
  ".s input,.k input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}" +
  ".e,.b{display:flex;justify-content:space-between;gap:12px}.e :last-child{text-align:end}.b{justify-content:flex-end}" +
  ".b button{min-height:44px;padding:8px 18px}.b .g{background:var(--b);color:var(--i);font-weight:600}.g:disabled{opacity:.45;cursor:default}" +
  ".r{padding:0 20px 14px;text-align:center}div:empty{display:none}" +
  ".z{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}" +
  "@media(prefers-reduced-motion:no-preference){.c{animation:u .25s ease-out}@keyframes u{from{opacity:0;transform:translateY(16px)}}}" +
  "@media(forced-colors:active){.on{outline:3px solid Highlight}}";
/** A sheet at the bottom. Room below for the bar that phones have there. */
const PHONE = "dialog,.full{padding:0;align-items:flex-end}.c,.full .c{width:100%;max-height:85%;border-radius:18px 18px 0 0;padding-bottom:env(safe-area-inset-bottom)}.k{grid-template-columns:repeat(6,1fr)}.k label{height:44px}.b .g{flex:1}";

type Child = Node | string | null | false | undefined;
function fill<E extends Element>(e: E, ...children: Child[]): E {
  e.textContent = "";
  for (const child of children) if (child) e.append(child);
  return e;
}
function el<K extends keyof HTMLElementTagNameMap>(name: K, attributes: Record<string, string | number | undefined>, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(name);
  for (const key in attributes) if (attributes[key] !== undefined) e.setAttribute(key, attributes[key] as string);
  return fill(e, ...children);
}
/** A character instead of a drawing: the file has to stay small. Screen readers skip it. */
const sign = (text: string) => el("span", { class: "v", "aria-hidden": "true" }, text);
const words = (long?: boolean, label?: string) => el(long ? "textarea" : "input", { class: "f", rows: 4, maxlength: 2000, dir: "auto", autocomplete: "off", "aria-labelledby": label ? undefined : "t", "aria-describedby": "h", "aria-label": label });

/** The part of a question that's answered, and what's in it: null while there's no answer. */
function fields(q: Question, other: string, changed: () => void): [Child[], () => GivenAnswer | null] {
  if (q.type === "short" || q.type === "long") {
    const field = words(q.type === "long");
    field.oninput = changed;
    return [[field], () => (field.value.trim() ? { q: q.id, text: field.value } : null)];
  }
  const choice = q.type === "one" || q.type === "many";
  const stars = q.type === "stars";
  let values = q.options;
  if (q.shuffle) values = values.map((o) => [Math.random(), o] as const).sort((a, b) => a[0] - b[0]).map((o) => o[1]);
  if (q.other) values = values.concat({ id: OTHER_OPTION, label: other });
  if (!choice) values = Array.from({ length: stars ? 5 : 11 }, (_, i) => ({ id: "", label: `${stars ? i + 1 : i}` }));
  const inputs: HTMLInputElement[] = [];
  const labels = values.map((v, i) => {
    // "4 / 5" needs no language.
    inputs[i] = el("input", { type: q.type === "many" ? "checkbox" : "radio", name: "o", "aria-label": stars ? `${v.label} / 5` : undefined });
    return el("label", {}, inputs[i], stars ? sign("☆") : el("span", {}, v.label));
  });
  const picked = () => inputs.findIndex((i) => i.checked);
  const color = (upTo = picked()) =>
    labels.forEach((l, i) => {
      const on = l.classList.toggle("on", stars ? i <= upTo : inputs[i].checked);
      // Not only another colour.
      if (stars) l.lastChild!.textContent = on ? "★" : "☆";
    });
  const group = el("div", { class: choice ? "o" : stars ? "s" : "k", role: q.type === "many" ? "group" : "radiogroup", "aria-labelledby": "t", "aria-describedby": "h e" }, ...labels);
  // Beside "Other", only while it's picked.
  const more = words(false, other);
  const extra = el("div", {});
  group.onchange = () => {
    if (q.other && inputs[inputs.length - 1].checked !== more.isConnected) {
      fill(extra, !more.isConnected && more);
      // With the arrow keys someone may only be passing by.
      if (more.isConnected && !group.querySelector(":focus-visible")) more.focus();
    }
    color();
    changed();
  };
  if (stars) {
    labels.forEach((l, i) => (l.onmouseenter = () => color(i)));
    group.onmouseleave = () => color();
  }
  return [
    [group, q.other && extra, (q.low || q.high) && el("div", { class: "e", id: "e" }, el("span", {}, q.low), el("span", {}, q.high))],
    () => {
      const at = picked();
      if (at < 0) return null;
      if (!choice) return { q: q.id, score: +values[at].label };
      return { q: q.id, choices: values.filter((_, i) => inputs[i].checked).map((v) => v.id), text: more.isConnected ? more.value : undefined };
    },
  ];
}

export function showForm({ words: say, look, questions, paint }: ShownForm, options: ViewOptions): FormView {
  const { preview, step = 0 } = options;
  const doc = document;
  const full = look.shape === "full";
  // The recorder leaves out what has this mark. An open root: with a closed one it would hide all text on the page.
  const host = el("div", { [FORM_MARK]: "", "data-openrev-block": "" });
  const root = host.attachShadow({ mode: "open" });
  const [light, dark] = [paint.light, paint.dark].map(([a, b, i], n) => `:host{${n ? DARK : LIGHT}--a:${a};--b:${b};--i:${i}}`);
  const css =
    CSS +
    (look.theme === "dark" ? dark : light) +
    (look.theme === "auto" ? `@media(prefers-color-scheme:dark){${dark}}` : "") +
    (preview ? ":host{position:absolute!important;z-index:1!important}" + (preview === "phone" ? PHONE : "") : `@media(max-width:520px){${PHONE}}`);
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
  } catch {
    // Safari before 16.4. The nonce is for pages with a strict policy.
    const style = el("style", {}, css);
    style.nonce = options.nonce || "";
    root.append(style);
  }

  const given: Record<string, GivenAnswer> = {};
  const list = () => questions.map((q) => given[q.id]).filter(Boolean);
  const before = doc.activeElement as HTMLElement | null;
  let touched = false;
  let over = false;
  const end = new AbortController();

  // Nobody sees it, and the keyboard and screen readers skip it. Programs fill in everything.
  const trap = el("input", { name: "website", tabindex: -1, autocomplete: "off" });
  const card = el("div", { class: "c", tabindex: -1, dir: "auto" });
  const dialog = el("dialog", { class: full ? "full" : look.side, "aria-labelledby": "t" }, card);
  // A screen reader hears of a card that opened by itself without being pulled into it.
  const news = el("div", { class: "z", "aria-live": "polite" });
  root.append(dialog, news);

  const close = (quiet?: boolean) => {
    if (over) return;
    over = true;
    const back = root.activeElement;
    host.remove();
    end.abort();
    if (back && before) before.focus({ preventScroll: true });
    if (!quiet) options.closed();
  };
  function onKey(e: KeyboardEvent) {
    if (over || e.key !== "Escape" || !(full || root.activeElement || doc.activeElement === doc.body)) return;
    // The browser would close the dialog itself, and nothing else.
    e.preventDefault();
    e.stopPropagation();
    close();
  }

  function draw(at: number, focus?: boolean) {
    const q = questions[at];
    const x = el("button", { class: "x", type: "button", "aria-label": say.close }, sign("×"));
    x.onclick = () => close();
    const credit = look.credit && el("p", { class: "r" }, "Made with OpenRev");
    if (!q) {
      fill(card, el("div", { class: "y", role: "status" }, sign("✓"), el("p", { id: "t" }, say.thanks)), x, credit);
      if (focus) card.focus({ preventScroll: true });
      if (!preview) setTimeout(close, 4000, true);
      return;
    }
    const next = (answer?: GivenAnswer | null) => {
      if (answer) given[q.id] = answer;
      touched = true;
      if (at + 1 === questions.length) options.done(list(), trap.value);
      draw(at + 1, true);
    };
    const go = el("button", { class: "g", disabled: "" }, at + 1 < questions.length ? say.next : say.send);
    const [body, read] = fields(q, say.other, () => {
      touched = true;
      go.disabled = !read();
    });
    const skip = q.optional && el("button", { type: "button" }, say.skip);
    if (skip) skip.onclick = () => next();
    const page = el("form", { novalidate: "" }, el("h2", { id: "t" }, q.title), q.hint && el("p", { class: "n", id: "h" }, q.hint), ...body, el("div", { class: "z", "aria-hidden": "true" }, trap), el("div", { class: "b" }, skip, go));
    page.onsubmit = (e) => {
      e.preventDefault();
      if (read()) next(read());
    };
    const done = el("i", {});
    done.style.width = `${((at + 1) / questions.length) * 100}%`;
    fill(card, questions.length > 1 && el("div", { class: "p", role: "img", "aria-label": `${at + 1} / ${questions.length}` }, done), page, x, credit);
    if (focus) page.querySelector<HTMLElement>("input,textarea")!.focus({ preventScroll: true });
  }

  // What's typed or clicked here isn't meant for the page: its shortcuts, or a menu that closes on any click.
  for (const type of ["keydown", "keyup", "keypress", "click", "mousedown", "pointerdown", "touchstart", "input"]) host.addEventListener(type, (e) => e.stopPropagation(), { passive: true });

  options.parent.append(host);
  // Over the whole page, nothing behind it can be reached: the browser sees to that.
  if (full && !preview) dialog.showModal();
  else dialog.setAttribute("open", "");
  draw(step, options.focus);
  if (!preview) {
    const { signal } = end;
    doc.addEventListener("keydown", onKey, { capture: true, signal });
    // On a phone, the keyboard comes up over the bottom of the page.
    const v = window.visualViewport;
    if (v) v.addEventListener("resize", () => (dialog.style.height = v.height < innerHeight - 1 ? `${v.height + v.offsetTop}px` : ""), { signal });
    // It has the page to itself, but nobody asked for a field.
    if (full && !options.focus) card.focus();
    else if (!options.focus) setTimeout(() => (news.textContent = questions[step] && questions[step].title), 300);
  }
  return { host, close, touched: () => touched, answers: list };
}
