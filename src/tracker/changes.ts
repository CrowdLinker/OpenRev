/**
 * Puts the changes of a test on a page, and takes them back. The same code for visitors (tests-head.ts) and for the owner
 * who makes them (tests-edit.ts), so that a preview is what visitors get.
 */
import { isPlace, mayChange, pictureAddress, squash, START, type PartChange } from "../shared/test-changes";

const d = document;

export interface Changing {
  parts: PartChange[];
  /** This visitor gets the changes. */
  on: boolean;
  /** What puts the page back. */
  undo: (() => void)[];
  /** How many changes are left: a page can fight back and set its text again whenever it changes. Then it has its way. */
  left: number;
}

export function find(place: string): Element | null {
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

/** The pieces of text right in an element. */
export const textsOf = (el: Element) => Array.from(el.childNodes).filter((n) => n.nodeType === 3 && squash((n as Text).data)) as Text[];

/** How the text of a part begins. */
export function startOf(el: Element): string {
  const walker = d.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let text = "";
  while (squash(text).length < START && walker.nextNode()) text += " " + (walker.currentNode as Text).data;
  return squash(text).slice(0, START).trim();
}

/** Elements and texts that were what the owner had seen, and what they became. */
const known = new WeakMap<Node, string>();

/** Whether a part is there as the owner saw it. Then this puts the change in place. */
function match(part: PartChange, place: string): ((run: Changing) => void) | null {
  const el = find(place);
  if (!el) return null;
  const to = part.to || "";
  if (part.is === "text") {
    const node = textsOf(el)[part.n || 0];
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

/** Changes what's there. Whether every part was found, and was as the owner had seen it. */
export function change(run: Changing): boolean {
  // First look at all of them, then change: one part can be inside another.
  const found = run.parts.map((part) => part.at.map((place) => match(part, place)).filter((put): put is (run: Changing) => void => !!put));
  if (run.on && run.left > 0) {
    const before = run.undo.length;
    for (const places of found) for (const put of places) put(run);
    run.left -= run.undo.length - before;
  }
  return found.every((places) => places.length);
}

export const takeBack = (run: Changing) => run.undo.splice(0).reverse().forEach((undo) => undo());

/** Runs whenever the page changes, before that's painted. */
export const watch = (look: () => void) => new MutationObserver(look).observe(d, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["src", "srcset"] });

/** React has taken this element over. */
export const isReact = (el: Element | null) => !!el && Object.keys(el).some((key) => key.startsWith("__react"));
