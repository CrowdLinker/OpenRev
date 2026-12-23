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
 * - signed: came with the provider's signature, not looked up again
 * - imported: read from the provider earlier, not looked up again
 * - address: came to a secret address, without a signature
 * - owner: sent by the owner's own systems (the API, a custom webhook, their own WooCommerce shop)
 * - unknown: stored before OpenRev kept this
 * - test: the provider was in test mode, so no real money
 */
export const EVIDENCE = ["checked", "signed", "imported", "address", "owner", "unknown", "test"] as const;
export type Evidence = (typeof EVIDENCE)[number];

export type ProviderMode = "live" | "test" | "unknown";

/** Shares are whole percents of revenue, null when there's nothing to take a share of. */
type Share = number | null;

/** `small` marks the row where groups of fewer than MIN_CUSTOMERS customers were put together. */
export interface RevenueRow {
  name: string;
  small?: true;
  revenue: number;
  share: Share;
  customers: number;
  payments: number;
  /** Share of the row's payments found again at the provider. */
  checked: Share;
}

export interface MonthRow {
  /** First and last month (YYYY-MM). They differ where months with few customers were put together. */
  from: string;
  to: string;
  revenue: number;
  customers: number;
  payments: number;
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
  total: { revenue: number; payments: number; customers: number; new_customers: number };
  months: MonthRow[];
  evidence: { kind: Evidence; share: number; payments: number }[];
  providers: ProviderRow[];
  /** Providers and currencies with too few customers for a row of their own, put together in the report's currency. */
  small_providers: { names: string[]; months: ProviderMonth[] } | null;
  /** The ones that are too few even together. None of their money is anywhere in the report. */
  left_out_providers: string[];
  traced: {
    /** Shares of the money paid: linked to a visit, linked to a visit that was deleted since, and not linked. */
    linked: Share;
    deleted: Share;
    unlinked: Share;
    /** Not linked, from customers who first paid before the website was in OpenRev: nothing could have traced them. */
    before: Share;
    /** Linked, as a share of everything but `before`. */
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
    refund_payments: number;
    biggest_channel: { name: string; share: Share } | null;
    biggest: Share;
    top5: Share;
    top10: Share;
  };
  traffic?: {
    months: { month: string; visitors: number; visits: number; pageviews: number }[];
    channels: { name: string; visitors: number }[];
    /** Share of visits that came from Google Analytics or Plausible, not from OpenRev's own script. */
    imported: Share;
  };
}

export interface ProviderRow {
  provider: string;
  name: string;
  /** The provider's own currency, not the report's. */
  currency: string;
  months: ProviderMonth[];
  check: ProviderCheck | null;
}

/** Payments minus refunds. All providers have the same months put together, or the total would give a small one away. */
export interface ProviderMonth {
  from: string;
  to: string;
  amount: number;
  payments: number;
}

export interface ProviderCheck {
  at: string;
  mode: ProviderMode;
  found: number;
  /** Payments in the period that the provider lists and OpenRev doesn't have. */
  missing: number;
  /** Payments that both have, with another amount or date. */
  different: number;
}

export interface MrrSection {
  months: { month: string; mrr: number | null; subscribers: number }[];
  /** How MRR changed over the period, month by month added up. Changes by few subscribers are put together. */
  changes: { kind: MrrChange | "small"; amount: number }[];
  new_subscribers: number;
  lost_subscribers: number;
  /** Average share of subscribers lost in a month, in percent with one decimal. */
  monthly_churn: number | null;
  /** Of the subscribers at the start: whole percent still paying at the end. */
  still_paying: Share;
  assumed_monthly: number;
}
export type MrrChange = "new" | "upgrades" | "returned" | "downgrades" | "lost";

export const share = (part: number, whole: number): Share => (whole > 0 ? Math.round((100 * part) / whole) : null);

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

/** Joins each run of months until it has `enough` customers. Months without any payment stay as they are. */
export function mergeMonths<T extends { from: string; to: string; who: Set<number> }>(
  months: T[],
  join: (into: T, m: T) => T,
  enough: (m: T) => boolean = (m) => m.who.size >= MIN_CUSTOMERS,
): T[] {
  const out: T[] = [];
  let open: T | null = null;
  for (const m of months) {
    if (!open && !m.who.size) {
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
  return /@|\d[\d\s().-]{7,}\d|[0-9a-f]{16,}/i.test(text) || text.length > 80;
}

/** The page a buyer opens and the request behind it: kept out of caches, search engines and other sites' logs. */
export const isReportPath = (path: string) => /^(\/api)?\/report\//.test(path);
export const REPORT_HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };
