import { convertMinor, currencyDigits, FALLBACK_RATES, fromMinor, toMinor, type Rates } from "./currency";

/** Public numbers: what's shown of them, and how. Also used by the dashboard, so nothing here needs the server. */

/** Fewer paying customers than this, and nothing is shown: a number would say what single people paid. */
export const MIN_CUSTOMERS = 5;
/** A channel is only named when at least this share of the money is linked to a visit. */
export const MIN_LINKED = 0.5;
/** Numbers that couldn't be read again stay this long, with their date. Then they're gone. */
export const KEEP_MS = 7 * 86_400_000;

/** The limits of the ranges, for a currency worth about a dollar. */
const STEPS = [0, 1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000];

export interface NumberSettings {
  /** The amount rounded to two digits instead of a range. */
  exact: boolean;
  growth: boolean;
  channel: boolean;
}
export const DEFAULT_SETTINGS: NumberSettings = { exact: false, growth: false, channel: false };

/** What one look at the providers found. Kept in the database; only `publicNumbers` decides what of it is shown. */
export interface Look {
  at: number;
  currency: string;
  /** What a dollar is worth in it, as a power of ten: ranges in yen start at 100,000. */
  scale: number;
  /** Of the last 30 days, in minor units, less what was given back. */
  revenue: number;
  customers: number;
  /** The 30 days before. */
  before: number;
  customersBefore: number;
  channel: string | null;
  /** The share of the money that is linked to a visit, 0 to 1. */
  linked: number;
  /** The names of the providers that were read, and of those that couldn't be. */
  read: string[];
  leftOut: { name: string; why: "unsupported" | "no_key" | "test" }[];
  /** Hashes of a few sales, to tell when two websites show the same account. */
  marks: string[];
  /** Products to count is set, so they are only some of the account's sales. */
  chosen: boolean;
}

/** Why the last look brought nothing. */
export type LookProblem = "no_provider" | "key" | "too_many" | "no_answer" | "products";

export interface PublicNumbers {
  /** `not_read`: there are no numbers from the last seven days. */
  status: "ok" | "too_few_customers" | "not_read";
  website: string;
  /** When the provider was last read (ISO 8601), or null. */
  as_of: string | null;
  /** False when today's look failed and the numbers are older. */
  read_today: boolean;
  /** The payment providers it was read from. */
  source: string[];
  currency: string | null;
  /** Of the last 30 days, in whole units of the currency. `to` is null for the highest range. */
  revenue: { about: number } | { from: number; to: number | null } | null;
  /** Against the 30 days before, in percent. Null when it isn't shown or can't be told. */
  growth: number | null;
  /** The channel that earned the most. Null when it isn't shown or can't be told. */
  channel: string | null;
}

const twoDigits = (n: number) => Number(n.toPrecision(2));

export function scaleOf(currency: string, rates: Rates): number {
  const rate = rates[currency] ?? FALLBACK_RATES[currency] ?? 1;
  return 10 ** Math.max(0, Math.round(Math.log10(rate)));
}

export function rangeOf(amount: number, scale: number): { from: number; to: number | null } {
  let i = STEPS.length - 1;
  while (i > 0 && STEPS[i] * scale > amount) i--;
  return { from: STEPS[i] * scale, to: i + 1 < STEPS.length ? STEPS[i + 1] * scale : null };
}

export function publicNumbers(website: string, settings: NumberSettings, look: Look | null, failed: boolean, now: number): PublicNumbers {
  const none = { website, read_today: false, source: [], currency: null, revenue: null, growth: null, channel: null };
  if (!look || now - look.at > KEEP_MS) return { status: "not_read", ...none, as_of: null };
  const known = { as_of: new Date(look.at).toISOString(), read_today: !failed, source: look.read };
  if (look.customers < MIN_CUSTOMERS) return { status: "too_few_customers", ...none, ...known };
  const amount = fromMinor(look.revenue, look.currency);
  const growth = settings.growth && look.customersBefore >= MIN_CUSTOMERS && look.before > 0 ? twoDigits((look.revenue / look.before - 1) * 100) : null;
  return {
    status: "ok",
    website,
    ...known,
    currency: look.currency,
    revenue: settings.exact ? { about: Number(twoDigits(amount).toFixed(currencyDigits(look.currency))) } : rangeOf(amount, look.scale),
    // Small changes in whole percent: more would tell more than the amount does.
    growth: growth === null ? null : Math.round(growth) || 0,
    channel: settings.channel ? look.channel : null,
  };
}

/** What is shown, in US dollars: the amount, or where the range starts. Never the amount behind a range. */
export function inDollars(n: PublicNumbers, rates: Rates): number | null {
  if (!n.revenue || !n.currency) return null;
  const shown = "about" in n.revenue ? n.revenue.about : n.revenue.from;
  return twoDigits(fromMinor(convertMinor(toMinor(shown, n.currency), n.currency, "USD", rates), "USD"));
}

const short = (n: number, currency: string) => new Intl.NumberFormat("en-US", { style: "currency", currency, notation: "compact", minimumFractionDigits: 0, maximumSignificantDigits: 3 }).format(n);

/** "$10K to $25K", "about $12K", "under $1K", "over $1M". */
export function revenueText(n: PublicNumbers): string {
  if (!n.revenue || !n.currency) return "";
  if ("about" in n.revenue) return `about ${short(n.revenue.about, n.currency)}`;
  const { from, to } = n.revenue;
  if (to === null) return `over ${short(from, n.currency)}`;
  return from ? `${short(from, n.currency)} to ${short(to, n.currency)}` : `under ${short(to, n.currency)}`;
}

export const growthText = (growth: number) => `${growth > 0 ? "+" : growth < 0 ? "−" : ""}${Math.abs(growth)}%`;
