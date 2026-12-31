import { cleanPages, FormError, matchesPage } from "../../shared/forms";
import { patternsMeet, plainPath, secondPageOf, TEST_LIMITS, TEST_WEEKS, TestError, type TestConfig } from "../../shared/test-rules";
import { leavesOut, loose } from "../../shared/tests";

/**
 * What a person allows a program to do with A/B tests on one website. It's part of the connection's permission
 * (assistant_sites.tests), and every call is checked against it. Nothing here comes from the program itself.
 */
export interface TestLimits {
  /** Only on these pages, as patterns. At least one: `*` is every page. */
  pages: string[];
  /** Never on these pages. */
  not: string[];
  /** It may make drafts. Always: without it, there's no permission. */
  create: boolean;
  /** It may also start and stop the tests it made. */
  start: boolean;
  /** How many of its tests may run at the same time. */
  live: number;
  /** How long one may run. */
  weeks: number;
}

/** Why a program stops a test before its end. That it looks like it's winning, or losing, isn't one of them. */
export const STOP_REASONS = {
  broken: "The new version doesn't work as it should",
  page_changed: "The page changed, so the test no longer compares the same two versions",
  asked: "Someone asked for it",
  limit: "A limit was reached that someone had set for it",
} as const;
export type StopReason = keyof typeof STOP_REASONS;
export const isStopReason = (v: unknown): v is StopReason => typeof v === "string" && Object.hasOwn(STOP_REASONS, v);

/** Drafts one program can leave behind on a website: there's room for 200 tests, and people need some too. */
export const MAX_PROGRAM_DRAFTS = 20;
/** Tests one program can start on a website within so many days, also when it stops them again. */
export const MAX_STARTS = 10;
export const STARTS_DAYS = 7;

export function cleanLimits(input: unknown): TestLimits {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TestError("Say what it may do with tests");
  const { pages, not, create, start, live, weeks } = input as Record<string, unknown>;
  if (create !== true || typeof start !== "boolean") throw new TestError("Choose whether it may only make drafts, or also start and stop its tests");
  const whole = (v: unknown, min: number, max: number, what: string) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new TestError(`${what} must be a whole number from ${min} to ${max}`);
    return v;
  };
  const limits = { create, start, live: whole(live, 1, TEST_LIMITS.live, "Tests at the same time"), weeks: whole(weeks, TEST_WEEKS.min, TEST_WEEKS.max, "The longest test") };
  try {
    // Written like the pages of a test, or the same page could look like another one.
    const plain = (v: unknown, what: string) => [...new Set(cleanPages(v, what).map(plainPath))];
    const own = plain(pages, "The pages it may test");
    if (!own.length) throw new TestError("Name at least one page it may test, such as /landing or /blog/*");
    return { pages: own, not: plain(not, "The pages it may never test"), ...limits };
  } catch (err) {
    throw err instanceof FormError ? new TestError(err.message) : err;
  }
}

/** Why this test isn't within the limits, or null. */
export function outsideLimits(test: Pick<TestConfig, "pages" | "not" | "weeks" | "changes">, limits: TestLimits): TestError | null {
  const no = (why: string) => new TestError(why, "page_not_allowed");
  if (secondPageOf(test)) return new TestError("An assistant can't send visitors to a second page. It can change parts of the page", "not_allowed");
  if (test.weeks > limits.weeks) return new TestError(`Its tests may run for at most ${limits.weeks} weeks`, "not_allowed");
  const on = test.pages.length ? test.pages : ["*"];
  // A pattern that matches another one's text matches all of its pages: its star can only be in one of the first's.
  const open = on.find((page) => !limits.pages.some((p) => matchesPage(p, page)));
  if (open !== undefined) return no(`It may only test ${limits.pages.join(", ")}. ${open === "*" ? "Say which of these pages the test is on" : `${open} isn't one of these pages`}`);
  for (const closed of limits.not) {
    if (test.not.some((p) => leavesOut(p, closed))) continue;
    // In every spelling, as a page that's left out of a test.
    const page = on.find((p) => patternsMeet(loose(p), loose(closed)));
    if (page !== undefined) return no(`It may never test ${closed}. ${page.includes("*") ? `Add ${closed} to the pages without the test` : "Pick another page"}`);
  }
  return null;
}
