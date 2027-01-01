/**
 * Tests and flags: which version someone gets. A flag is a rule for who sees what. A test is a flag with a fair split, a
 * goal and an end.
 *
 * The version is calculated from the visitor's id and the test's key, so nothing is stored to remember it. The browser,
 * the server and every SDK must get the same answer: tests/tests-shared.test.ts has values to check another copy with.
 * Used in the file that loads before a page shows, so: small, and nothing that only one of them has.
 */
import { matchesPage } from "./forms";

/** Shares are parts of this many, so 1% is 100. */
export const WHOLE = 10_000;

/** What `needs` may name in this version. A reader that doesn't know one shows the original. */
export const KNOWN_NEEDS: readonly string[] = [];

/** A test's key: it's part of what the version is calculated from, so it never changes once visitors have seen it. */
export const isTestKey = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9-]{1,40}$/.test(v);

/** Who or what gets a version: a visitor's id, or a visit's where there are no cookies. */
export const isUnit = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v);

/** MurmurHash3 (x86, 32 bits, seed 0) of a text in ASCII, as an unsigned number. */
export function murmur3(text: string): number {
  const turn = (x: number, n: number) => (x << n) | (x >>> (32 - n));
  const mix = (k: number) => Math.imul(turn(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);
  const { length } = text;
  let h = 0;
  let k = 0;
  for (let i = 0; i < length; i++) {
    k |= text.charCodeAt(i) << (8 * (i & 3));
    if ((i & 3) === 3) {
      h = (Math.imul(turn(h ^ mix(k), 13), 5) + 0xe6546b64) | 0;
      k = 0;
    }
  }
  h ^= mix(k) ^ length;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** A version's name, and its share of WHOLE. */
export type Version = [name: string, share: number];

/** Where a visitor stands in a test: 0 to 9,999. The product stays below 2^53, so it's exact. */
export const placeOf = (key: string, unit: string): number => Math.floor((murmur3(`${key}:${unit}`) * WHOLE) / 0x100000000);

/** The version at a place: the first one where the shares so far go beyond it. So a flag with "on" first only adds people when its share grows. */
export function versionAt(versions: readonly Version[], place: number): string | null {
  let sum = 0;
  for (const [name, share] of versions) if (place < (sum += share)) return name;
  return null;
}

/** A live test or flag, as websites and servers get it. */
export interface LiveTest {
  key: string;
  /** Only who saw a test is counted. */
  kind: "test" | "flag";
  versions: Version[];
  /** What everyone gets when it can't be told, or when it isn't on. */
  otherwise: string;
  /** Unix milliseconds. From then on it's over, also for a reader with an old answer. */
  until?: number;
  /** The pages it's on, as in forms (`onPage` in forms.ts). None: all of them. */
  pages?: string[];
  not?: string[];
  /** What a reader has to know to get it right. */
  needs?: string[];
  /** What the browser changes on the page. */
  changes?: unknown;
}

/** Many websites answer /Checkout and /checkout/ like /checkout. The pattern stays fast with an address of thousands of slashes. */
export const loose = (page: string): string => page.toLowerCase().replace(/(^\/|[^/])\/+$/, "$1");
/** Whether a pattern leaves a page out: in every spelling, because a mistake there costs more than a visitor who isn't counted. */
export const leavesOut = (pattern: string, page: string): boolean => matchesPage(loose(pattern), loose(page));

/** Whether a test is on a page. A page with its address after a # has two paths: with it, and without. */
export const isOnPage = ({ pages, not }: { pages?: string[]; not?: string[] }, ...paths: string[]): boolean =>
  (!pages || !pages.length || pages.some((p) => paths.some((path) => matchesPage(p, path)))) && !(not || []).some((p) => paths.some((path) => leavesOut(p, path)));

/** The answer of /api/tests/<website id>. */
export interface LiveTests {
  v: 1;
  /** The website's main domain, for the visitor's cookie. */
  domain: string;
  /** The website uses no cookies: a version holds for a visit, and is calculated from the visit's id. */
  visits: boolean;
  tests: LiveTest[];
}

/**
 * In a page's address: `#openrev_test=pricing-headline:new` shows that version, for the visit and without counting it.
 * After the #, because a draft's link has a secret in it, and that part reaches no server's log. Where the website's own
 * server shows the version, it has to know, so there it comes after a `?` (helpers/openrev-tests.ts).
 */
export const PREVIEW_PARAM = "openrev_test";

export interface Preview {
  key: string;
  version: string;
  /** Of a draft, which isn't in the public list: with it, the list has the draft too. */
  secret: string | null;
}

/** Reads what a preview link asks for: `key:version`, or `key:version:secret` for a draft. */
export function readPreview(text: string | null | undefined): Preview | null {
  const m = /^([a-z0-9-]{1,40}):([a-z]{1,20})(?::([A-Za-z0-9_-]{16,64}))?$/.exec(text || "");
  return m && { key: m[1], version: m[2], secret: m[3] || null };
}

export interface Pick {
  version: string;
  /** Whether it counts when they see it. */
  counted: boolean;
}

/**
 * The version for a visitor. `unit` is null when nobody can be told apart: without an id, or where the browser keeps
 * none. They get the original and don't count, because their next page could show the other version. `preview` is what a
 * preview link asked for, on this page or earlier in the visit.
 */
export function pickVersion(test: LiveTest, unit: string | null | undefined, now: number, preview?: Preview | null): Pick {
  if (preview && preview.key === test.key && test.versions.some(([name]) => name === preview.version)) return { version: preview.version, counted: false };
  const original = { version: test.otherwise, counted: false };
  if ((test.until && now >= test.until) || (test.needs || []).some((need) => KNOWN_NEEDS.indexOf(need) < 0)) return original;
  // Everyone gets this one, so there's nothing to tell apart.
  const all = test.versions.filter(([, share]) => share === WHOLE)[0];
  if (all) return { version: all[0], counted: false };
  const version = isUnit(unit) ? versionAt(test.versions, placeOf(test.key, unit)) : null;
  return version === null ? original : { version, counted: test.kind === "test" };
}
