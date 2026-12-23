import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { explainUntraced, type MatchMethod, type MatchReason } from "./match";
import { attributionSessions, resolveVisitor, type NormalizedPayment, type PaymentRow } from "./payments";
import { getSite, type Site } from "./sites";
import { attributionColumn } from "./stats";

/**
 * Payments made in a provider's test mode. They aren't revenue, so they stay out of `payments` and every report, but
 * whether they find their visitor shows if the checkout works. Kept for 30 days, without the amount, name or email.
 */
export interface TestPaymentRow {
  site_id: string;
  provider: string;
  transaction_id: string;
  integration_id: string;
  type: PaymentRow["type"];
  ts: number;
  received_at: number;
  ref: string | null;
  customer_id: string | null;
  visitor_id: string | null;
  session_id: string | null;
  match_method: MatchMethod | null;
  match_reason: MatchReason | null;
}

/** What the dashboard shows of a connection's last test payment. */
export interface LastTest {
  received_at: number;
  /** The visit it's linked to. Null when it has none. */
  source: string | null;
  match_method: MatchMethod | null;
  match_reason: MatchReason | null;
}

const KEPT_MS = 30 * 86_400_000;

/**
 * Whether a test payment is recorded like a real one: when the website counts them, and when it, or the sale it gives
 * back, already was. Figures from before OpenRev told them apart stay as they are, and a refund still undoes its sale.
 */
export async function countsAsRevenue(db: Database, site: Site, provider: string, p: NormalizedPayment): Promise<boolean> {
  const id = p.transactionId.slice(0, 200);
  const related = p.relatedTransactionId?.slice(0, 200) || id;
  const stored = (table: "payments" | "test_payments") =>
    db.first(`SELECT 1 AS ok FROM ${table} WHERE site_id = ? AND provider = ? AND (transaction_id IN (?, ?) OR ref = ?) LIMIT 1`, [site.id, provider, id, related, related]);
  if (await stored("payments")) return true;
  if (p.type !== "refund") return !!site.settings.countTestPayments;
  // The sale was left out, so its refund is too, even if the website counts tests by now.
  if (await stored("test_payments")) return false;
  if (site.settings.countTestPayments) return true;
  // Stripe may name another id than the one a subscription's sale is stored under. A test customer never has real
  // payments, so if theirs were counted and add up to at least this refund, it's for one of them.
  if (!p.customerId) return false;
  const counted = await db.first<{ amount: number | null }>("SELECT SUM(amount) AS amount FROM payments WHERE site_id = ? AND provider = ? AND customer_id = ? AND currency = ?", [
    site.id,
    provider,
    p.customerId.slice(0, 200),
    p.currency.toUpperCase(),
  ]);
  return Number(counted?.amount ?? 0) >= Math.abs(p.amount) && Math.abs(p.amount) > 0;
}

/**
 * Stores a test payment and what it's linked to. A later event of the same payment can only add to that: Stripe sends
 * one for the checkout and one for the subscription's invoice, which doesn't know about the checkout.
 */
export async function recordTestPayment(rt: Runtime, site: Site, integrationId: string, input: NormalizedPayment): Promise<void> {
  const now = Date.now();
  const p = (await isFirstSale(rt.db, site.id, input)) ? { ...input, type: "new" as const } : input;
  const ts = p.timestamp && Number.isFinite(p.timestamp) ? Math.round(p.timestamp) : now;
  const found = await matchTest(rt, site, p, ts);
  await rt.db.run(
    `INSERT INTO test_payments (site_id, provider, transaction_id, integration_id, type, ts, received_at, ref, customer_id, visitor_id, session_id, match_method, match_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (site_id, provider, transaction_id) DO UPDATE SET
       received_at = excluded.received_at,
       ref = COALESCE(test_payments.ref, excluded.ref),
       customer_id = COALESCE(test_payments.customer_id, excluded.customer_id),
       visitor_id = CASE WHEN test_payments.session_id IS NULL THEN COALESCE(excluded.visitor_id, test_payments.visitor_id) ELSE test_payments.visitor_id END,
       match_method = CASE WHEN test_payments.session_id IS NULL THEN COALESCE(excluded.match_method, test_payments.match_method) ELSE test_payments.match_method END,
       match_reason = CASE
         WHEN test_payments.session_id IS NOT NULL OR excluded.session_id IS NOT NULL THEN NULL
         WHEN excluded.match_reason = 'no_checkout' OR (excluded.visitor_id IS NULL AND test_payments.visitor_id IS NOT NULL)
           THEN COALESCE(test_payments.match_reason, excluded.match_reason)
         ELSE excluded.match_reason END,
       session_id = COALESCE(test_payments.session_id, excluded.session_id)`,
    [
      site.id,
      p.provider,
      p.transactionId.slice(0, 200),
      integrationId,
      p.type,
      ts,
      now,
      p.ref?.slice(0, 200) ?? null,
      p.customerId?.slice(0, 200) ?? null,
      found.visitor_id,
      found.session_id,
      found.match_method,
      found.match_reason,
    ],
  );
}

/**
 * Paystack doesn't tell a subscription's first charge from its renewals, so one without a visitor id is taken for a
 * renewal. For a customer without an earlier test payment it's the checkout that is being tried.
 */
async function isFirstSale(db: Database, siteId: string, p: NormalizedPayment): Promise<boolean> {
  if (p.provider !== "paystack" || p.type !== "renewal") return false;
  if (!p.customerId) return true;
  return !(await db.first("SELECT 1 AS ok FROM test_payments WHERE site_id = ? AND provider = ? AND customer_id = ? AND transaction_id <> ? LIMIT 1", [
    siteId,
    p.provider,
    p.customerId.slice(0, 200),
    p.transactionId.slice(0, 200),
  ]));
}

/** The visit that the website's reports would give the sale to. */
function credited(site: Site, s: Awaited<ReturnType<typeof attributionSessions>>): string | null {
  const column = attributionColumn(site);
  return column === "first_session_id" ? s.first : column === "last_session_id" ? s.last : s.touch;
}

/** Links a test payment the way recordPayment links a real one, without storing anything. */
export async function matchTest(rt: Runtime, site: Site, p: NormalizedPayment, ts: number) {
  const { visitorId, method } = await resolveVisitor(rt.db, site, p);
  const session = visitorId ? credited(site, await attributionSessions(rt.db, site.id, visitorId, ts, p.sessionId)) : null;
  const reason = session
    ? null
    : await explainUntraced(
        rt,
        site,
        {
          id: "",
          provider: p.provider,
          type: p.type,
          ts,
          visitor_id: visitorId,
          customer_id: p.customerId ?? null,
          subscription_id: p.subscriptionId ?? null,
          email: p.email?.toLowerCase() ?? null,
          origin: p.origin ?? null,
          billing_interval: p.interval?.unit ?? null,
          billing_interval_count: p.interval?.count ?? null,
        },
        p.relatedTransactionId?.slice(0, 200),
      );
  // That one is told from the other sales, and real ones don't show whether the test checkout passes the id.
  return { visitor_id: visitorId, session_id: session, match_method: method, match_reason: reason === "script_blocked" ? "no_visitor_id" : reason };
}

/**
 * The last test sale of each of a website's connections. One without a visit is looked at again: the success page often
 * reports the buyer after the webhook came.
 */
export async function lastTestPayments(rt: Runtime, siteId: string): Promise<Map<string, LastTest>> {
  const rows = await rt.db.all<TestPaymentRow>(
    `SELECT t.* FROM integrations i
       JOIN test_payments t ON t.site_id = i.site_id AND t.provider = i.provider
        AND t.transaction_id = (SELECT l.transaction_id FROM test_payments l WHERE l.site_id = i.site_id AND l.integration_id = i.id AND l.type = 'new'
                                 ORDER BY l.received_at DESC, l.transaction_id DESC LIMIT 1)
      WHERE i.site_id = ?`,
    [siteId],
  );
  const site = rows.some((r) => !r.session_id) ? await getSite(rt.db, siteId) : null;
  const out = new Map<string, LastTest>();
  for (const row of rows) {
    if (!row.session_id && site) await lookAgain(rt, site, row);
    const session = row.session_id ? await rt.db.first<{ source: string }>("SELECT source FROM sessions WHERE id = ? AND site_id = ?", [row.session_id, siteId]) : null;
    out.set(row.integration_id, {
      received_at: Number(row.received_at),
      source: session?.source ?? null,
      match_method: row.match_method,
      match_reason: session ? null : row.session_id ? "visit_deleted" : row.match_reason,
    });
  }
  return out;
}

async function lookAgain(rt: Runtime, site: Site, row: TestPaymentRow): Promise<void> {
  const { visitorId, method } = await resolveVisitor(rt.db, site, {
    provider: row.provider,
    transactionId: row.transaction_id,
    type: row.type,
    amount: 0,
    currency: site.currency,
    visitorId: row.visitor_id,
    ref: row.ref,
  });
  const session = visitorId ? credited(site, await attributionSessions(rt.db, site.id, visitorId, Number(row.ts))) : null;
  if (!session) return;
  Object.assign(row, { visitor_id: visitorId, session_id: session, match_method: method, match_reason: null });
  await rt.db.run(
    `UPDATE test_payments SET visitor_id = ?, session_id = ?, match_method = ?, match_reason = NULL
      WHERE site_id = ? AND provider = ? AND transaction_id = ? AND session_id IS NULL`,
    [visitorId, session, method, site.id, row.provider, row.transaction_id],
  );
}

export async function deleteOldTestPayments(db: Database, now: number): Promise<void> {
  await db.run("DELETE FROM test_payments WHERE received_at < ?", [now - KEPT_MS]);
}
