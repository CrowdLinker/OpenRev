import type { Database } from "../db/types";
import type { AdPlatform } from "../lib/ad-ids";
import { intervalMs } from "../lib/billing";
import { adAccounts, adNames } from "./ads";
import { handSiteId } from "./by-hand";
import { hasCosts } from "./costs";
import { billedColumns, GRACE_MS, readPayments, subscriptionsOf, type BilledPayment, type Subscription } from "./mrr";
import { adNaming, fitsFilters, paybackOf, profitReport, splitFilters } from "./profit";
import type { AttributionModel } from "./sites";
import { attributionColumn, includesRevenue, sessionFilterSql, UNATTRIBUTED, type StatsQuery } from "./stats";

/**
 * "Do customers stay?": of the customers each channel or source brought, how many still pay 1, 2, 3, 6 and 12 months
 * after their first subscription payment.
 *
 * Each month is looked at a week late (GRACE_MS), as a renewal may come that much later. There, a subscriber is one of:
 *
 * - still paying: a payment covers that day, and they paid again after their first period. The first payment of a second
 *   subscription only counts as that when it came around the end of the first period, or later.
 * - left: nothing covers it. Paused, canceled and refunded in full all look like this. Who comes back within REJOIN_MS,
 *   such as after a failed payment, never left.
 * - not asked yet: their first payment still covers it, such as a yearly one in month 3. They haven't decided anything.
 * - too early: that day hasn't come, or a renewal that's due may still come.
 *
 * Only the first two are in the share. People who only ever bought once can't stay or leave: they only count as customers.
 */

export const RETENTION_MONTHS = [1, 2, 3, 6, 12] as const;
/** With fewer people than this, one of them moves the share by more than 10 points, so there is none. */
export const MIN_ASKED = 10;
const DAY = 86_400_000;
/** Who pays again within this time after their last period ended never left. */
const REJOIN_MS = 30 * DAY;

const GROUPS = { channel: "channel", source: "source", utm_campaign: "campaign" } as const;
export type RetentionGroup = keyof typeof GROUPS;
export const RETENTION_GROUPS = Object.keys(GROUPS) as RetentionGroup[];
export const retentionGroup = (v: unknown): RetentionGroup => (RETENTION_GROUPS.includes(v as RetentionGroup) ? (v as RetentionGroup) : "channel");

export type Standing = "paying" | "left" | "not_asked" | "too_early";

/** When month `month` of someone who first paid at `start` is looked at. */
export const markOf = (start: number, month: number) => start + Math.round(intervalMs({ unit: "month", count: month })) + GRACE_MS;

/** How a subscriber stands at `mark`, by all their subscriptions. */
export function standingAt(subs: Pick<Subscription, "segments">[], mark: number, now: number): Standing {
  if (mark > now) return "too_early";
  const segments = subs.flatMap((s) => s.segments).sort((a, b) => a.from - b.from);
  const covering = segments.filter((s) => s.from <= mark && mark < s.to);
  if (!covering.length) {
    const ended = Math.max(...segments.filter((s) => s.to <= mark).map((s) => s.to));
    const next = segments.find((s) => s.from > mark);
    return next && next.from - ended <= REJOIN_MS ? "paying" : "left";
  }
  // An open one whose period is over only waits for a late renewal.
  if (covering.every((s) => s.to === Infinity && s.paidUntil <= mark)) return "too_early";
  const firstEnd = Math.min(...subs.flatMap((s) => (s.segments.length ? [s.segments[0].paidUntil] : [])));
  // Bought next to the first one, a second subscription says nothing about staying until its own renewal. A few days
  // before the end, it takes the place of the first one.
  const again = subs.some((s) => s.segments.some((x, i) => covering.includes(x) && (i > 0 || x.from >= firstEnd - GRACE_MS)));
  return again && firstEnd <= mark ? "paying" : "not_asked";
}

export interface RetentionMonth {
  month: number;
  /** Subscribers whose answer is known: they paid again, or left. */
  asked: number;
  still_paying: number;
  /** still_paying ÷ asked. Null when fewer than MIN_ASKED were asked. */
  share: number | null;
  /** Their first payment still covers this month, such as a yearly one in month 3. */
  not_asked_yet: number;
  /** How many of those have canceled already, as far as the payment provider said so. They leave when their period ends. */
  canceled: number;
  /** This month isn't over for them. */
  too_early: number;
}

interface Numbers {
  /** People whose first payment is a new sale in the range, one-time buyers included. */
  customers: number;
  /** Those who subscribed. The months are about them. */
  subscribers: number;
  months: RetentionMonth[];
  /** Costs in the range. Null when there are none to compare with. */
  cost: number | null;
  cost_per_customer: number | null;
  /** The share of the costs these customers have paid back (1 = all of it). */
  paid_back: number | null;
  /** Days after their first payment by which they had paid back the costs. Null when they haven't. */
  payback_days: number | null;
}

export interface RetentionRow extends Numbers {
  /** The channel, source or campaign; "" for none, `__unattributed__` for customers without a visit. */
  value: string;
  /** With `source`: the channel the row is about. Null: every channel, as some of its costs name none. */
  channel?: string | null;
  meta: string | null;
}

export interface RetentionReport {
  group: RetentionGroup;
  attribution: AttributionModel;
  months: number[];
  min_asked: number;
  total: Numbers;
  rows: RetentionRow[];
  /** Rows before `limit`. */
  count: number;
  /** Whether costs are in the report. */
  costs_included: boolean;
  /** Filters the costs can't follow, so they're left out. */
  unmatched_filters: string[];
  /** When the first subscriber with a known source is asked, or was. Null without any. */
  first_answer_at: number | null;
}

interface Paid extends BilledPayment {
  ck: string;
  type: string;
  transaction_id: string;
  ref: string | null;
  refund_of: string | null;
  visitor: string | null;
}

/** The payments that were refunded in full, by id. A part of the money back doesn't end a subscription. */
export function refundedInFull(payments: Paid[], refs: ReadonlyMap<string, string>): Set<string> {
  const refunds = payments.filter((p) => p.type === "refund");
  if (!refunds.length) return new Set();
  const sales = payments.filter((p) => p.type !== "refund");
  const byId = new Map<string, Paid>();
  for (const p of sales) if (p.ref) byId.set(`${p.provider}|${p.ref}`, p);
  for (const p of sales) byId.set(`${p.provider}|${p.transaction_id}`, p);
  const back = new Map<Paid, number>();
  const full = (p: Paid) => (back.get(p) ?? 0) >= Number(p.amount) - 1;
  /** Older refunds don't name their payment: the last one before it with the same amount, of the same subscription or person. */
  let same: Map<string, Paid[]> | null = null;
  const keys = (p: Paid) => [p.subscription_id ? `sub|${p.provider}|${p.subscription_id}` : null, `person|${p.ck}`].filter((k) => k !== null).map((k) => `${k}|${p.currency}|${Math.abs(Number(p.amount))}`);
  const guess = (r: Paid) => {
    if (!same) {
      same = new Map();
      for (const p of sales) for (const k of keys(p)) same.set(k, [...(same.get(k) ?? []), p]);
    }
    for (const k of keys(r)) {
      const hit = same.get(k)?.findLast((p) => Number(p.ts) <= Number(r.ts) && !full(p));
      if (hit) return hit;
    }
    return undefined;
  };
  for (const r of refunds) {
    const id = `${r.provider}|${r.refund_of}`;
    const sale = r.refund_of ? (byId.get(id) ?? byId.get(`${r.provider}|${refs.get(id)}`)) : guess(r);
    if (sale && sale.currency === r.currency) back.set(sale, (back.get(sale) ?? 0) + Math.abs(Number(r.amount)));
  }
  return new Set([...back.keys()].filter(full).map((p) => p.id));
}

const fold = (v: string | null | undefined) => (v ?? "").toLowerCase();

interface Tally {
  customers: number;
  subscribers: number;
  months: Record<Standing | "canceled", number>[];
  /** What the customers paid, by days since their first payment. */
  byAge: Map<number, number>;
}
const emptyTally = (): Tally => ({ customers: 0, subscribers: 0, byAge: new Map(), months: RETENTION_MONTHS.map(() => ({ paying: 0, left: 0, not_asked: 0, too_early: 0, canceled: 0 })) });

const monthsOf = (t: Tally): RetentionMonth[] =>
  RETENTION_MONTHS.map((month, i) => {
    const { paying, left, not_asked, too_early, canceled } = t.months[i];
    const asked = paying + left;
    return { month, asked, still_paying: paying, share: asked >= MIN_ASKED ? paying / asked : null, not_asked_yet: not_asked, canceled, too_early };
  });

export async function retentionReport(db: Database, q: StatsQuery, group: RetentionGroup, opts: { limit?: number; now?: number; /** False leaves the costs out, for viewers who don't see them. */ costs?: boolean } = {}): Promise<RetentionReport> {
  if (!includesRevenue(q)) throw new Error("This report is only for viewers who see revenue");
  const now = opts.now ?? Date.now();
  const attr = attributionColumn(q.site, q.attribution);
  // The same person as in the lifetime value report (customerLtv in stats.ts) and in Profit.
  // All payments are read once, with what their subscriptions need: D1 allows only so many queries per request.
  const billed = billedColumns(attr);
  const payments = await readPayments<Paid>(db, q.site.id, {
    select: `${billed.select}, COALESCE(p.visitor_id, p.customer_id, p.email, p.id) AS ck, p.type, p.transaction_id, p.ref, p.refund_of, p.visitor_id AS visitor`,
    joins: billed.joins,
    before: now + 1,
  });
  const refs = payments.some((p) => p.refund_of)
    ? await db.all<{ provider: string; ref: string; transaction_id: string }>(
        `SELECT r.provider, r.ref, r.transaction_id FROM payment_refs r
         WHERE r.site_id = ? AND r.ref IN (SELECT p.refund_of FROM payments p WHERE p.site_id = ? AND p.type = 'refund' AND p.refund_of IS NOT NULL)`,
        [q.site.id, q.site.id],
      )
    : [];
  const refunded = refundedInFull(payments, new Map(refs.map((r) => [`${r.provider}|${r.ref}`, r.transaction_id])));

  // A subscription's payments are all of the person who started it, even where a renewal doesn't say who paid.
  const people = new Map<string, { first: Paid; lastPaid: number; all: Paid[]; subs: { key: string; first: Paid }[] }>();
  const owner = new Map<string, string>();
  for (const p of payments) {
    const sub = p.subscription_id ? `${p.provider}:${p.subscription_id}` : null;
    const key = p.type !== "refund" && Number(p.revenue) > 0 ? sub : null;
    const ck = (sub && owner.get(sub)) || p.ck;
    let person = people.get(ck);
    if (!person) people.set(ck, (person = { first: p, lastPaid: 0, all: [], subs: [] }));
    person.all.push(p);
    if (p.type !== "refund") person.lastPaid = Number(p.ts);
    if (key && !owner.has(key)) {
      owner.set(key, ck);
      person.subs.push({ key, first: p });
    }
  }
  // Whose first payment here is a renewal or a refund was won before OpenRev knew the payments: nobody knows when.
  const won = [...people.values()].filter(({ first }) => first.type === "new" && Number(first.ts) >= q.range.from && Number(first.ts) < q.range.to);

  // A campaign can be filtered by its tag or by its name at the ad platform, as in Profit.
  const { own, others } = splitFilters(q.filters);
  const f = sessionFilterSql(others);
  const accounts = await adAccounts(db, q.site.id);
  const { named } = adNaming(accounts, accounts.length ? await adNames(db, q.site.id) : new Map());
  type Visit = { id: string; channel: string | null; source: string | null; campaign: string | null; meta: string | null; ad_platform: AdPlatform | null; campaign_id: string | null };
  // One query, as in mrr.ts: `|| ''` keeps SQLite from walking every visit of the website.
  const visits = won.length
    ? await db.all<Visit>(
        `SELECT s.id, s.channel, s.source, s.utm_campaign AS campaign, s.referrer_domain AS meta, s.ad_platform, s.campaign_id FROM sessions s
         WHERE s.id IN (SELECT p.${attr} FROM payments p WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND p.type = 'new') AND s.site_id || '' IN (?, ?)${f.sql}`,
        [q.site.id, q.range.from, q.range.to, q.site.id, handSiteId(q.site.id), ...f.params],
      )
    : [];
  const visitOf = new Map(visits.map(named).filter((v) => fitsFilters(v, own)).map((v) => [v.id, v]));

  // Payment providers' goals for a cancellation, of those who paid for more than a month at once. The visits and events
  // of people who paid are kept (raw-rows.ts). COALESCE keeps SQLite on the index by visitor.
  const cancellations = won.length
    ? await db.all<{ visitor_id: string; ts: number }>(
        `SELECT e.visitor_id, MAX(e.ts) AS ts FROM events e
         WHERE e.site_id = ? AND e.visitor_id IN (SELECT p.visitor_id FROM payments p WHERE p.site_id = ? AND p.ts >= ? AND p.type = 'new' AND (p.billing_interval = 'year' OR p.billing_interval_count > 1))
           AND COALESCE(e.type, '') = 'goal' AND e.name IN ('subscription_cancel_scheduled', 'subscription_ended') GROUP BY e.visitor_id`,
        [q.site.id, q.site.id, q.range.from],
      )
    : [];
  const canceledAt = new Map(cancellations.map((r) => [r.visitor_id, Number(r.ts)]));

  const withCosts = opts.costs !== false && (await hasCosts(db, q.site.id));
  const profit = withCosts ? await profitReport(db, q, group, { limit: 1000, now, visits: false }) : null;
  const costs = profit?.costs_included ? profit : null;
  const rowKey = (value: string, channel: string | null | undefined) => JSON.stringify([fold(value), channel ?? null]);
  const costOf = new Map((costs?.rows ?? []).map((r) => [rowKey(r.value, r.channel), r]));

  const charges = payments.filter((p) => p.subscription_id && p.type !== "refund" && Number(p.revenue) > 0 && Number(p.ts) < now && !refunded.has(p.id));
  const subs = new Map((await subscriptionsOf(db, q.site.id, charges, now, now)).map((s) => [s.key, s]));
  const total = emptyTally();
  const rows = new Map<string, Tally & { value: string; channel: string | null; meta: string | null }>();
  let firstAnswer: number | null = null;
  for (const person of won) {
    const visit = person.first.sid ? visitOf.get(person.first.sid) : undefined;
    if (!visit && q.filters.length) continue;
    const value = visit ? (visit[GROUPS[group]] ?? "") : UNATTRIBUTED;
    const from = group === "source" && visit ? (visit.channel ?? "") : null;
    // Costs that name no channel are those of the whole source.
    const channel = from !== null && costOf.has(rowKey(value, null)) ? null : from;
    const key = rowKey(value, channel);
    let row = rows.get(key);
    if (!row) rows.set(key, (row = { ...emptyTally(), value: costOf.get(key)?.value ?? value, channel, meta: null }));
    row.meta ??= visit?.meta ?? null;
    row.customers++;
    total.customers++;
    for (const p of person.all) {
      const age = Math.floor((Number(p.ts) - Number(person.first.ts)) / DAY);
      for (const t of [row, total]) t.byAge.set(age, (t.byAge.get(age) ?? 0) + Number(p.revenue));
    }
    const start = person.subs[0]?.first;
    if (start?.type !== "new") continue;
    row.subscribers++;
    total.subscribers++;
    const theirs = person.subs.map((s) => subs.get(s.key)).filter((s) => s !== undefined);
    // Who paid after canceling has come back.
    const canceled = (canceledAt.get(start.visitor ?? "") ?? 0) >= person.lastPaid;
    let answered = false;
    RETENTION_MONTHS.forEach((month, i) => {
      const mark = markOf(Number(start.ts), month);
      const standing = standingAt(theirs, mark, now);
      row.months[i][standing]++;
      total.months[i][standing]++;
      if (canceled && standing === "not_asked") {
        row.months[i].canceled++;
        total.months[i].canceled++;
      }
      const end = theirs.length ? Math.min(...theirs.map((s) => s.segments[0]?.paidUntil ?? 0)) : 0;
      if (visit && !answered && standing !== "not_asked" && end <= mark) {
        answered = true;
        firstAnswer = Math.min(firstAnswer ?? Infinity, mark);
      }
    });
  }

  // Paid back by the same payments as the months: Profit doesn't know whose a renewal is that only names its subscription.
  const money = (t: Tally, r: { cost: number; cost_per_customer: number | null; paid_back: number | null } | null | undefined) => {
    const { paid_back, payback_days } = paybackOf(t.byAge, r?.cost ?? 0);
    // Null in Profit: the costs can't be compared with these customers.
    return { cost: r?.cost ? r.cost : null, cost_per_customer: r?.cost_per_customer ?? null, ...(r?.paid_back != null ? { paid_back, payback_days } : { paid_back: null, payback_days: null }) };
  };
  const sorted = [...rows].sort(([, a], [, b]) => Number(a.value === UNATTRIBUTED) - Number(b.value === UNATTRIBUTED) || b.subscribers - a.subscribers || b.customers - a.customers || a.value.localeCompare(b.value));
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 1000);
  return {
    group,
    attribution: attr === "first_session_id" ? "first_touch" : attr === "last_session_id" ? "last_touch" : "last_non_direct",
    months: [...RETENTION_MONTHS],
    min_asked: MIN_ASKED,
    total: { customers: total.customers, subscribers: total.subscribers, months: monthsOf(total), ...money(total, costs?.totals) },
    rows: sorted.slice(0, limit).map(([key, r]) => ({
      value: r.value,
      ...(group === "source" ? { channel: r.channel } : {}),
      meta: r.meta,
      customers: r.customers,
      subscribers: r.subscribers,
      months: monthsOf(r),
      ...money(r, costOf.get(key)),
    })),
    count: sorted.length,
    costs_included: !!costs,
    unmatched_filters: profit?.unmatched_filters ?? [],
    first_answer_at: firstAnswer,
  };
}
