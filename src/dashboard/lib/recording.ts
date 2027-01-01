/**
 * Reads a recording's parts and makes them safe to play.
 *
 * Everything in a part comes from a visitor's browser, and anyone can send one: it's hostile. The player draws it in a
 * frame that can't run scripts, under the page's content policy. This is the layer before that: only known kinds of
 * events, elements and attributes get through, and size and depth have limits.
 */

import { publicUrl } from "../../server/lib/net";
import { cleanCss } from "../../tracker/mask-css";

export interface Part {
  page: string;
  n: number;
  events: PlayEvent[];
  /** Unzipped. */
  bytes?: number;
}
export interface PlayEvent {
  type: number;
  timestamp: number;
  data: Record<string, unknown>;
}

export interface Clip {
  /** When the page was open, as the visitor's clock said. */
  from: number;
  to: number;
  /** Where it starts in the player's time (ms from the start). */
  at: number;
}
export interface Mark {
  at: number;
  kind: "error" | "rage" | "dead";
  text: string;
}
export interface Playable {
  events: PlayEvent[];
  clips: Clip[];
  marks: Mark[];
  duration: number;
  /** The pages the recording itself noted, by the visitor's clock: to tell how wrong that clock is. */
  pages: { ts: number; path: string }[];
}

const MAX_PART = 24_000_000;
/** Of a whole recording, unzipped. A long visit has a few MB. */
const MAX_BYTES = 120_000_000;
const MAX_EVENTS = 300_000;
/** Per event, and of a whole recording. */
const MAX_NODES = 200_000;
const MAX_ALL_NODES = 1_000_000;
const MAX_DEPTH = 400;
/** Marks and quiet stretches are drawn one by one. */
const MAX_MARKS = 500;
/** The server ends a recording after an hour. */
const MAX_CLIP = 2 * 3_600_000;

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const number = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const text = (x: unknown, max = 200) => (typeof x === "string" ? x.slice(0, max) : "");

/** Unzips a part, up to MAX_PART: a small file can unzip to gigabytes. Null when it isn't one. */
export async function readPart(data: Uint8Array, max = MAX_PART): Promise<Part | null> {
  let bytes = data;
  try {
    if (data[0] === 0x1f && data[1] === 0x8b) {
      const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
      bytes = new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer());
    } else if (data.length > max) return null;
    const part = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!isObj(part) || part.v !== 1 || typeof part.page !== "string" || !Array.isArray(part.events)) return null;
    const events = part.events.filter((e): e is PlayEvent => isObj(e) && Number.isInteger(e.type) && number(e.timestamp) > 0 && number(e.timestamp) < 1e14 && isObj(e.data));
    return { page: part.page.slice(0, 40), n: number(part.n), events, bytes: bytes.length };
  } catch {
    return null;
  }
}

// ---- what may be drawn ------------------------------------------------------------

/** Drawn as an empty box: they'd load another page, run something, or change how the page around them works. */
const EMPTY = new Set(["script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "portal", "fencedframe", "template"]);
/** Left without any attributes: a base or a refresh would point the frame somewhere else. */
const BARE = new Set(["base", "meta", "animate", "set", "animatetransform", "animatemotion", "handler", "listener"]);
const TAG = /^[a-z][a-z0-9._-]*$/i;
const ATTRIBUTE = /^[a-z_:@][a-z0-9_:@.-]*$/i;
const LINKS = new Set(["src", "href", "xlink:href", "poster", "background", "data", "action", "formaction", "cite", "longdesc", "ping", "manifest", "rr_dataurl"]);
/** Attributes that take the viewer's keyboard, run something, hold a page, or tell a server where the viewer is. */
const NEVER = new Set(["srcdoc", "autofocus", "accesskey", "ping", "sandbox", "allow", "is", "http-equiv", "nonce", "action", "formaction", "target", "download", "contenteditable", "popover", "popovertarget", "commandfor", "command", "autoplay", "rr_mediastate", "referrerpolicy", "crossorigin", "integrity"]);

/** Elements that can hold a shadow tree, next to custom ones. Adding one to another element fails. */
const HOSTS = new Set(["article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span"]);
let HERE = typeof location === "undefined" ? "" : location.origin.toLowerCase();
/** For a page that isn't on the OpenRev whose recordings it plays (src/player): nothing in them may ask that one. */
export function keepFrom(address: string) {
  HERE = new URL(address).origin.toLowerCase();
}

/**
 * Only what a picture, a style sheet or a font needs, and nothing from this dashboard: rrweb records full addresses, so
 * one without a server would ask the dashboard. Browsers ignore spaces and control characters in a scheme.
 * Nothing from the network the viewer is on either: a made-up recording could ask their router, or a server at work.
 * A style sheet on another server, or a redirect, can still name the dashboard: it doesn't answer those (app.ts). They can
 * also name a server on that network, and so can a public name that leads there: a browser doesn't tell where a name leads.
 */
export function safeUrl(url: string, here = HERE): boolean {
  // eslint-disable-next-line no-control-regex
  const u = url.replace(/[\u0000-\u0020\u007f-\u009f]+/g, "").toLowerCase();
  if (/^(https?:\/\/|blob:)/.test(u)) {
    // Read as a browser does: "https:///here", "https://here:443" and "https://me@here" are all this dashboard.
    try {
      return new URL(u).origin !== here && (u.startsWith("blob:") || publicUrl(u) !== null);
    } catch {
      return false;
    }
  }
  return !u || u.startsWith("#") || /^data:(image|font)\//.test(u);
}

/** String() throws for an object with a toString of its own. */
const plain = (x: unknown) => (typeof x === "string" || typeof x === "number" ? String(x) : "");

/** rrweb cuts a style element's text here, into the pieces the page had. */
const CUT = "/* rr_split */";
const asIs = (x: string) => x;
/** Styles without the addresses that safeUrl refuses. */
export function safeCss(css: string, property = "", here = HERE): string {
  const rules = { text: asIs, word: asIs, url: (url: string) => (safeUrl(url, here) ? url : ""), all: false };
  // Pieces come right after each other on the page: "u" and "rl(/x)" mustn't become an address.
  return css.split(CUT).map((piece) => cleanCss(piece, rules, property)).join(`/**/${CUT}`);
}
/** One of the texts in a style element. */
const safeCssText = (x: unknown) => `${safeCss(plain(x))}/**/`;

/** `srcset`: addresses with commas between them, each with a size after it. All of them, or none. */
export function safeSrcset(value: string, here = HERE): boolean {
  for (let rest = value; (rest = rest.replace(/^[\s,]+/, "")); ) {
    const url = /^\S+/.exec(rest)![0];
    if (!safeUrl(url.replace(/,+$/, ""), here)) return false;
    rest = rest.slice(url.length);
    if (!url.endsWith(",")) rest = rest.replace(/^(?:[^(),]|\([^)]*\)?|\))*/, "");
  }
  return true;
}

function safeAttributes(tag: string, attributes: unknown, svg = false, changed = false): Obj {
  const out: Obj = {};
  if (!isObj(attributes) || BARE.has(tag)) return out;
  for (const [name, value] of Object.entries(attributes)) {
    const key = name.toLowerCase();
    if (!ATTRIBUTE.test(name) || key.startsWith("on") || NEVER.has(key)) continue;
    // Links in the recording go nowhere, also with the keyboard.
    if ((tag === "a" || tag === "area") && (key === "href" || key === "xlink:href")) continue;
    // HTML knows no capitals. SVG does (viewBox), and rrweb's own names have some.
    const as = svg || /^(rr)?_/.test(name) ? name : key;
    // A changed style comes as an object of properties.
    if (key === "style" && isObj(value)) {
      const style = Object.entries(value).filter(([, v]) => typeof v === "string" || v === false || (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "string")));
      out[as] = Object.fromEntries(style.map(([name, v]) => [name, typeof v === "string" ? safeCss(v, name) : Array.isArray(v) ? [safeCss(v[0], name), v[1]] : v]));
      continue;
    }
    if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    if (LINKS.has(key) && !safeUrl(String(value))) continue;
    if (/srcset$/.test(key) && !safeSrcset(String(value))) continue;
    // Drawings have styles as attributes: fill="url(…)".
    out[as] = typeof value === "string" && (key === "style" || key === "_csstext" || (svg && /[(\\]/.test(value))) ? safeCss(value) : value;
  }
  // A change without a rel leaves the link what it is. One that was emptied has none, so it loads nothing.
  if (tag === "link" && !(changed && !("rel" in out)) && !/^\s*stylesheet\s*$/i.test(String(out.rel ?? "")) && typeof out._cssText !== "string") return {};
  return out;
}

class TooBig extends Error {}

/** What's on the page so far: each node's tag and how deep it is, for changes that come later. */
export interface Known {
  nodes: Map<number, { tag: string; svg: boolean; depth: number }>;
  /** Nodes the whole recording may still add. */
  left: number;
}
export const nothingKnown = (): Known => ({ nodes: new Map(), left: MAX_ALL_NODES });

/** Stands for the text in a style element. */
const CSS_TEXT = "#css";

/** rrweb's description of a node, rebuilt from the parts that are allowed. */
function safeNode(node: unknown, known: Known, budget: { left: number }, depth = 0, parent = ""): Obj | null {
  if (!isObj(node) || !Number.isInteger(node.id)) return null;
  // Browsers refuse a document or a doctype anywhere else, and the player would stop.
  if ((node.type === 0 && depth > 0) || (node.type === 1 && parent !== "#document")) return null;
  if (depth > MAX_DEPTH || --budget.left < 0 || --known.left < 0) throw new TooBig();
  known.nodes.set(node.id as number, { tag: parent === "style" ? CSS_TEXT : "", svg: false, depth });
  const base: Obj = { type: node.type, id: node.id };
  if (Number.isInteger(node.rootId)) base.rootId = node.rootId;
  if (node.isShadow === true) base.isShadow = true;
  const children = (empty = false, tag = "") => (empty ? [] : list(node.childNodes).map((n) => safeNode(n, known, budget, depth + 1, tag)).filter(Boolean));
  switch (node.type) {
    case 0:
      return { ...base, childNodes: children(false, "#document"), ...(node.compatMode === "BackCompat" ? { compatMode: "BackCompat" } : {}) };
    case 1:
      return { ...base, name: "html", publicId: "", systemId: "" };
    case 2: {
      const given = plain(node.tagName).toLowerCase();
      // rrweb looks names up in a plain object: "constructor" would be found there.
      const empty = EMPTY.has(given) || !TAG.test(given) || given in {} || plain(node.tagName) in {};
      // SVG names keep their capitals (clipPath); rrweb looks them up by the lower case ones.
      const tagName = empty ? "div" : node.isSVG === true ? plain(node.tagName) : given;
      const svg = node.isSVG === true;
      known.nodes.set(node.id as number, { tag: empty ? "script" : given, svg, depth });
      const attributes = empty ? { ...size(node.attributes), ...(TAG.test(given) && !(given in {}) ? { "data-was": given } : {}) } : safeAttributes(given, node.attributes, svg);
      return {
        ...base,
        tagName,
        attributes,
        childNodes: children(empty, given),
        ...(node.isSVG === true && !empty ? { isSVG: true } : {}),
        ...(node.isShadowHost === true && !empty && !svg && (given.includes("-") || HOSTS.has(given)) ? { isShadowHost: true } : {}),
        ...(node.needBlock === true ? { needBlock: true } : {}),
      };
    }
    case 3:
      return { ...base, textContent: parent === "style" || node.isStyle === true ? safeCssText(node.textContent) : plain(node.textContent), ...(node.isStyle === true ? { isStyle: true } : {}) };
    // Comments and CDATA show nothing.
    case 4:
    case 5:
      return { ...base, type: 5, textContent: "" };
    default:
      return null;
  }
}

/** An embedded page keeps its place: only its class and size. */
function size(attributes: unknown): Obj {
  const out: Obj = {};
  if (!isObj(attributes)) return out;
  for (const name of ["class", "id", "rr_width", "rr_height"]) if (typeof attributes[name] === "string") out[name] = attributes[name];
  for (const name of ["width", "height"]) if (/^\d{1,5}(px|%)?$/.test(plain(attributes[name]))) out[`rr_${name}`] = plain(attributes[name]).replace(/^(\d+)$/, "$1px");
  return out;
}

const HREF = /^https?:\/\//i;

const objects = (x: unknown) => list(x).filter(isObj);
const clamp = (x: unknown, min: number, max: number) => Math.min(max, Math.max(min, number(x)));
const place = (x: unknown) => clamp(x, -1e6, 1e6);
const side = (x: unknown) => clamp(x, 1, 8000);
const ids = (x: unknown) => list(x).filter(Number.isInteger);
/** Where a rule is in its style sheet: a number, or a list of them for one inside another. */
const ruleAt = (x: unknown) => (Array.isArray(x) ? ids(x).slice(0, 20) : Number.isInteger(x) ? x : undefined);
const rules = (x: unknown) => objects(x).filter((r) => typeof r.rule === "string").map((r) => ({ rule: safeCss(r.rule as string), index: ruleAt(r.index) }));

function additions(data: Obj, known: Known): Obj[] {
  const budget = { left: MAX_NODES };
  const out: Obj[] = [];
  let waiting = objects(data.adds).filter((a) => Number.isInteger(a.parentId));
  // Parents come before their children. If not, a few more rounds find them.
  for (let round = 0; round < 5 && waiting.length; round++) {
    const later: Obj[] = [];
    for (const a of waiting) {
      const parent = known.nodes.get(a.parentId as number);
      if (!parent) later.push(a);
      // Nothing goes into what was emptied.
      else if (parent.tag !== "script") {
        try {
          const node = safeNode(a.node, known, budget, parent.depth + 1, parent.tag);
          if (node) out.push({ parentId: a.parentId, nextId: Number.isInteger(a.nextId) ? a.nextId : null, node });
        } catch (err) {
          if (!(err instanceof TooBig) || budget.left < 0 || known.left < 0) throw err;
        }
      }
    }
    if (later.length === waiting.length) break;
    waiting = later;
  }
  return out;
}

/**
 * Of rrweb's changes: what the page looks like and what the visitor did, each rebuilt from the fields it has. No canvas
 * commands, fonts, media or logs. One that's broken would stop the player.
 */
function safeChange(data: Obj, known: Known): Obj | null {
  const { source, id } = data;
  const hasId = Number.isInteger(id);
  const sheet = { ...(hasId ? { id } : {}), ...(Number.isInteger(data.styleId) ? { styleId: data.styleId } : {}) };
  switch (source) {
    case 0:
      return {
        source,
        adds: additions(data, known),
        removes: objects(data.removes)
          .filter((r) => Number.isInteger(r.parentId) && Number.isInteger(r.id))
          .map((r) => ({ parentId: r.parentId, id: r.id, ...(r.isShadow === true ? { isShadow: true } : {}) })),
        texts: objects(data.texts)
          .filter((t) => Number.isInteger(t.id))
          .map((t) => ({ id: t.id, value: t.value === null ? null : known.nodes.get(t.id as number)?.tag === CSS_TEXT ? safeCssText(t.value) : plain(t.value) })),
        attributes: objects(data.attributes)
          .filter((a) => Number.isInteger(a.id))
          .map((a) => {
            const node = known.nodes.get(a.id as number);
            return { id: a.id, attributes: !node || node.tag === "script" ? {} : safeAttributes(node.tag, a.attributes, node.svg, true) };
          }),
      };
    // Mouse moves, touch moves and dragging.
    case 1:
    case 6:
    case 12: {
      const positions = objects(data.positions)
        .filter((p) => Number.isInteger(p.id))
        .map((p) => ({ x: place(p.x), y: place(p.y), id: p.id, timeOffset: clamp(p.timeOffset, -60_000, 0) }));
      return positions.length ? { source, positions } : null;
    }
    // Clicks and the like.
    case 2:
      // rrweb knows 0 to 10, and stops at another one.
      if (!hasId || !Number.isInteger(data.type) || Number(data.type) < 0 || Number(data.type) > 10) return null;
      return { source, type: data.type, id, x: place(data.x), y: place(data.y), ...(Number.isInteger(data.pointerType) ? { pointerType: data.pointerType } : {}) };
    case 3:
      return hasId ? { source, id, x: place(data.x), y: place(data.y) } : null;
    case 4:
      return { source, width: side(data.width), height: side(data.height) };
    // Typing, masked.
    case 5:
      return hasId ? { source, id, text: typeof data.text === "string" ? data.text : "", isChecked: data.isChecked === true } : null;
    // Style sheets: rules added and removed, one property, and sheets a page adopts.
    case 8:
      return {
        source,
        ...sheet,
        ...(data.adds ? { adds: rules(data.adds) } : {}),
        ...(data.removes ? { removes: objects(data.removes).map((r) => ({ index: ruleAt(r.index) })).filter((r) => r.index !== undefined) } : {}),
        ...(typeof data.replace === "string" ? { replace: safeCss(data.replace) } : {}),
        ...(typeof data.replaceSync === "string" ? { replaceSync: safeCss(data.replaceSync) } : {}),
      };
    case 13: {
      const set = isObj(data.set) && typeof data.set.property === "string" ? { property: data.set.property, value: typeof data.set.value === "string" ? safeCss(data.set.value, data.set.property) : null, priority: data.set.priority === "important" ? "important" : "" } : null;
      const remove = isObj(data.remove) && typeof data.remove.property === "string" ? { property: data.remove.property } : null;
      const index = ids(data.index).slice(0, 20);
      return index.length && (set || remove) ? { source, ...sheet, index, ...(set ? { set } : {}), ...(remove ? { remove } : {}) } : null;
    }
    case 14: {
      const ranges = objects(data.ranges)
        .filter((r) => Number.isInteger(r.start) && Number.isInteger(r.end))
        .map((r) => ({ start: r.start, startOffset: clamp(r.startOffset, 0, 1e6), end: r.end, endOffset: clamp(r.endOffset, 0, 1e6) }));
      return { source, ranges };
    }
    case 15:
      if (!hasId) return null;
      return {
        source,
        id,
        styleIds: ids(data.styleIds),
        ...(data.styles ? { styles: objects(data.styles).filter((s) => Number.isInteger(s.styleId)).map((s) => ({ styleId: s.styleId, rules: rules(s.rules) })) } : {}),
      };
    default:
      return null;
  }
}

/** An event that's safe to play, or null. */
export function safeEvent(event: PlayEvent, known: Known): PlayEvent | null {
  const { type, timestamp, data } = event;
  if (type === 2) {
    known.nodes.clear();
    const node = safeNode(data.node, known, { left: MAX_NODES });
    if (!node || node.type !== 0) return null;
    const offset = isObj(data.initialOffset) ? data.initialOffset : {};
    return { type, timestamp, data: { node, initialOffset: { top: place(offset.top), left: place(offset.left) } } };
  }
  if (type === 3) {
    const change = safeChange(data, known);
    return change && { type, timestamp, data: change };
  }
  if (type === 4) {
    const href = text(data.href, 2000);
    return { type, timestamp, data: { href: HREF.test(href) ? href : "https://example.com/", width: side(data.width), height: side(data.height) } };
  }
  return null;
}

// ---- one time line ------------------------------------------------------------------

/** A page that was left open in the background: no more of its silence than this. */
const GAP = 3000;
/** Page views, goals and sales come from OpenRev's own data. */
const MARKS = new Map<string, [Mark["kind"], string]>([
  ["error", ["error", "message"]],
  ["rage", ["rage", ""]],
  ["dead", ["dead", ""]],
]);

/** The server doesn't keep more of one recording. */
const MAX_PARTS = 400;

/** All parts, four at a time. `cut`: there's more than `most` bytes, so the beginning is all there is. */
export async function loadParts(count: number, get: (n: number) => Promise<Uint8Array | null>, onPart: () => void, most = MAX_BYTES) {
  const parts: (Part | null)[] = [];
  let next = 1;
  let failed = 0;
  let bytes = 0;
  let cut = false;
  const work = async () => {
    while (next <= Math.min(count, MAX_PARTS)) {
      const n = next++;
      const data = await get(n);
      parts[n] = data && (await readPart(data));
      if (!parts[n]) failed++;
      bytes += parts[n]?.bytes ?? 0;
      onPart();
      if (bytes > most) {
        cut = next <= count;
        return;
      }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return { parts: parts.filter((p): p is Part => !!p), failed, cut };
}

/**
 * One time line from all parts. Each page the visitor opened is a clip, played one after the other: two tabs open at
 * the same time follow each other, because their changes can't be mixed.
 */
export function toPlayable(parts: Part[]): Playable {
  const pages = new Map<string, Part[]>();
  for (const part of parts) pages.set(part.page, [...(pages.get(part.page) ?? []), part]);
  const clips = [...pages.values()]
    .map((page) => page.sort((a, b) => a.n - b.n).flatMap((p) => p.events).sort((a, b) => a.timestamp - b.timestamp))
    .map((events) => {
      // A page starts with its size and a full picture. Without them its changes mean nothing.
      const first = events.findIndex((e) => e.type === 2);
      if (first < 0) return null;
      const meta = events.slice(0, first).filter((e) => e.type === 4).pop();
      const begin = meta ?? { type: 4, timestamp: events[first].timestamp, data: {} };
      return { events: [begin, ...events.slice(first).filter((e) => e.timestamp - begin.timestamp <= MAX_CLIP)] };
    })
    .filter((c): c is { events: PlayEvent[] } => !!c)
    .sort((a, b) => a.events[0].timestamp - b.events[0].timestamp);

  const out: Playable = { events: [], clips: [], marks: [], duration: 0, pages: [] };
  const known = nothingKnown();
  let at = 0;
  let before = 0;
  for (const { events } of clips) {
    const from = events[0].timestamp;
    const to = events[events.length - 1].timestamp;
    if (out.clips.length) at += Math.min(GAP, Math.max(0, from - before));
    out.clips.push({ from, to, at });
    known.nodes.clear();
    let drawn = false;
    for (const e of events) {
      const time = at + e.timestamp - from;
      if (e.type === 5) {
        const tag = text(e.data.tag);
        const [kind, field] = MARKS.get(tag) ?? [];
        const payload = isObj(e.data.payload) ? e.data.payload : {};
        if (tag === "page" && out.pages.length < MAX_MARKS) out.pages.push({ ts: e.timestamp, path: text(payload.path, 2000) });
        if (kind && out.marks.length < MAX_MARKS) out.marks.push({ at: time, kind, text: field ? text(payload[field]) : "" });
        continue;
      }
      // The changes of a page that can't be drawn would go into the one before it.
      if (e.type === 2) drawn = false;
      if (e.type === 3 && !drawn) continue;
      try {
        const safe = safeEvent(e, known);
        if (safe && e.type === 2) drawn = true;
        if (safe && out.events.length < MAX_EVENTS) out.events.push({ ...safe, timestamp: time });
      } catch (err) {
        if (!(err instanceof TooBig || err instanceof RangeError)) throw err;
      }
    }
    at += to - from;
    before = Math.max(before, to);
  }
  out.duration = at;
  return out;
}

/**
 * How far the server's clock is ahead of the visitor's, from pages both noted: the difference most of them agree on.
 * Null when they have none in common.
 */
export function clockDifference(seen: { ts: number; path: string }[], counted: { ts: number; path: string }[]): number | null {
  const differences = seen.flatMap((s) => counted.filter((c) => c.path === s.path).map((c) => c.ts - s.ts)).sort((a, b) => a - b);
  let best: number | null = null;
  let most = 0;
  for (let i = 0, end = 0; i < differences.length; i++) {
    while (end < differences.length && differences[end] - differences[i] <= 5000) end++;
    if (end - i > most || (end - i === most && Math.abs(differences[i]) < Math.abs(best!))) {
      best = differences[i];
      most = end - i;
    }
  }
  return best;
}

/** Where a moment on the server's clock is on the time line: in the clip that was open, else at the next one's start. */
export function placeOf(ts: number, clips: Clip[], duration: number): number {
  for (const clip of clips) {
    if (ts < clip.from) return clip.at;
    if (ts <= clip.to) return clip.at + ts - clip.from;
  }
  return duration;
}

/**
 * Stretches without anything the visitor did, longer than `min`: the player can skip them. None goes over one of the
 * `moments` it lists, or the second before it, where it starts to play when somebody picks one.
 */
export function idleTimes(events: PlayEvent[], duration: number, moments: number[] = [], min = 5000): [number, number][] {
  const out: [number, number][] = [];
  const at: { time: number; lead: number }[] = moments.map((time) => ({ time, lead: 1000 }));
  for (const e of events) {
    // Moves, clicks, scrolls, resizing, typing, touch, dragging, selections, and a new page.
    const did = e.type === 2 || (e.type === 3 && [1, 2, 3, 4, 5, 6, 12, 14].includes(Number(e.data.source)));
    if (did) at.push({ time: e.timestamp, lead: 500 });
  }
  let last = 0;
  for (const { time, lead } of at.sort((a, b) => a.time - b.time)) {
    if (time - last > min) out.push([last + 1000, time - lead]);
    last = time;
  }
  if (duration - last > min) out.push([last + 1000, duration]);
  // The longest ones, if there are very many.
  return out.length <= MAX_MARKS ? out : out.sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, MAX_MARKS).sort((a, b) => a[0] - b[0]);
}
