/**
 * What a test changes on a page: texts, pictures, parts that are hidden or shown, or a second page. It's checked here
 * when a test is saved, and again in the visitor's browser (tracker/tests-head.ts). There's no code, HTML or free
 * selector in it, and nothing that the website itself could read as code (`codeIn`). So a stolen login can't run anything
 * on a website, unless that one picked signs for its code that `codeIn` doesn't know. The docs say so.
 */

export interface PartChange {
  is: "text" | "picture" | "hide" | "show";
  /** The places it's in: an id or the body, then steps to a child. More than one where a page has the same part for each screen size. */
  at: string[];
  /** What was there when the owner picked it: the text, the picture's address, or how the part's text begins. Where it's something else, nothing is changed. */
  was: string;
  to?: string;
  /** Which piece of text of the element, if not its first. */
  n?: number;
}
/** Only the version that isn't the original changes something. */
export type Changes = { page: string } | { parts: PartChange[] };

export class ChangeError extends Error {}

const MAX_PARTS = 20;
export const MAX_PLACES = 10;
const MAX_TEXT = 1000;
const MAX_ADDRESS = 2000;
/** How much of a part's text says that it's the same one. */
export const START = 60;

const PLACE = /^(?:body|#[A-Za-z][\w-]{0,60})(?:>[a-z][a-z0-9-]{0,40}:nth-of-type\([1-9]\d{0,3}\)){0,25}$/;
/** Text in these is code, or something the visitor typed. */
const NEVER = /^(?:script|style|noscript|template|textarea|title|head|link|meta|base|iframe|frame|object|embed|input|select|option|svg|math)$/;
export const mayChange = (name: string): boolean => !NEVER.test(name);
export const isPlace = (v: unknown): v is string => typeof v === "string" && v.length <= 490 && PLACE.test(v) && v.split(">").slice(1).every((step) => mayChange(step.split(":")[0]));

export const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * What a website could read as code in a text, or null. Vue, AngularJS and others take the page's own HTML as a template
 * and run what's between {{ and }}, or between other signs that the website picked. Some need only one brace, so none is
 * allowed: the page could have the other one. And scripts that animate headlines put a text back as HTML, where a < at
 * the end would go with the text of the next part.
 */
export const codeIn = (text: string): string | null => (/[{}]|\[[[%]|]]|\(\(|%%|<(?:[a-z/!?%[]|$)|&(?:#|lt|[a-z]+;)/i.exec(text) || [null])[0];

/** A path on the same website. A browser reads "//" and "/\" as the start of another one. */
export const isOwnPath = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_ADDRESS && /^\/(?![/\\])[^\s\\?#]*$/.test(v);

/** The address of a picture: only from the website itself or from where the picture before came from, and never without https there. */
export function pictureAddress(to: string, was: string, page: string): string | null {
  try {
    const [next, before, here] = [new URL(to, page), new URL(was, page), new URL(page)];
    if (next.username || next.password || codeIn(next.href)) return null;
    if (next.origin === here.origin) return next.href;
    return next.protocol === "https:" && (next.host === here.host || next.host === before.host) ? next.href : null;
  } catch {
    return null;
  }
}

/** What a reader has to know to show it (`needs` of a live test). */
export const needsOf = (changes: Changes): string[] => ("page" in changes ? ["page"] : [...new Set(changes.parts.map((part) => part.is))].sort());

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function only(v: Record<string, unknown>, keys: string[], what: string) {
  const other = Object.keys(v).find((key) => !keys.includes(key));
  if (other !== undefined) throw new ChangeError(`${what} can't have "${other.slice(0, 40)}"`);
}

function words(v: unknown, max: number, what: string): string {
  if (typeof v !== "string") throw new ChangeError(`${what} must be text`);
  // eslint-disable-next-line no-control-regex
  const clean = squash(v.replace(/[\u0000-\u001f\u007f]+/g, " "));
  if (clean.length > max) throw new ChangeError(`${what} can have at most ${max} characters`);
  return clean;
}

/** A new text or address, which the website may not read as code. */
function plain(text: string, what: string): string {
  const code = codeIn(text);
  if (code) throw new ChangeError(`${what} can't have ${code} in it: some websites would read that as code`);
  return text;
}

/** Whether a website could read one of them as code. They were refused when they were saved, but that rule may be newer. */
export const hasCode = (changes: unknown): boolean => isObject(changes) && Array.isArray(changes.parts) && changes.parts.some((part: PartChange) => codeIn(part.to ?? "") !== null);

function address(v: unknown, what: string): string {
  const url = words(v, MAX_ADDRESS, what);
  if (!/^(?:https:\/\/[^/\\]|\/(?![/\\])|[\w.-]+(?:\/|$|\?))/.test(url) || /[\s\\]/.test(url)) throw new ChangeError(`${what} must be a path on your website or start with https://`);
  return url;
}

/** The changes as they're stored, or a ChangeError that says what's wrong. */
export function cleanChanges(input: unknown): Changes {
  if (!isObject(input)) throw new ChangeError("The changes must be an object");
  if ("page" in input) {
    only(input, ["page"], "A test with a second page");
    if (!isOwnPath(input.page)) throw new ChangeError("The second page must be a path on your website, such as /pricing-b");
    return { page: input.page };
  }
  only(input, ["parts"], "The changes");
  if (!Array.isArray(input.parts) || !input.parts.length) throw new ChangeError("Change at least one part of the page");
  if (input.parts.length > MAX_PARTS) throw new ChangeError(`A test can change at most ${MAX_PARTS} parts`);
  const parts = input.parts.map((part: unknown, i): PartChange => {
    const what = `Change ${i + 1}`;
    if (!isObject(part)) throw new ChangeError(`${what} must be an object`);
    const { is, at, n } = part;
    if (is !== "text" && is !== "picture" && is !== "hide" && is !== "show") throw new ChangeError(`${what} must be a text, a picture, or a part to hide or show`);
    only(part, is === "text" ? ["is", "at", "was", "to", "n"] : is === "picture" ? ["is", "at", "was", "to"] : ["is", "at", "was"], what);
    if (!Array.isArray(at) || !at.length || at.length > MAX_PLACES || !at.every(isPlace)) throw new ChangeError(`${what} has a place that can't be changed`);
    if ((is === "hide" || is === "show") && at.some((place) => !place.includes(">") && place === "body")) throw new ChangeError(`${what} can't be the whole page`);
    const places = [...new Set(at as string[])];
    if (is === "picture") return { is, at: places, was: address(part.was, `${what}: the old address`), to: plain(address(part.to, `${what}: the new address`), `${what}: the new address`) };
    if (is !== "text") return { is, at: places, was: words(part.was, START, `${what}: the start of its text`) };
    const [was, to] = [words(part.was, MAX_TEXT, `${what}: the old text`), plain(words(part.to, MAX_TEXT, `${what}: the new text`), `${what}: the new text`)];
    // Without a text there's nothing to find again.
    if (!was || !to) throw new ChangeError(`${what} needs a text. To take a text away, hide it`);
    if (n !== undefined && !(Number.isInteger(n) && Number(n) >= 0 && Number(n) < 100)) throw new ChangeError(`${what} has a wrong number`);
    return { is, at: places, was, to, ...(n ? { n: Number(n) } : {}) };
  });
  // One of them would never be seen.
  const taken = new Set<string>();
  parts.forEach((part, i) => {
    for (const place of part.at) {
      const what = `${part.is === "show" ? "hide" : part.is} ${place} ${part.n ?? 0}`;
      if (taken.has(what)) throw new ChangeError(`Change ${i + 1} is for a part that another change is for already`);
      taken.add(what);
    }
  });
  return { parts };
}
