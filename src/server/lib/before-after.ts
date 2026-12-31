import { countDistance, shareDistance, SURE, type Share } from "./chance";
import { localParts, zonedTime } from "./time";

/**
 * The same number of whole weeks before and after a day, and what can be said about the difference. The day itself
 * belongs to neither side: part of it was before the change. Whole weeks, so that both sides have the same weekdays.
 */

const DAY = 86_400_000;
/** Weeks on each side, at most. */
export const MAX_WEEKS = 4;
/** Weeks before the note that show how much the website's numbers change anyway. */
export const HISTORY_WEEKS = 8;
/** Changes from one week to the next that are needed to call one usual. */
const MIN_CHANGES = 3;
/** Two standard errors: the true change is in the range in about 19 of 20 cases. */
const RANGE = 1.96;

export interface Window {
  from: number;
  to: number;
}
export interface Windows {
  /** too_early: there's no whole week after it yet. no_before: the website has no whole week before it. */
  state: "ready" | "too_early" | "no_before";
  weeks: number;
  before: Window;
  after: Window;
  /** For too_early: the first day with something to see, YYYY-MM-DD. */
  lookAgain: string | null;
  /** The starts of the weeks before the note, the latest first. They end where the note's day starts. */
  history: number[];
}

/** `first`: the website's first visit. Its first day isn't whole, so it doesn't count. */
export function windowsAround(tz: string, ts: number, first: number | null, now: number): Windows {
  const p = localParts(tz, ts);
  // By the calendar: a day in which the clocks change isn't 24 hours.
  const day = (n: number) => zonedTime(tz, p.year, p.month, p.day + n);
  const number = (t: number) => {
    const d = localParts(tz, t);
    return Date.UTC(d.year, d.month - 1, d.day) / DAY;
  };
  const at = number(ts);
  const possible = first === null ? 0 : Math.max(0, Math.floor((at - number(first) - 1) / 7));
  // Today isn't over.
  const passed = Math.max(0, Math.floor((number(now) - at - 1) / 7));
  const weeks = Math.min(MAX_WEEKS, possible, passed);
  return {
    state: !possible ? "no_before" : !passed ? "too_early" : "ready",
    weeks,
    before: { from: day(-7 * weeks), to: day(0) },
    after: { from: day(1), to: day(1 + 7 * weeks) },
    lookAgain: possible && !passed ? new Date((at + 8) * DAY).toISOString().slice(0, 10) : null,
    history: Array.from({ length: Math.min(HISTORY_WEEKS, possible) }, (_, i) => day(-7 * (i + 1))),
  };
}

/** more, less: larger than chance and than the usual change. none: it could be chance. too_little: too few to tell. */
export type Verdict = "more" | "less" | "none" | "too_little";

export interface Change {
  before: number;
  after: number;
  /** 0.25 is 25% more. Null when there was nothing before. */
  change: number | null;
  /** Where the true change likely is. */
  range: [number, number] | null;
  /** How much it changes from one week to the next anyway. Null with too few weeks before the note. */
  usual: number | null;
  verdict: Verdict;
  /** It was already going the same way in the weeks before. */
  already?: true;
}

/** With so few, the error of a count can't be worked out from the count. */
const FEW = 4;

/** How much larger or smaller one number is than another, the same both ways: half as much is as far as twice as much. */
const step = (from: number, to: number) => Math.log(to / from);

function usualStep(values: number[]): number | null {
  const steps = values.slice(1).map((v, i) => Math.abs(step(v, values[i]))).sort((a, b) => a - b);
  if (steps.length < MIN_CHANGES) return null;
  const mid = steps.length >> 1;
  return steps.length % 2 ? steps[mid] : (steps[mid - 1] + steps[mid]) / 2;
}

function judge(a: number, b: number, error: number, z: number | null, weekly: number[], earlier: { from: number; z: number | null } | null): Change {
  const change = a > 0 ? b / a - 1 : null;
  const usual = usualStep(weekly);
  const moved = a > 0 && b > 0 ? step(a, b) : Infinity * Math.sign(b - a);
  const real = z !== null && Math.abs(z) > SURE && (usual === null || Math.abs(moved) > usual);
  const out: Change = {
    before: a,
    after: b,
    change,
    range: change === null || z === null ? null : [Math.max(-1, change - RANGE * error), change + RANGE * error],
    usual: usual === null ? null : Math.exp(usual) - 1,
    verdict: z === null ? "too_little" : real ? (z > 0 ? "more" : "less") : "none",
  };
  if (real && earlier && earlier.z !== null && Math.abs(earlier.z) > SURE && Math.sign(earlier.z) === Math.sign(z!)) {
    if (earlier.from <= 0 || a <= 0 || Math.abs(step(earlier.from, a)) >= Math.abs(moved) / 2) out.already = true;
  }
  return out;
}

const sum = (list: number[]) => list.reduce((x, y) => x + y, 0);

/** Compares two counts. `weekly`: the count of each week before the note, the latest first. */
export function countChange(before: number, after: number, weekly: number[], weeks: number): Change {
  const v = Math.max(after, FEW);
  const error = before > 0 ? Math.sqrt(v + (v * v) / before) / before : 0;
  const [near, far] = [sum(weekly.slice(0, weeks)), sum(weekly.slice(weeks, 2 * weeks))];
  // A week without any still has a distance to one with some.
  return judge(before, after, error, countDistance(after, before), weekly.map((n) => n + 0.5), weekly.length >= 2 * weeks ? { from: far, z: countDistance(near, far) } : null);
}

/** Compares two shares, such as visitors who bought. */
export function shareChange(before: Share, after: Share, weekly: Share[], weeks: number): Change {
  const rate = (s: Share) => (s.of ? Math.min(1, s.conversions / s.of) : 0);
  const [a, b] = [rate(before), rate(after)];
  // Of the count of conversions, less what can't vary in a share near 100%.
  const part = (s: Share, r: number) => (s.conversions > 0 ? (1 - r) / s.conversions : 0);
  const least = after.of ? Math.min(1, Math.max(after.conversions, FEW) / after.of) : 0;
  const error = a > 0 && least > 0 ? (least / a) * Math.sqrt(part(before, a) + (1 - least) / Math.max(after.conversions, FEW)) : 0;
  const add = (list: Share[]): Share => ({ of: sum(list.map((s) => s.of)), conversions: sum(list.map((s) => s.conversions)) });
  const [near, far] = [add(weekly.slice(0, weeks)), add(weekly.slice(weeks, 2 * weeks))];
  return judge(a, b, error, shareDistance(after, before), weekly.map((s) => (s.conversions + 0.5) / (s.of + 1)), weekly.length >= 2 * weeks ? { from: rate(far), z: shareDistance(near, far) } : null);
}
