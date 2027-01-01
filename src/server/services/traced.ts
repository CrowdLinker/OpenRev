import { traceReason } from "../../shared/trace-reasons";
import type { Database } from "../db/types";
import { SET_BY_HAND, type MatchReason } from "./match";
import { attributionColumn, type StatsQuery } from "./stats";

/** Sales and what they brought in, in minor units of the website's currency. */
export interface Sales {
  revenue: number;
  payments: number;
}

export interface TracedShare extends Sales {
  /** What of it is credited to a visit. */
  traced_revenue: number;
  /** `traced_revenue` as a share of `revenue`, 0 to 1. Null without revenue. */
  rate: number | null;
}

export interface TracedReport extends TracedShare {
  /** The same for first payments and renewals apart. */
  first_payments: TracedShare;
  renewals: TracedShare;
  /** Why the rest isn't traced, biggest first. */
  reasons: ({ reason: MatchReason; provider: string } & Sales)[];
  /** Sales the share leaves out, because no set-up could have traced them. */
  left_out: {
    /** Made before the script saw its first visit, and renewals of subscriptions that started before it. */
    before_openrev: Sales;
    /** Made elsewhere, says the provider (an invoice, a point of sale, an order made by hand) or the owner. */
    outside_website: Sales;
    /** The owner named the source or picked the visit. OpenRev didn't find it, so it doesn't tell whether the set-up works. */
    set_by_hand: Sales;
    /** Stored before OpenRev kept reasons, and not looked at yet (explainOldPayments). */
    not_checked: Sales;
  };
}

export type LeftOut = keyof TracedReport["left_out"];

/** Whether the share leaves a sale without a visit out, and as what. It should say how well the set-up works, not how old the business is. */
export function leftOut(reason: MatchReason | null): LeftOut | null {
  if (!reason) return "not_checked";
  if (reason === "outside_website") return "outside_website";
  if (reason === "before_script") return "before_openrev";
  return null;
}

/**
 * "Revenue traced": how much of the range's sales OpenRev credits to a visit by itself, and why the rest isn't. Refunds don't count
 * (they'd hide the sale they give back), and filters don't apply: they pick visits, so everything they leave is traced.
 */
export async function tracedRevenue(db: Database, q: StatsQuery): Promise<TracedReport> {
  const rows = await db.all<{ type: string; provider: string; state: string | null; revenue: number; payments: number }>(
    // Like the reports, which show a sale as unattributed once the visit it was credited to is deleted.
    `SELECT type, provider, state, SUM(revenue) AS revenue, COUNT(*) AS payments
       FROM (SELECT p.type, p.provider, p.revenue,
                    CASE WHEN ${SET_BY_HAND} THEN 'by_hand' WHEN s.id IS NOT NULL THEN 'traced' WHEN p.last_session_id IS NOT NULL THEN 'visit_deleted' ELSE p.match_reason END AS state
               FROM payments p LEFT JOIN sessions s ON s.id = p.${attributionColumn(q.site, q.attribution)}
              WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND p.type <> 'refund') x
      GROUP BY type, provider, state`,
    [q.site.id, q.range.from, q.range.to],
  );
  const share = (): TracedShare => ({ revenue: 0, payments: 0, traced_revenue: 0, rate: null });
  const none = (): Sales => ({ revenue: 0, payments: 0 });
  const total = share();
  const first = share();
  const renewals = share();
  const left: TracedReport["left_out"] = { before_openrev: none(), outside_website: none(), set_by_hand: none(), not_checked: none() };
  const reasons = new Map<string, TracedReport["reasons"][number]>();
  const add = (to: Sales, r: Sales) => {
    to.revenue += r.revenue;
    to.payments += r.payments;
  };
  for (const row of rows) {
    const sales = { revenue: Number(row.revenue ?? 0), payments: Number(row.payments) };
    const traced = row.state === "traced";
    const reason = traced ? null : (row.state as MatchReason | null);
    const out = traced ? null : row.state === "by_hand" ? "set_by_hand" : leftOut(reason);
    if (out) {
      add(left[out], sales);
      continue;
    }
    for (const part of [total, row.type === "renewal" ? renewals : first]) {
      add(part, sales);
      if (traced) part.traced_revenue += sales.revenue;
    }
    if (reason) {
      const key = `${reason} ${row.provider}`;
      const entry = reasons.get(key) ?? { reason, provider: row.provider, ...none() };
      add(entry, sales);
      reasons.set(key, entry);
    }
  }
  for (const part of [total, first, renewals]) part.rate = part.revenue > 0 ? part.traced_revenue / part.revenue : null;
  return {
    ...total,
    first_payments: first,
    renewals,
    reasons: [...reasons.values()].sort((a, b) => b.revenue - a.revenue || b.payments - a.payments || a.reason.localeCompare(b.reason)),
    left_out: left,
  };
}

/** The report with each reason in the dashboard's words, for apps and assistants. `guide`: the page that says more, if there is one. */
export const inWords = (report: TracedReport) => ({
  ...report,
  reasons: report.reasons.map((r) => {
    const { label, why, fix, link } = traceReason(r.reason, r.provider);
    return { ...r, label, why, fix, guide: link?.href ?? null };
  }),
});
