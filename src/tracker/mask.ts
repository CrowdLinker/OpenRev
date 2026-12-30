import { cleanCss } from "./mask-css";
import { LONGEST, typedWords, type TypedWords } from "./typed";

/**
 * What session replay hides before anything leaves the browser (docs/features/session-replay.md#what-is-hidden).
 *
 * rrweb has masking of its own, but it misses some places (hidden fields, the first value of a field, text directly in
 * a shadow root, attributes) and shows everything when a selector is broken. So every event goes through `maskEvent`
 * before it's kept. It works from a list of what may stay: what it doesn't know is masked.
 */

export interface MaskRules {
  /** "personal" hides emails and digits in the page's text, "all" hides all of it. */
  maskText: "personal" | "all";
  mask: string[];
  block: string[];
  unmask: string[];
}

/**
 * How the text of an element is treated: `typed` by the visitor (only that there is something), `hidden` by a mask
 * rule, `text` when all text is masked, `personal`, or `shown` by an unmask rule. Of `blocked` ones nothing is kept.
 */
type Level = "blocked" | "typed" | "hidden" | "text" | "personal" | "shown";

type Attributes = Record<string, unknown>;
/** The parts of rrweb's events that are used. */
interface SerializedNode {
  type: number;
  id: number;
  tagName?: string;
  isSVG?: boolean;
  isShadow?: boolean;
  isShadowHost?: boolean;
  needBlock?: boolean;
  attributes?: Attributes;
  textContent?: string;
  childNodes?: SerializedNode[];
}
export interface RecordedEvent {
  type: number;
  timestamp: number;
  data: Record<string, unknown>;
}

const FULL_SNAPSHOT = 2;
const CHANGE = 3;
const META = 4;
const CUSTOM = 5;
const MUTATION = 0;
const INPUT = 5;
const STYLES = [8, 13, 15];
/** Changes that hold no text: moves, clicks, scrolls, sizes, media, drags and custom elements. */
const HARMLESS = [1, 2, 3, 4, 6, 7, 12, 16];
const SELECTION = 14;

/** Shown for whatever was typed, so that not even its length is told. */
const TYPED = "••••••";
export const typed = (value: unknown) => (value ? TYPED : "");
const hideAll = (text: string) => text.replace(/\S/g, "*");
/** Word by word, not with one pattern for a whole email: that takes seconds on a page with a very long word. */
const AT = /[@\uff20\ufe6b]|%40/;
const hideEmails = (text: string) => (AT.test(text) ? text.replace(/[^\s<>()[\]",;:]+/g, (word) => (AT.test(word) ? hideAll(word) : word)) : text);
/** Keys and tokens: long, with letters and digits. */
const hideKeys = (text: string) => text.replace(/[\w+/=.-]{16,}/g, (word) => (/\d/.test(word) && /[a-z]/i.test(word) ? hideAll(word) : word));
let digits: RegExp | null = null;
try {
  digits = new RegExp("\\p{N}", "gu");
} catch {
  /* an old browser: everything is hidden instead */
}
export const hidePersonal = (text: string) => (digits ? hideKeys(hideEmails(text)).replace(digits, "*") : hideAll(text));

/** Pictures inside the page: only icons and blurred previews. A bigger one can be a photo, a signature or a QR code. */
function isIcon(url: string): boolean {
  const drawing = /^data:image\/svg\+xml[^,]*,/i.exec(url);
  if (!drawing) return url.length <= 2000;
  if (url.length > 8000) return false;
  try {
    const body = url.slice(drawing[0].length);
    return !/<(text|title|desc|image|foreignobject|metadata)|@/i.test(/;base64/i.test(drawing[0]) ? atob(body) : decodeURIComponent(body));
  } catch {
    return false;
  }
}

/** jane@example.com, but not the versions in a CDN's addresses: npm/bootstrap@5.3.0/dist, npm/@scope/name. */
const isEmailPart = (part: string) => ((name) => name.indexOf("@") > 0 && !/@(v?\d+(\.\d+){0,3}(-[\w.]+)?|latest|next|beta|alpha|canary)$/i.test(name))(part.replace(/%40/g, "@"));

/** The address of a picture or stylesheet, without anything that can say who's looking. "" when it isn't kept. */
export function cleanUrl(value: string, keepQuery = false): string {
  const url = value.trim();
  if (/^data:image\//i.test(url)) return isIcon(url) ? url : "";
  if (url[0] === "#") return url;
  try {
    let u = new URL(url, document.baseURI);
    // Next.js serves pictures through an address that is nothing without its query: use the picture itself.
    const inner = /\/_next\/image\/?$/.test(u.pathname) && u.searchParams.get("url");
    if (inner) u = new URL(inner, u);
    if (!/^https?:$/.test(u.protocol)) return "";
    return u.origin + u.pathname.split("/").map((part) => (isEmailPart(part) ? hideAll(part) : part)).join("/") + (keepQuery ? u.search : "");
  } catch {
    return "";
  }
}

/** The path of an address, as people read it: typed words and emails aren't recognised in codes such as %40. */
function pathOf(url: string): string {
  try {
    const { pathname } = new URL(url);
    try {
      return decodeURI(pathname);
    } catch {
      return pathname;
    }
  } catch {
    return "/";
  }
}

/** Attributes the page needs to look right, and that hold no text of the page's or visitor's. */
const PLAIN =
  /^(class|style|width|height|type|rel|media|colspan|rowspan|cols|rows|size|span|dir|lang|hidden|disabled|readonly|required|multiple|open|checked|start|reversed|align|valign|bgcolor|color|face|border|cellpadding|cellspacing|role|tabindex|draggable|slot|part|loading|controls|loop|muted|popover|rr_(width|height|scrollleft|scrolltop|open_mode|media\w+))$/;
/** These steer styles in many component libraries. Kept when the value is one short word. */
const STATE = /^(data-(state|theme|side|align|orientation|mode|variant|size|color-mode|color-scheme|bs-theme|open|active|selected|disabled|highlighted)|aria-(hidden|expanded|selected|checked|current|disabled|pressed|modal|orientation|busy|invalid))$/;
/** What somebody chose. Goes where text is hidden by a rule. */
const CHOICE = /^(checked|data-(state|active|selected|highlighted)|aria-(selected|checked|current|pressed))$/;
/** Text for people. */
const TEXTS = /^(alt|title|label|placeholder|summary|abbr|xlink:title|aria-(label|description|valuetext|placeholder|roledescription))$/;
/** What a drawing needs: shapes, colours and effects. */
const DRAWING =
  /^(d|points|[xyrzk][12]?|k[34]|[cfr][xy]|fr|d[xy]|viewbox|preserveaspectratio|xmlns(:\w+)?|version|(gradient|pattern|marker|mask|filter|clippath|patterncontent|maskcontent|primitive)(units|transform|width|height)|transform(-origin)?|(fill|stroke|stop|flood|clip|marker|font|text|letter|word|color|shape|image|dominant|alignment|baseline|lighting|vector|paint|mix|mask|pointer)(-[a-z]+)*|opacity|filter|offset|spreadmethod|ref[xy]|orient|pathlength|rotate|textlength|lengthadjust|in2?|result|mode|operator|values|stddeviation|basefrequency|numoctaves|seed|scale|edgemode|radius|amplitude|exponent|intercept|slope|tablevalues|order|kernelmatrix|divisor|bias|surfacescale|specularconstant|specularexponent|diffuseconstant|azimuth|elevation|display|visibility|overflow|cursor|focusable|xml:space|enable-background)$/;
/** Other attributes only steer styles, if anything: kept when they're one plain word. */
const WORD = /^[a-z]{1,12}(-[a-z]{1,12}){0,2}$/;
const URLS = /^(src|href|xlink:href|poster|data|background)$/;

const SECRET_FIELD = /card|cvc|cvv|csc|iban|ssn|passw|passcode|\botp\b|one-time|\bcc-|account.?num|routing.?num|security.?code|\bpin\b/i;

/**
 * Read through the prototypes: in a form, `form.parentNode` is the field with that name, if there is one, and walking up
 * would never end.
 */
const getter = <T>(from: object, name: string) => {
  const get = Object.getOwnPropertyDescriptor(from, name)?.get;
  return (node: Node): T | undefined => get?.call(node) as T | undefined;
};
const typeOf = getter<number>(Node.prototype, "nodeType");
const parentNode = getter<Node | null>(Node.prototype, "parentNode");
const localNameOf = getter<string>(Element.prototype, "localName");
const slotOf = getter<Node | null>(Element.prototype, "assignedSlot");
const textSlotOf = getter<Node | null>(Text.prototype, "assignedSlot");
const hostOf = getter<Element>(ShadowRoot.prototype, "host");
const isConnected = getter<boolean>(Node.prototype, "isConnected");
const shadowOf = getter<ShadowRoot | null>(Element.prototype, "shadowRoot");
const editable = getter<boolean>(HTMLElement.prototype, "isContentEditable");
const editContext = getter<object | null>(HTMLElement.prototype, "editContext");
const matches = (el: Element, selector: string) => Element.prototype.matches.call(el, selector);
const attribute = (el: Element, name: string) => Element.prototype.getAttribute.call(el, name);

const isElement = (node: Node | null): node is Element => !!node && typeOf(node) === 1;
const inputType = (el: Element) => (attribute(el, "type") || "text").toLowerCase();
/** The element a node is shown in: its slot, its parent, or the element around its shadow root. */
const parentOf = (node: Node): Node | null =>
  (isElement(node) ? slotOf(node) : typeOf(node) === 3 ? textSlotOf(node) : null) || parentNode(node) || (node instanceof ShadowRoot && hostOf(node)) || null;

/** Password, card and one-time code fields: not even that something was typed is recorded. */
function isSecret(el: Element): boolean {
  return (
    inputType(el) === "password" || attribute(el, "data-rr-is-password") !== null || ["autocomplete", "name", "id"].some((name) => SECRET_FIELD.test(attribute(el, name) || ""))
  );
}

export class BadSelector extends Error {}

/**
 * Whether the browser understands all of a selector. It closes what was left open (a quote, a bracket, a comment), which
 * would swallow the next rule, and `:is()` ignores what's wrong inside it.
 */
function isSelector(selector: string): boolean {
  const el = document.createElement("i");
  const parses = (text: string) => {
    try {
      return matches(el, text) || !text.endsWith(",*");
    } catch {
      return false;
    }
  };
  if (!parses(selector) || !parses(selector + ",*") || parses(selector + "),*") || parses(selector + "],*")) return false;
  // Browsers that can't answer this don't know :is() either.
  return !CSS.supports("selector(i)") || CSS.supports(`selector(:is(${selector}))`);
}

/** One selector for a list. Throws when one is broken: a mask that silently isn't there would show what it should hide. */
function join(selectors: string[]): string {
  const broken = selectors.find((selector) => !isSelector(selector));
  if (broken !== undefined) throw new BadSelector(broken);
  return selectors.join(",");
}

/** Other websites' frames are never recorded, and frames of the page itself neither. */
const FRAMES = ["iframe", "frame", "object", "embed", "fencedframe", "portal"];

export interface Masker {
  /** For rrweb: elements it leaves out, except for their size. */
  blockSelector: string;
  /** Hides what mustn't be kept, in place. Null when the event isn't kept. */
  maskEvent(event: RecordedEvent): RecordedEvent | null;
  /** Text that isn't from the page itself: an error's message, a path, a goal. "" when all text is hidden. */
  hide(text: string): string;
  /** Remembers what's in a field, to hide it wherever the page repeats it. */
  sawTyped(field: Element, byHand?: boolean): void;
  /** The same for every field and editor there is, also inside open shadow roots. Before the first picture of a page. */
  sawAll(root: Document | ShadowRoot): void;
}

/** Typing in these isn't always in a field: some editors draw the text themselves. */
const EDITORS =
  'textarea,[role="textbox"],[role="searchbox"],[role="combobox"],[contenteditable]:not([contenteditable="false"]),.monaco-editor,.CodeMirror,.cm-editor,.ace_editor,.xterm';

/** `words`: what was typed on this page so far, for a second recording of it. */
export function createMasker(rules: MaskRules, getNode: (id: number) => Node | null, words: TypedWords = typedWords()): Masker {
  const masked = join(["[data-openrev-mask]", ...rules.mask]);
  const blocked = join(["[data-openrev-block]", ...FRAMES, ...rules.block]);
  // A broken unmask rule shows nothing more, so it's only ignored.
  const shown = ["[data-openrev-unmask]", ...rules.unmask].filter((selector) => {
    try {
      return !!join([selector]);
    } catch {
      console.warn(`[OpenRev] "${selector}" can't be used to show text in recordings`);
      return false;
    }
  });
  const unmasked = shown.join(",");
  /** With more typed than can be remembered, any text can be a copy of it: then all is hidden. */
  const usual = (): Level => (rules.maskText === "personal" && !words.full() ? "personal" : "text");
  const maskText = (text: string, level: Level) =>
    level === "blocked" ? "" : level === "typed" ? typed(text.trim()) : level === "shown" ? words.hide(text, TYPED) : level === "personal" ? hidePersonal(words.hide(text, TYPED)) : hideAll(text);
  const css = (text: string, level: Level, property = "") =>
    cleanCss(
      text,
      {
      text: (value) => (level === "shown" ? words.hide(value, TYPED) : hidePersonal(words.hide(value, TYPED))),
      word: (value) => words.hide(AT.test(value.slice(1)) ? hideEmails(value) : value, TYPED),
      url: (value, sheet) => (level === "hidden" || level === "typed" || level === "blocked" ? "" : cleanUrl(value, sheet)),
      all: level !== "personal" && level !== "shown",
      },
      property,
    );

  /** An element's level, from its parent's. */
  function levelOf(el: Element, parent: Level): Level {
    if (parent === "blocked" || matches(el, blocked)) return "blocked";
    if (parent === "typed" || matches(el, EDITORS) || (el instanceof HTMLElement && (editable(el) || editContext(el)))) return "typed";
    // The closest rule counts, and to mask counts more than to unmask.
    if (matches(el, masked)) return "hidden";
    return matches(el, unmasked) && !words.full() ? "shown" : parent;
  }
  /** What's known about the page's elements while one event is handled. */
  const levels = new Map<Node, Level>();
  /** The level of a node in the page. One that isn't there any more is treated as typed. */
  function levelAt(node: Node | null | undefined): Level {
    const path: Node[] = [];
    let level: Level | undefined;
    for (let n = node; n && !(level = levels.get(n)); n = parentOf(n)) path.push(n);
    const top = path[path.length - 1];
    level ??= top && typeOf(top) === 9 ? usual() : "typed";
    for (let i = path.length - 1; i >= 0; i--) {
      if (isElement(path[i])) level = levelOf(path[i] as Element, level);
      levels.set(path[i], level);
    }
    return level;
  }

  /** The value a field had last. Every key would otherwise make a change of its own, and tell how long the text is. */
  const values = new WeakMap<Node, string>();
  const isNews = (node: Node, value: string) => values.get(node) !== value && !!values.set(node, value);
  let changing = false;
  /** What was kept of a field's attributes last. React sets several again with every key. */
  const kept = new WeakMap<Element, Attributes>();

  function maskAttributes(el: Element, attributes: Attributes, level: Level) {
    const tag = localNameOf(el)!;
    const drawing = el.namespaceURI === "http://www.w3.org/2000/svg";
    for (const name of Object.keys(attributes)) {
      // Also when it's removed, or true: both tell the choice.
      if ((level === "hidden" || level === "typed") && CHOICE.test(name.toLowerCase())) {
        delete attributes[name];
        continue;
      }
      const value = attributes[name];
      // Removed (null), or true and numbers from rrweb itself.
      if (name === "style" && value && typeof value === "object") {
        const styles = value as Record<string, unknown>;
        for (const key of Object.keys(styles)) {
          const v = styles[key];
          if (typeof v === "string") styles[key] = css(v, level, key);
          else if (Array.isArray(v)) styles[key] = [css(String(v[0]), level, key), v[1]];
        }
        continue;
      }
      if (typeof value !== "string") continue;
      const lower = name.toLowerCase();
      const keep = (result: string) => {
        if (result) attributes[name] = result;
        else delete attributes[name];
      };
      if (tag === "meta") delete attributes[name];
      else if (lower === "value") {
        if (tag === "input" && /^(submit|button|reset)$/.test(inputType(el))) keep(maskText(value, level));
        else if (tag === "input" && /^(radio|checkbox)$/.test(inputType(el))) delete attributes[name];
        else if (/^(input|textarea|select)$/.test(tag)) keep(isSecret(el) ? "" : typed(value));
        else delete attributes[name];
      } else if (lower === "style" || lower === "_csstext") keep(css(value, level));
      else if (lower === "id" || lower === "for") keep(hideEmails(value));
      else if (URLS.test(lower)) {
        if (tag === "a" || tag === "area" || (drawing && tag === "a")) attributes[name] = "#";
        // Fonts and styles often need their query. Other links (canonical, alternate) name pages.
        else if (tag === "link") keep(/stylesheet|icon/i.test(attribute(el, "rel") || "") ? cleanUrl(value, true) : "");
        else if (level === "hidden" || level === "typed" || level === "blocked") delete attributes[name];
        else keep(cleanUrl((tag === "img" && (el as HTMLImageElement).currentSrc) || value));
      } else if (PLAIN.test(lower) || (STATE.test(lower) && /^[a-z-]{0,24}$/i.test(value) && words.hide(value, "") === value)) continue;
      else if (drawing && DRAWING.test(lower)) keep(css(value, level));
      else if (/^(on.*|srcset|imagesrcset|sizes|srcdoc|nonce|integrity|ping|action|formaction|cite|selected|rr_.*)$/.test(lower)) delete attributes[name];
      else if (TEXTS.test(lower)) keep(maskText(value, level));
      // The name stays for the page's styles.
      else if ((level !== "personal" && level !== "shown") || !WORD.test(value) || words.hide(value, "") !== value) attributes[name] = "";
    }
    if (!/^(input|textarea|select)$/.test(tag)) return;
    const last = kept.get(el) ?? {};
    kept.set(el, { ...last, ...attributes });
    if (!changing) return;
    const secret = isSecret(el);
    for (const name of Object.keys(attributes)) {
      if (attributes[name] === last[name] || (secret && !/^(class|style|disabled|readonly|hidden|rr_.*)$/i.test(name))) delete attributes[name];
    }
  }

  function maskNode(node: SerializedNode, parent: Level, parentTag: string) {
    // Text and CDATA. Comments aren't recorded.
    if (node.type === 3 || node.type === 4) {
      if (/^(noscript|template|textarea)$/.test(parentTag)) node.textContent = "";
      else node.textContent = parentTag === "style" ? css(node.textContent || "", parent) : maskText(node.textContent || "", parent);
      return;
    }
    if (node.type === 5) {
      node.textContent = "";
      return;
    }
    let level = parent;
    let tag = "";
    if (node.type === 2) {
      const el = getNode(node.id);
      if (!isElement(el)) {
        // Gone from the page: nothing tells how to treat it.
        node.attributes = {};
        node.childNodes = [];
        return;
      }
      tag = localNameOf(el)!;
      level = levelOf(el, parent);
      levels.set(el, level);
      // Also when a shadow root was added to it later: rrweb looks no further than that.
      if (level === "blocked" && !node.needBlock) {
        node.attributes = {};
        node.childNodes = [];
      }
      // Blocked: rrweb left only its class and size.
      if (!node.needBlock) maskAttributes(el, node.attributes!, level);
    }
    // What's put in a slot of a hidden place is hidden with it.
    node.childNodes?.forEach((child) => maskNode(child, node.isShadowHost && !child.isShadow ? levelAt(parentOf(getNode(child.id) ?? document)) : level, tag));
  }

  const localName = (node: Node | null) => (isElement(node) ? localNameOf(node)! : "");

  const isBlocked = (id: number) => levelAt(getNode(id)) === "blocked";

  function maskEvent(event: RecordedEvent): RecordedEvent | null {
    const { type, data } = event;
    levels.clear();
    if (type === FULL_SNAPSHOT) {
      maskNode(data.node as SerializedNode, usual(), "");
      return event;
    }
    if (type === META) {
      // The path is text like any other: /reset/<key>, /orders/4815.
      data.href = location.origin + "/" + (usual() === "text" ? "" : maskText(pathOf(cleanUrl(String(data.href))).slice(1), usual()));
      return event;
    }
    // The recorder's own.
    if (type === CUSTOM) return event;
    if (type !== CHANGE) return null;
    if (data.source === MUTATION) {
      learn(data);
      // It may have been too much to remember: then the levels are other ones now.
      levels.clear();
      const parent = (id: number) => ((n) => n && parentOf(n))(getNode(id));
      data.adds = (data.adds as { node: SerializedNode }[]).filter((add) => {
        const at = parent(add.node.id);
        const level = levelAt(at);
        if (level === "blocked") return false;
        maskNode(add.node, level, localName(at));
        return true;
      });
      data.texts = (data.texts as { id: number; value: string | null }[]).filter((text) => {
        const at = parent(text.id);
        const level = levelAt(at);
        const node: SerializedNode = { type: 3, id: text.id, textContent: text.value || "" };
        maskNode(node, level, localName(at));
        text.value = node.textContent!;
        return level !== "blocked" && (level !== "typed" || !at || isNews(getNode(text.id)!, text.value));
      });
      data.attributes = (data.attributes as { id: number; attributes: Attributes }[]).filter((change) => {
        const el = getNode(change.id);
        if (!isElement(el) || isBlocked(change.id)) return false;
        changing = true;
        maskAttributes(el, change.attributes, levelAt(el));
        changing = false;
        return Object.keys(change.attributes).length > 0;
      });
      return ["adds", "texts", "attributes", "removes"].some((list) => (data[list] as unknown[]).length) ? event : null;
    }
    if (data.source === INPUT) {
      const el = getNode(data.id as number);
      if (!isElement(el) || isSecret(el) || inputType(el) === "hidden" || isBlocked(data.id as number)) return null;
      const choice = /^(radio|checkbox)$/.test(inputType(el));
      const hidden = /^(hidden|typed)$/.test(levelAt(el));
      // Of a hidden choice nothing is left to tell.
      if (choice && hidden) return null;
      if (hidden) data.isChecked = false;
      data.text = choice ? "" : typed(data.text);
      return event;
    }
    if (STYLES.includes(data.source as number)) {
      const level = data.id && getNode(data.id as number) ? levelAt(getNode(data.id as number)) : usual();
      if (level === "blocked") return null;
      cleanStyles(data, level);
      return event;
    }
    // Where a selection ends would tell how long the text is.
    if (data.source === SELECTION) {
      const levelsOf = (data.ranges as { start: number; end: number }[]).flatMap((range) => [range.start, range.end]).map((id) => levelAt(getNode(id)));
      return levelsOf.some((level) => level === "typed" || level === "blocked") ? null : event;
    }
    // Where the mouse is inside something that isn't in the recording, such as a form of ours: the place would tell which
    // answer it was.
    if (data.id === -1) return null;
    if (data.positions) {
      data.positions = (data.positions as { id: number }[]).filter((at) => at.id !== -1);
      if (!(data.positions as unknown[]).length) return null;
    }
    return HARMLESS.includes(data.source as number) ? event : null;
  }

  /** Every text in a change of styles is CSS: rules, whole sheets and single values. */
  function cleanStyles(part: Record<string, unknown>, level: Level) {
    for (const key of Object.keys(part)) {
      const value = part[key];
      if (typeof value === "string") {
        if (key !== "property" && key !== "priority") part[key] = css(value, level, key === "value" ? String(part.property ?? "") : "");
      } else if (value && typeof value === "object") cleanStyles(value as Record<string, unknown>, level);
    }
  }

  const isEditor = (el: Element) => matches(el, EDITORS) || (el instanceof HTMLElement && (!!editable(el) || !!editContext(el)));

  /** `byHand`: the visitor just typed in it. */
  function sawTyped(field: Element, byHand = false) {
    if (words.full()) return;
    // The browser names an element that can't be typed in: the field is in its closed shadow root.
    if (byHand && !/^(input|textarea|select)$/.test(localName(field)) && !(field instanceof HTMLElement && editable(field))) return words.missed();
    if (/^(input|textarea)$/.test(localName(field))) {
      const { value } = field as HTMLInputElement;
      if (!/^(hidden|submit|button|reset|radio|checkbox|range|color|file|image)$/.test(inputType(field))) words.saw(field, String(value));
      return;
    }
    // Buttons, links and dialogs get the focus too, and a list to choose from isn't typed in.
    levels.clear();
    const level = levelAt(field);
    // What's typed in a place that isn't recorded can be shown in one that is.
    if (!(level === "typed" || (level === "blocked" && isEditor(field))) || localName(field) === "select" || (attribute(field, "role") === "combobox" && !(field instanceof HTMLElement && editable(field)))) return;
    // As a whole, and piece by piece: two lines have nothing between them, and a word can be half bold.
    const parts: string[] = [];
    let length = 0;
    (function read(root: Node) {
      const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let node: Node | null = root; node && length <= LONGEST; node = nodes.nextNode()) {
        if (typeOf(node) === 3) length += parts[parts.push((node as Text).data) - 1].length;
        else if (isElement(node) && shadowOf(node)) read(shadowOf(node)!);
      }
    })(field);
    if (parts.length) words.saw(field, `${parts.join("")} ${parts.join(" ")}`);
    // An editor of the page's own that seems empty: its text can be in a closed shadow root.
    else if (/-/.test(localName(field)) && matches(field, ":defined") && !shadowOf(field) && !(field instanceof HTMLElement && editable(field))) words.missed();
  }

  const fields = new Set<Element>();
  /** Fields whose value a script changed: no event tells of that. */
  const sawFields = () => fields.forEach((field) => (isConnected(field) ? sawTyped(field) : fields.delete(field)));

  /**
   * Before a change of the page is masked: what's new in fields and editors. Many editors change the page themselves
   * and keep the browser from telling of an input.
   */
  function learn(data: Record<string, unknown>) {
    if (words.full()) return;
    const editors = new Set<Element>();
    const seen = new Set<Node>();
    const look = (id: number) => {
      let editor: Element | undefined;
      for (let node = getNode(id); node && !seen.has(node) && levelAt(node) === "typed"; node = parentOf(node)) {
        seen.add(node);
        if (isElement(node) && isEditor(node)) editor = node;
      }
      if (editor) editors.add(editor);
    };
    const visit = (node: SerializedNode) => {
      const el = node.type === 2 && getNode(node.id);
      if (el && isElement(el) && /^(input|textarea)$/.test(localName(el))) fields.add(el);
      look(node.id);
      node.childNodes?.forEach(visit);
    };
    (data.adds as { node: SerializedNode }[]).forEach((add) => visit(add.node));
    for (const list of ["texts", "attributes"]) (data[list] as { id: number }[]).forEach((change) => look(change.id));
    editors.forEach((editor) => sawTyped(editor));
    sawFields();
  }

  function sawAll(root: Document | ShadowRoot) {
    const elements = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let editor: Element | undefined;
    while (elements.nextNode() && !words.full()) {
      const el = elements.currentNode as Element;
      if (/^(input|textarea)$/.test(localName(el))) fields.add(el), sawTyped(el);
      // What's inside an editor is read with it.
      else if (!(editor && Node.prototype.contains.call(editor, el)) && isEditor(el)) sawTyped((editor = el));
      const shadow = shadowOf(el);
      if (shadow) sawAll(shadow);
    }
  }

  return {
    blockSelector: blocked,
    maskEvent,
    sawTyped,
    sawAll,
    hide(text) {
      sawFields();
      return usual() === "text" ? "" : maskText(text, usual());
    },
  };
}
