import type { Runtime } from "../context";
import { unlimitedReads, type Database, type Statement } from "../db/types";
import { queriesLeft, UNFINISHED } from "../db/query-budget";
import { isBillingUnit, type BillingInterval } from "../lib/billing";
import { convertMinor, getRates, isValidCurrency } from "../lib/currency";
import { isValidClientId, uuid } from "../lib/ids";
import { unnamePayments, withoutErased } from "./erase";
import { followCustomer, leaveToJob, soldOutside, renewalsFollowFirst } from "./link";
import { keepReason, type MatchMethod, type MatchReason, type PaymentOrigin } from "./match";
import type { Site } from "./sites";

export type PaymentType = "new" | "renewal" | "refund";

/**
 * How a payment reached OpenRev, from the weakest evidence that it happened to the strongest. An import comes before a
 * signed webhook: it is read from the provider's own address, while the owner has the webhook's secret and could sign.
 * Neither proves anything for a provider the owner runs (`ownerRun` in providers/types.ts).
 */
export const RECEIVED_VIA = ["api", "webhook_token", "webhook", "import"] as const;
export type ReceivedVia = (typeof RECEIVED_VIA)[number];

/** A payment as understood by OpenRev, produced by provider adapters or the Payments API. */
export interface NormalizedPayment {
  provider: string;
  transactionId: string;
  type: PaymentType;
  /** Amount in minor units of `currency` (always positive, refunds are stored as negative revenue). */
  amount: number;
  currency: string;
  /** Epoch milliseconds; defaults to now. */
  timestamp?: number | null;
  visitorId?: string | null;
  sessionId?: string | null;
  customerId?: string | null;
  email?: string | null;
  name?: string | null;
  /** Checkout reference (e.g. Stripe Checkout Session id) used to match visitors detected on the success page. */
  ref?: string | null;
  /** For refunds: the transaction (or ref) of the original payment. */
  relatedTransactionId?: string | null;
  subscriptionId?: string | null;
  /** How often a subscription payment recurs, when the provider reports it (used for MRR). */
  interval?: BillingInterval | null;
  description?: string | null;
  /** Where the sale was made, when the provider tells: it explains sales that no visit led to. */
  origin?: PaymentOrigin | null;
  /**
   * When true, a later event for the same transaction replaces the amount instead of being ignored
   * (e.g. Stripe's `charge.refunded` reports the cumulative refunded amount).
   */
  cumulative?: boolean;
  /** With `cumulative`: an event older than the stored one changes nothing, for providers whose events can arrive in another order. */
  latestWins?: boolean;
  /**
   * The part of `amount` that counts as revenue, such as what an app store leaves (0 to 1). A refund counts the part that
   * its sale was stored with, or the sale the part of a refund that came before it, so that a setting changed in between
   * doesn't take back more or less than was counted.
   */
  share?: number;
  /** The app's own ids of the buyer. They match the user id of `identify`, if one visitor alone has it. */
  userIds?: string[];
  /** Renewals belong to whoever made the subscription's first payment, before `visitorId`, which may have changed since. */
  subscriptionFirst?: boolean;
  /** Made in the provider's test mode. Only set when the provider says so: a real sale is never taken for a test. */
  test?: boolean;
  receivedVia?: ReceivedVia;
}

/** Reserved goals emitted by payment providers (free_trial, subscription_started, ...). */
export interface NormalizedGoal {
  name: string;
  visitorId?: string | null;
  customerId?: string | null;
  email?: string | null;
  ref?: string | null;
  timestamp?: number | null;
  props?: Record<string, string>;
  /** As in NormalizedPayment. */
  userIds?: string[];
  /** The provider's id of the event. The goal is then recorded once, however often the event is sent. */
  eventId?: string | null;
}

export interface PaymentRow {
  id: string;
  site_id: string;
  provider: string;
  transaction_id: string;
  type: PaymentType;
  amount: number;
  currency: string;
  revenue: number;
  revenue_currency: string;
  ts: number;
  visitor_id: string | null;
  first_session_id: string | null;
  last_session_id: string | null;
  touch_session_id: string | null;
  customer_id: string | null;
  email: string | null;
  name: string | null;
  ref: string | null;
  subscription_id: string | null;
  billing_interval: string | null;
  billing_interval_count: number | null;
  description: string | null;
  created_at: number;
  /** Null for payments recorded before OpenRev kept this. */
  received_via: ReceivedVia | null;
  /** How it found its visitor, and why it has no source: services/match.ts. Both null: stored before they were kept. */
  match_method: MatchMethod | null;
  match_reason: MatchReason | null;
  origin: PaymentOrigin | null;
  /** The part of the price that `amount` is, when it isn't all of it (NormalizedPayment.share). */
  counted_share: number | null;
  /** The payment whose source the owner set by hand: this one, or one of the same customer. Null for all others. */
  match_set_by: string | null;
  match_before: string | null;
}

const viaRank = (col: string) => `CASE ${col} ${RECEIVED_VIA.map((v, i) => `WHEN '${v}' THEN ${i + 1}`).join(" ")} ELSE 0 END`;
/**
 * On a repeat, the row says no more than what stands behind all of it. Stronger evidence replaces weaker only when it
 * agrees with what is stored (a day apart at most: a webhook and an import can date a payment differently). Weaker
 * evidence that adds the subscription or its interval, and so changes MRR, becomes the row's.
 */
const KEEP_STRONGEST = `CASE
                WHEN ${viaRank("excluded.received_via")} > ${viaRank("payments.received_via")}
                  AND payments.type = excluded.type AND payments.amount = excluded.amount AND payments.currency = excluded.currency
                  AND payments.ts - excluded.ts BETWEEN -86400000 AND 86400000
                  AND (payments.subscription_id IS NULL OR payments.subscription_id = excluded.subscription_id)
                  AND (payments.billing_interval IS NULL OR (payments.billing_interval = excluded.billing_interval AND payments.billing_interval_count = excluded.billing_interval_count))
                  THEN excluded.received_via
                WHEN ${viaRank("excluded.received_via")} < ${viaRank("payments.received_via")}
                  AND ((payments.subscription_id IS NULL AND excluded.subscription_id IS NOT NULL) OR (payments.billing_interval IS NULL AND excluded.billing_interval IS NOT NULL))
                  THEN excluded.received_via
                ELSE payments.received_via END`;

interface AttributionSessions {
  first: string | null;
  last: string | null;
  touch: string | null;
}

/** Finds the sessions that get credit for a conversion by `visitorId` at time `ts`. */
export async function attributionSessions(
  db: Database,
  siteId: string,
  visitorId: string,
  ts: number,
  preferredSession?: string | null,
): Promise<AttributionSessions> {
  // Allow a little clock skew between the provider and the tracker. Only sessions that started before the
  // conversion get credit, so a session opened later (even a "preferred" one) can't claim an older payment.
  const until = ts + 60 * 60 * 1000;
  const row = await db.first<{ first: string | null; last: string | null; touch: string | null; preferred: string | null }>(
    `SELECT
      (SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? AND started_at <= ? ORDER BY started_at ASC LIMIT 1) AS first,
      (SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? AND started_at <= ? ORDER BY started_at DESC LIMIT 1) AS last,
      (SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? AND started_at <= ? AND channel <> 'Direct' ORDER BY started_at DESC LIMIT 1) AS touch,
      (SELECT id FROM sessions WHERE id = ? AND site_id = ? AND visitor_id = ? AND started_at <= ?) AS preferred`,
    [siteId, visitorId, until, siteId, visitorId, until, siteId, visitorId, until, preferredSession ?? "", siteId, visitorId, until],
  );
  const last = row?.preferred ?? row?.last ?? row?.first ?? null;
  return {
    first: row?.first ?? last,
    last,
    touch: row?.touch ?? last,
  };
}

/** SQL that is true when `table`'s visitor_id is a visitor the website has seen. */
export const knownVisitorSql = (table: string) => `EXISTS (SELECT 1 FROM visitors kv WHERE kv.site_id = ${table}.site_id AND kv.id = ${table}.visitor_id)`;

/**
 * Whether the visit is there. What's stored for a visit has this condition, so that nothing of a visitor who's erased at
 * the same moment is left behind. A new visit is stored first, in the same transaction.
 */
export const VISIT_EXISTS = "EXISTS (SELECT 1 FROM sessions WHERE id = ? AND site_id = ?)";

/** True when the website has seen this visitor (the tracker recorded a visit for it). */
export async function isKnownVisitor(db: Database, siteId: string, visitorId: string | null | undefined): Promise<boolean> {
  if (!isValidClientId(visitorId)) return false;
  return !!(await db.first("SELECT 1 AS ok FROM visitors WHERE site_id = ? AND id = ?", [siteId, visitorId]));
}

/** Without what only undoing needs. For what leaves the server. */
export function withoutBefore<T extends { match_before?: unknown }>({ match_before: _, ...p }: T): Omit<T, "match_before"> {
  return p;
}

/** What the owner said about a payment only goes on to the customer's others where it can be undone (services/link.ts). */
const NOT_BY_HAND = "match_set_by IS NULL";

/** The visitor a payment belongs to and what told; without a method, the id is only what the provider sent. */
interface Match {
  visitorId: string | null;
  method: MatchMethod | null;
}

/** The one visitor identified with the app's id of a person. None when several have it, such as two browsers: that would be a guess. */
export async function visitorOfUser(db: Database, siteId: string, userIds: string[] | undefined): Promise<string | null> {
  if (!userIds?.length) return null;
  const vs = await db.all<{ id: string }>(`SELECT id FROM visitors WHERE site_id = ? AND user_id IN (${userIds.map(() => "?").join(", ")}) LIMIT 2`, [siteId, ...userIds]);
  return vs.length === 1 ? vs[0].id : null;
}

export async function resolveVisitor(db: Database, site: Site, p: NormalizedPayment): Promise<Match> {
  // A visitor id from the provider only counts once this website has seen that visitor. Checkouts often carry the
  // app's own user id instead of OpenRev's (Stripe's client_reference_id, a generic `visitor_id` metadata key), and
  // trusting it would skip the success-page hint, the customer and the email that do identify the visitor.
  const given = isValidClientId(p.visitorId) ? p.visitorId : null;
  if (p.subscriptionFirst && p.type === "renewal" && p.subscriptionId) {
    const first = await db.first<{ visitor_id: string }>(
      `SELECT visitor_id FROM payments WHERE site_id = ? AND provider = ? AND subscription_id = ? AND type <> 'refund' AND ${NOT_BY_HAND} AND ${knownVisitorSql("payments")} ORDER BY ts ASC LIMIT 1`,
      [site.id, p.provider, p.subscriptionId.slice(0, 200)],
    );
    if (first) return { visitorId: first.visitor_id, method: "customer" };
  }
  if (given && (await isKnownVisitor(db, site.id, given))) return { visitorId: given, method: "checkout" };
  if (p.ref) {
    const hint = await db.first<{ visitor_id: string }>("SELECT visitor_id FROM checkout_refs WHERE site_id = ? AND ref = ?", [
      site.id,
      p.ref,
    ]);
    if (hint) return { visitorId: hint.visitor_id, method: "success_page" };
  }
  if (p.relatedTransactionId) {
    const original = await db.first<{ visitor_id: string | null }>(
      `SELECT visitor_id FROM payments WHERE site_id = ? AND provider = ? AND (transaction_id = ? OR ref = ?) AND ${NOT_BY_HAND} AND ${knownVisitorSql("payments")} LIMIT 1`,
      [site.id, p.provider, p.relatedTransactionId, p.relatedTransactionId],
    );
    if (original?.visitor_id) return { visitorId: original.visitor_id, method: "refund" };
  }
  if (p.customerId) {
    const c = await db.first<{ visitor_id: string | null }>(
      `SELECT visitor_id FROM customers WHERE site_id = ? AND provider = ? AND customer_id = ? AND ${knownVisitorSql("customers")}`,
      [site.id, p.provider, p.customerId],
    );
    if (c?.visitor_id) return { visitorId: c.visitor_id, method: "customer" };
    const prev = await db.first<{ visitor_id: string | null }>(
      `SELECT visitor_id FROM payments WHERE site_id = ? AND customer_id = ? AND ${NOT_BY_HAND} AND ${knownVisitorSql("payments")} ORDER BY ts ASC LIMIT 1`,
      [site.id, p.customerId],
    );
    if (prev?.visitor_id) return { visitorId: prev.visitor_id, method: "customer" };
  }
  const user = await visitorOfUser(db, site.id, p.userIds);
  if (user) return { visitorId: user, method: "user_id" };
  if (p.email) {
    // Anyone can claim an email from the tracker, so prefer a link an earlier payment already made, and
    // when several visitors claim the email, attribute to none of them rather than guess.
    const email = p.email.toLowerCase();
    const prev = await db.first<{ visitor_id: string | null }>(
      `SELECT visitor_id FROM payments WHERE site_id = ? AND LOWER(email) = ? AND ${NOT_BY_HAND} AND ${knownVisitorSql("payments")} ORDER BY ts ASC LIMIT 1`,
      [site.id, email],
    );
    if (prev?.visitor_id) return { visitorId: prev.visitor_id, method: "earlier_sale" };
    const vs = await db.all<{ id: string }>("SELECT id FROM visitors WHERE site_id = ? AND (LOWER(email) = ? OR LOWER(user_id) = ?) LIMIT 2", [
      site.id,
      email,
      email,
    ]);
    if (vs.length === 1) return { visitorId: vs[0].id, method: "email" };
  }
  // Nothing identifies a visitor this website has seen: keep the id the provider sent, as before.
  return { visitorId: given, method: null };
}

/** The part of the amount that counts: the same for a sale and its refund, whichever is stored first. */
async function countedShare(db: Database, siteId: string, p: NormalizedPayment, share: number, ts: number, existing: PaymentRow | null | undefined): Promise<number> {
  let other: { counted_share: number | null } | null | undefined;
  if (p.type !== "refund") {
    // A refund that no stored sale had: it's from after this one, and has an amount (0: the store took the refund back).
    const ids = [p.transactionId.slice(0, 200), p.ref?.slice(0, 200) ?? ""];
    if (!existing) {
      other = await db.first(
        `SELECT counted_share FROM payments WHERE site_id = ? AND provider = ? AND type = 'refund' AND refund_of IN (?, ?) AND refund_of <> '' AND amount <> 0 AND ts >= ?
            AND NOT EXISTS (SELECT 1 FROM payments s WHERE s.site_id = payments.site_id AND s.provider = payments.provider AND s.type <> 'refund'
                              AND (s.transaction_id = payments.refund_of OR s.ref = payments.refund_of))
          ORDER BY ts DESC LIMIT 1`,
        [siteId, p.provider, ...ids, ts],
      );
    }
  } else if (p.relatedTransactionId) {
    // By another id, a subscription can have several payments: the latest is the one given back.
    other = await db.first(
      "SELECT counted_share FROM payments WHERE site_id = ? AND provider = ? AND (transaction_id = ? OR ref = ?) AND type <> 'refund' ORDER BY ts DESC LIMIT 1",
      [siteId, p.provider, p.relatedTransactionId, p.relatedTransactionId],
    );
  }
  return other ? Number(other.counted_share ?? 1) : share;
}

export interface RecordResult {
  payment: PaymentRow;
  created: boolean;
}

/**
 * Records (or merges) a payment and attributes it to the visitor's sessions. Idempotent per transaction id.
 * `explain: false` leaves the reason of one without a source to `explainOldPayments`. `checked`: the caller looks for
 * erased people itself, before and after (importPage, for a whole page at once).
 */
export async function recordPayment(rt: Runtime, site: Site, sent: NormalizedPayment, opts: { explain?: boolean; checked?: boolean } = {}): Promise<RecordResult> {
  const db = rt.db;
  // An import has the ids the payments are stored under, and few queries to spare.
  if (sent.type === "refund" && sent.relatedTransactionId && opts.explain !== false) {
    // Before the check for erased people: it knows their payments by the stored id.
    sent = { ...sent, relatedTransactionId: await refundedPayment(db, site.id, sent.provider, sent.relatedTransactionId) };
  }
  const input = opts.checked ? sent : (await withoutErased(db, site.id, [sent]))[0];
  const currency = (input.currency || site.currency).toUpperCase();
  if (!isValidCurrency(currency)) throw new Error(`Invalid currency: ${input.currency}`);
  if (!input.transactionId) throw new Error("transactionId is required");
  const ts = input.timestamp && Number.isFinite(input.timestamp) ? Math.round(input.timestamp) : Date.now();
  const txId = input.transactionId.slice(0, 200);
  const existing = await db.first<PaymentRow>(
    "SELECT * FROM payments WHERE site_id = ? AND provider = ? AND transaction_id = ?",
    [site.id, input.provider, txId],
  );
  const share = input.share === undefined ? 1 : await countedShare(db, site.id, input, input.share, ts, existing);
  const amountAbs = Math.abs(Math.round(input.amount * share));
  const signed = input.type === "refund" ? -amountAbs : amountAbs;

  let visitorId = existing?.visitor_id ?? null;
  let method: MatchMethod | null = null;
  // A redelivered payment that is still unattributed gets another chance: a success-page hint may have arrived since.
  if (!existing?.last_session_id && !existing?.match_set_by && !(await isKnownVisitor(db, site.id, visitorId))) {
    const found = await resolveVisitor(db, site, input);
    visitorId = found.visitorId ?? visitorId;
    method = found.method;
  } else if (existing && !existing.last_session_id && visitorId === input.visitorId) {
    // The website hadn't seen this visitor when the payment came first, and has since.
    method = "checkout";
  }
  // The time the row keeps after this write: a redelivery keeps the stored one, unless a cumulative amount changed
  // (below). Sessions are credited from it, not from when the webhook was replayed.
  const replaces =
    !!existing && !!input.cumulative && (input.latestWins ? ts > Number(existing.ts) || (ts === Number(existing.ts) && Number(existing.amount) !== signed) : Number(existing.amount) !== signed);
  const keptTs = existing && !replaces ? Number(existing.ts) : ts;
  let sessions: AttributionSessions = {
    first: existing?.first_session_id ?? null,
    last: existing?.last_session_id ?? null,
    touch: existing?.touch_session_id ?? null,
  };
  if (visitorId && !sessions.last) {
    // What the owner said about the sale it belongs to goes on to it once it's stored (followCustomer).
    let saidByHand =
      input.type === "renewal" && !!(await soldOutside(db, site.id, { type: input.type, provider: input.provider, subscription_id: input.subscriptionId?.slice(0, 200) ?? null, customer_id: input.customerId?.slice(0, 200) ?? null }));
    if (input.type === "refund" && input.relatedTransactionId) {
      const original = await db.first<PaymentRow>(
        "SELECT * FROM payments WHERE site_id = ? AND provider = ? AND (transaction_id = ? OR ref = ?) LIMIT 1",
        [site.id, input.provider, input.relatedTransactionId, input.relatedTransactionId],
      );
      saidByHand = !!original?.match_set_by;
      if (original?.last_session_id && !saidByHand) {
        sessions = { first: original.first_session_id, last: original.last_session_id, touch: original.touch_session_id };
      }
    }
    if (!sessions.last && !saidByHand) sessions = await attributionSessions(db, site.id, visitorId, keptTs, input.sessionId);
  }

  const rates = currency === site.currency ? {} : await getRates(db);
  const revenue = convertMinor(signed, currency, site.currency, rates);
  const id = existing?.id ?? uuid();
  const now = Date.now();
  const email = input.email ? input.email.trim().toLowerCase().slice(0, 254) : null;
  // Only subscription charges recur; a refund or one-off sale keeps no interval.
  const interval = input.type !== "refund" && input.interval && isBillingUnit(input.interval.unit) ? input.interval : null;
  // A newly found visitor for a stored payment is set by its own UPDATE (below), which then also sets the sessions.
  const newVisitor = !!existing && visitorId !== existing.visitor_id;

  const statements: Statement[] = [
    {
      sql: `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts,
              visitor_id, first_session_id, last_session_id, touch_session_id, customer_id, email, name, ref, subscription_id, description, created_at,
              billing_interval, billing_interval_count, match_method, origin, received_via, refund_of, counted_share)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (site_id, provider, transaction_id) DO UPDATE SET
              visitor_id = COALESCE(payments.visitor_id, excluded.visitor_id),
              first_session_id = COALESCE(payments.first_session_id, CASE WHEN payments.match_set_by IS NULL THEN excluded.first_session_id END),
              last_session_id = COALESCE(payments.last_session_id, CASE WHEN payments.match_set_by IS NULL THEN excluded.last_session_id END),
              touch_session_id = COALESCE(payments.touch_session_id, CASE WHEN payments.match_set_by IS NULL THEN excluded.touch_session_id END),
              customer_id = COALESCE(payments.customer_id, excluded.customer_id),
              email = COALESCE(payments.email, excluded.email),
              name = COALESCE(payments.name, excluded.name),
              ref = COALESCE(payments.ref, excluded.ref),
              subscription_id = COALESCE(payments.subscription_id, excluded.subscription_id),
              description = COALESCE(payments.description, excluded.description),
              billing_interval = COALESCE(payments.billing_interval, excluded.billing_interval),
              billing_interval_count = COALESCE(payments.billing_interval_count, excluded.billing_interval_count),
              match_method = COALESCE(payments.match_method, CASE WHEN payments.match_set_by IS NULL THEN excluded.match_method END),
              match_reason = CASE WHEN payments.match_set_by IS NOT NULL OR COALESCE(payments.last_session_id, excluded.last_session_id) IS NULL THEN payments.match_reason END,
              origin = CASE WHEN excluded.origin = 'checkout' THEN excluded.origin ELSE COALESCE(payments.origin, excluded.origin) END,
              refund_of = COALESCE(payments.refund_of, excluded.refund_of),
              received_via = ${KEEP_STRONGEST}`,
      params: [
        id,
        site.id,
        input.provider,
        txId,
        input.type,
        signed,
        currency,
        revenue,
        site.currency,
        ts,
        visitorId,
        // Sessions found for a new visitor only go in with it: if its UPDATE lost a race, they aren't merged here.
        newVisitor ? null : sessions.first,
        newVisitor ? null : sessions.last,
        newVisitor ? null : sessions.touch,
        input.customerId?.slice(0, 200) ?? null,
        email,
        input.name?.slice(0, 200) ?? null,
        input.ref?.slice(0, 200) ?? null,
        input.subscriptionId?.slice(0, 200) ?? null,
        input.description?.slice(0, 300) ?? null,
        now,
        interval?.unit ?? null,
        interval?.count ?? null,
        newVisitor ? null : method,
        input.origin ?? null,
        input.receivedVia ?? null,
        input.type === "refund" ? (input.relatedTransactionId?.slice(0, 200) ?? null) : null,
        share === 1 ? null : share,
      ],
    },
  ];

  if (existing && newVisitor) {
    // The upsert keeps a stored visitor id, so set the newly found one first (still unattributed, so nothing is lost),
    // unless the stored one changed since it was read (the daily re-link may have attributed it meanwhile) or the
    // website has seen it since (as the claims and the re-link check too).
    statements.unshift({
      sql: `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = ?
             WHERE id = ? AND last_session_id IS NULL AND COALESCE(visitor_id, '') = ? AND match_set_by IS NULL AND NOT ${knownVisitorSql("payments")}`,
      params: [visitorId, sessions.first, sessions.last, sessions.touch, method, existing.id, existing.visitor_id ?? ""],
    });
  }
  if (input.customerId) {
    statements.push({
      sql: `INSERT INTO customers (site_id, provider, customer_id, visitor_id, email, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (site_id, provider, customer_id) DO UPDATE SET
              visitor_id = CASE WHEN ${knownVisitorSql("customers")} THEN customers.visitor_id ELSE COALESCE(excluded.visitor_id, customers.visitor_id) END,
              email = COALESCE(customers.email, excluded.email),
              name = COALESCE(customers.name, excluded.name)`,
      params: [site.id, input.provider, input.customerId.slice(0, 200), existing?.match_set_by ? null : visitorId, email, input.name ?? null, now],
    });
  }
  if (visitorId && !existing?.match_set_by && (email || input.name)) {
    statements.push({
      sql: "UPDATE visitors SET email = COALESCE(email, ?), name = COALESCE(name, ?) WHERE site_id = ? AND id = ?",
      params: [email, input.name ?? null, site.id, visitorId],
    });
  }
  if (input.cumulative && input.latestWins) {
    // Decided by the write, not by what was read before it: two events for the same payment can be handled at once. The
    // time moves on with an equal amount too, or an event from in between would still replace it.
    statements.push({
      sql: `UPDATE payments SET amount = ?, revenue = ?, ts = ?, counted_share = ?, received_via = CASE WHEN type = ? AND currency = ? THEN ? ELSE received_via END,
              checked_as = CASE WHEN amount <> ? AND checked_as IN ('link', 'plain') THEN 'different' ELSE checked_as END
             WHERE site_id = ? AND provider = ? AND transaction_id = ? AND (ts < ? OR (ts = ? AND amount <> ?))`,
      params: [signed, revenue, ts, share === 1 ? null : share, input.type, currency, input.receivedVia ?? null, signed, site.id, input.provider, txId, ts, ts, signed],
    });
  } else if (existing && replaces) {
    // The provider listed the old amount (seller-report-check.ts), so the new one isn't found there until it's looked up again. A test stays one.
    statements.push({
      sql: `UPDATE payments SET amount = ?, revenue = ?, ts = ?, received_via = CASE WHEN type = ? AND currency = ? THEN ? ELSE received_via END,
              checked_as = CASE WHEN checked_as IN ('link', 'plain') THEN 'different' ELSE checked_as END WHERE id = ?`,
      params: [signed, revenue, ts, input.type, currency, input.receivedVia ?? null, existing.id],
    });
  }
  try {
    await db.batch(statements);
    // A link the provider sent before the payment (linkSubscription). Run once the payment is stored, not with it:
    // whichever of the two writes is stored second then sees the other's.
    if (!input.subscriptionId && input.type !== "refund" && !(existing?.subscription_id && existing.billing_interval)) {
      await db.run(APPLY_LINK_SQL, [site.id, input.provider, txId]);
    }
    // A subscription's first renewal shows how often it bills: a first payment that waited for that is linked now.
    if (!existing && input.subscriptionId && input.type === "renewal") {
      await db.run(APPLY_SUBSCRIPTION_LINKS_SQL, [site.id, input.provider, site.id, input.provider, input.subscriptionId.slice(0, 200)]);
    }
    // An import does this once, at its end (settleTrials).
    if (input.subscriptionId && input.type !== "refund" && opts.explain !== false) await settleTrials(db, site.id, input.provider, input.subscriptionId.slice(0, 200));
  } finally {
    // Also when one of these failed: the payment may be stored by then.
    if (!opts.checked) await unnamePayments(db, site.id, [sent]);
  }

  // Re-read by the unique key: a concurrent delivery of the same transaction may have inserted the row first.
  const payment = (await db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND provider = ? AND transaction_id = ?", [
    site.id,
    input.provider,
    txId,
  ])) as PaymentRow;
  const created = !existing && payment.id === id;
  if (input.subscriptionFirst && payment.last_session_id && !existing?.last_session_id) await renewalsFollowFirst(db, site.id, payment);
  if (opts.explain === false || payment.match_set_by) return { payment, created };
  if (payment.last_session_id && existing?.last_session_id) return { payment, created };
  if (await followCustomer(rt, site, payment, input.relatedTransactionId?.slice(0, 200))) {
    return { payment: (await db.first<PaymentRow>("SELECT * FROM payments WHERE id = ?", [payment.id])) ?? payment, created };
  }
  if (!payment.last_session_id) payment.match_reason = await keepReason(rt, site, payment, input.relatedTransactionId?.slice(0, 200));
  return { payment, created };
}

/** Another id of a payment, which its refunds use. */
export interface PaymentRef {
  ref: string;
  transactionId: string;
}

/** Remembers another id of a payment. The first one stays, so a replay changes nothing. */
export async function saveRef(db: Database, siteId: string, provider: string, r: PaymentRef): Promise<void> {
  await db.run(
    `INSERT INTO payment_refs (site_id, provider, ref, transaction_id, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (site_id, provider, ref) DO NOTHING`,
    [siteId, provider, r.ref.slice(0, 200), r.transactionId.slice(0, 200), Date.now()],
  );
}

/** The stored payment that a refund's id stands for: the one with that id, or else the one it's another id of. */
async function refundedPayment(db: Database, siteId: string, provider: string, id: string): Promise<string> {
  const r = await db.first<{ transaction_id: string }>(
    `SELECT r.transaction_id FROM payment_refs r
       JOIN payments p ON p.site_id = r.site_id AND p.provider = r.provider AND p.transaction_id = r.transaction_id
      WHERE r.site_id = ? AND r.provider = ? AND r.ref = ?
        AND NOT EXISTS (SELECT 1 FROM payments d WHERE d.site_id = r.site_id AND d.provider = r.provider AND d.transaction_id = r.ref)`,
    [siteId, provider, id.slice(0, 200)],
  );
  return r?.transaction_id ?? id;
}

/** A provider's statement that a payment belongs to a subscription, sent apart from the payment itself. */
export interface PaymentLink {
  transactionId: string;
  subscriptionId: string;
  /** How often the subscription bills, when the statement tells. */
  interval?: BillingInterval | null;
  /** When the subscription's free trial ended (ms). Its first charge is then a new customer's, not a renewal. */
  trialEndedAt?: number | null;
  /** The plan's full price per billing period, before tax (minor units of the payment's currency), for a partial charge. */
  planAmount?: number | null;
  /** How often the plan bills, for a partial charge. Unlike `interval`, it isn't given to the payment. */
  planInterval?: BillingInterval | null;
  /** Set when the payment isn't the plan's price for one billing period: what to multiply `planAmount` with to add tax. */
  partialTax?: number | null;
  /**
   * For a charge whose statement lists only what changed: how much more (or less) the subscription costs per month from
   * then on, tax included (minor units). MRR adds it to what it was, and uses `planAmount` when it doesn't know that.
   */
  planChange?: number | null;
  /** For a bill that came to nothing, so has no payment: when it was billed (ms). MRR still follows its plan. */
  billedAt?: number | null;
  /** When the period that the charge belongs to ends (ms), if the provider tells. */
  paidUntil?: number | null;
  /** From the provider's test mode (history import). A webhook says it for the whole event. */
  test?: boolean;
}

const LINK_OF_PAYMENT = "l.site_id = payments.site_id AND l.provider = payments.provider AND l.transaction_id = payments.transaction_id";
/**
 * Gives stored payments what their link says and they lack: the subscription, and the billing interval (unit and
 * count together). A payment of another subscription is left alone.
 *
 * A link that doesn't know the interval waits until the subscription has a renewal: MRR would take a lone first
 * payment for a monthly one, and a yearly plan would show twelve times its MRR for a month and then count as churned.
 * With a renewal, the gap between the payments tells the interval.
 */
const applyLinkSql = (where: string) => `UPDATE payments SET
    subscription_id = COALESCE(subscription_id, (SELECT l.subscription_id FROM payment_links l WHERE ${LINK_OF_PAYMENT})),
    billing_interval_count = CASE WHEN billing_interval IS NULL
                                  THEN (SELECT l.billing_interval_count FROM payment_links l WHERE ${LINK_OF_PAYMENT})
                                  ELSE billing_interval_count END,
    billing_interval = COALESCE(billing_interval, (SELECT l.billing_interval FROM payment_links l WHERE ${LINK_OF_PAYMENT}))
  WHERE ${where} AND type <> 'refund'
    AND (subscription_id IS NULL OR billing_interval IS NULL)
    AND EXISTS (SELECT 1 FROM payment_links l WHERE ${LINK_OF_PAYMENT}
                   AND (payments.subscription_id IS NULL OR payments.subscription_id = l.subscription_id)
                   AND (l.billing_interval IS NOT NULL
                        OR EXISTS (SELECT 1 FROM payments r WHERE r.site_id = l.site_id AND r.provider = l.provider
                                      AND r.subscription_id = l.subscription_id AND r.type = 'renewal')))`;
/** Params: site, provider, transaction id. */
const APPLY_LINK_SQL = applyLinkSql("site_id = ? AND provider = ? AND transaction_id = ?");
/** For a subscription's renewal, which lets its waiting link apply. Params: site, provider, site, provider, subscription id. */
const APPLY_SUBSCRIPTION_LINKS_SQL = applyLinkSql(
  `site_id = ? AND provider = ? AND transaction_id IN (SELECT w.transaction_id FROM payment_links w
                                                        WHERE w.site_id = ? AND w.provider = ? AND w.subscription_id = ?)`,
);

/**
 * Of a subscription whose free trial ended, the first charge is the new sale and the later ones are renewals, whichever
 * was stored first: providers bill the end of a trial like any renewal. A first charge from before the trial's end isn't
 * made new: the trial then only moved a paying subscription's billing date. A changed payment's match_reason was for its
 * old type, so it's worked out again.
 */
export async function settleTrials(db: Database, siteId: string, provider: string, subscriptionId?: string): Promise<void> {
  const trial = (and = "") => `EXISTS (SELECT 1 FROM payment_links l WHERE l.site_id = payments.site_id AND l.provider = payments.provider
      AND l.subscription_id = payments.subscription_id AND l.trial_ended_at IS NOT NULL${and})`;
  // "+ 0" keeps SQLite on the subscription's index: it would otherwise read all of the website's earlier payments.
  const earlier = `EXISTS (SELECT 1 FROM payments f WHERE f.site_id = payments.site_id AND f.provider = payments.provider
      AND f.subscription_id = payments.subscription_id AND f.type <> 'refund'
      AND (f.ts + 0 < payments.ts OR (f.ts + 0 = payments.ts AND f.transaction_id < payments.transaction_id)))`;
  const statement = {
    sql: `UPDATE payments SET
       type = CASE WHEN type = 'new' THEN 'renewal' ELSE 'new' END,
       match_reason = CASE WHEN last_session_id IS NULL AND match_set_by IS NULL THEN NULL ELSE match_reason END
     WHERE site_id = ? AND provider = ? AND ${subscriptionId ? "subscription_id = ?" : "subscription_id IS NOT NULL"}
       AND ((type = 'new' AND ${trial()} AND ${earlier})
         OR (type = 'renewal' AND ${trial(` AND l.trial_ended_at <= payments.ts + ${TRIAL_SLACK_MS}`)} AND NOT ${earlier}))`,
    params: subscriptionId ? [siteId, provider, subscriptionId] : [siteId, provider],
  };
  // Two charges stored at once on PostgreSQL wouldn't see each other, and could both become new: one waits for the other.
  const lock = { sql: "SELECT pg_advisory_xact_lock(hashtext(?))", params: [`trial ${siteId} ${provider} ${subscriptionId}`] };
  await db.batch(db.dialect === "postgres" && subscriptionId ? [lock, statement] : [statement]);
}

/** A trial ended by hand is charged at once, so the two times can be seconds apart in either order. */
const TRIAL_SLACK_MS = 60 * 60 * 1000;

/**
 * Sets the subscription of a payment that is stored without one, and remembers the link for a payment that hasn't
 * arrived yet (recordPayment applies it). The first link for a payment is kept, so a replay changes nothing; a later
 * one only adds what the first didn't tell. Without an interval the link is stored, and
 * applies once the subscription has a renewal (applyLinkSql).
 */
export async function linkSubscription(db: Database, siteId: string, provider: string, link: PaymentLink): Promise<void> {
  const txId = link.transactionId.slice(0, 200);
  const subscriptionId = link.subscriptionId.slice(0, 200);
  if (!txId || !subscriptionId) return;
  const interval = link.interval && isBillingUnit(link.interval.unit) ? link.interval : null;
  // Two writes, not one batch: the payment's own look-up (recordPayment) must be able to see the link once it's stored.
  await db.run(
    `INSERT INTO payment_links (site_id, provider, transaction_id, subscription_id, billing_interval, billing_interval_count, trial_ended_at, plan_amount, partial_tax,
                                plan_change, billed_at, paid_until, plan_interval, plan_interval_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (site_id, provider, transaction_id) DO UPDATE SET
       billing_interval_count = CASE WHEN payment_links.billing_interval IS NULL THEN excluded.billing_interval_count
                                     ELSE payment_links.billing_interval_count END,
       billing_interval = COALESCE(payment_links.billing_interval, excluded.billing_interval),
       trial_ended_at = COALESCE(payment_links.trial_ended_at, excluded.trial_ended_at),
       plan_amount = COALESCE(payment_links.plan_amount, excluded.plan_amount),
       partial_tax = COALESCE(payment_links.partial_tax, excluded.partial_tax),
       plan_change = COALESCE(payment_links.plan_change, excluded.plan_change),
       billed_at = COALESCE(payment_links.billed_at, excluded.billed_at),
       paid_until = COALESCE(payment_links.paid_until, excluded.paid_until),
       plan_interval = COALESCE(payment_links.plan_interval, excluded.plan_interval),
       plan_interval_count = COALESCE(payment_links.plan_interval_count, excluded.plan_interval_count)
       WHERE payment_links.subscription_id = excluded.subscription_id`,
    [
      siteId,
      provider,
      txId,
      subscriptionId,
      interval?.unit ?? null,
      interval?.count ?? null,
      link.trialEndedAt ? Math.round(link.trialEndedAt) : null,
      link.planAmount && link.planAmount > 0 ? Math.round(link.planAmount) : null,
      link.partialTax ?? null,
      link.planChange ?? null,
      link.billedAt ? Math.round(link.billedAt) : null,
      link.paidUntil ? Math.round(link.paidUntil) : null,
      link.planInterval?.unit ?? null,
      link.planInterval?.count ?? null,
      Date.now(),
    ],
  );
  // A partial payment's link comes with the payment, which has its subscription already.
  if (!link.partialTax) await db.run(APPLY_LINK_SQL, [siteId, provider, txId]);
  if (link.trialEndedAt) await settleTrials(db, siteId, provider, subscriptionId);
}

/** How far back an unauthenticated (tracker) claim can reach: the checkout success-page visit. */
export const CLAIM_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * Called when the tracker learns something that links a visitor to a payment that
 * may already be stored (checkout session id on the success page, email, identify...).
 * Tracker claims are unauthenticated, so unless `trusted` is set (an API key made the call) they only
 * reach recent payments, and an email alone never binds the paying customer (and their renewals).
 */
export async function attachVisitorToPayments(
  rt: Runtime,
  site: Site,
  link: {
    visitorId: string;
    sessionId?: string | null;
    ref?: string | null;
    email?: string | null;
    customerId?: string | null;
    trusted?: boolean;
  },
): Promise<number> {
  const db = rt.db;
  const conditions: string[] = [];
  const params: (string | number | null)[] = [site.id];
  if (link.ref) {
    conditions.push("ref = ?");
    params.push(link.ref);
  }
  if (link.email) {
    conditions.push("LOWER(email) = ?");
    params.push(link.email.toLowerCase());
  }
  if (link.customerId) {
    conditions.push("customer_id = ?");
    params.push(link.customerId);
  }
  if (!conditions.length) return 0;
  const recent = link.trusted ? "" : " AND ts >= ?";
  if (!link.trusted) params.push(Date.now() - CLAIM_WINDOW_MS);
  // The checkout's own reference is strong evidence, so it may also replace a visitor id this website has never seen
  // (an app's user id sent as the visitor). Emails and customer ids only fill payments that have no visitor.
  let open = "visitor_id IS NULL";
  if (link.ref) {
    open = `(visitor_id IS NULL OR (ref = ? AND NOT ${knownVisitorSql("payments")}))`;
    params.push(link.ref);
  }
  const rows = await db.all<PaymentRow>(
    `SELECT * FROM payments WHERE site_id = ? AND (${conditions.join(" OR ")})${recent} AND ${open} AND match_set_by IS NULL LIMIT 100`,
    params,
  );
  for (const p of rows) {
    const s = await attributionSessions(db, site.id, link.visitorId, Number(p.ts), link.sessionId);
    const byRef = !!link.ref && p.ref === link.ref;
    const bindCustomer = p.customer_id && (link.trusted || byRef);
    const method: MatchMethod = byRef ? "success_page" : link.email && p.email?.toLowerCase() === link.email.toLowerCase() ? "email" : "customer";
    await db.batch([
      {
        // Checked again at write time: the stored visitor is unchanged since it was read (so concurrent claims can't
        // overwrite each other), and is still none or one the website hasn't seen.
        sql: `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = ?, match_reason = NULL
               WHERE id = ? AND COALESCE(visitor_id, '') = ? AND match_set_by IS NULL AND NOT ${knownVisitorSql("payments")}`,
        params: [link.visitorId, s.first, s.last, s.touch, method, p.id, p.visitor_id ?? ""],
      },
      ...(bindCustomer ? [bindCustomerStatement(site.id, p.provider, p.customer_id as string, link.visitorId)] : []),
    ]);
    // Identified from the server without a visit: still no source, for another reason.
    if (!s.last) await keepReason(rt, site, { ...p, visitor_id: link.visitorId });
    else if (link.trusted || byRef) await followCustomer(rt, site, { ...p, visitor_id: link.visitorId, last_session_id: s.last, match_method: method === "email" ? "checkout" : method });
  }
  return rows.length;
}

/** Links a provider's customer to a visitor, unless it is already linked to a visitor this website has seen. */
function bindCustomerStatement(siteId: string, provider: string, customerId: string, visitorId: string): Statement {
  return {
    sql: `UPDATE customers SET visitor_id = ? WHERE site_id = ? AND provider = ? AND customer_id = ? AND NOT ${knownVisitorSql("customers")}`,
    params: [visitorId, siteId, provider, customerId],
  };
}

/**
 * Re-links unattributed payments whose checkout success page the tracker saw: payments recorded before this fix
 * kept an id the provider sent even when it wasn't a visitor of the website, which hid the success-page hint.
 * Runs with the daily cleanup, before old hints are deleted. Returns how many payments it linked.
 */
export async function relinkCheckoutHints(rt: Runtime, limit = 200): Promise<number | typeof UNFINISHED> {
  const db = rt.db;
  // A scheduled backfill: finding the payments to link can take a while on a big database, with no one waiting on it.
  const rows = await unlimitedReads(db).all<{ id: string; site_id: string; ts: number; provider: string; customer_id: string | null; subscription_id: string | null; old: string | null; visitor_id: string; session_id: string | null }>(
    `SELECT payments.id, payments.site_id, payments.ts, payments.provider, payments.customer_id, payments.subscription_id, payments.visitor_id AS old,
            c.visitor_id, c.session_id
       FROM payments JOIN checkout_refs c ON c.site_id = payments.site_id AND c.ref = payments.ref
      WHERE payments.last_session_id IS NULL AND payments.match_set_by IS NULL AND NOT ${knownVisitorSql("payments")}
        AND EXISTS (SELECT 1 FROM visitors cv WHERE cv.site_id = c.site_id AND cv.id = c.visitor_id)
      ORDER BY c.created_at
      LIMIT ?`,
    [limit],
  );
  let linked = 0;
  for (const p of rows) {
    if (queriesLeft(rt) < 8) return UNFINISHED;
    const s = await attributionSessions(db, p.site_id, p.visitor_id, Number(p.ts), p.session_id);
    await db.batch([
      {
        // Checked again at write time: the stored visitor is unchanged, and still none or one the website hasn't seen.
        sql: `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = 'success_page', match_reason = NULL
               WHERE id = ? AND COALESCE(visitor_id, '') = ? AND match_set_by IS NULL AND NOT ${knownVisitorSql("payments")}`,
        params: [p.visitor_id, s.first, s.last, s.touch, p.id, p.old ?? ""],
      },
      ...(p.customer_id ? [bindCustomerStatement(p.site_id, p.provider, p.customer_id, p.visitor_id)] : []),
      ...(s.last && (p.customer_id || p.subscription_id) ? [leaveToJob(p.site_id, p)] : []),
    ]);
    linked++;
  }
  return linked;
}

/**
 * Deletes success-page hints older than `before`, except the ones a payment still waits for: those
 * `relinkCheckoutHints` hasn't reached yet (it takes a limited number a day, oldest first). They go once it has.
 */
export async function deleteOldCheckoutHints(db: Database, before: number): Promise<void> {
  await db.run(
    `DELETE FROM checkout_refs WHERE created_at < ?
        AND NOT (EXISTS (SELECT 1 FROM visitors cv WHERE cv.site_id = checkout_refs.site_id AND cv.id = checkout_refs.visitor_id)
             AND EXISTS (SELECT 1 FROM payments p WHERE p.site_id = checkout_refs.site_id AND p.ref = checkout_refs.ref
                            AND p.last_session_id IS NULL AND NOT ${knownVisitorSql("p")}))`,
    [before],
  );
}

export async function deletePayment(db: Database, siteId: string, idOrTransaction: string): Promise<boolean> {
  const res = await db.run("DELETE FROM payments WHERE site_id = ? AND (id = ? OR transaction_id = ?)", [
    siteId,
    idOrTransaction,
    idOrTransaction,
  ]);
  return res.changes > 0;
}

/** Recomputes site-currency revenue for every payment, and for those that failed (used when a site's currency changes). */
export async function recomputeRevenue(rt: Runtime, site: Site): Promise<void> {
  const rates = await getRates(rt.db);
  // Every payment of the website, in the background: no time limit.
  // Failed ones up to three times: another try can change the amount meanwhile, and is then converted anew.
  for (const [table, value] of [["payments", "revenue"], ["failed_payments", "value"], ["failed_payments", "value"], ["failed_payments", "value"]]) {
    const rows = await unlimitedReads(rt.db).all<{ id: string; amount: number; currency: string }>(`SELECT id, amount, currency FROM ${table} WHERE site_id = ? AND ${value}_currency <> ?`, [site.id, site.currency]);
    const statements: Statement[] = rows.map((r) => ({
      sql: `UPDATE ${table} SET ${value} = ?, ${value}_currency = ? WHERE id = ? AND amount = ? AND currency = ?`,
      params: [convertMinor(Number(r.amount), r.currency, site.currency, rates), site.currency, r.id, r.amount, r.currency],
    }));
    for (let i = 0; i < statements.length; i += 50) await rt.db.batch(statements.slice(i, i + 50));
  }
}
