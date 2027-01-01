import { cleanPages, FormError } from "./forms";
import { ChangeError, cleanChanges, type Changes } from "./test-changes";
import { isOnPage, isTestKey, leavesOut, PREVIEW_PARAM, type Version, WHOLE } from "./tests";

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
  /** Who always has a flag: how many, and how long an id can be, as in `identify`. */
  people: 500,
  person: 200,
  /** Of the changes in the browser, as JSON: every page of the website loads them. */
  changes: 10_000,
};

/** Which kind of problem it is, for programs. `invalid`: something in the test itself. */
export type TestProblem = "invalid" | "not_allowed" | "page_not_allowed" | "page_taken" | "not_alone" | "too_many_live" | "not_checked" | "not_yours" | "over" | "changed";

/** What someone can do about it: shown as it is. */
export class TestError extends Error {
  constructor(
    message: string,
    readonly code: TestProblem = "invalid",
  ) {
    super(message);
  }
}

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
  /**
   * Who has a flag whatever its share: the ids that the website gives to `identify`. They're personal, so they're never in
   * what websites get (/api/tests), not even scrambled. Only the website's own server can ask for them (/api/v1/flags/people).
   */
  people: string[];
  /** What the browser changes on the page for the new version, or null when the website's own code shows it. Only for tests. */
  changes: Changes | null;
  /** When someone last looked at these changes on the real page. A test with changes can't start before. */
  checked: number | null;
  /**
   * With a second page: the test's first page that most visitors came to before it started. OpenRev looks for the second
   * one there. It stays: later, anyone could send pageviews that name another.
   */
  first?: FirstPage;
}

/** `host`: only when it isn't the website's own domain. */
export interface FirstPage {
  path: string;
  host?: string;
}

export const DEFAULT_TEST: TestConfig = { about: "", pages: [], not: [], goal: null, weeks: TEST_WEEKS.min, improvement: 20, share: 0, people: [], changes: null, checked: null };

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
export const cleanTestPages = (v: unknown, what: string): string[] => {
  try {
    const clean = [...new Set(cleanPages(v, what).map(plainPath))];
    // Paths are compared without it, so the test would never be on that page.
    const query = clean.find((page) => page.includes("?"));
    if (query) throw new TestError(`Leave out the ? and what comes after it in "${query}". A test is on a page whatever comes after the ?`);
    return clean;
  } catch (err) {
    throw err instanceof FormError ? new TestError(err.message) : err;
  }
};

const cleanPeople = (v: unknown): string[] => {
  if (!Array.isArray(v)) throw new TestError("The people must be a list of user ids");
  const people = [...new Set(v.map((id) => words(id, TEST_LIMITS.person, "A user id")))].filter(Boolean);
  if (people.length > TEST_LIMITS.people) throw new TestError(`A flag can have at most ${TEST_LIMITS.people} people on its list. For more, use its share of visitors`);
  return people;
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

/** The new version as a page of its own, or null. */
export const secondPageOf = (test: { changes?: unknown }): string | null => (test.changes as { page?: string } | null | undefined)?.page ?? null;

/** A path or a pattern the way OpenRev keeps paths, and the way they're compared: readable, and without the slash at its end. */
export const plainPath = (path: string): string => {
  let plain = path;
  try {
    plain = decodeURI(path);
  } catch {
    // Stays encoded.
  }
  // After a star, a slash would only be asked for where there never is one.
  return plain.replace(/([^*/])\/+$/, "$1");
};
/** Whether two paths are the same page. */
export const samePath = (a: string, b: string): boolean => plainPath(a) === plainPath(b);

/** The address that shows a version without counting it (PREVIEW_PARAM in tests.ts). `secret`: of a draft. */
export function previewLink(domain: string, { key, config }: { key: string; config: Pick<TestConfig, "pages" | "changes"> }, version: string, secret: string | null): string {
  const page = config.pages[0]?.replace(/\*.*/, "") || "/";
  const show = `${PREVIEW_PARAM}=${[key, version, secret].filter(Boolean).join(":")}`;
  const at = `https://${domain}${page.startsWith("/") ? page : "/"}`;
  // What the website's own code shows, its server has to know, and nothing after a # reaches it.
  return config.changes ? `${at}${at.includes("#") ? "&" : "#"}${show}` : at.replace(/(?=#)|$/, `?${show}`);
}

/** The changes as they're stored. */
export function cleanTestChanges(v: unknown): Changes | null {
  if (v === null) return null;
  let changes: Changes;
  try {
    changes = cleanChanges(v);
  } catch (err) {
    throw err instanceof ChangeError ? new TestError(err.message) : err;
  }
  if (JSON.stringify(changes).length > TEST_LIMITS.changes) throw new TestError("These changes are too long: every page of your website would have to load them. Change fewer parts, or use a second page");
  return changes;
}

/** `goalOf` makes a goal's name as it's stored, or null when it isn't one. What isn't given stays as it was. */
export function cleanTest(kind: TestKind, input: Record<string, unknown>, before: TestConfig, goalOf: (v: unknown) => string | null): TestConfig {
  const next = { ...before };
  if (input.about !== undefined) next.about = words(input.about, TEST_LIMITS.about, "The description");
  if (kind === "flag") {
    if (input.share !== undefined) next.share = whole(input.share, 0, WHOLE, "The share");
    if (input.people !== undefined) next.people = cleanPeople(input.people);
    return next;
  }
  if (input.pages !== undefined) next.pages = cleanTestPages(input.pages, "The test's pages");
  if (input.not !== undefined) next.not = cleanTestPages(input.not, "The pages without the test");
  if (input.goal !== undefined) {
    next.goal = input.goal === null ? null : goalOf(input.goal);
    if (input.goal !== null && !next.goal) throw new TestError("The goal must be a goal's name, or null for a purchase");
  }
  if (input.weeks !== undefined) next.weeks = whole(input.weeks, TEST_WEEKS.min, TEST_WEEKS.max, "The number of weeks");
  if (input.improvement !== undefined) next.improvement = whole(input.improvement, 1, 100, "The improvement");
  if (input.changes !== undefined) next.changes = cleanTestChanges(input.changes);
  const second = secondPageOf(next);
  if (second && isOnPage(next, plainPath(second))) throw new TestError(`The second page, ${second}, is one of the test's own pages. Visitors would be sent there again and again. Add it to the pages without the test`);
  // Someone looked at other changes, or at another page.
  if (JSON.stringify([next.changes, next.pages, next.not]) !== JSON.stringify([before.changes, before.pages, before.not])) next.checked = null;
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

/**
 * Whether two patterns can be for the same page. A page with its address after a # also counts as the page before it
 * (isOnPage), so `/` runs on `/#/checkout` too.
 */
export function pagesMeet(a: string, b: string): boolean {
  const before = (pattern: string) => pattern.split("#")[0];
  return patternsMeet(a, b) || (a.includes("#") !== b.includes("#") && patternsMeet(before(a), before(b)));
}

type Pages = { pages?: string[]; not?: string[]; changes?: unknown };

/** The page that two tests would both run on, as a pattern, or null. Sometimes it's careful: two lists of exceptions that only together leave nothing. */
export function sharedPage(a: Pages, b: Pages): string | null {
  // The second page belongs to the test too, whatever its own exceptions say: they're there to keep it out of the first ones.
  const on = (t: Pages): { page: string; not: string[] }[] => {
    const second = secondPageOf(t);
    return [...(t.pages?.length ? t.pages : ["*"]).map((page) => ({ page, not: t.not ?? [] })), ...(second ? [{ page: plainPath(second), not: [] }] : [])];
  };
  for (const x of on(a)) {
    for (const y of on(b)) {
      // Everything a pattern matches is left out when an exception matches the pattern itself: its star can only be in one of the exception's.
      const out = [...x.not, ...y.not].some((p) => leavesOut(p, x.page) || leavesOut(p, y.page));
      if (!out && pagesMeet(x.page, y.page)) return !y.page.includes("*") || (x.page.includes("*") && y.page.length > x.page.length) ? y.page : x.page;
    }
  }
  return null;
}
