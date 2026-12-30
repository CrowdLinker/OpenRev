import type { Runtime } from "../context";
import { queriesLeft, UNFINISHED } from "../db/query-budget";
import type { Database, SqlValue, Statement } from "../db/types";
import { convertMinor, getRates, isValidCurrency } from "../lib/currency";
import { uuid } from "../lib/ids";
import { getProvider } from "../providers";
import { productFilter, type Product, type Sold } from "../providers/products";
import type { PaymentProvider, ProviderConfig } from "../providers/types";
import type { FailedReason } from "../../shared/failed-reasons";
import { isOfErased } from "./erase";
import { announceFailed, sendFailedAlerts } from "./failed-alerts";
import { decryptConfig, type IntegrationRow } from "./integrations";
import { attributionSessions, resolveVisitor, type NormalizedPayment } from "./payments";
import { leftOutOf } from "./products";
import { getSite, type Site } from "./sites";
import { attributionColumn } from "./stats";

/**
 * Payments that failed. They're never revenue, so they have a table of their own, with one row for each invoice or
 * one-time payment: a retry that fails again is the same problem.
 *
 * - One that's paid within an hour was no problem, and its row is deleted.
 * - After that hour a job looks at what's still open (`lookAtFailedPayments`). Only then is the provider asked what its
 *   event left out: the reason, and what was sold. A webhook never waits for that.
 * - `counts` is 0 until it's known that the payment is this website's ("Products to count"). Reports leave those out.
 * - Of someone who has never paid here, no name, email or customer id is stored. 30 days after the last try, the
 *   payment's id, the visitor id and the visits go too. The source stays, as text.
 */

/** Another try of a subscription's bill, or somebody's first purchase. Only the first is money that's still owed. */
export type FailedKind = "renewal" | "first";
export type FailedStatus = "open" | "paid" | "voided" | "given_up";

export interface FailedPayment {
  /** The id a later payment has too. */
  paymentId: string;
  kind: FailedKind;
  amount: number;
  currency: string;
  /** When it failed (ms). */
  at: number;
  /** How many tries there were, when the provider counts them. */
  attempts?: number | null;
  nextTryAt?: number | null;
  reason?: FailedReason | null;
  visitorId?: string | null;
  sessionId?: string | null;
  customerId?: string | null;
  subscriptionId?: string | null;
  /** Only used to find the visitor. Not stored. */
  email?: string | null;
  ref?: string | null;
  sold?: Sold;
  /** The event doesn't show that this payment would count as a sale here. The provider has to say. */
  unsure?: boolean;
}

/** What became of a payment. */
export interface Settled {
  paymentId: string;
  as: Exclude<FailedStatus, "open">;
  at: number;
}

export interface FailedAnswer {
  /** Set when it isn't open any more. */
  settled?: Omit<Settled, "paymentId">;
  /** False when a payment like this isn't counted as a sale either. */
  sale: boolean;
  /** When the provider tries again. Null when it won't, undefined when it doesn't say. */
  nextTryAt?: number | null;
  reason?: FailedReason | null;
  products: Product[] | (() => Promise<Product[]>);
  visitorId?: string | null;
  sessionId?: string | null;
  /** Only used to find the visitor. Not stored. */
  email?: string | null;
  ref?: string | null;
}

interface FailedRow {
  id: string;
  site_id: string;
  integration_id: string;
  provider: string;
  payment_id: string | null;
  kind: FailedKind;
  status: FailedStatus;
  counts: number;
  amount: number;
  currency: string;
  reason: FailedReason | null;
  first_failed_at: number;
  last_failed_at: number;
  customer_id: string | null;
  subscription_id: string | null;
  visitor_id: string | null;
  next_try_at: number | null;
  looks: number;
  alerted_at: number | null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Paid within this time, it was no problem. */
export const SETTLES_MS = HOUR;
/** How long the ids of someone who never paid are kept after the last try. */
export const FORGET_MS = 30 * DAY;
/** Rows for failed first purchases per website and day. Someone who tries out stolen cards makes hundreds in minutes. */
export const FIRST_PER_DAY = 200;
/** Payments a run asks a provider about. */
export const ASKS_PER_RUN = 20;
/** After this long nobody is asked any more whether a bill was tried again. */
const GIVE_UP_MS = 90 * DAY;
/** A provider that doesn't answer is asked again an hour later, this often in all. */
const MAX_LOOKS = 5;
const RUN_MS = 20_000;
const BATCH = 500;

const cut = (id: string | null | undefined) => id?.slice(0, 200) || null;

const asPayment = (provider: string, f: FailedPayment): NormalizedPayment => ({
  provider,
  transactionId: f.paymentId,
  type: f.kind === "renewal" ? "renewal" : "new",
  amount: f.amount,
  currency: f.currency,
  timestamp: f.at,
  visitorId: f.visitorId,
  sessionId: f.sessionId,
  customerId: f.customerId,
  subscriptionId: f.subscriptionId,
  email: f.email,
  ref: f.ref,
});

/** Who it was, and which visits brought them. */
async function trace(db: Database, site: Site, p: NormalizedPayment) {
  const { visitorId, method } = await resolveVisitor(db, site, p);
  // An id that nobody here has is likely the app's own id of a person.
  if (!visitorId || !method) return null;
  const visits = await attributionSessions(db, site.id, visitorId, p.timestamp ?? Date.now(), p.sessionId);
  const column = attributionColumn(site);
  const credited = column === "first_session_id" ? visits.first : column === "last_session_id" ? visits.last : visits.touch;
  const from = credited ? await db.first<{ channel: string; source: string | null; utm_campaign: string | null }>("SELECT channel, source, utm_campaign FROM sessions WHERE id = ? AND site_id = ?", [credited, site.id]) : null;
  return { visitorId, ...visits, channel: from?.channel ?? null, source: from?.source ?? null, campaign: from?.utm_campaign ?? null };
}

const WHO = "visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, channel = ?, source = ?, campaign = ?";
const whoValues = (who: NonNullable<Awaited<ReturnType<typeof trace>>>) => [who.visitorId, who.first, who.last, who.touch, who.channel, who.source, who.campaign];

/**
 * Stores a failed payment, or one more try of it. Returns why it isn't stored, or null. Never asks the provider: what
 * the event doesn't say, the job finds out an hour later.
 */
export async function recordFailed(rt: Runtime, site: Site, integrationId: string, provider: PaymentProvider, config: ProviderConfig, f: FailedPayment): Promise<string | null> {
  const { db } = rt;
  const currency = f.currency.toUpperCase();
  const paymentId = cut(f.paymentId);
  const amount = Math.round(f.amount);
  if (!paymentId || !(amount > 0) || !isValidCurrency(currency)) return "failed payment without an amount";
  const at = Math.round(f.at);
  const canAsk = !!provider.askFailed && !!config.apiKey;
  if (f.unsure && !canAsk) return "failed payment without a visitor id";
  const p = asPayment(provider.id, f);
  if (await isOfErased(db, site.id, p)) return "failed payment of someone who was erased";
  if (!provider.askFailed && (await db.first(`SELECT 1 AS yes FROM failed_payments WHERE site_id = ? AND provider = ? AND payment_id = ? AND ${CLOSED_BEFORE}`, [site.id, provider.id, paymentId]))) return "failed payment that was canceled since";

  let counts = f.unsure ? 0 : 1;
  if (productFilter(config)) {
    if (!f.sold || typeof f.sold.products === "function") counts = 0;
    else {
      const out = await leftOutOf(db, site.id, provider.id, config, { payments: [p], sold: f.sold });
      if (out) return out.reason;
    }
  }

  const rates = currency === site.currency ? {} : await getRates(db);
  const value = convertMinor(amount, currency, site.currency, rates);
  // Events can come twice, and in any order: only a later try changes what's known about the last one.
  const tries = Math.max(0, Math.round(f.attempts ?? 0));
  const again = () => db.run(
    `UPDATE failed_payments SET
       attempts = CASE WHEN ? > attempts THEN ? WHEN ? = 0 AND ? > last_failed_at THEN attempts + 1 ELSE attempts END,
       reason = CASE WHEN ? > last_failed_at THEN ? ELSE COALESCE(reason, ?) END,
       amount = CASE WHEN ? > last_failed_at THEN ? ELSE amount END,
       value = CASE WHEN ? > last_failed_at THEN ? ELSE value END,
       value_currency = CASE WHEN ? > last_failed_at THEN ? ELSE value_currency END,
       next_try_at = CASE WHEN ? > last_failed_at THEN ? ELSE next_try_at END,
       look_at = CASE WHEN status = 'open' AND ? > last_failed_at THEN ? ELSE look_at END,
       looks = CASE WHEN ? > last_failed_at THEN 0 ELSE looks END,
       forget_at = CASE WHEN ? > last_failed_at AND forget_at IS NOT NULL THEN ? ELSE forget_at END,
       counts = CASE WHEN ? > counts THEN ? ELSE counts END,
       first_failed_at = CASE WHEN ? < first_failed_at THEN ? ELSE first_failed_at END,
       last_failed_at = CASE WHEN ? > last_failed_at THEN ? ELSE last_failed_at END
     WHERE site_id = ? AND provider = ? AND payment_id = ? AND NOT (${CLOSED_BEFORE})`,
    [
      tries, tries, tries, at,
      at, f.reason ?? null, f.reason ?? null,
      at, amount,
      at, value,
      at, site.currency,
      at, f.nextTryAt ?? null,
      at, at + SETTLES_MS,
      at,
      at, at + FORGET_MS,
      counts, counts,
      at, at,
      at, at,
      site.id, provider.id, paymentId,
    ],
  );
  if ((await again()).changes) {
    // Another event of the same try can be the one that says who it was.
    if (f.visitorId || f.ref) {
      const who = (await db.first("SELECT 1 AS yes FROM failed_payments WHERE site_id = ? AND provider = ? AND payment_id = ? AND visitor_id IS NULL", [site.id, provider.id, paymentId])) && (await trace(db, site, p));
      if (who) {
        await db.run(`UPDATE failed_payments SET ${WHO} WHERE site_id = ? AND provider = ? AND payment_id = ? AND visitor_id IS NULL`, [...whoValues(who), site.id, provider.id, paymentId]);
        // They may have been erased while this ran. The event itself doesn't always say who it was.
        if (await isOfErased(db, site.id, { ...p, visitorId: who.visitorId })) await db.run("DELETE FROM failed_payments WHERE site_id = ? AND provider = ? AND payment_id = ?", [site.id, provider.id, paymentId]);
      }
    }
    return null;
  }
  // The event of the payment itself can be faster than that of the try before it.
  const paid = await paidAt(db, site.id, provider.id, paymentId);
  if (paid !== null && paid - at < SETTLES_MS) return "failed payment that was paid since";
  // Another event of it may have taken the last place of the day a moment ago.
  if (f.kind === "first" && !(await roomToday(db, site.id, at))) return (await again()).changes ? null : "failed payment above the limit of the day, only counted";

  // An email alone doesn't make it a sale of this website. The job asks the provider first.
  const found = f.unsure ? null : await trace(db, site, p);
  const customer = await hasPaid(db, site.id, provider.id, p);
  const stored = await db.run(
    `INSERT INTO failed_payments (id, site_id, integration_id, provider, payment_id, kind, status, counts, amount, currency, value, value_currency, reason, attempts,
       first_failed_at, last_failed_at, next_try_at, customer_id, subscription_id, visitor_id, first_session_id, last_session_id, touch_session_id, channel, source, campaign, look_at, forget_at)
     SELECT ?, i.site_id, i.id, i.provider, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM integrations i WHERE i.id = ?
     ON CONFLICT (site_id, provider, payment_id) DO NOTHING`,
    [
      uuid(), paymentId, f.kind, counts, amount, currency, value, site.currency, f.reason ?? null, Math.max(1, tries),
      at, at, f.nextTryAt ?? null,
      customer ? cut(f.customerId) : null, customer ? cut(f.subscriptionId) : null,
      found?.visitorId ?? null, found?.first ?? null, found?.last ?? null, found?.touch ?? null, found?.channel ?? null, found?.source ?? null, found?.campaign ?? null,
      at + SETTLES_MS, customer ? null : at + FORGET_MS, integrationId,
    ],
  );
  // Another event of it was stored at the same moment. The later try of the two counts.
  if (!stored.changes) await again();
  // Someone may have been erased while this ran.
  if (await isOfErased(db, site.id, { ...p, visitorId: found?.visitorId ?? p.visitorId })) {
    await db.run("DELETE FROM failed_payments WHERE site_id = ? AND provider = ? AND payment_id = ?", [site.id, provider.id, paymentId]);
    return null;
  }
  // This event can be days late: they may have paid long since, or have bought with another checkout.
  const since = await paidAt(db, site.id, provider.id, paymentId);
  if (since !== null) await settleFailed(db, site.id, provider.id, { paymentId, as: "paid", at: since });
  else if (f.kind === "first" && found) await boughtSince(db, site.id, found.visitorId, at);
  return null;
}

/** When the sale with this id was paid. Null when there's none. */
async function paidAt(db: Database, siteId: string, provider: string, paymentId: string): Promise<number | null> {
  const row = await db.first<{ ts: number }>("SELECT ts FROM payments WHERE site_id = ? AND provider = ? AND transaction_id = ? AND type <> 'refund'", [siteId, provider, paymentId]);
  return row ? Number(row.ts) : null;
}

/** Closes what failed before someone's next first purchase, if they made one. */
async function boughtSince(db: Database, siteId: string, visitorId: string, at: number): Promise<void> {
  const sale = await db.first<{ ts: number }>("SELECT ts FROM payments WHERE site_id = ? AND visitor_id = ? AND type = 'new' AND ts >= ? ORDER BY ts LIMIT 1", [siteId, visitorId, at]);
  if (sale) await boughtAfterAll(db, siteId, visitorId, Number(sale.ts));
}

/** Whether the customer or subscription has a payment here: then they're in the customers list already. */
async function hasPaid(db: Database, siteId: string, provider: string, p: NormalizedPayment): Promise<boolean> {
  const [customer, subscription] = [cut(p.customerId) ?? "", cut(p.subscriptionId) ?? ""];
  return !!(await db.first(
    `SELECT 1 AS yes WHERE EXISTS (SELECT 1 FROM payments WHERE site_id = ? AND customer_id = ? AND provider = ? AND customer_id <> '')
       OR EXISTS (SELECT 1 FROM payments WHERE site_id = ? AND subscription_id = ? AND provider = ? AND subscription_id <> '')`,
    [siteId, customer, provider, siteId, subscription, provider],
  ));
}

/** Counts a failed first purchase, and says whether the day has room for its row. */
async function roomToday(db: Database, siteId: string, at: number): Promise<boolean> {
  const day = new Date(at).toISOString().slice(0, 10);
  // In one statement, or two at once could both see the count of the later one.
  const row = await db.first<{ seen: number }>("INSERT INTO failed_payment_days (site_id, day, seen) VALUES (?, ?, 1) ON CONFLICT (site_id, day) DO UPDATE SET seen = failed_payment_days.seen + 1 RETURNING seen", [siteId, day]);
  return Number(row?.seen ?? 0) <= FIRST_PER_DAY;
}

/** Closes the failed payments that `which` finds, or deletes those that were settled so soon that they were no problem. */
async function close(db: Database, as: Settled["as"], at: number, which: string, params: SqlValue[]): Promise<void> {
  const paid = as === "paid";
  await db.batch([
    ...(paid ? [{ sql: `DELETE FROM failed_payments WHERE ${which} AND status = 'open' AND first_failed_at > ?`, params: [...params, at - SETTLES_MS] }] : []),
    {
      // One that isn't known to be this website's is still looked at.
      sql: `UPDATE failed_payments SET status = ?, closed_at = ?, next_try_at = NULL, look_at = CASE WHEN counts = 0 THEN look_at END WHERE ${which} AND status ${paid ? "<> 'paid'" : "= 'open'"}`,
      params: [as, at, ...params],
    },
  ]);
}

/** Notes that a payment was closed before any event said that it failed. In no report. */
const CLOSED_BEFORE = "counts = 0 AND amount = 0 AND status <> 'open'";

/**
 * The provider says what became of a payment. Nearly always it never failed, and this finds nothing. `noteFor`: the
 * connection, when its provider can't be asked. The event of the failed try can come after this one, and would then
 * look like money that's still owed. So the id of a canceled payment is kept for as long as events may come.
 */
export async function settleFailed(db: Database, siteId: string, provider: string, s: Settled, noteFor?: string): Promise<void> {
  const at = Math.round(s.at);
  const paymentId = s.paymentId.slice(0, 200);
  const closeIt = () => close(db, s.as, at, "site_id = ? AND provider = ? AND payment_id = ?", [siteId, provider, paymentId]);
  await closeIt();
  // A sale is in `payments`.
  if (!noteFor || s.as === "paid") return;
  const noted = await db.run(
    `INSERT INTO failed_payments (id, site_id, integration_id, provider, payment_id, kind, status, counts, amount, currency, value, value_currency, attempts, first_failed_at, last_failed_at, closed_at, forget_at)
     SELECT ?, i.site_id, i.id, i.provider, ?, 'renewal', ?, 0, 0, s.currency, 0, s.currency, 0, ?, ?, ?, ? FROM integrations i JOIN sites s ON s.id = i.site_id WHERE i.id = ?
     ON CONFLICT (site_id, provider, payment_id) DO NOTHING`,
    [uuid(), paymentId, s.as, at, at, at, at + FORGET_MS, noteFor],
  );
  // The failed try was stored at the same moment.
  if (!noted.changes) await closeIt();
}

/** Someone whose first purchase failed bought after all, with a new checkout. */
export async function boughtAfterAll(db: Database, siteId: string, visitorId: string, at: number): Promise<void> {
  await close(db, "paid", at, "site_id = ? AND visitor_id = ? AND kind = 'first' AND first_failed_at <= ?", [siteId, visitorId, at]);
}

// ---- an hour later ------------------------------------------------------------------------------------------------

/** Whether there's anything for `lookAtFailedPayments`. */
export function failedDue(rt: Runtime, now: number): Statement {
  const cutoff = oldest(rt, now);
  const due = "SELECT 1 WHERE EXISTS (SELECT 1 FROM failed_payments WHERE look_at IS NOT NULL AND look_at <= ?) OR EXISTS (SELECT 1 FROM failed_payments WHERE forget_at IS NOT NULL AND forget_at <= ?)";
  if (!cutoff) return { sql: due, params: [now, now] };
  // A day's count goes with its rows. One without any goes with those of the next day.
  return { sql: `${due} OR EXISTS (SELECT 1 FROM failed_payments WHERE first_failed_at < ?)`, params: [now, now, cutoff] };
}

const oldest = (rt: Runtime, now: number) => (rt.config.retentionDays && rt.config.retentionDays > 0 ? now - rt.config.retentionDays * DAY : 0);
/** The day the cutoff is in goes a day later, in every timezone. */
const dayBefore = (cutoff: number) => new Date(cutoff - DAY).toISOString().slice(0, 10);

/** Queries that one row may need, with room to spare. */
const ROW_QUERIES = 20;

export async function lookAtFailedPayments(rt: Runtime, now = Date.now()): Promise<typeof UNFINISHED | void> {
  await forget(rt, now);
  const until = Date.now() + RUN_MS;
  const looked = await lookAtAll(rt, now, until);
  const sent = await sendFailedAlerts(rt, now, until);
  return looked && sent ? undefined : UNFINISHED;
}

/** False when some are left for the next run. */
async function lookAtAll(rt: Runtime, now: number, until: number): Promise<boolean> {
  const { db } = rt;
  let asks = ASKS_PER_RUN;
  const rows = await db.all<FailedRow>("SELECT * FROM failed_payments WHERE look_at IS NOT NULL AND look_at <= ? ORDER BY look_at LIMIT 100", [now]);
  const connections = new Map<string, { row: IntegrationRow; config: ProviderConfig } | null>();
  const connection = async (id: string) => {
    if (!connections.has(id)) {
      const row = await db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [id]);
      const config = row && (await decryptConfig(rt, row));
      connections.set(id, row && config ? { row, config } : null);
    }
    return connections.get(id) ?? null;
  };
  for (const row of rows) {
    if (queriesLeft(rt) < ROW_QUERIES || Date.now() > until || asks <= 0) return false;
    const site = await getSite(db, row.site_id);
    const found = await connection(row.integration_id);
    if (await look(rt, site, row, found, now)) asks--;
  }
  return rows.length < 100;
}

/** Looks at one that's still open. True if the provider was asked. */
async function look(rt: Runtime, site: Site | null, row: FailedRow, connection: { row: IntegrationRow; config: ProviderConfig } | null, now: number): Promise<boolean> {
  const { db } = rt;
  // Only while it's as it was read: another try, or the payment itself, may have come in meanwhile.
  const same = "id = ? AND last_failed_at = ? AND status = ?";
  const mine = [row.id, Number(row.last_failed_at), row.status];
  const drop = () => db.run(`DELETE FROM failed_payments WHERE ${same}`, mine);
  const looks = Number(row.looks) + 1;
  /** `next`: when it's tried again, as the provider just said. */
  const done = async (next?: number | null) => {
    const owed = row.status === "open" && row.kind === "renewal";
    if (owed && next && now - Number(row.last_failed_at) < GIVE_UP_MS) {
      // A try that nothing came of has no event, and the time can be a little in the past.
      const again = Math.max(next, now) + (looks < MAX_LOOKS ? HOUR : DAY);
      await db.run(`UPDATE failed_payments SET next_try_at = ?, look_at = ?, looks = ? WHERE ${same}`, [next, again, next > now ? 0 : looks, ...mine]);
    } else if (provider?.saysLastTry && owed && !next && !(next === undefined && row.next_try_at) && !row.alerted_at) await announceFailed(rt, site!, row.id, { sql: same, params: mine }, now);
    else await db.run(`UPDATE failed_payments SET look_at = NULL WHERE ${same}`, mine);
  };
  const provider = getProvider(row.provider);
  if (!site || !provider || !row.payment_id) return await drop(), false;
  const paid = row.status === "open" ? await paidAt(db, site.id, row.provider, row.payment_id) : null;
  if (paid !== null) {
    // Its sale is stored here, so it's this website's.
    await db.run(`UPDATE failed_payments SET counts = 1, look_at = NULL WHERE ${same}`, mine);
    await settleFailed(db, site.id, row.provider, { paymentId: row.payment_id, as: "paid", at: paid });
    return false;
  }
  const unknown = !Number(row.counts);
  const canAsk = !!connection?.row.enabled && !!provider.askFailed && !!connection.config.apiKey;
  // Of a bill, also whether it will be tried again.
  if (!canAsk || !(unknown || !row.reason || (row.kind === "renewal" && row.status === "open"))) return await (unknown ? drop() : done()), false;

  try {
    const answer = await provider.askFailed!(connection.config, row.payment_id);
    if (!answer.sale && unknown && !row.visitor_id) return await drop(), true;
    const p: NormalizedPayment = {
      ...asPayment(row.provider, { paymentId: row.payment_id, kind: row.kind, amount: Number(row.amount), currency: row.currency, at: Number(row.first_failed_at) }),
      visitorId: row.visitor_id ?? answer.visitorId,
      sessionId: answer.sessionId,
      customerId: row.customer_id,
      subscriptionId: row.subscription_id,
      email: answer.email,
      ref: answer.ref,
    };
    if (await isOfErased(db, site.id, p)) return await drop(), true;
    if (unknown && (await leftOutOf(db, site.id, row.provider, connection.config, { payments: [p], sold: { what: "payment", products: answer.products } }))) return await drop(), true;
    const who = row.visitor_id ? null : await trace(db, site, p);
    await db.run(
      `UPDATE failed_payments SET counts = 1, reason = COALESCE(?, reason)${who ? `, ${WHO}` : ""} WHERE ${same}`,
      [answer.reason ?? null, ...(who ? whoValues(who) : []), ...mine],
    );
    // They may have been erased while this ran.
    if (who && (await isOfErased(db, site.id, { ...p, visitorId: who.visitorId }))) return await db.run("DELETE FROM failed_payments WHERE id = ?", [row.id]), true;
    if (answer.settled && row.status === "open") await settleFailed(db, site.id, row.provider, { ...answer.settled, paymentId: row.payment_id });
    // The visitor is only known now, and may have bought with another checkout since.
    else if (who && row.kind === "first") await boughtSince(db, site.id, who.visitorId, Number(row.first_failed_at));
    // Only if it's still open after that.
    await done(answer.nextTryAt);
  } catch (err) {
    // No answer, or the key lacks a permission. Without the reason it's still a problem that's worth showing.
    if (looks < MAX_LOOKS) await db.run(`UPDATE failed_payments SET looks = ?, look_at = ? WHERE ${same}`, [looks, now + HOUR, ...mine]);
    else if (unknown) await drop();
    else {
      // Whether that was the last try isn't known, so nobody is told that it was. A bill is asked about once a day then.
      const owed = provider.saysLastTry && row.status === "open" && row.kind === "renewal" && !row.alerted_at && now - Number(row.last_failed_at) < GIVE_UP_MS;
      await db.run(`UPDATE failed_payments SET looks = ?, look_at = ? WHERE ${same}`, [looks, owed ? now + DAY : null, ...mine]);
    }
    if (looks === MAX_LOOKS) console.error(`[openrev] ${provider.name} didn't say more about a failed payment: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/** Deletes what isn't kept: who it was when they never paid, and with RETENTION_DAYS all of it. */
async function forget(rt: Runtime, now: number): Promise<void> {
  const { db } = rt;
  const some = (which: string) => `id IN (SELECT id FROM failed_payments WHERE ${which} LIMIT ${BATCH})`;
  const cutoff = oldest(rt, now);
  await db.batch([
    { sql: `DELETE FROM failed_payments WHERE ${some("forget_at IS NOT NULL AND forget_at <= ? AND counts = 0")}`, params: [now] },
    {
      // Without its id nothing can say any more that it was paid.
      sql: `UPDATE failed_payments SET payment_id = NULL, visitor_id = NULL, first_session_id = NULL, last_session_id = NULL, touch_session_id = NULL, look_at = NULL, forget_at = NULL,
              closed_at = CASE WHEN status = 'open' THEN ? ELSE closed_at END, status = CASE WHEN status = 'open' THEN 'given_up' ELSE status END
            WHERE ${some("forget_at IS NOT NULL AND forget_at <= ? AND counts = 1")}`,
      params: [now, now],
    },
    ...(cutoff
      ? [
          { sql: `DELETE FROM failed_payments WHERE ${some("first_failed_at < ?")}`, params: [cutoff] },
          { sql: "DELETE FROM failed_payment_days WHERE day < ?", params: [dayBefore(cutoff)] },
        ]
      : []),
  ]);
}
