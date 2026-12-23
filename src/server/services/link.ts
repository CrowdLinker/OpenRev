import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { linkedBefore } from "./by-hand";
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

async function link(db: Database, siteId: string, p: PaymentRow, like: PaymentRow): Promise<boolean> {
  // A source the owner named goes for everything the customer pays: there's no visit that could be later than a sale.
  const named = like.match_method === "by_hand";
  const s = named
    ? { first: like.first_session_id, last: like.last_session_id, touch: like.touch_session_id }
    : await attributionSessions(db, siteId, like.visitor_id as string, Number(p.ts));
  // The customer's first visit was after this sale, so no visit led to it.
  if (!s.last) return false;
  const by = like.match_set_by;
  const res = await db.run(
    `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = ?, match_reason = NULL, match_set_by = ?, match_before = ?
      WHERE id = ? AND last_session_id IS NULL AND match_set_by IS NULL`,
    [named ? p.visitor_id : like.visitor_id, s.first, s.last, s.touch, by ? like.match_method : "customer", by, by ? linkedBefore(p) : null, p.id],
  );
  return res.changes > 0;
}

/** Links a stored payment without a visit like another payment of its customer, or like the one it gives back. Returns whether it did. */
export async function linkLikeCustomer(db: Database, siteId: string, p: PaymentRow, related?: string | null): Promise<boolean> {
  if (p.last_session_id || p.match_set_by) return false;
  // What OpenRev traced itself comes before what the owner said.
  const usable = "last_session_id IS NOT NULL AND (visitor_id IS NOT NULL OR match_method = 'by_hand') AND COALESCE(match_method, '') <> 'email'";
  const original =
    related &&
    (await db.first<PaymentRow>(`SELECT * FROM payments WHERE site_id = ? AND provider = ? AND (transaction_id = ? OR ref = ?) AND id <> ? AND ${usable} LIMIT 1`, [siteId, p.provider, related, related, p.id]));
  if (original) return link(db, siteId, p, original);
  if (!p.customer_id && !p.subscription_id) return false;
  const other = await db.first<PaymentRow>(
    `SELECT * FROM payments WHERE ${SAME_CUSTOMER} AND ${usable} ORDER BY CASE WHEN match_set_by IS NULL THEN 0 ELSE 1 END, ts, id LIMIT 1`,
    sameCustomer(siteId, p),
  );
  return !!other && link(db, siteId, p, other);
}

/** After a payment was credited to a visit: the customer's payments without one follow. Returns how many did. */
export async function linkCustomer(db: Database, siteId: string, p: PaymentRow): Promise<number> {
  if (!p.last_session_id || !(p.visitor_id || p.match_method === "by_hand") || !decides(p.match_method) || !(p.customer_id || p.subscription_id)) return 0;
  const others = await db.all<PaymentRow>(
    `SELECT * FROM payments WHERE ${SAME_CUSTOMER} AND last_session_id IS NULL AND match_set_by IS NULL ORDER BY ts DESC LIMIT ${MOST}`,
    sameCustomer(siteId, p),
  );
  let linked = 0;
  for (const o of others) if (await link(db, siteId, o, p)) linked++;
  return linked;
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
