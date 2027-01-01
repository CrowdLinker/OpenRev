import { MIN_EXPECTED } from "./chance";

/**
 * What a finished A/B test says. Only the sums and the words: services/test-results.ts reads the numbers.
 *
 * The share of visitors who bought (or reached the goal) decides, once, at the end. Two versions that are the same find a
 * winner in at most 5% of tests: tests/test-result.test.ts simulates that. Money can take a winner away, but never make
 * one, because a few large orders decide it.
 */

/** 95%, two-sided. */
const CONFIDENCE = 1.959964;
/** A daily look for harm: so far below, chance alone gets in less than 1% of tests, although it's looked at every day. */
export const HARM = 3;
/** The split is wrong when chance gives such a difference less than once in a thousand tests. */
const SPLIT = 3.2905;
/** The share of visitors whose page said it showed another version. */
const WRONG = 0.01;
/** Visits where the versions came too late. Many of them are missing from both sides, but they're often the slow ones. */
export const LATE = 0.1;
/** With fewer buyers in a version, nothing can be said about its money. */
const MIN_BUYERS = 10;

export interface Side {
  visitors: number;
  /** Visitors who bought, or reached the goal. */
  conversions: number;
  /** Visitors who bought: the same as conversions, unless a goal decides. */
  buyers: number;
  /** What they paid, in minor units without refunds, and the sum of each one's squared. */
  money: number;
  squares: number;
}

export interface Numbers {
  original: Side;
  new: Side;
  wrong: number;
}

/** How much more the new version has, and the range it likely lies in. For shares 0.2 is 20% more; for money it's minor units per visitor. */
export interface Difference {
  change: number;
  low: number;
  high: number;
}

const rate = (s: Side) => (s.visitors ? s.conversions / s.visitors : 0);

/** How far the new version's share is above the original's, in standard errors. A bit less for few visitors, where the usual formula is too sure. */
export function distance(a: Side, b: Side): number {
  if (!a.visitors || !b.visitors) return 0;
  const all = (a.conversions + b.conversions) / (a.visitors + b.visitors);
  const each = 1 / a.visitors + 1 / b.visitors;
  const error = Math.sqrt(all * (1 - all) * each);
  const apart = rate(b) - rate(a);
  return error ? (Math.sign(apart) * Math.max(0, Math.abs(apart) - each / 2)) / error : 0;
}

/** Null when a version has nobody. */
export function shareDifference(a: Side, b: Side): Difference | null {
  if (!a.conversions || !b.conversions) return null;
  const ratio = rate(b) / rate(a);
  const error = CONFIDENCE * Math.sqrt(Math.max(0, 1 / a.conversions - 1 / a.visitors + 1 / b.conversions - 1 / b.visitors));
  return { change: ratio - 1, low: ratio * Math.exp(-error) - 1, high: ratio * Math.exp(error) - 1 };
}

/** Per visitor. Null when there are too few buyers to tell. */
export function moneyDifference(a: Side, b: Side): Difference | null {
  if (Math.min(a.buyers, b.buyers) < MIN_BUYERS) return null;
  const mean = (s: Side) => s.money / s.visitors;
  const spread = (s: Side) => Math.max(0, s.squares / s.visitors - mean(s) ** 2) / s.visitors;
  const change = mean(b) - mean(a);
  const error = CONFIDENCE * Math.sqrt(spread(a) + spread(b));
  return { change, low: change - error, high: change + error };
}

/** Why the numbers can't be trusted: one version has far more visitors, or pages showed another version than they should. */
export function problemOf({ original: a, new: b, wrong }: Numbers): "split" | "wrong" | null {
  const all = a.visitors + b.visitors;
  if (all && Math.abs(b.visitors - a.visitors) / Math.sqrt(all) > SPLIT) return "split";
  return wrong >= 3 && wrong / all > WRONG ? "wrong" : null;
}

/**
 * new, original: this one won. none: the difference can be chance. mixed: more buyers, but clearly less money.
 * too_few: too few conversions to say anything. untrusted: see problemOf.
 */
export type Verdict = "new" | "original" | "none" | "mixed" | "too_few" | "untrusted";

/** `paid`: whether the money in the numbers is known. */
export function decide(n: Numbers, paid: boolean): Verdict {
  if (problemOf(n)) return "untrusted";
  const { original: a, new: b } = n;
  const least = Math.min(a.visitors, b.visitors);
  if (!least || (least * (a.conversions + b.conversions)) / (a.visitors + b.visitors) < MIN_EXPECTED) return "too_few";
  const z = distance(a, b);
  if (Math.abs(z) <= CONFIDENCE) return "none";
  const money = paid ? moneyDifference(a, b) : null;
  if (money && (z > 0 ? money.high < 0 : money.low > 0)) return "mixed";
  return z > 0 ? "new" : "original";
}

/** Whether the new version does so much worse that the test has to stop before its end. */
export const isHarm = (n: Numbers): boolean => distance(n.original, n.new) < -HARM;

const percent = (v: number) => `${(v * 100).toFixed(2)}%`;
export const rates = (n: Pick<Numbers, "original" | "new">) => `${percent(rate(n.new))} against ${percent(rate(n.original))}`;

/** About a button on the test's page. */
export const SHOW_EVERYONE = " Until then, you can show the new version to everyone from here.";

/** The result in a few words, and what to make of it. `goal`: null for a purchase. */
export function verdictText(verdict: Verdict, n: Numbers, goal: string | null): { answer: string; advice: string } {
  const did = goal === null ? "bought" : `reached “${goal}”`;
  switch (verdict) {
    case "new":
      return { answer: "The new version won", advice: `More visitors ${did}: ${rates(n)}. Build the change into your website.${SHOW_EVERYONE}` };
    case "original":
      return { answer: "The original won", advice: `With the new version, fewer visitors ${did}: ${rates(n)}. Leave your website as it is.` };
    case "mixed":
      return { answer: "No winner: more buyers, but less money", advice: `${rate(n.new) > rate(n.original) ? "The new version" : "The original"} had more visitors who ${did}, but clearly earned less per visitor. Look at what they bought before you decide.` };
    case "none":
      return { answer: "No winner", advice: `The difference can be chance: ${rates(n)} ${did}. Most tests end like this. Keep the version you like better, or try a bigger change.` };
    case "too_few":
      return { answer: "Too few to tell", advice: `Too few visitors ${did} during the test. Next time, test an earlier step, which more visitors reach.` };
    case "untrusted":
      return problemOf(n) === "wrong"
        ? { answer: "Don't trust this result", advice: "Your pages often showed another version than the visitor should have had. Check how your website picks the version, then make a new test." }
        : { answer: "Don't trust this result", advice: "One version was counted for far more visitors than the other, and chance doesn't explain that. Often one of them is slower, fails for some visitors, sends them back or isn't reported everywhere. Fix that, then make a new test." };
  }
}
