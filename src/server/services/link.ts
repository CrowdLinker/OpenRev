import type { Runtime } from "../context";
import type { Database } from "../db/types";
import type { MatchMethod } from "./match";
import { attributionSessions, type PaymentRow } from "./payments";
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
const sameCustomer = (siteId: string, p: PaymentRow) => [siteId, p.subscription_id ?? "", siteId, p.customer_id ?? "", p.provider, p.id];

/** An email can be claimed from the tracker, so a payment linked by it alone doesn't decide over the customer's others. */
const decides = (method: MatchMethod | null) => method !== "email";

/** Renewals of one customer linked at once. More are left to the job, which looks at every payment (explainOldPayments). */
const MOST = 50;

async function link(db: Database, siteId: string, p: PaymentRow, visitorId: string): Promise<boolean> {
  const s = await attributionSessions(db, siteId, visitorId, Number(p.ts));
  // The customer's first visit was after this sale, so no visit led to it.
  if (!s.last) return false;
  const res = await db.run(
    `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = 'customer', match_reason = NULL
      WHERE id = ? AND last_session_id IS NULL AND match_set_by IS NULL`,
    [visitorId, s.first, s.last, s.touch, p.id],
  );
  return res.changes > 0;
}

/** Links a stored payment without a visit like another payment of its customer. Returns whether it did. */
export async function linkLikeCustomer(db: Database, siteId: string, p: PaymentRow): Promise<boolean> {
  if (p.last_session_id || p.match_set_by || !(p.customer_id || p.subscription_id)) return false;
  const other = await db.first<{ visitor_id: string }>(
    `SELECT visitor_id FROM payments
      WHERE ${SAME_CUSTOMER} AND last_session_id IS NOT NULL AND visitor_id IS NOT NULL AND COALESCE(match_method, '') <> 'email'
      ORDER BY ts, id LIMIT 1`,
    sameCustomer(siteId, p),
  );
  return !!other && link(db, siteId, p, other.visitor_id);
}

/** After a payment was credited to a visit: the customer's payments without one follow. Returns how many did. */
export async function linkCustomer(db: Database, siteId: string, p: PaymentRow): Promise<number> {
  if (!p.last_session_id || !p.visitor_id || !decides(p.match_method) || !(p.customer_id || p.subscription_id)) return 0;
  const others = await db.all<PaymentRow>(
    `SELECT * FROM payments WHERE ${SAME_CUSTOMER} AND last_session_id IS NULL AND match_set_by IS NULL ORDER BY ts DESC LIMIT ${MOST}`,
    sameCustomer(siteId, p),
  );
  let linked = 0;
  for (const o of others) if (await link(db, siteId, o, p.visitor_id)) linked++;
  return linked;
}

/**
 * Both ways, for a payment that was just stored or linked. The payment itself is safe by then, so a failure here never
 * fails the request that brought it. Returns whether it has a visit now that it hadn't.
 */
export async function followCustomer(rt: Runtime, site: Pick<Site, "id">, p: PaymentRow): Promise<boolean> {
  try {
    if (!p.last_session_id) return await linkLikeCustomer(rt.db, site.id, p);
    await linkCustomer(rt.db, site.id, p);
  } catch (err) {
    console.error(`[openrev] couldn't link the other payments of the customer of ${p.id}:`, err);
  }
  return false;
}
