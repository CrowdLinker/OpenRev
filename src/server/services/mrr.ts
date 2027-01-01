import type { Database } from "../db/types";
import { handSiteId } from "./by-hand";
import { intervalFromDays, intervalMs, isBillingUnit, monthlyFactor, type BillingInterval } from "../lib/billing";
import { planBuckets, type Interval } from "../lib/time";
import { attributionColumn, sessionFilterSql, UNATTRIBUTED, type StatsQuery } from "./stats";

/**
 * Monthly recurring revenue, built from subscription payments only (no provider API calls), so it works the same
 * for every provider and for imported history.
 *
 * Each subscription charge pays for one billing period. A subscription counts towards MRR from its first charge
 * for as long as charges keep covering time: a renewal that arrives within GRACE of the period's end continues it,
 * anything later is a churn followed by a reactivation. Its MRR is its latest charge spread over that charge's
 * interval (a $120 yearly charge is $10 MRR). Refunds don't change MRR: it measures recurring commitments, and
 * net revenue already shows them.
 */

const DAY = 86_400_000;
/** Late renewals (card retries, dunning) within this window don't count as churn. */
export const GRACE_MS = 7 * DAY;

/**
 * The visits (`s`) that brought subscriptions in, and what to bind: one query, however many there are. With a list of ids
 * instead, SQLite walks every visit of the website for each part of the list. `|| ''` keeps it from doing that here.
 */
const subscribersVisits = (q: StatsQuery) => ({
  sql: `s.id IN (SELECT ${attributionColumn(q.site, q.attribution)} FROM payments WHERE site_id = ? AND subscription_id IS NOT NULL) AND s.site_id || '' IN (?, ?)`,
  params: [q.site.id, q.site.id, handSiteId(q.site.id)],
});

interface Charge {
  ts: number;
  revenue: number;
  interval: BillingInterval | null;
  /**
   * The charge isn't the plan's price for one billing period. With that price and how often it's paid, when they are
   * known, how much the subscription's monthly price changed, when the charge only tells that, and when its period ends.
   */
  partial?: { plan: number | null; interval: BillingInterval | null; change?: number | null; until?: number | null };
  /** Not a charge: another website counts the subscription from here on (services/products.ts). */
  ends?: boolean;
  session: string | null;
}

export interface Segment {
  from: number;
  to: number; // exclusive; Infinity while the subscription is still active
  /** When the period that this charge paid for ends. */
  paidUntil: number;
  mrr: number;
}

export interface Subscription {
  key: string;
  firstTs: number;
  session: string | null;
  /** True when no charge had a billing interval and none could be inferred, so monthly was assumed. */
  assumedInterval: boolean;
  segments: Segment[];
}

/** Builds a subscription's coverage segments from its charges (sorted by time). */
export function buildSubscription(key: string, charges: Charge[], now: number): Subscription {
  const known = charges.map((c) => c.interval ?? c.partial?.interval).find(Boolean) ?? null;
  let fallback = known;
  const paid = charges.filter((c) => !c.ends);
  if (!fallback && paid.length > 1) {
    const gaps = paid
      .slice(1)
      .map((c, i) => (c.ts - paid[i].ts) / DAY)
      .filter((d) => d > 0.5)
      .sort((a, b) => a - b);
    fallback = gaps.length ? intervalFromDays(gaps[Math.floor(gaps.length / 2)]) : null;
  }
  const assumedInterval = !fallback;
  const base: BillingInterval = fallback ?? { unit: "month", count: 1 };

  const segments: Segment[] = [];
  // A charge that doesn't say its interval (a mid-cycle change) bills like the plan it follows.
  let current = base;
  let paidUntil = 0;
  charges.forEach((c, i) => {
    // The charge before it stops here. A later one starts anew.
    if (c.ends) {
      paidUntil = c.ts;
      return;
    }
    const interval = c.interval ?? c.partial?.interval ?? current;
    current = interval;
    const length = intervalMs(interval);
    // A plan's price is far off when nothing tells how often it's paid, so the charge itself counts then.
    const alone = ((fallback && c.partial?.plan) || c.revenue) * monthlyFactor(interval);
    const before = segments[segments.length - 1]?.mrr ?? 0;
    const changed = c.partial?.change && before ? before + c.partial.change : 0;
    // A bill of zero that only takes something away can take more than MRR knew of. The subscription goes on.
    const mrr = Math.round(changed > 0 ? changed : alone || before);
    // In the middle of a period that's already paid, it only pays for the rest of it. Near the end it's a renewal, unless
    // the provider said otherwise.
    const midCycle = !c.interval && paidUntil - c.ts > (c.partial ? 0 : length * 0.15);
    const until = c.partial?.until ?? 0;
    const end = until > c.ts ? until : midCycle ? paidUntil : c.ts + length;
    paidUntil = end;
    const next = charges[i + 1];
    let to: number;
    if (next) to = next.ts <= end + GRACE_MS ? next.ts : end;
    else to = now < end + GRACE_MS ? Infinity : end;
    if (to > c.ts) segments.push({ from: c.ts, to, paidUntil: end, mrr });
  });
  return { key, firstTs: charges[0].ts, session: charges[0].session, assumedInterval, segments };
}

/** A subscription's MRR at instant `t`. */
export function mrrAt(sub: Subscription, t: number): number {
  for (const s of sub.segments) if (s.from <= t && t < s.to) return s.mrr;
  return 0;
}

export interface Movements {
  new: number;
  expansion: number;
  reactivation: number;
  contraction: number;
  churn: number;
  new_subscribers: number;
  churned_subscribers: number;
}

const emptyMovements = (): Movements => ({ new: 0, expansion: 0, reactivation: 0, contraction: 0, churn: 0, new_subscribers: 0, churned_subscribers: 0 });

/** How each subscription's MRR changed between the instants `a` and `b` (a < b). Churn and contraction are negative. */
export function movements(subs: Subscription[], a: number, b: number): Movements {
  const m = emptyMovements();
  for (const s of subs) {
    const before = mrrAt(s, a);
    const after = mrrAt(s, b);
    if (before === after) continue;
    if (before === 0) {
      if (s.firstTs > a) {
        m.new += after;
        m.new_subscribers++;
      } else m.reactivation += after;
    } else if (after === 0) {
      m.churn -= before;
      m.churned_subscribers++;
    } else if (after > before) m.expansion += after - before;
    else m.contraction += after - before;
  }
  return m;
}

/** What a stored payment or bill says about its plan, in the website's currency (`rate`: what one unit of it is worth). */
function billed(
  r: Record<"billing_interval" | "plan_interval", string | null> & Record<"billing_interval_count" | "plan_amount" | "partial_tax" | "plan_change" | "paid_until" | "plan_interval_count", number | null>,
  rate: number,
): Pick<Charge, "interval" | "partial"> {
  const every = (unit: string | null, count: number | null) => (isBillingUnit(unit) ? { unit, count: Math.max(1, Number(count) || 1) } : null);
  const interval = every(r.billing_interval, r.billing_interval_count);
  if (!r.partial_tax) return { interval };
  return {
    interval,
    partial: {
      // The price before tax, with the tax this payment has.
      plan: r.plan_amount ? Number(r.plan_amount) * Number(r.partial_tax) * rate : null,
      change: r.plan_change ? Number(r.plan_change) * rate : null,
      interval: every(r.plan_interval, r.plan_interval_count),
      until: r.paid_until ? Number(r.paid_until) : null,
    },
  };
}

/** Payments read in one query. A page is about what D1 reads without holding up others. */
const PAGE = 5000;

/**
 * Reads payments (`p`) from the oldest on, a page at a time: a website can have tens of thousands. `select` is
 * what else to read next to the id and the time, `where` starts with AND.
 */
export async function readPayments<T>(db: Database, siteId: string, query: { select: string; joins?: string; where?: string; before: number }): Promise<T[]> {
  const out: T[] = [];
  let ts = -Number.MAX_SAFE_INTEGER;
  let id = "";
  for (;;) {
    const page = await db.all<T & { id: string; ts: number }>(
      `SELECT p.id, p.ts, ${query.select} FROM payments p ${query.joins ?? ""}
       WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND (p.ts > ? OR p.id > ?)${query.where ?? ""}
       ORDER BY p.ts, p.id LIMIT ${PAGE}`,
      [siteId, ts, query.before, ts, id],
    );
    for (const row of page) out.push(row);
    if (page.length < PAGE) return out;
    ({ ts, id } = page[page.length - 1]);
    ts = Number(ts);
  }
}

/** A payment, with what its bill says about the plan. */
export interface BilledPayment {
  id: string;
  provider: string;
  currency: string;
  subscription_id: string | null;
  ts: number;
  revenue: number;
  billing_interval: string | null;
  billing_interval_count: number | null;
  amount: number;
  plan_amount: number | null;
  partial_tax: number | null;
  plan_change: number | null;
  paid_until: number | null;
  plan_interval: string | null;
  plan_interval_count: number | null;
  /** The visit it's credited to. */
  sid: string | null;
}

/** What `readPayments` needs for a BilledPayment. `attr`: the column of the visit. */
export const billedColumns = (attr: string) => ({
  select: `p.provider, p.currency, p.subscription_id, p.revenue, p.billing_interval, p.billing_interval_count, p.amount, p.${attr} AS sid,
            l.plan_amount, l.partial_tax, l.plan_change, l.paid_until, l.plan_interval, l.plan_interval_count`,
  joins: `LEFT JOIN payment_links l ON l.partial_tax IS NOT NULL AND l.site_id = p.site_id
       AND l.provider = p.provider AND l.transaction_id = p.transaction_id AND l.subscription_id = p.subscription_id`,
});

/**
 * Loads the site's subscriptions (with filters applied to the session that brought each one in). `leaveOut` skips
 * charges by "provider currency".
 */
export async function loadSubscriptions(db: Database, q: StatsQuery, now = Date.now(), leaveOut?: ReadonlySet<string>): Promise<Subscription[]> {
  // Renewals up to the grace period after the range still tell whether a subscription was active at its end.
  const before = Math.min(q.range.to + GRACE_MS, now);
  const rows = await readPayments<BilledPayment>(db, q.site.id, {
    ...billedColumns(attributionColumn(q.site, q.attribution)),
    // COALESCE: otherwise SQLite may go by the index on subscriptions, and sort all of them for every page.
    where: " AND COALESCE(p.subscription_id, '') <> '' AND p.type <> 'refund' AND p.revenue > 0",
    before,
  });
  let subs = await subscriptionsOf(db, q.site.id, leaveOut ? rows.filter((r) => !leaveOut.has(`${r.provider} ${r.currency}`)) : rows, before, now);

  if (q.filters.length) {
    const f = sessionFilterSql(db, q.filters);
    const visits = subscribersVisits(q);
    const found = await db.all<{ id: string }>(`SELECT s.id FROM sessions s WHERE ${visits.sql}${f.sql}`, [...visits.params, ...f.params]);
    const keep = new Set(found.map((r) => r.id));
    subs = subs.filter((s) => s.session && keep.has(s.session));
  }
  return subs;
}

/** The subscriptions of these payments, which are sorted by time, before `before`, and none of them a refund or free. */
export async function subscriptionsOf(db: Database, siteId: string, rows: BilledPayment[], before: number, now: number): Promise<Subscription[]> {
  // Bills that came to nothing (a downgrade, or credit paid for them) change the plan without a payment.
  const unpaid = await db.all<Omit<BilledPayment, "id" | "currency" | "revenue" | "amount" | "sid">>(
    `SELECT provider, subscription_id, billed_at AS ts, billing_interval, billing_interval_count, plan_amount, partial_tax, plan_change, paid_until, plan_interval, plan_interval_count
     FROM payment_links WHERE site_id = ? AND billed_at < ? AND partial_tax IS NOT NULL ORDER BY billed_at`,
    [siteId, before],
  );
  const byKey = new Map<string, (Charge & { rate: number })[]>();
  for (const r of rows) {
    const key = `${r.provider}:${r.subscription_id}`;
    const list = byKey.get(key) ?? [];
    const rate = Number(r.amount) ? Number(r.revenue) / Number(r.amount) : 0;
    list.push({ ts: Number(r.ts), revenue: Number(r.revenue), ...billed(r, rate), session: r.sid, rate });
    byKey.set(key, list);
  }
  for (const b of unpaid) {
    const list = byKey.get(`${b.provider}:${b.subscription_id}`);
    const next = list ? list.findIndex((c) => c.ts > Number(b.ts)) : 0;
    const i = next === -1 ? list!.length : next;
    // It says nothing before the first payment, whose exchange rate it needs as well.
    if (!list || i === 0) continue;
    const { rate, session } = list[i - 1];
    const ends = b.paid_until !== null && Number(b.paid_until) === Number(b.ts);
    list.splice(i, 0, { ts: Number(b.ts), revenue: 0, ...billed(b, rate), session, rate, ...(ends ? { ends } : {}) });
  }
  return [...byKey].map(([key, charges]) => buildSubscription(key, charges, now));
}

export interface MrrPoint extends Movements {
  date: string;
  start: number;
  mrr: number;
  subscribers: number;
}

export interface MrrReport {
  summary: {
    mrr: number;
    arr: number;
    subscribers: number;
    arpu: number;
    mrr_start: number;
    subscribers_start: number;
    net_change: number;
    /** Share of subscribers active at the start who had churned by the end. */
    churn_rate: number | null;
    /** MRR lost to churn and contraction from subscribers active at the start, as a share of starting MRR. */
    revenue_churn_rate: number | null;
    /** End MRR of subscribers active at the start, as a share of starting MRR (includes expansion). */
    net_revenue_retention: number | null;
    /** Subscriptions whose interval was assumed to be monthly (no interval reported or inferable). */
    assumed_interval: number;
  } & Movements;
  timeseries: MrrPoint[];
}

const count = (subs: Subscription[], t: number) => subs.reduce((n, s) => n + (mrrAt(s, t) > 0 ? 1 : 0), 0);
const total = (subs: Subscription[], t: number) => subs.reduce((n, s) => n + mrrAt(s, t), 0);

export async function mrrReport(db: Database, q: StatsQuery, interval?: Interval, now = Date.now()): Promise<MrrReport> {
  const subs = await loadSubscriptions(db, q, now);
  const start = q.range.from - 1;
  const end = Math.min(q.range.to, now) - 1;

  const plan = planBuckets(q.site.timezone, q.range.from, q.range.to, interval ?? q.range.interval);
  const timeseries: MrrPoint[] = [];
  plan.buckets.forEach((b, i) => {
    if (b.start > now) return;
    const bStart = Math.max(b.start, q.range.from) - 1;
    const bEnd = Math.min(plan.buckets[i + 1]?.start ?? q.range.to, q.range.to, now) - 1;
    timeseries.push({ date: b.label, start: b.start, mrr: total(subs, bEnd), subscribers: count(subs, bEnd), ...movements(subs, bStart, bEnd) });
  });

  const sums = emptyMovements();
  for (const p of timeseries) for (const k of Object.keys(sums) as (keyof Movements)[]) sums[k] += p[k];

  const mrrStart = total(subs, start);
  const mrrEnd = total(subs, end);
  const activeAtStart = subs.filter((s) => mrrAt(s, start) > 0);
  const lostFromStart = activeAtStart.reduce((n, s) => n + Math.max(0, mrrAt(s, start) - mrrAt(s, end)), 0);
  const subscribers = count(subs, end);

  return {
    summary: {
      mrr: mrrEnd,
      arr: mrrEnd * 12,
      subscribers,
      arpu: subscribers ? Math.round(mrrEnd / subscribers) : 0,
      mrr_start: mrrStart,
      subscribers_start: activeAtStart.length,
      net_change: mrrEnd - mrrStart,
      churn_rate: activeAtStart.length ? activeAtStart.filter((s) => mrrAt(s, end) === 0).length / activeAtStart.length : null,
      revenue_churn_rate: mrrStart ? lostFromStart / mrrStart : null,
      net_revenue_retention: mrrStart ? activeAtStart.reduce((n, s) => n + mrrAt(s, end), 0) / mrrStart : null,
      assumed_interval: subs.filter((s) => s.assumedInterval && s.firstTs < q.range.to && s.segments.some((g) => g.to > q.range.from)).length,
      ...sums,
    },
    timeseries,
  };
}

const BREAKDOWN_COLUMNS = { channel: "channel", source: "source", utm_campaign: "utm_campaign", country: "country" } as const;
export type MrrGroup = keyof typeof BREAKDOWN_COLUMNS;
export const MRR_GROUPS = Object.keys(BREAKDOWN_COLUMNS) as MrrGroup[];
export const mrrGroup = (v: unknown): MrrGroup => (MRR_GROUPS.includes(v as MrrGroup) ? (v as MrrGroup) : "channel");

/** Current MRR and MRR won in the range, by what brought each subscription in. */
export async function mrrBreakdown(db: Database, q: StatsQuery, group: MrrGroup, now = Date.now()) {
  const subs = await loadSubscriptions(db, q, now);
  const start = q.range.from - 1;
  const end = Math.min(q.range.to, now) - 1;
  const col = BREAKDOWN_COLUMNS[group] ?? "source";

  const visits = subscribersVisits(q);
  const found = await db.all<{ id: string; value: string | null; referrer_domain: string | null }>(
    `SELECT s.id, s.${col} AS value, s.referrer_domain FROM sessions s WHERE ${visits.sql}`,
    visits.params,
  );
  const info = new Map(found.map((r) => [r.id, { value: r.value ?? "", meta: r.referrer_domain }]));

  const rows = new Map<string, { value: string; meta: string | null; mrr: number; subscribers: number; new_mrr: number; new_subscribers: number; churned_mrr: number }>();
  for (const s of subs) {
    const at = s.session ? info.get(s.session) : undefined;
    const value = at ? at.value : UNATTRIBUTED;
    const row = rows.get(value) ?? { value, meta: at?.meta ?? null, mrr: 0, subscribers: 0, new_mrr: 0, new_subscribers: 0, churned_mrr: 0 };
    const before = mrrAt(s, start);
    const after = mrrAt(s, end);
    if (after > 0) {
      row.mrr += after;
      row.subscribers++;
    }
    if (s.firstTs > start && s.firstTs <= end && after > 0) {
      row.new_mrr += after;
      row.new_subscribers++;
    }
    if (before > 0 && after === 0) row.churned_mrr += before;
    rows.set(value, row);
  }
  return [...rows.values()].filter((r) => r.mrr || r.new_mrr || r.churned_mrr).sort((a, b) => b.mrr - a.mrr || b.new_mrr - a.new_mrr);
}
