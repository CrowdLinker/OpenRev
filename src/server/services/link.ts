import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import type { MatchMethod } from "./match";
import { attributionSessions, knownVisitorSql, type PaymentRow } from "./payments";
import type { Site } from "./sites";

/**
 * Links payments later: once one payment of a customer is credited to a visit, the customer's others follow, before and
 * after it. That's how a renewal that came before its first sale gets a source, and how earlier sales are repaired
 * once the checkout passes the visitor's id.
 *
 * Only for the same customer or subscription at the same provider, as when a renewal arrives (resolveVisitor), and only
 * to visits from before each sale. What the owner set by hand stays.
 */

/** A customer's other payments. By id, so that SQLite uses the indexes on subscription and customer. */
const SAME_CUSTOMER = `id IN (SELECT id FROM payments WHERE site_id = ? AND subscription_id = ? UNION SELECT id FROM payments WHERE site_id = ? AND customer_id = ?)
        AND provider = ? AND id <> ?`;
const sameCustomer = (siteId: string, p: Pick<PaymentRow, "id" | "provider" | "customer_id" | "subscription_id">) => [siteId, p.subscription_id ?? "", siteId, p.customer_id ?? "", p.provider, p.id];

/**
 * Only a payment that a visitor was linked to directly decides over the customer's others. The other methods can go
 * back to an email, which anyone can claim from the tracker, and nothing tells afterwards.
 */
const DIRECT = ["checkout", "success_page"] satisfies MatchMethod[];
const decides = (method: MatchMethod | null) => (DIRECT as (MatchMethod | null)[]).includes(method);
const DECIDES = `last_session_id IS NOT NULL AND visitor_id IS NOT NULL AND match_method IN ('${DIRECT.join("', '")}')`;

/** Payments of one customer linked at once. The job does the rest (explainOldPayments). */
const MOST = 50;

type Credit = Pick<PaymentRow, "visitor_id" | "first_session_id" | "last_session_id" | "touch_session_id">;

async function credit(db: Database, p: PaymentRow, to: Credit): Promise<boolean> {
  const res = await db.run(
    // Not over a visitor of the website that the payment itself named, even if that one has no visit before it.
    `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = ?, match_reason = NULL
      WHERE id = ? AND last_session_id IS NULL AND match_set_by IS NULL
        AND (COALESCE(visitor_id, '') IN ('', ?) OR NOT ${knownVisitorSql("payments")})`,
    [to.visitor_id, to.first_session_id, to.last_session_id, to.touch_session_id, p.type === "refund" ? "refund" : "customer", p.id, to.visitor_id],
  );
  return res.changes > 0;
}

/** To the visits its visitor made before this payment. None when they first came later. */
async function creditVisitor(db: Database, siteId: string, p: PaymentRow, visitorId: string): Promise<boolean> {
  const s = await attributionSessions(db, siteId, visitorId, Number(p.ts));
  return !!s.last && credit(db, p, { visitor_id: visitorId, first_session_id: s.first, last_session_id: s.last, touch_session_id: s.touch });
}

/**
 * The sale a refund gives back, so that it takes the money from the visit that got it. The provider's id of that sale,
 * `related`, isn't stored. Without it, the refund may be for any earlier sale of at least its amount, so it only gets an
 * answer when that's the same for all of them.
 */
async function saleOf(db: Database, siteId: string, p: PaymentRow, related?: string | null): Promise<PaymentRow | null> {
  if (related) {
    return db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND provider = ? AND (transaction_id = ? OR ref = ?) AND id <> ? LIMIT 1", [siteId, p.provider, related, related, p.id]);
  }
  if (!p.customer_id && !p.subscription_id) return null;
  const sales = await db.all<PaymentRow>(
    `SELECT * FROM payments WHERE ${SAME_CUSTOMER} AND type <> 'refund' AND ts <= ? AND amount >= ? ORDER BY CASE WHEN amount = ? THEN 0 ELSE 1 END, ts DESC, id LIMIT ${MOST}`,
    [...sameCustomer(siteId, p), Number(p.ts), -Number(p.amount), -Number(p.amount)],
  );
  return new Set(sales.map(creditedTo)).size === 1 ? sales[0] : null;
}

const creditedTo = (p: PaymentRow) => [p.first_session_id, p.last_session_id, p.touch_session_id].join(" ");

/** Links a stored payment without a visit like another payment of its customer, a refund like its sale. Returns whether it did. */
export async function linkLikeCustomer(db: Database, siteId: string, p: PaymentRow, related?: string | null): Promise<boolean> {
  if (p.last_session_id || p.match_set_by) return false;
  if (p.type === "refund") {
    const sale = await saleOf(db, siteId, p, related);
    return !!sale?.last_session_id && credit(db, p, sale);
  }
  if (!p.customer_id && !p.subscription_id) return false;
  const other = await db.first<{ visitor_id: string }>(`SELECT visitor_id FROM payments WHERE ${SAME_CUSTOMER} AND ${DECIDES} ORDER BY ts, id LIMIT 1`, sameCustomer(siteId, p));
  return !!other && creditVisitor(db, siteId, p, other.visitor_id);
}

/** After a payment was credited to a visit: the customer's payments without one follow. Returns how many did. */
export async function linkCustomer(db: Database, siteId: string, p: PaymentRow): Promise<number> {
  if (!p.last_session_id || !p.visitor_id || !decides(p.match_method) || !(p.customer_id || p.subscription_id)) return 0;
  const others = await db.all<PaymentRow>(
    // Refunds last: they follow their sale.
    `SELECT * FROM payments WHERE ${SAME_CUSTOMER} AND last_session_id IS NULL AND match_set_by IS NULL
      ORDER BY CASE WHEN type = 'refund' THEN 1 ELSE 0 END, ts DESC LIMIT ${MOST}`,
    sameCustomer(siteId, p),
  );
  let linked = 0;
  for (const o of others) if (o.type === "refund" ? await linkLikeCustomer(db, siteId, o) : await creditVisitor(db, siteId, o, p.visitor_id)) linked++;
  if (others.length === MOST) await db.batch([leaveToJob(siteId, p)]);
  return linked;
}

/** Has explainOldPayments look at the customer's payments without a visit again. */
export function leaveToJob(siteId: string, p: Pick<PaymentRow, "id" | "provider" | "customer_id" | "subscription_id">): Statement {
  return {
    sql: `UPDATE payments SET match_reason = NULL WHERE ${SAME_CUSTOMER} AND last_session_id IS NULL AND match_set_by IS NULL AND match_reason IS NOT NULL`,
    params: sameCustomer(siteId, p),
  };
}

/**
 * After a provider's whole history was imported, which links nothing itself: payments of customers that have a linked
 * one now are looked at again.
 */
export function customersToJob(siteId: string, provider: string): Statement[] {
  return (["customer_id", "subscription_id"] as const).map((id) => ({
    sql: `UPDATE payments SET match_reason = NULL
           WHERE site_id = ? AND provider = ? AND last_session_id IS NULL AND match_set_by IS NULL AND match_reason IS NOT NULL AND ${id} IS NOT NULL
             AND EXISTS (SELECT 1 FROM payments o WHERE o.site_id = payments.site_id AND o.${id} = payments.${id} AND o.provider = payments.provider
                            AND o.last_session_id IS NOT NULL AND o.match_method IN ('${DIRECT.join("', '")}'))`,
    params: [siteId, provider],
  }));
}

/**
 * Both ways, for a payment that was just stored or linked. The payment itself is safe by then, so a failure here never
 * fails the request that brought it. Returns whether it has a visit now that it hadn't.
 */
export async function followCustomer(rt: Runtime, site: Pick<Site, "id">, p: PaymentRow, related?: string | null): Promise<boolean> {
  try {
    if (!p.last_session_id) return await linkLikeCustomer(rt.db, site.id, p, related);
    await linkCustomer(rt.db, site.id, p);
  } catch (err) {
    console.error(`[openrev] couldn't link the other payments of the customer of ${p.id}:`, err);
  }
  return false;
}
