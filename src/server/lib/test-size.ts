/**
 * Whether an A/B test would give an answer on a website, and how long it takes. Only the sums: services/test-size.ts
 * reads the numbers they start from.
 *
 * Two versions with half of the visitors each. A difference that isn't there is found in 5% of tests (95% confidence),
 * and one that is there in 80%.
 */

const CONFIDENCE = 1.959964; // 95%, two-sided
const POWER = 0.841621; // 80%

/** Improvements to pick from, in percent. */
export const IMPROVEMENTS = [10, 20, 50] as const;
/** Weekdays differ, so a test runs whole weeks, and one week can be an odd one. */
export const MIN_WEEKS = 2;
/** After that, cookies are gone, the website has changed and a season has passed. */
export const MAX_WEEKS = 8;
/** Days of visits needed before a week's visitors can be told. */
export const MIN_DAYS = 7;

/** Visitors each version needs, when `rate` (0 to 1) of them convert and the new one makes it `improvement` percent more. */
export function visitorsPerVersion(rate: number, improvement: number): number | null {
  const better = rate * (1 + improvement / 100);
  if (!(rate > 0) || !(improvement > 0) || better >= 1) return null;
  return Math.ceil(((CONFIDENCE + POWER) ** 2 * (rate * (1 - rate) + better * (1 - better))) / (better - rate) ** 2);
}

/** The smallest improvement, in whole percent, that shows within MAX_WEEKS. Null when not even twice as many would. */
export function smallestImprovement(rate: number, visitorsPerWeek: number): number | null {
  const most = (visitorsPerWeek * MAX_WEEKS) / 2;
  for (let percent = 1; percent <= 100; percent++) {
    const needed = visitorsPerVersion(rate, percent);
    if (needed === null) return null;
    if (needed <= most) return percent;
  }
  return null;
}

export interface TestSizeInput {
  /** Full days the visitors and conversions were counted in. */
  days: number;
  visitors: number;
  /** Visitors who bought, or reached the goal. */
  conversions: number;
  improvement: number;
  /** The goal's name, or null for a purchase. */
  goal: string | null;
}

export type Verdict = "yes" | "too_long" | "too_high" | "no_conversions" | "no_visitors" | "too_early";

export interface TestSize {
  verdict: Verdict;
  /** The answer in a few words, and what to make of it. */
  answer: string;
  advice: string;
  visitors_per_week: number;
  /** Share of visitors who convert, 0 to 1. */
  rate: number;
  /** What the test needs: visitors per version, and conversions in both together. */
  visitors_per_version: number | null;
  conversions_needed: number | null;
  weeks: number | null;
  smallest_improvement: number | null;
}

const count = (n: number) => Math.round(n).toLocaleString("en-US");
const EARLIER = "measure an earlier step, which more visitors reach";

export function testSize(input: TestSizeInput): TestSize {
  const { days, visitors, improvement, goal } = input;
  // Sales can be of people who came before these days, or whom no visit is known of.
  const conversions = Math.min(input.conversions, visitors);
  const perWeek = days > 0 ? (visitors / days) * 7 : 0;
  const rate = visitors > 0 ? conversions / visitors : 0;
  const result = (verdict: Verdict, answer: string, advice: string, more: Partial<TestSize> = {}): TestSize => ({
    ...{ verdict, answer, advice, visitors_per_week: Math.round(perWeek), rate },
    ...{ visitors_per_version: null, conversions_needed: null, weeks: null, smallest_improvement: null },
    ...more,
  });

  if (days < MIN_DAYS) return result("too_early", "Too early to say", `This needs visits of ${MIN_DAYS} full days. So far there ${days === 1 ? "is 1" : `are ${days}`}.`);
  if (!visitors) return result("no_visitors", "No visitors to test with", "Nobody came in these days, so there is nobody to show two versions to.");
  if (!conversions)
    return goal === null
      ? result("no_conversions", "No sales to compare", `Nobody bought in these days (renewals don't count), so a test on sales can't give an answer. Instead, ${EARLIER}.`)
      : result("no_conversions", "Nothing to compare", `Nobody reached “${goal}” in these days, so a test on it can't give an answer. Instead, ${EARLIER}.`);

  const smallest = smallestImprovement(rate, perWeek);
  const needed = visitorsPerVersion(rate, improvement);
  if (needed === null) return result("too_high", "There isn't room for that much more", `${Math.round(rate * 100)}% of visitors do this already, so ${improvement}% more would be everyone. Look for a smaller change.`, { smallest_improvement: smallest });

  const weeks = Math.max(MIN_WEEKS, Math.ceil((2 * needed) / perWeek));
  const more = { visitors_per_version: needed, conversions_needed: Math.round(needed * rate * (2 + improvement / 100)), weeks, smallest_improvement: smallest };
  const what = goal === null ? "sales" : `visitors who reach “${goal}”`;
  if (weeks <= MAX_WEEKS) return result("yes", `About ${weeks} weeks`, `To see ${improvement}% more ${what}, each version needs about ${count(needed)} visitors.`, more);
  const few = `Too few ${what} for this.`;
  const next = smallest === null ? `Even twice as many wouldn't show in ${MAX_WEEKS} weeks. Instead, ${EARLIER}.` : `Look for a change of ${smallest}% or more, or ${EARLIER}.`;
  return result("too_long", weeks > 52 ? "Too long: more than a year" : `Too long: about ${weeks} weeks`, `${few} ${next}`, more);
}
