import type { Database } from "../db/types";
import { costBetween } from "../lib/cost-days";
import { costSpan, costsInRange, type CostRow } from "./costs";
import { attributionColumn, breakdown, includesRevenue, sessionFilterSql, UNATTRIBUTED, type Filter, type StatsQuery } from "./stats";
import type { AttributionModel } from "./sites";

/**
 * Costs next to the revenue they brought in, by channel, source or campaign.
 *
 * Revenue goes to the visit the attribution model picks, as in every other report. A source counts together with its
 * channel: what Google Ads cost stands next to the revenue of Google's ads, not of Google's free results.
 *
 * Payments and the visits they're attributed to are read as they are, which works for any range: they're kept when
 * other raw visits are deleted. Visitor counts come from the breakdown report.
 */

export type ProfitGroup = "channel" | "source" | "utm_campaign";
export const profitGroup = (v: unknown): ProfitGroup => (v === "source" || v === "utm_campaign" ? v : "channel");

export interface ProfitNumbers {
  /** Net revenue in the range: first payments and renewals, less refunds. */
  revenue: number;
  first_revenue: number;
  renewal_revenue: number;
  refunds: number;
  cost: number;
  /** Revenue less costs. */
  profit: number;
  /** Return on ad spend: revenue per unit of cost. Null without costs. */
  roas: number | null;
  /** The same with only first payments. */
  first_roas: number | null;
  /** People who paid for the first time in the range. */
  new_customers: number;
  cost_per_customer: number | null;
  /** All those customers have paid up to today, less refunds. */
  new_customers_revenue: number;
  /** The share of the costs they have paid back (1 = all of it). Null without costs. */
  paid_back: number | null;
  /** Days after their first payment by which they had paid back the costs. Null when they haven't. */
  payback_days: number | null;
}

export interface ProfitRow extends ProfitNumbers {
  /** The channel, source or campaign; "" for none, `__unattributed__` for payments without a visit. */
  value: string;
  /** With `source`: the channel the row is about. Null: every channel, as some of its costs name none. */
  channel?: string | null;
  meta?: string | null;
  /** Visitors in the range. With `source`: of the source in all its channels. */
  visitors: number;
  /** What stops this row from being a comparison. */
  note: "costs_without_visits" | "costs_without_revenue" | "revenue_without_costs" | "not_comparable" | null;
}

export interface ProfitReport {
  group: ProfitGroup;
  attribution: AttributionModel;
  /** False when a filter is set that costs can't follow (a country, a page…): the costs are left out then. */
  costs_included: boolean;
  /** Filters the costs can't follow. */
  unmatched_filters: string[];
  totals: ProfitNumbers;
  rows: ProfitRow[];
  /** Rows before `limit`. */
  count: number;
}

/** What costs know about themselves, by filter dimension. */
const COST_FIELDS: Record<string, "channel" | "source" | "campaign"> = { channel: "channel", source: "source", utm_campaign: "campaign" };

function passes(c: CostRow, f: Filter): boolean {
  const have = (c[COST_FIELDS[f.dim]] ?? "").toLowerCase();
  const values = f.values.map((v) => v.toLowerCase());
  const hit = f.op === "contains" || f.op === "not_contains" ? values.some((v) => have.includes(v)) : values.includes(have);
  return f.op === "is" || f.op === "contains" ? hit : !hit;
}

const n = (v: unknown) => Number(v ?? 0) || 0;
/** Names are compared without case: links are tagged by hand. */
const fold = (v: string | null | undefined) => (v ?? "").toLowerCase();

interface Sums {
  value: string;
  channel: string | null;
  meta: string | null;
  first: number;
  renewal: number;
  refunds: number;
  cost: number;
  customers: number;
  /** What the new customers paid, by days since their first payment. */
  byAge: Map<number, number>;
}

const emptySums = (value: string, channel: string | null = null, meta: string | null = null): Sums => ({
  value, channel, meta, first: 0, renewal: 0, refunds: 0, cost: 0, customers: 0, byAge: new Map(),
});

function numbersOf(s: Sums): ProfitNumbers {
  const revenue = s.first + s.renewal - s.refunds;
  let later = 0;
  let payback: number | null = null;
  for (const [age, amount] of [...s.byAge].sort((a, b) => a[0] - b[0])) {
    later += amount;
    if (payback === null && s.cost > 0 && later >= s.cost) payback = age;
  }
  // Refunds since then may have taken it below again.
  if (later < s.cost) payback = null;
  return {
    revenue,
    first_revenue: s.first,
    renewal_revenue: s.renewal,
    refunds: s.refunds,
    cost: s.cost,
    profit: revenue - s.cost,
    roas: s.cost > 0 ? revenue / s.cost : null,
    first_roas: s.cost > 0 ? s.first / s.cost : null,
    new_customers: s.customers,
    cost_per_customer: s.cost > 0 && s.customers > 0 ? Math.round(s.cost / s.customers) : null,
    new_customers_revenue: later,
    paid_back: s.cost > 0 ? later / s.cost : null,
    payback_days: payback,
  };
}

export async function profitReport(db: Database, q: StatsQuery, group: ProfitGroup, opts: { limit?: number; now?: number } = {}): Promise<ProfitReport> {
  if (!includesRevenue(q)) throw new Error("Costs are only for viewers who see revenue");
  const now = opts.now ?? Date.now();
  const attr = attributionColumn(q.site, q.attribution);
  const f = sessionFilterSql(q.filters);
  const join = q.filters.length ? "JOIN" : "LEFT JOIN";
  const unmatched = [...new Set(q.filters.filter((x) => !(x.dim in COST_FIELDS)).map((x) => x.dim as string))];
  const costs = unmatched.length ? [] : (await costsInRange(db, q.site, q.range)).filter((c) => q.filters.every((x) => passes(c, x)));
  const span = costSpan(q.site.timezone, q.range, now);

  type Paid = { found: number | null; channel: string | null; source: string | null; campaign: string | null; meta: string | null };
  const payments = await db.all<Paid & { first: number; renewal: number; refunds: number }>(
    `SELECT CASE WHEN s.id IS NULL THEN 0 ELSE 1 END AS found, s.channel AS channel, s.source AS source, s.utm_campaign AS campaign, MAX(s.referrer_domain) AS meta,
            SUM(CASE WHEN p.type = 'new' THEN p.revenue ELSE 0 END) AS first,
            SUM(CASE WHEN p.type = 'renewal' THEN p.revenue ELSE 0 END) AS renewal,
            SUM(CASE WHEN p.type NOT IN ('new', 'renewal') THEN -p.revenue ELSE 0 END) AS refunds
     FROM payments p ${join} sessions s ON s.id = p.${attr}
     WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}
     GROUP BY CASE WHEN s.id IS NULL THEN 0 ELSE 1 END, s.channel, s.source, s.utm_campaign`,
    [q.site.id, q.range.from, q.range.to, ...f.params],
  );
  // The customers won in the range, credited to the visit behind their first payment, and all they've paid since.
  // A customer is the same person as in the lifetime value report (customerLtv in stats.ts).
  const customer = "COALESCE(p.visitor_id, p.customer_id, p.email, p.id)";
  const won = await db.all<Paid & { age: number; revenue: number; customers: number }>(
    `WITH x AS (
       SELECT ${customer} AS ck, p.ts, p.revenue,
              MIN(p.ts) OVER (PARTITION BY ${customer}) AS first_ts,
              ROW_NUMBER() OVER (PARTITION BY ${customer} ORDER BY p.ts, p.id) AS nth,
              FIRST_VALUE(p.${attr}) OVER (PARTITION BY ${customer} ORDER BY p.ts, p.id) AS session_id
       FROM payments p WHERE p.site_id = ?
     )
     SELECT CASE WHEN s.id IS NULL THEN 0 ELSE 1 END AS found, s.channel AS channel, s.source AS source, s.utm_campaign AS campaign, MAX(s.referrer_domain) AS meta,
            (x.ts - x.first_ts) / 86400000 AS age, SUM(x.revenue) AS revenue, SUM(CASE WHEN x.nth = 1 THEN 1 ELSE 0 END) AS customers
     FROM x ${join} sessions s ON s.id = x.session_id
     WHERE x.first_ts >= ? AND x.first_ts < ?${f.sql}
     GROUP BY CASE WHEN s.id IS NULL THEN 0 ELSE 1 END, s.channel, s.source, s.utm_campaign, (x.ts - x.first_ts) / 86400000`,
    [q.site.id, q.range.from, q.range.to, ...f.params],
  );

  // Sources with a cost that names no channel can only be compared as a whole.
  const whole = new Set(group === "source" ? costs.filter((c) => c.source !== null && c.channel === null).map((c) => fold(c.source)) : []);
  const sums = new Map<string, Sums>();
  const at = (r: { channel: string | null; source: string | null; campaign: string | null; found?: number | null; meta?: string | null }): Sums => {
    const lost = r.found !== undefined && !Number(r.found);
    const value = lost ? UNATTRIBUTED : ((group === "channel" ? r.channel : group === "source" ? r.source : r.campaign) ?? "");
    const channel = group === "source" && !lost && !whole.has(fold(value)) ? (r.channel ?? "") : null;
    const key = JSON.stringify([fold(value), channel]);
    let s = sums.get(key);
    if (!s) sums.set(key, (s = emptySums(value, channel, r.meta ?? null)));
    s.meta ??= r.meta ?? null;
    return s;
  };
  const total = emptySums("");
  for (const r of payments) {
    for (const s of [at(r), total]) {
      s.first += n(r.first);
      s.renewal += n(r.renewal);
      s.refunds += n(r.refunds);
    }
  }
  for (const r of won) {
    const age = Math.floor(n(r.age));
    for (const s of [at(r), total]) {
      s.customers += n(r.customers);
      s.byAge.set(age, (s.byAge.get(age) ?? 0) + n(r.revenue));
    }
  }
  for (const c of costs) {
    const cost = costBetween(c, c.cost, span.from, span.to);
    if (!cost) continue;
    for (const s of [at(c), total]) s.cost += cost;
  }

  const visits = new Map<string, number>();
  const seen = await breakdown(db, { ...q, revenue: false }, group, { limit: 1000, sort: "visitors" });
  for (const v of seen) visits.set(fold(v.value), (visits.get(fold(v.value)) ?? 0) + v.visitors);
  const rows = [...sums.values()].map((s): ProfitRow => {
    const visitors = visits.get(fold(s.value)) ?? 0;
    const numbers = numbersOf(s);
    // Costs that name no campaign (source, channel) and revenue without one only have in common what they lack.
    const unnamed = s.value === "" && s.cost > 0;
    if (unnamed) Object.assign(numbers, { roas: null, first_roas: null, cost_per_customer: null, paid_back: null, payback_days: null });
    // The breakdown stops at 1,000 rows: beyond that, no count doesn't mean no visits.
    const unseen = s.value !== "" && visitors === 0 && seen.length < 1000;
    const paid = s.first !== 0 || s.renewal !== 0 || s.refunds !== 0;
    const note = unnamed ? "not_comparable" : s.cost > 0 ? (paid ? null : unseen ? "costs_without_visits" : "costs_without_revenue") : paid && !unmatched.length ? "revenue_without_costs" : null;
    return { value: s.value, ...(group === "source" ? { channel: s.channel } : {}), meta: s.meta, visitors, ...numbers, note };
  });
  // Rows with costs first: they're what the report is about.
  rows.sort((a, b) => b.cost - a.cost || b.revenue - a.revenue || a.value.localeCompare(b.value));
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 1000);
  return {
    group,
    attribution: (q.attribution ?? q.site.settings.attribution ?? "last_non_direct") as AttributionModel,
    costs_included: !unmatched.length,
    unmatched_filters: unmatched,
    totals: numbersOf(total),
    rows: rows.slice(0, limit),
    count: rows.length,
  };
}
