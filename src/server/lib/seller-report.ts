/**
 * The seller's report: what an owner shows to someone who may buy the business. This file has the shape of the frozen
 * data, which the page reads too, and the rules that keep single customers out of it.
 */

/** No amount of money in a report rests on fewer customers than this. */
export const MIN_CUSTOMERS = 5;

/** What the owner can leave out. The report says what is missing. Revenue and what stands behind it are always there. */
export const REPORT_SECTIONS = ["channels", "sources", "campaigns", "mrr", "retention", "customers", "traffic"] as const;
export type ReportSection = (typeof REPORT_SECTIONS)[number];

/**
 * What stands behind a payment, strongest first.
 * - checked: found again at the provider when the report was made, with the same amount and date
 * - imported: read from the provider's own address earlier, not looked up again
 * - signed: came with the provider's signature, not looked up again. The owner has the secret and could sign too
 * - address: came to a secret address, without a signature
 * - owner: sent by the owner's own systems (the API, a custom webhook, their own WooCommerce shop)
 * - unknown: stored before OpenRev kept this, or maybe from the provider's test mode
 * - test: the provider was in test mode, so no real money
 */
export const EVIDENCE = ["checked", "imported", "signed", "address", "owner", "unknown", "test"] as const;
export type Evidence = (typeof EVIDENCE)[number];

export type ProviderMode = "live" | "test" | "unknown";

/** Shares are whole percents of revenue, null when there's nothing to take a share of. */
type Share = number | null;

/** `small` marks the row where groups of fewer than MIN_CUSTOMERS customers were put together. */
export interface RevenueRow {
  name: string;
  small?: true;
  /** Rounded to `rounded_to`: a channel and a campaign can differ by one customer, whose exact payment it would give away. */
  revenue: number;
  share: Share;
  /** At least this many: rounded down to a multiple of 5, for the same reason. */
  customers: number;
  /** Share of the row's money found again at the provider, rounded down to tens. */
  checked: Share;
}

export interface MonthRow {
  /** First and last month (YYYY-MM). They differ where months with few customers were put together. */
  from: string;
  to: string;
  revenue: number;
  customers: number;
  payments: number;
  /** Rounded down to tens. */
  checked: Share;
  channels?: { name: string; share: number }[];
}

export interface SellerReport {
  format: 1;
  site: { name: string; domain: string };
  currency: string;
  timezone: string;
  /** First and last month. `partial` when the last month wasn't over yet. */
  period: { from: string; to: string; partial: boolean };
  made_at: string;
  openrev: string;
  sections: ReportSection[];
  left_out: ReportSection[];
  attribution: string;
  total: { revenue: number; payments: number; customers: number; new_customers: number; /** Payments that don't tell who paid. They count in no number of customers. */ unknown_payments: number };
  /** The month of the first payment OpenRev has. "New" customers are new since then, as far as it knows. */
  stored_since: string;
  /** What revenue by channel, source and campaign is rounded to. */
  rounded_to: number;
  /**
   * Revenue is rounded to `months_rounded_to`, at most 2% of the highest month: two exact months in which only one
   * customer came or left would tell what they paid.
   */
  months: MonthRow[];
  months_rounded_to: number;
  /** The owner counts payments made in a provider's test mode as revenue. */
  counts_tests: boolean;
  /**
   * Some payments under a payment provider's name are only the owner's word. They were sent through the API, or they are
   * tests that were counted while the setting above was on, which nothing stored tells apart.
   */
  maybe_tests: boolean;
  evidence: { kind: Evidence; share: number }[];
  providers: ProviderRow[];
  /** What was asked at each connected provider when the report was made, and what wasn't. */
  checks: ProviderCheck[];
  /** Providers and currencies with too few customers for a row of their own, put together in the report's currency. */
  small_providers: ({ names: string[] } & ProviderMonths) | null;
  /**
   * The ones that are too few even together. None of their money is anywhere in the report. `anonymous`: some of their
   * payments don't tell who paid, so nobody knows how many customers it was.
   */
  left_out_providers: { name: string; reason: "few" | "anonymous" }[];
  traced: {
    /** Shares of the money paid: linked to a visit, linked to a visit that was deleted since, and not linked. */
    linked: Share;
    deleted: Share;
    unlinked: Share;
    /** Not linked, and no set-up could have, as services/traced.ts has it: from before the first visit OpenRev saw,
     *  sold elsewhere (an invoice, a point of sale), and not looked at yet. */
    before: Share;
    elsewhere: Share;
    /** The owner named the source or picked the visit: that's their word, not OpenRev's. Missing in reports from before that was possible. */
    by_hand?: Share;
    not_checked: Share;
    /** Linked, as a share of everything but those. Null while some wasn't looked at: it would say more than is known. */
    of_traceable: Share;
    /** Of the linked revenue: where the provider holds the same visitor id. Null when nothing was checked. */
    at_provider: Share;
  };
  channels?: RevenueRow[];
  sources?: (RevenueRow & { channel: string })[];
  campaigns?: RevenueRow[];
  mrr?: MrrSection | null;
  retention?: { name: string; after: Record<"3" | "6" | "12", { of: number; share: number } | null> }[];
  customers?: {
    /** Refunded money, null when it rests on fewer than MIN_CUSTOMERS customers. */
    refunds: number | null;
    refund_share: Share;
    refund_payments: number | null;
    /** `name` is null when it has too few customers to be shown. */
    biggest_channel: { name: string | null; share: Share } | null;
    biggest: Share;
    top5: Share;
    top10: Share;
  };
  traffic?: {
    /** From the first month with a visit. `since` is that month when the report starts earlier. */
    since: string | null;
    /** The first day with a visit, a total or an import, when the report starts earlier. Missing in older reports. */
    since_day?: string | null;
    months: { month: string; visitors: number; visits: number; pageviews: number }[];
    /** `true`: visitors were counted from daily totals, so they are an estimate. */
    estimated?: true;
    channels: { name: string; visitors: number }[];
    /** Share of visits that came from Google Analytics or Plausible, not from OpenRev's own script. */
    imported: Share;
  };
}

export interface ProviderMonths {
  /** Payments minus refunds of the whole period, exact, to compare with the provider. */
  total: number;
  /** Amounts are rounded to `rounded_to`, like the report's months. */
  months: ProviderMonth[];
  rounded_to: number;
}

export interface ProviderRow extends ProviderMonths {
  provider: string;
  name: string;
  /** The provider's own currency, not the report's. */
  currency: string;
  /** Payments and refunds found again at the provider. */
  found: number;
}

/** Payments minus refunds. All providers have the same months put together, or the total would give a small one away. */
export interface ProviderMonth {
  from: string;
  to: string;
  amount: number;
  payments: number;
}

export interface ProviderCheck {
  provider: string;
  name: string;
  /** The account at the provider that was read, when the provider tells its name. */
  account: string | null;
  mode: ProviderMode;
  /** `unfinished`: it couldn't be read to the end. The others say why it wasn't asked. */
  state: "done" | "unfinished" | "unsupported" | "no_key" | "unreadable";
  at: string | null;
  /** Payments and refunds in the period that the provider lists and OpenRev doesn't have. */
  missing: number;
  missing_refunds: number;
  /** Payments that both have, but not the same. */
  different: number;
  /** Payments from before the period that the provider lists and OpenRev doesn't have: "new" customers may be old ones. */
  missing_before: number;
  /** Payments and refunds of the period in OpenRev that weren't in what the provider listed. Null when not counted. */
  not_found: number | null;
  /** The owner's settings leave some payments out: only some products, or one store. */
  filtered: boolean;
}

export interface MrrSection {
  /** All amounts here are rounded to this: exact ones would show what the one customer paid who came or left. */
  rounded_to: number;
  months: { month: string; mrr: number | null; subscribers: number }[];
  /** How MRR changed over the period, month by month added up. Changes by few subscribers are put together. */
  changes: { kind: MrrChange | "small"; amount: number }[];
  /** Some changes came from too few customers even together, and aren't there. */
  changes_left_out: boolean;
  new_subscribers: number;
  lost_subscribers: number;
  /** Average share of subscriptions lost in a full month, in percent with one decimal. */
  monthly_churn: number | null;
  /** Of the subscribers at the start: whole percent still paying at the end. */
  still_paying: Share;
  assumed_monthly: number;
}
export type MrrChange = "new" | "upgrades" | "returned" | "downgrades" | "lost";

/** A whole percent. 100 only when it is all of it. */
export const share = (part: number, whole: number): Share => (whole > 0 ? (part < whole ? Math.min(99, Math.round((100 * part) / whole)) : Math.round((100 * part) / whole)) : null);

/** A share rounded down to tens. 100 only when it is all of it. */
export const tens = (part: number, whole: number): Share => (whole > 0 ? Math.max(0, Math.floor((10 * part) / whole) * 10) : null);

/** A round step of at most 2% of `max`: 1, 2 or 5 with zeros. */
export function roundStep(max: number): number {
  if (max < 50) return 1;
  const goal = max / 50;
  const zeros = 10 ** Math.floor(Math.log10(goal));
  return zeros * (goal >= 5 * zeros ? 5 : goal >= 2 * zeros ? 2 : 1);
}

export interface Group {
  name: string;
  revenue: number;
  /** Indices of the customers behind it. */
  who: Set<number>;
}

/**
 * Puts groups with fewer than MIN_CUSTOMERS customers together, with the smallest of the others when that isn't enough
 * (else the rest could be worked out from the total). `hide` puts a group in whatever its size. `limit` caps the rows.
 */
export function mergeSmall<T extends Group>(groups: T[], join: (into: T | null, g: T) => T, opts: { limit?: number; hide?: (g: T) => boolean } = {}): { shown: T[]; small: T | null } {
  const shown = [...groups].sort((a, b) => b.revenue - a.revenue || (a.name < b.name ? -1 : 1));
  let small: T | null = null;
  const take = (i: number) => {
    small = join(small, shown.splice(i, 1)[0]);
  };
  for (let i = shown.length - 1; i >= 0; i--) if (shown[i].who.size < MIN_CUSTOMERS || opts.hide?.(shown[i])) take(i);
  while (shown.length > (opts.limit ?? Infinity)) take(shown.length - 1);
  while (small && (small as T).who.size < MIN_CUSTOMERS && shown.length) {
    let least = 0;
    shown.forEach((g, i) => {
      if (g.who.size <= shown[least].who.size) least = i;
    });
    take(least);
  }
  return { shown, small };
}

/** Joins each run of months until it has `enough` customers. Months without any money stay as they are. */
export function mergeMonths<T extends { from: string; to: string; revenue: number; who: Set<number> }>(
  months: T[],
  join: (into: T, m: T) => T,
  enough: (m: T) => boolean = (m) => m.who.size >= MIN_CUSTOMERS,
): T[] {
  const out: T[] = [];
  let open: T | null = null;
  for (const m of months) {
    if (!open && !m.who.size && !m.revenue) {
      out.push(m);
      continue;
    }
    open = open ? join(open, m) : m;
    if (enough(open)) {
      out.push(open);
      open = null;
    }
  }
  // What's left at the end goes with the months before it, back to the last ones with payments.
  while (open && out.length) {
    open = join(out.pop()!, open);
    if (enough(open)) break;
  }
  if (open) out.push(open);
  return out;
}

/** Whether a source or campaign name could point at a person: an email address, a phone number or a long id. */
export function namesSomeone(name: string): boolean {
  let text = name;
  try {
    text = decodeURIComponent(name);
  } catch {
    /* not encoded */
  }
  return /@|\d[\d\s().-]{7,}\d|[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(text) || text.length > 80;
}

/** The page a buyer opens and the request behind it: kept out of caches, search engines and other sites' logs. */
export const isReportPath = (path: string) => /^(\/api)?\/report\//.test(path);
export const REPORT_HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };
