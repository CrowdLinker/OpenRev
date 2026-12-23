import { formatLocalDate, startOfLocalDay, zonedTime } from "./time";

/**
 * How much of a cost falls in a range. A cost belongs to whole days in the website's timezone and is spread evenly over
 * them. Everything is counted in positions: the number of days since 1970, with the time of day as a fraction. Shares
 * are differences of one rounded running total, so the parts of a cost always add up to the cent.
 */

export interface CostDays {
  /** First day, YYYY-MM-DD. */
  day_from: string;
  /** Last day (inclusive). Null only for a monthly cost without an end. */
  day_to: string | null;
  /** One amount for every month that starts on `day_from`. */
  monthly: number | boolean;
}

const DAY = 86_400_000;

/** Days since 1970 of a date. */
export function dayNumber(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00Z`) / DAY);
}

export function dayOf(number: number): string {
  return new Date(number * DAY).toISOString().slice(0, 10);
}

/** Whether `v` is a real date written YYYY-MM-DD. */
export function isDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

/** The position of an instant: its local day's number, plus how much of that day had passed. */
export function positionOf(tz: string, ms: number): number {
  const day = formatLocalDate(tz, ms);
  const start = startOfLocalDay(tz, ms);
  if (ms <= start) return dayNumber(day);
  const [y, m, d] = day.split("-").map(Number);
  const end = zonedTime(tz, y, m, d + 1);
  return dayNumber(day) + Math.min(1, (ms - start) / (end - start));
}

/** The first day of month `k` of a monthly cost: the same day of the month, or the month's last one if it's shorter. */
export function monthStart(first: string, k: number): number {
  const [y, m, d] = first.split("-").map(Number);
  const length = new Date(Date.UTC(y, m + k, 0)).getUTCDate();
  return Math.round(Date.UTC(y, m - 1 + k, Math.min(d, length)) / DAY);
}

function spread(amount: number, start: number, end: number, from: number, to: number): number {
  const total = (p: number) => Math.round((amount * (Math.min(Math.max(p, start), end) - start)) / (end - start));
  return total(to) - total(from);
}

/** The part of `amount` between two positions. */
export function costBetween(c: CostDays, amount: number, from: number, to: number): number {
  const start = dayNumber(c.day_from);
  const end = c.day_to === null ? Infinity : dayNumber(c.day_to) + 1;
  if (to <= start || from >= end || to <= from) return 0;
  if (!Number(c.monthly)) return spread(amount, start, end, from, to);
  const a = Math.max(from, start);
  const b = Math.min(to, end);
  // The month `a` is in, or the one before it: day numbers of months don't divide evenly.
  let k = Math.max(0, Math.floor((a - start) / 31) - 1);
  while (monthStart(c.day_from, k + 1) <= a) k++;
  let sum = 0;
  for (; monthStart(c.day_from, k) < b; k++) sum += spread(amount, monthStart(c.day_from, k), monthStart(c.day_from, k + 1), a, b);
  return sum;
}

/** Whether two costs share a day. */
export function daysOverlap(a: CostDays, b: CostDays): boolean {
  return (a.day_to === null || a.day_to >= b.day_from) && (b.day_to === null || b.day_to >= a.day_from);
}
