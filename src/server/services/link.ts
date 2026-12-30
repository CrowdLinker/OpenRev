import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { linkedBefore } from "./by-hand";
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

/** The owner said that a sale wasn't made on the website. */
const OUTSIDE = "match_set_by IS NOT NULL AND match_reason = 'outside_website'";

/**
 * Only a payment that a visitor was linked to directly, or that the owner set by hand, decides over the customer's others. The other methods can go
 * back to an email, which anyone can claim from the tracker, and nothing tells afterwards.
 */
const DIRECT = ["checkout", "success_page", "chosen", "by_hand"] satisfies MatchMethod[];
const decides = (method: MatchMethod | null) => (DIRECT as (MatchMethod | null)[]).includes(method);
const DECIDES = `last_session_id IS NOT NULL AND (visitor_id IS NOT NULL OR match_method = 'by_hand') AND match_method IN ('${DIRECT.join("', '")}')`;

/** Payments of one customer linked at once. The job does the rest (explainOldPayments). */
const MOST = 50;

/** What the owner said about that payment wasn't undone meanwhile. */
const STILL_SET = "EXISTS (SELECT 1 FROM payments said WHERE said.id = ? AND said.match_set_by = said.id)";

type Credit = Pick<PaymentRow, "visitor_id" | "first_session_id" | "last_session_id" | "touch_session_id" | "match_method" | "match_set_by">;

async function credit(db: Database, p: PaymentRow, to: Credit): Promise<boolean> {
  // What follows something set by hand says so, and can be undone with it.
  const by = to.match_set_by;
  const res = await db.run(
    // Not over a visitor of the website that the payment itself named, even if that one has no visit before it.
    `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = ?, match_reason = NULL, match_set_by = ?, match_before = ?
      WHERE id = ? AND last_session_id IS NULL AND match_set_by IS NULL
        AND (COALESCE(visitor_id, '') IN ('', ?) OR ? = 1 OR NOT ${knownVisitorSql("payments")})
        AND (? = 0 OR ${STILL_SET})`,
    [
      to.match_method === "by_hand" ? p.visitor_id : to.visitor_id,
      to.first_session_id,
      to.last_session_id,
      to.touch_session_id,
      by ? to.match_method : p.type === "refund" ? "refund" : "customer",
      by,
      by ? linkedBefore(p) : null,
      p.id,
      to.visitor_id ?? "",
      by ? 1 : 0,
      by ? 1 : 0,
      by ?? "",
    ],
  );
  return res.changes > 0;
}

/** To the visits that the other payment's visitor made before this one. None when they first came later. */
async function creditLike(db: Database, siteId: string, p: PaymentRow, other: PaymentRow): Promise<boolean> {
  // A source the owner named goes for everything the customer pays: there's no visit that could be later than a sale.
  if (other.match_method === "by_hand") return credit(db, p, other);
  const s = await attributionSessions(db, siteId, other.visitor_id as string, Number(p.ts));
  return !!s.last && credit(db, p, { ...other, first_session_id: s.first, last_session_id: s.last, touch_session_id: s.touch });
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

const creditedTo = (p: PaymentRow) => [p.match_set_by, p.first_session_id, p.last_session_id, p.touch_session_id].join(" ");

/**
 * The payment that the owner said wasn't sold on the website, when this renewal belongs to it: it's of the same
 * subscription, or neither has one. The customer's other sales, and their renewals, may be from the website.
 */
export async function soldOutside(db: Database, siteId: string, p: Pick<PaymentRow, "type" | "provider" | "subscription_id" | "customer_id">): Promise<string | null> {
  if (p.type !== "renewal" || !(p.subscription_id || p.customer_id)) return null;
  const row = await db.first<{ match_set_by: string }>(
    // COALESCE: otherwise SQLite goes through all the website's payments without a subscription.
    `SELECT match_set_by FROM payments WHERE site_id = ? AND ${p.subscription_id ? "subscription_id = ?" : "customer_id = ? AND COALESCE(subscription_id, '') = ''"} AND provider = ? AND ${OUTSIDE} LIMIT 1`,
    [siteId, p.subscription_id ?? p.customer_id, p.provider],
  );
  return row?.match_set_by ?? null;
}

async function markOutside(db: Database, p: PaymentRow, by: string): Promise<boolean> {
  const res = await db.run(
    `UPDATE payments SET match_method = NULL, match_reason = 'outside_website', match_set_by = ?, match_before = ? WHERE id = ? AND match_set_by IS NULL AND last_session_id IS NULL AND ${STILL_SET}`,
    [by, linkedBefore(p), p.id, by],
  );
  return res.changes > 0;
}

/**
 * Settles a stored payment without a visit like another payment of its customer, a refund like its sale: with a visit,
 * or as not sold on the website. Returns whether it did. `traced`: only by what OpenRev traced itself.
 */
export async function linkLikeCustomer(db: Database, siteId: string, p: PaymentRow, related?: string | null, traced = false): Promise<boolean> {
  if (p.last_session_id || p.match_set_by) return false;
  if (p.type === "refund") {
    const sale = await saleOf(db, siteId, p, related);
    if (!sale || (traced && sale.match_set_by)) return false;
    if (sale.match_set_by && sale.match_reason === "outside_website") return markOutside(db, p, sale.match_set_by);
    return !!sale.last_session_id && credit(db, p, sale);
  }
  const outside = traced ? null : await soldOutside(db, siteId, p);
  if (outside) return markOutside(db, p, outside);
  if (!p.customer_id && !p.subscription_id) return false;
  // What OpenRev traced itself comes before what the owner said.
  const other = await db.first<PaymentRow>(
    `SELECT * FROM payments WHERE ${SAME_CUSTOMER} AND ${DECIDES}${traced ? " AND match_set_by IS NULL" : ""} ORDER BY CASE WHEN match_set_by IS NULL THEN 0 ELSE 1 END, ts, id LIMIT 1`,
    sameCustomer(siteId, p),
  );
  return !!other && creditLike(db, siteId, p, other);
}

/** After a payment was credited to a visit, or set by hand: the customer's payments without one follow. Returns how many did. */
export async function linkCustomer(db: Database, siteId: string, p: PaymentRow): Promise<number> {
  const outside = !!p.match_set_by && p.match_reason === "outside_website";
  const linkedNow = !!p.last_session_id && !!(p.visitor_id || p.match_method === "by_hand") && decides(p.match_method);
  if (!(outside || linkedNow) || !(p.customer_id || p.subscription_id)) return 0;
  const others = await db.all<PaymentRow>(
    // Refunds last: they follow their sale.
    `SELECT * FROM payments WHERE ${SAME_CUSTOMER} AND last_session_id IS NULL AND match_set_by IS NULL
      ORDER BY CASE WHEN type = 'refund' THEN 1 ELSE 0 END, ts DESC LIMIT ${MOST}`,
    sameCustomer(siteId, p),
  );
  let linked = 0;
  for (const o of others) {
    // Not the customer's other sales, when this one wasn't made on the website.
    if (outside && o.type === "new") continue;
    if (outside || o.type === "refund" ? await linkLikeCustomer(db, siteId, o) : await creditLike(db, siteId, o, p)) linked++;
  }
  if (others.length === MOST) await db.batch([leaveToJob(siteId, p)]);
  return linked;
}

/**
 * After a subscription's first payment was stored: renewals that came before it were credited to the visitor they named,
 * which may be a new one since the app was installed again. They and their refunds go to who bought (NormalizedPayment.subscriptionFirst).
 * The payment itself is safe by then, so a failure here never fails the request that brought it.
 */
export async function renewalsFollowFirst(db: Database, siteId: string, p: PaymentRow): Promise<void> {
  if (!p.subscription_id || !p.visitor_id || p.match_set_by) return;
  try {
    const renewals = await db.all<PaymentRow>(
      `SELECT * FROM payments WHERE site_id = ? AND subscription_id = ? AND provider = ? AND type = 'renewal' AND ts > ?
          AND last_session_id IS NOT NULL AND match_set_by IS NULL AND visitor_id <> ?
          AND NOT EXISTS (SELECT 1 FROM payments f WHERE f.site_id = payments.site_id AND f.subscription_id = payments.subscription_id AND f.provider = payments.provider
                            AND f.type <> 'refund' AND f.visitor_id IS NOT NULL AND f.match_set_by IS NULL AND f.ts < ?)
        ORDER BY ts LIMIT ${MOST}`,
      [siteId, p.subscription_id, p.provider, Number(p.ts), p.visitor_id, Number(p.ts)],
    );
    for (const r of renewals) {
      const s = await attributionSessions(db, siteId, p.visitor_id, Number(r.ts));
      if (!s.last) continue;
      const set = "UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?";
      const to = [p.visitor_id, s.first, s.last, s.touch];
      await db.batch([
        { sql: `${set}, match_method = 'customer' WHERE id = ? AND visitor_id = ? AND match_set_by IS NULL`, params: [...to, r.id, r.visitor_id] },
        {
          sql: `${set} WHERE site_id = ? AND subscription_id = ? AND provider = ? AND type = 'refund' AND refund_of IN (?, ?) AND visitor_id = ? AND match_set_by IS NULL`,
          params: [...to, siteId, p.subscription_id, p.provider, r.transaction_id, r.ref ?? r.transaction_id, r.visitor_id],
        },
      ]);
    }
  } catch (err) {
    console.error(`[openrev] couldn't link the renewals of ${p.id}:`, err);
  }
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
