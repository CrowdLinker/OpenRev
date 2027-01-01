import { failedReason } from "../../shared/failed-reasons";
import type { Database, SqlValue } from "../db/types";
import { handSiteId } from "./by-hand";
import { FIRST_PER_DAY, SETTLES_MS, type FailedKind } from "./failed-payments";
import type { AttributionModel } from "./sites";
import { attributionColumn, includesRevenue, sessionFilterSql, UNATTRIBUTED, valueCondition, type StatsQuery } from "./stats";

/**
 * Failed payments and refunds by where the customers came from: how many people's payment failed, how many of them paid
 * later, what's still open, why, and how much of the sales was given back. None of it is revenue.
 *
 * Bills of subscriptions and first purchases are two things, and nothing here adds them up: a bill is still owed, and
 * someone who gave up at their first purchase owes nothing. In each of the two, a person counts once in a row, however
 * many of their payments failed, and has paid later when all of those were paid.
 */

const GROUPS = { channel: "channel", source: "source", utm_campaign: "campaign" } as const;
/**
 * "Paid later" is up to now, so an older period has had more time. To compare two, everyone gets the same: this long after
 * the bill failed first. Who hasn't had it yet isn't counted.
 */
const SAME_TIME_MS = 14 * 24 * 3_600_000;
export type FailedGroup = keyof typeof GROUPS;
export const FAILED_GROUPS = Object.keys(GROUPS) as FailedGroup[];
export const failedGroup = (v: unknown): FailedGroup => (FAILED_GROUPS.includes(v as FailedGroup) ? (v as FailedGroup) : "channel");

interface Numbers {
  /** People with a bill that failed and wasn't paid within an hour, and those of them who have paid since. */
  bill_people: number;
  bill_paid_later: number;
  /** People with a bill that failed at least 14 days ago, and those of them who paid all of these within 14 days of the failure. */
  bill_people_14d: number;
  bill_paid_14d: number;
  /** People with a bill that's still open, and what they owe. */
  open_people: number;
  open_amount: number;
  /** People whose first purchase failed, and those of them who bought after all. */
  first_people: number;
  first_paid_later: number;
  /** Sales and refunds of the period, apart from failed payments. */
  sales: number;
  refunds: number;
  /** How many refunds that were. */
  refund_count: number;
  /** refunds ÷ sales. Null without sales. */
  refunded_share: number | null;
}

export interface FailedRow extends Numbers {
  /** The channel, source or campaign; "" for none, `__unattributed__` without a visit. */
  value: string;
  meta: string | null;
  /** The most common reason of the bills, and of the first purchases. */
  bill_reason: string | null;
  bill_reason_text: string | null;
  first_reason: string | null;
  first_reason_text: string | null;
}

export interface FailedReport {
  group: FailedGroup;
  attribution: AttributionModel;
  total: Numbers;
  rows: FailedRow[];
  /** Rows before `limit`. */
  count: number;
  /** Why, for everyone. `reason` is null when the provider didn't say. */
  reasons: { reason: string | null; text: string; bill_people: number; first_people: number }[];
  /** Failed first purchases that were only counted: they were above the limit of their day. In no other number, and of the whole website, whatever the filters. */
  above_limit: number;
}

const none = (): Numbers => ({ bill_people: 0, bill_paid_later: 0, bill_people_14d: 0, bill_paid_14d: 0, open_people: 0, open_amount: 0, first_people: 0, first_paid_later: 0, sales: 0, refunds: 0, refund_count: 0, refunded_share: null });
const share = <T extends Numbers>(n: T): T => ({ ...n, refunded_share: n.sales > 0 ? n.refunds / n.sales : null });

export async function failedReport(db: Database, q: StatsQuery, group: FailedGroup, opts: { limit?: number; now?: number } = {}): Promise<FailedReport> {
  if (!includesRevenue(q)) throw new Error("This report is only for viewers who see revenue");
  const now = opts.now ?? Date.now();
  const attr = attributionColumn(q.site, q.attribution);
  const f = sessionFilterSql(db, q.filters);
  const column = group;
  const sites: SqlValue[] = [q.site.id, handSiteId(q.site.id)];

  // The visit can be gone: the row then still says where it came from, also to these filters. The others need the visit.
  const ofVisit = sessionFilterSql(db, q.filters.filter((x) => !(x.dim in GROUPS)));
  const ofRow = q.filters.filter((x) => x.dim in GROUPS).map((x) => valueCondition(`(CASE WHEN s.id IS NOT NULL THEN s.${x.dim} ELSE x.${GROUPS[x.dim as FailedGroup]} END)`, x));
  const from = `FROM failed_payments x LEFT JOIN sessions s ON s.id = x.${attr} AND s.site_id = x.site_id
     WHERE x.site_id = ? AND x.first_failed_at >= ? AND x.first_failed_at < ? AND x.first_failed_at <= ? AND x.counts = 1${ofVisit.sql}${ofRow.map((c) => ` AND ${c.sql}`).join("")}`;
  const params: SqlValue[] = [q.site.id, q.range.from, q.range.to, now - SETTLES_MS, ...ofVisit.params, ...ofRow.flatMap((c) => c.params)];
  const value = `CASE WHEN s.id IS NOT NULL THEN COALESCE(s.${column}, '') WHEN x.channel IS NOT NULL THEN COALESCE(x.${GROUPS[group]}, '') ELSE '${UNATTRIBUTED}' END`;
  const person = "COALESCE(x.visitor_id, x.customer_id, x.id)";
  /** One row per person first, so that nobody counts twice. */
  const old = `x.first_failed_at <= ${Math.trunc(now - SAME_TIME_MS)}`;
  const count = (key: string) => `SELECT value, kind, MAX(meta) AS meta, COUNT(*) AS people, SUM(paid) AS paid_later, SUM(had_time) AS had_time, SUM(had_time * in_time) AS in_time, SUM(CASE WHEN owed > 0 THEN 1 ELSE 0 END) AS open_people, SUM(owed) AS open_amount
       FROM (SELECT ${key} AS value, x.kind AS kind, ${person} AS who, MAX(s.referrer_domain) AS meta, MIN(CASE WHEN x.status = 'paid' THEN 1 ELSE 0 END) AS paid,
                    MAX(CASE WHEN ${old} THEN 1 ELSE 0 END) AS had_time, MIN(CASE WHEN ${old} AND (x.status <> 'paid' OR x.closed_at IS NULL OR x.closed_at - x.first_failed_at > ${SAME_TIME_MS}) THEN 0 ELSE 1 END) AS in_time,
                    SUM(CASE WHEN x.status = 'open' AND x.kind = 'renewal' THEN x.value ELSE 0 END) AS owed ${from} GROUP BY 1, 2, 3) p GROUP BY value, kind`;
  type Counted = { value: string; kind: FailedKind; meta: string | null; people: number; paid_later: number; had_time: number; in_time: number; open_people: number; open_amount: number };

  const why = (key: string) => `SELECT ${key} AS value, x.kind, x.reason, COUNT(DISTINCT ${person}) AS people ${from} GROUP BY 1, 2, 3`;
  type Why = { value: string; kind: FailedKind; reason: string | null; people: number };

  const [byGroup, everyone, reasonRows, allReasons, money, days] = await Promise.all([
    db.all<Counted>(count(value), params),
    db.all<Counted>(count("'all'"), params),
    db.all<Why>(why(value), params),
    // On its own: someone can be in two rows for the same reason.
    db.all<Why>(why("'all'"), params),
    // Like every report about revenue: credited to a visit of the website, or to a source that was named by hand.
    db.all<{ value: string; meta: string | null; sales: number; refunds: number; refund_count: number }>(
      `SELECT CASE WHEN s.id IS NULL THEN '${UNATTRIBUTED}' ELSE COALESCE(s.${column}, '') END AS value, MAX(s.referrer_domain) AS meta,
              SUM(CASE WHEN p.type <> 'refund' THEN p.revenue ELSE 0 END) AS sales, SUM(CASE WHEN p.type = 'refund' THEN -p.revenue ELSE 0 END) AS refunds,
              SUM(CASE WHEN p.type = 'refund' AND p.revenue <> 0 THEN 1 ELSE 0 END) AS refund_count
         FROM payments p LEFT JOIN sessions s ON s.id = p.${attr} AND s.site_id IN (?, ?)
        WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql} GROUP BY 1`,
      [...sites, q.site.id, q.range.from, q.range.to, ...f.params],
    ),
    // A day's count can't be split by source. With filters it still says that some may be missing.
    db.all<{ n: number }>("SELECT seen - ? AS n FROM failed_payment_days WHERE site_id = ? AND day >= ? AND day <= ? AND seen > ?", [FIRST_PER_DAY, q.site.id, dayOf(q.range.from), dayOf(q.range.to - 1), FIRST_PER_DAY]),
  ]);

  const rows = new Map<string, FailedRow>();
  const rowOf = (key: string, meta: string | null) => {
    let row = rows.get(key);
    if (!row) rows.set(key, (row = { value: key, meta: null, bill_reason: null, bill_reason_text: null, first_reason: null, first_reason_text: null, ...none() }));
    row.meta ??= meta;
    return row;
  };
  const add = (to: Numbers, r: Counted) =>
    Object.assign(
      to,
      r.kind === "renewal"
        ? { bill_people: Number(r.people), bill_paid_later: Number(r.paid_later), bill_people_14d: Number(r.had_time), bill_paid_14d: Number(r.in_time), open_people: Number(r.open_people), open_amount: Number(r.open_amount) }
        : { first_people: Number(r.people), first_paid_later: Number(r.paid_later) },
    );
  for (const r of byGroup) add(rowOf(r.value, r.meta), r);
  const total = none();
  for (const r of everyone) add(total, r);
  for (const r of money) {
    const [sales, refunds, refund_count] = [Number(r.sales), Number(r.refunds), Number(r.refund_count)];
    total.sales += sales;
    total.refunds += refunds;
    total.refund_count += refund_count;
    // A source without either has nothing to say here.
    if (!refunds && !rows.has(r.value)) continue;
    Object.assign(rowOf(r.value, r.meta), { sales, refunds, refund_count });
  }

  const reasons = new Map<string | null, { bill_people: number; first_people: number }>();
  for (const r of allReasons) {
    const sum = reasons.get(r.reason) ?? { bill_people: 0, first_people: 0 };
    sum[r.kind === "renewal" ? "bill_people" : "first_people"] += Number(r.people);
    reasons.set(r.reason, sum);
  }
  const most = new Map<string, number>();
  // Of two that are as common, always the same one.
  for (const r of reasonRows.sort((a, b) => (a.reason ?? "").localeCompare(b.reason ?? ""))) {
    const people = Number(r.people);
    const kind = r.kind === "renewal" ? "bill" : "first";
    const row = rows.get(r.value);
    const key = `${kind}:${r.value}`;
    if (row && r.reason && people > (most.get(key) ?? 0)) {
      most.set(key, people);
      row[`${kind}_reason`] = r.reason;
      row[`${kind}_reason_text`] = failedReason(r.reason);
    }
  }

  const sorted = [...rows.values()].sort((a, b) => Number(a.value === UNATTRIBUTED) - Number(b.value === UNATTRIBUTED) || b.bill_people - a.bill_people || b.first_people - a.first_people || b.refunds - a.refunds || a.value.localeCompare(b.value));
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 1000);
  return {
    group,
    attribution: attr === "first_session_id" ? "first_touch" : attr === "last_session_id" ? "last_touch" : "last_non_direct",
    total: share(total),
    rows: sorted.slice(0, limit).map(share),
    count: sorted.length,
    reasons: [...reasons]
      .map(([reason, n]) => ({ reason, text: failedReason(reason), ...n }))
      .sort((a, b) => Number(a.reason === null) - Number(b.reason === null) || b.bill_people - a.bill_people || b.first_people - a.first_people),
    above_limit: days.reduce((n, d) => n + Number(d.n), 0),
  };
}

/** Counted by UTC day, as the limit is. */
const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);
