/**
 * Puts the changes of a test on a page, and takes them back. The same code for visitors (tests-head.ts) and for the owner
 * who makes them (tests-edit.ts), so that a preview is what visitors get.
 */
import { codeIn, isPlace, mayChange, pictureAddress, squash, START, type PartChange } from "../shared/test-changes";

const d = document;

export interface Changing {
  parts: PartChange[];
  /** This visitor gets the changes. */
  on: boolean;
  /** What puts the page back. */
  undo: (() => void)[];
  /** How many changes are left: a page can fight back and set its text again whenever it changes. Then it has its way. */
  left: number;
  /** Texts and pictures as this test changed them: what's there now, what was, and by which change. */
  known: WeakMap<Node, [now: string, was: string, part: PartChange]>;
  /** Elements to hide or show that were what the owner had seen, and the change that found them. */
  met: WeakMap<Node, PartChange>;
  /** Only the start of a tested text has arrived. The page stays hidden, or that would be seen before the new one. */
  arriving?: boolean;
}

export const changing = (parts: PartChange[], on: boolean, left: number): Changing => ({ parts, on, undo: [], left, known: new WeakMap(), met: new WeakMap() });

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

const data = Object.getOwnPropertyDescriptor(CharacterData.prototype, "data")!;
/** What a text really says: see `cover`. */
export const dataOf = (node: Node): string => data.get!.call(node);

/**
 * React takes over pages that a server has drawn. It then reads each text once, and when it isn't what it expects, it
 * reports an error and draws the page again. So while React is at work there, texts that a test changed say what they said
 * before, but only to scripts that ask for exactly this text or its element. People see the new text, and recordings have
 * it. It's over when someone sets the text, and for all of them 5 seconds after the page has loaded.
 *
 * Anyone else gets the new text: a script that splits a headline into letters writes back what it has read. Vue needs none
 * of this. It says once in the console that a text was another one, and goes on.
 */
let covers: (() => void)[] | null = d.readyState === "complete" ? null : [];
addEventListener("load", () =>
  setTimeout(() => {
    (covers || []).forEach((uncover) => uncover());
    covers = null;
  }, 5000),
);
/**
 * React marks where it draws before it reads the first text, even the whole document. Null there: it was taken away again.
 * Without anything left to do, it has read all of them. If a version of React doesn't say that, it's until the 5 seconds.
 */
function isTaken(node: Node | null): boolean {
  for (; node; node = node.parentNode)
    for (const key of Object.keys(node))
      if (/^__reactContainer/.test(key)) {
        const root = (node as unknown as Record<string, { stateNode?: { pendingLanes?: number } } | null>)[key];
        return !!root && root.stateNode?.pendingLanes !== 0;
      }
  return false;
}
function cover(node: Node, names: ("data" | "nodeValue" | "textContent")[], get: () => string) {
  if (!covers) return;
  const own = node as Text;
  const uncover = () => names.forEach((name) => delete (own as Partial<Text>)[name]);
  for (const name of names)
    Object.defineProperty(own, name, {
      configurable: true,
      get,
      set(value) {
        uncover();
        own[name] = value;
      },
    });
  covers.push(uncover);
}

/** The pieces of text right in an element. */
export const textsOf = (el: Element) => Array.from(el.childNodes).filter((n) => n.nodeType === 3 && squash(dataOf(n))) as Text[];

/** How the text of a part begins, without what a test changed in it. */
export function startOf(el: Element, known?: Changing["known"]): string {
  const walker = d.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let text = "";
  while (squash(text).length < START && walker.nextNode()) {
    const now = dataOf(walker.currentNode);
    const mine = known && known.get(walker.currentNode);
    text += " " + (mine && mine[0] === now ? mine[1] : now);
  }
  return squash(text).slice(0, START).trim();
}

function isWas(run: Changing, text: string, part: PartChange): boolean {
  if (text && d.readyState === "loading" && text !== part.was && part.was.indexOf(text) === 0) run.arriving = true;
  return text === part.was;
}

type Put = () => void;
/** The change is there already. */
const THERE: Put = () => {};

/** Whether a part is there as the owner saw it. Then this puts the change in place. */
function match(run: Changing, part: PartChange, place: string): Put | null {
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
    const node = textsOf(el)[part.n || 0];
    if (!node || codeIn(to)) return null;
    const old = dataOf(node);
    if (isMine(node, old)) return THERE;
    if (!isWas(run, squash(old), part)) return null;
    // Only the characters: the text itself stays, because the page may still hold on to it.
    const next = old.replace(/\S(?:[\s\S]*\S)?/, () => to);
    return () => {
      known.set(node, [next, old, part]);
      node.data = next;
      cover(node, ["data", "nodeValue", "textContent"], () => (dataOf(node) === next && isTaken(node) ? old : dataOf(node)));
      cover(el, ["textContent"], () => Array.from(el.childNodes, (child) => (child.nodeType === 8 ? "" : child.textContent)).join(""));
      undo.push(() => dataOf(node) === next && (node.data = old));
    };
  }
  if (part.is === "picture") {
    const src = el.getAttribute("src") || "";
    if (el.localName !== "img" || (src !== part.was && !isMine(el, src))) return null;
    const next = pictureAddress(to, part.was, location.href);
    if (!next) return null;
    const box = el.parentElement;
    // Other sizes of the old picture would win.
    const sizes = [el, ...(box && box.localName === "picture" ? Array.from(box.querySelectorAll("source")) : [])].filter((one) => one.hasAttribute("srcset"));
    if (src === next && !sizes.length) return THERE;
    return () => {
      for (const one of sizes) {
        const set = one.getAttribute("srcset")!;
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
  if (old === display && priority && mine) return THERE;
  if (mine) {
    // Closed by the visitor, or by the page: it stays closed.
    if (part.is === "show" && run.on) return null;
  } else if (!isWas(run, startOf(el, known), part)) return null;
  met.set(el, part);
  return () => {
    style.setProperty("display", display, "important");
    // Safari doesn't report that a page removes a style that nobody has read as an attribute.
    el.getAttribute("style");
    undo.push(() => style.setProperty("display", old, priority));
  };
}

/** What's there of the parts, and how to change it. Changes nothing yet. */
export function lookFor(run: Changing): Put[][] {
  run.arriving = false;
  return run.parts.map((part) => part.at.map((place) => match(run, part, place)).filter((put): put is Put => !!put));
}

/** Changes what's there. Whether every part was found as the owner had seen it, and has its change now. */
export function change(run: Changing, found = lookFor(run)): boolean {
  // The page has had its way, so what isn't there already won't be.
  if (run.on && run.left <= 0) return found.every((places) => places.length && places.every((put) => put === THERE));
  if (run.on) {
    const before = run.undo.length;
    for (const places of found) for (const put of places) put();
    run.left -= run.undo.length - before;
  }
  return found.every((places) => places.length);
}

export const takeBack = (run: Changing) => run.undo.splice(0).reverse().forEach((undo) => undo());

/** Runs whenever the page changes, before that's painted. */
export const watch = (look: () => void, hides: boolean) => new MutationObserver(look).observe(d, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["src", "srcset"].concat(hides ? "style" : []) });

/** React has taken this element over. */
export const isReact = (el: Element | null) => !!el && Object.keys(el).some((key) => key.startsWith("__react"));
