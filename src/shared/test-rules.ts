import { cleanPages, FormError, matchesPage } from "./forms";
import { isTestKey, type Version, WHOLE } from "./tests";

/** What a test or flag is made of, and the checks on it. For the server and the dashboard: a website's visitors never load this. */

export const TEST_KINDS = ["test", "flag"] as const;
export type TestKind = (typeof TEST_KINDS)[number];

/**
 * Tests: made, running, over, and "everyone gets the new version until the owner builds it in".
 * A flag is live or a draft: turned off, nobody has it.
 */
export const TEST_STATUS = ["draft", "live", "ended", "kept"] as const;
export type TestStatus = (typeof TEST_STATUS)[number];

/** The names of the versions. They're in code and in links, so they're always the same. */
export const ORIGINAL = "original";
export const NEW = "new";
export const ON = "on";
export const OFF = "off";

/** Weekdays differ, so a test runs whole weeks. After eight, cookies are gone and the website has changed. */
export const TEST_WEEKS = { min: 2, max: 8 };

export const TEST_LIMITS = {
  /** Per website. */
  tests: 200,
  /** On at the same time: they're in what every page loads. */
  live: 20,
  name: 100,
  about: 1000,
};

/** What someone can do about it: shown as it is. */
export class TestError extends Error {}

export interface TestConfig {
  /** What's different in the new version, and why it should be better. */
  about: string;
  /** Where it runs, as in forms. None: every page. Only for tests. */
  pages: string[];
  not: string[];
  /** The goal that counts, or null for a purchase. Only for tests. */
  goal: string | null;
  weeks: number;
  /** The improvement to look for, in percent. */
  improvement: number;
  /** Who has a flag on, in parts of WHOLE. */
  share: number;
}

export const DEFAULT_TEST: TestConfig = { about: "", pages: [], not: [], goal: null, weeks: TEST_WEEKS.min, improvement: 20, share: 0 };

const words = (v: unknown, max: number, what: string): string => {
  if (typeof v !== "string") throw new TestError(`${what} must be text`);
  // Control characters: nobody types them, and PostgreSQL doesn't take all of them.
  // eslint-disable-next-line no-control-regex
  const clean = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (clean.length > max) throw new TestError(`${what} can have at most ${max} characters`);
  return clean;
};
const whole = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new TestError(`${what} must be a whole number from ${min} to ${max}`);
  return v;
};
const pages = (v: unknown, what: string): string[] => {
  try {
    return cleanPages(v, what);
  } catch (err) {
    throw err instanceof FormError ? new TestError(err.message) : err;
  }
};

export const cleanTestName = (v: unknown): string => {
  const name = words(v ?? "", TEST_LIMITS.name, "The name");
  if (!name) throw new TestError("Give it a name");
  return name;
};

/** A key from a name: "New pricing headline!" is new-pricing-headline. */
export const keyFrom = (name: string): string =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");

export const cleanTestKey = (v: unknown): string => {
  if (!isTestKey(v)) throw new TestError("The key can have small letters, digits and dashes, and at most 40 of them");
  return v;
};

/** `goalOf` makes a goal's name as it's stored, or null when it isn't one. What isn't given stays as it was. */
export function cleanTest(kind: TestKind, input: Record<string, unknown>, before: TestConfig, goalOf: (v: unknown) => string | null): TestConfig {
  const next = { ...before };
  if (input.about !== undefined) next.about = words(input.about, TEST_LIMITS.about, "The description");
  if (kind === "flag") {
    if (input.share !== undefined) next.share = whole(input.share, 0, WHOLE, "The share");
    return next;
  }
  if (input.pages !== undefined) next.pages = pages(input.pages, "The test's pages");
  if (input.not !== undefined) next.not = pages(input.not, "The pages without the test");
  if (input.goal !== undefined) {
    next.goal = input.goal === null ? null : goalOf(input.goal);
    if (input.goal !== null && !next.goal) throw new TestError("The goal must be a goal's name, or null for a purchase");
  }
  if (input.weeks !== undefined) next.weeks = whole(input.weeks, TEST_WEEKS.min, TEST_WEEKS.max, "The number of weeks");
  if (input.improvement !== undefined) next.improvement = whole(input.improvement, 1, 100, "The improvement");
  return next;
}

/** The versions while it's on, and what everyone gets otherwise. */
export function versionsOf(kind: TestKind, status: TestStatus, share: number): { versions: Version[]; otherwise: string } {
  if (kind === "flag") return { versions: [[ON, share], [OFF, WHOLE - share]], otherwise: OFF };
  const half = status === "kept" ? 0 : WHOLE / 2;
  return { versions: [[ORIGINAL, half], [NEW, WHOLE - half]], otherwise: ORIGINAL };
}

/** Whether some page matches both patterns. */
export function patternsMeet(a: string, b: string): boolean {
  // meet[j]: the rest of `a` and the rest of `b` from j can be the same text.
  let meet: boolean[] = Array.from({ length: b.length + 1 }, (_, j) => /^\**$/.test(b.slice(j)));
  for (let i = a.length - 1; i >= 0; i--) {
    const next = meet;
    meet = new Array<boolean>(b.length + 1);
    meet[b.length] = a[i] === "*" && next[b.length];
    for (let j = b.length - 1; j >= 0; j--) {
      if (a[i] === "*" || b[j] === "*") meet[j] = next[j] || meet[j + 1];
      else meet[j] = a[i] === b[j] && next[j + 1];
    }
  }
  return meet[0];
}

type Pages = { pages?: string[]; not?: string[] };

/** The page that two tests would both run on, as a pattern, or null. Sometimes it's careful: two lists of exceptions that only together leave nothing. */
export function sharedPage(a: Pages, b: Pages): string | null {
  const on = (t: Pages) => (t.pages?.length ? t.pages : ["*"]);
  // Everything a pattern matches is left out when an exception matches the pattern itself: its star can only be in one of the exception's.
  const out = (page: string) => [...(a.not ?? []), ...(b.not ?? [])].some((p) => matchesPage(p, page));
  for (const x of on(a)) for (const y of on(b)) if (!out(x) && !out(y) && patternsMeet(x, y)) return !y.includes("*") || (x.includes("*") && y.length > x.length) ? y : x;
  return null;
}
