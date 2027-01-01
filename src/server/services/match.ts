import type { Runtime } from "../context";
import { unlimitedReads, type Database, type Statement } from "../db/types";
import { queriesLeft } from "../db/query-budget";
import { intervalMs, isBillingUnit } from "../lib/billing";
import { customersToJob, linkLikeCustomer } from "./link";
import type { PaymentRow } from "./payments";
import { isErasedToken } from "./erase";
import { getSite, type Site } from "./sites";

/**
 * How a payment found its visitor (`payments.match_method`), and why it has no source when it has none
 * (`payments.match_reason`). Payments stored before these were kept are filled in by `explainOldPayments`, as far as
 * the data still tells.
 */

/** What led from the payment to the visitor. */
export const MATCH_METHODS = [
  /** The checkout (or the subscription) carried the visitor's id. */
  "checkout",
  /** The tracker reported the checkout from its success page. */
  "success_page",
  /** A refund: the payment it gives back was traced. */
  "refund",
  /** The provider's customer was traced before. */
  "customer",
  /** An earlier payment with the same email was traced. */
  "earlier_sale",
  /** One visitor alone was identified with the buyer's user id in your app. */
  "user_id",
  /** One identified visitor has the payment's email. */
  "email",
  /** The owner picked the visit from OpenRev's suggestions. */
  "chosen",
  /** The owner named the source: there's no visit. */
  "by_hand",
  /** Traced before OpenRev kept how. */
  "unknown",
] as const;
export type MatchMethod = (typeof MATCH_METHODS)[number];

/** The owner said which visit or source a payment came from, itself or through the sale it follows. OpenRev didn't find it, so it isn't traced. */
export const SET_BY_HAND = "p.match_set_by IS NOT NULL AND p.last_session_id IS NOT NULL";

/** Why a payment isn't credited to a visit. */
export const MATCH_REASONS = [
  /** OpenRev hadn't seen any visit to the website yet. */
  "before_script",
  /** Neither the checkout nor its success page told which visitor paid. */
  "no_visitor_id",
  /** The same, while most other recent sales did carry an id: this buyer's browser probably blocked the script. */
  "script_blocked",
  /** The checkout sent an id that isn't a visitor of this website, such as the app's own user id. */
  "unknown_visitor_id",
  /** The visitor is known, but not from a visit before the sale. */
  "no_visit",
  /** The visit was there, and old visits have been deleted since. */
  "visit_deleted",
  /** The buyer was erased (services/erase.ts). */
  "erased",
  /** Several visitors have the buyer's email. */
  "shared_email",
  /** The provider says it was sold elsewhere: an invoice, a point of sale, an order made by hand. */
  "outside_website",
  /** A subscription that didn't start in the provider's checkout. */
  "no_checkout",
  /** A renewal or refund of a sale that isn't traced itself. */
  "earlier_sale_untraced",
  /** A renewal or refund of a sale OpenRev doesn't have. */
  "earlier_sale_missing",
  /** Cookieless mode has no id to pass, and nothing else told who paid. */
  "cookieless",
  "unknown",
] as const;
export type MatchReason = (typeof MATCH_REASONS)[number];

/** Where the provider says a sale was made, when it does (`payments.origin`). */
export type PaymentOrigin = "checkout" | "no_checkout" | "invoice" | "pos" | "admin";
const OUTSIDE = new Set<string>(["invoice", "pos", "admin"]);
/** Reasons that a renewal or refund shares with the sale it goes back to. */
const INHERITED = new Set<MatchReason>(["before_script", "outside_website", "earlier_sale_missing", "erased"]);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The recent sales that tell whether this checkout normally carries the visitor's id: how many, and how many must. */
const RECENT_SALES = 10;
const RECENT_WITH_ID = 3;

type Explained = Pick<
  PaymentRow,
  "id" | "provider" | "type" | "ts" | "visitor_id" | "customer_id" | "subscription_id" | "email" | "origin" | "billing_interval" | "billing_interval_count"
>;

interface EarlierSale {
  match_reason: MatchReason | null;
  last_session_id: string | null;
}

/** How long before a renewal the charge before it was, with a few days to spare. A month when the provider doesn't say. */
function cycle(p: Explained): number {
  const unit = isBillingUnit(p.billing_interval) ? p.billing_interval : "month";
  return intervalMs({ unit, count: Math.max(1, Number(p.billing_interval_count) || 1) }) + 3 * DAY;
}

/** The sale a renewal or refund goes back to. */
async function earlierSale(db: Database, siteId: string, p: Explained, relatedTransactionId?: string | null): Promise<EarlierSale | null> {
  const columns = "match_reason, last_session_id";
  if (relatedTransactionId) {
    return db.first<EarlierSale>(
      `SELECT ${columns} FROM payments WHERE site_id = ? AND provider = ? AND (transaction_id = ? OR ref = ?) AND id <> ? LIMIT 1`,
      [siteId, p.provider, relatedTransactionId, relatedTransactionId, p.id],
    );
  }
  // By id, so that SQLite uses the indexes on subscription and customer instead of reading every payment before this one.
  return db.first<EarlierSale>(
    `SELECT ${columns} FROM payments
      WHERE id IN (SELECT id FROM payments WHERE site_id = ? AND subscription_id = ? UNION SELECT id FROM payments WHERE site_id = ? AND customer_id = ?)
        AND provider = ? AND type <> 'refund' AND ts < ? AND id <> ? AND match_set_by IS NULL
      ORDER BY CASE WHEN subscription_id = ? THEN 0 ELSE 1 END, ts LIMIT 1`,
    [siteId, p.subscription_id ?? "", siteId, p.customer_id ?? "", p.provider, Number(p.ts), p.id, p.subscription_id ?? ""],
  );
}

/**
 * Why a stored payment without a visit has none. Null when that depends on an earlier sale that isn't explained yet:
 * `explainOldPayments` does them in order.
 */
export async function explainUntraced(rt: Runtime, site: Site, p: Explained, relatedTransactionId?: string | null): Promise<MatchReason | null> {
  const db = rt.db;
  if (isErasedToken(p.customer_id)) return "erased";
  if (p.type === "new" && p.origin && OUTSIDE.has(p.origin)) return "outside_website";

  const ts = Number(p.ts);
  const email = p.email ?? "";
  const visitor = p.visitor_id ?? "";
  const facts = await db.first<{
    first_visit: number | null;
    /** The first hour with visits, from the totals (rollups.ts), which stay when visits are deleted. */
    first_hour: number | null;
    visitor_sessions: number | null;
    visitor_visit: string | null;
    same_email: number;
  }>(
    // Emails are stored in lowercase, so these look-ups use the indexes on visitors.
    `SELECT
      (SELECT MIN(started_at) FROM sessions WHERE site_id = ?) AS first_visit,
      (SELECT MIN(ts) FROM rollup_hours WHERE site_id = ? AND visits > 0) AS first_hour,
      (SELECT sessions FROM visitors WHERE site_id = ? AND id = ?) AS visitor_sessions,
      (SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? LIMIT 1) AS visitor_visit,
      (SELECT COUNT(*) FROM visitors WHERE site_id = ? AND email = ?)
        + (SELECT COUNT(*) FROM visitors WHERE site_id = ? AND user_id = ? AND COALESCE(email, '') <> ?) AS same_email`,
    [site.id, site.id, site.id, visitor, site.id, visitor, site.id, email, site.id, email, email],
  );
  const known = facts?.visitor_sessions != null;
  if (known && Number(facts.visitor_sessions) > 0 && !facts.visitor_visit) return "visit_deleted";
  // The hour allows for clock differences, as when visits get credit (attributionSessions).
  const seen = [facts?.first_visit, site.raw_from ? facts?.first_hour : null].filter((t) => t != null).map(Number);
  const firstVisit = seen.length ? Math.min(...seen) : null;
  // Visits this old may have been there and be deleted by now, unless the website was added later than the sale.
  const days = rt.config.retentionDays;
  const maybeDeleted = (at: number) => !!days && at < Date.now() - days * DAY && at + HOUR >= site.created_at;
  if (firstVisit === null || firstVisit > ts + HOUR) return maybeDeleted(ts) ? "unknown" : "before_script";
  // They came back since, but the visit before the sale may be deleted by now.
  if (known) return site.raw_from && ts < site.raw_from ? "unknown" : "no_visit";

  if (p.type !== "new") {
    const earlier = await earlierSale(db, site.id, p, relatedTransactionId);
    // Which sale a stored refund gives back isn't kept, so without its transaction there's nothing to look for.
    if (!earlier) {
      if (p.type === "refund") return relatedTransactionId ? "earlier_sale_missing" : "unknown";
      // The charge before this one was made before the first visit, so the subscription started before it. Later renewals
      // find this one and inherit the reason. Otherwise it may have started since: a free trial, or a missing import.
      const before = ts - cycle(p);
      return before < firstVisit && !maybeDeleted(before) ? "before_script" : "earlier_sale_missing";
    }
    if (earlier.last_session_id) return "unknown";
    // Nothing to repair on these, so don't point there. A missing sale stays missing for the renewals after the first.
    if (earlier.match_reason && INHERITED.has(earlier.match_reason)) return earlier.match_reason;
    return earlier.match_reason && "earlier_sale_untraced";
  }

  if (email && Number(facts?.same_email) > 1) return "shared_email";
  if (p.visitor_id) {
    // RAW_MAX_GB also forgets visitors who never paid and didn't come back (raw-rows.ts). RETENTION_DAYS keeps them.
    // The day more is for a visit that ran past midnight.
    const forgotten =
      site.raw_from && ts < site.raw_from + DAY && (await db.first("SELECT 1 AS yes FROM rollup_days WHERE site_id = ? AND ts < ? AND cleared_at IS NOT NULL LIMIT 1", [site.id, site.raw_from]));
    return forgotten ? "unknown" : "unknown_visitor_id";
  }
  if (site.settings.cookieless) return "cookieless";
  if (p.origin === "no_checkout") return "no_checkout";
  const recent = await db.all<{ match_method: MatchMethod | null }>(
    `SELECT match_method FROM payments WHERE site_id = ? AND provider = ? AND type = 'new' AND id <> ? AND ts <= ? AND ts > ? ORDER BY ts DESC LIMIT ${RECENT_SALES}`,
    [site.id, p.provider, p.id, ts, ts - 30 * DAY],
  );
  const withId = recent.filter((r) => r.match_method === "checkout").length;
  return withId >= RECENT_WITH_ID && withId * 2 >= recent.length ? "script_blocked" : "no_visitor_id";
}

/**
 * Explains a payment that was just stored without a visit, and keeps the reason. The payment itself is already safe, so
 * a failure here only leaves it to `explainOldPayments`.
 */
export async function keepReason(rt: Runtime, site: Site, p: Explained, relatedTransactionId?: string | null): Promise<MatchReason | null> {
  try {
    const reason = await explainUntraced(rt, site, p, relatedTransactionId);
    // Unless it was traced meanwhile: the success page can report it at the same moment.
    await rt.db.run("UPDATE payments SET match_reason = ? WHERE id = ? AND last_session_id IS NULL AND match_set_by IS NULL", [reason, p.id]);
    return reason;
  } catch (err) {
    console.error(`[openrev] couldn't tell why payment ${p.id} has no source:`, err);
    return null;
  }
}

/** After a provider's whole history was imported: renewals and refunds explained before it may have their first sale now. */
export async function explainAgain(db: Database, siteId: string, provider: string): Promise<void> {
  await db.run(
    `UPDATE payments SET match_reason = NULL
      WHERE site_id = ? AND provider = ? AND last_session_id IS NULL AND match_set_by IS NULL
        AND (match_reason IN ('earlier_sale_missing', 'earlier_sale_untraced') OR (type = 'renewal' AND match_reason = 'before_script'))`,
    [siteId, provider],
  );
  await db.batch(customersToJob(siteId, provider));
}

/** Payments looked at per run, and how many of them may need queries of their own (D1 runs about 1,000 per invocation). */
const OLD_PAYMENTS = 500;
const OLD_UNTRACED = 100;
/** D1 allows 100 parameters per statement. */
const IDS = 90;

const AT_ONCE = 10;

/**
 * The first payments that don't depend on each other, and the others. A renewal takes over what's found for the payment
 * before it, so of one customer or subscription there's only the first.
 */
function apart(payments: PaymentRow[], most: number): [PaymentRow[], PaymentRow[]] {
  const seen = new Set<string>();
  const now: PaymentRow[] = [];
  const later: PaymentRow[] = [];
  for (const p of payments) {
    const keys = [p.customer_id && `c ${p.site_id} ${p.customer_id}`, p.subscription_id && `s ${p.site_id} ${p.subscription_id}`].filter((k) => !!k) as string[];
    (now.length < most && !keys.some((k) => seen.has(k)) ? now : later).push(p);
    for (const k of keys) seen.add(k);
  }
  return [now, later];
}

/**
 * Fills in payments that have neither a reason nor a visit and method: imported ones, and those stored before these
 * were kept. Oldest first, since a renewal's reason depends on the first sale. Every payment it looks at gets one or the other, so each run
 * gets further. Returns how many it did.
 */
export async function explainOldPayments(rt: Runtime, limits = { payments: OLD_PAYMENTS, untraced: OLD_UNTRACED }): Promise<number> {
  const rows = await unlimitedReads(rt.db).all<PaymentRow>(
    "SELECT * FROM payments WHERE match_reason IS NULL AND (last_session_id IS NULL OR match_method IS NULL) ORDER BY site_id, ts, id LIMIT ?",
    [limits.payments],
  );
  const before = queriesLeft(rt);
  const traced = rows.filter((p) => p.last_session_id).map((p) => p.id);
  const methods: Statement[] = [];
  for (let i = 0; i < traced.length; i += IDS) {
    const ids = traced.slice(i, i + IDS);
    // The success page's report is still there for 60 days; what else led to the visitor wasn't kept.
    methods.push({
      sql: `UPDATE payments SET match_method = CASE WHEN EXISTS (
          SELECT 1 FROM checkout_refs c WHERE c.site_id = payments.site_id AND c.ref = payments.ref AND c.visitor_id = payments.visitor_id)
        THEN 'success_page' ELSE 'unknown' END
        WHERE match_method IS NULL AND id IN (${ids.map(() => "?").join(",")})`,
      params: ids,
    });
  }
  if (methods.length) await rt.db.batch(methods);
  const sites = new Map<string, Promise<Site | null>>();
  const siteOf = (id: string) => sites.get(id) ?? (sites.set(id, getSite(rt.db, id)), sites.get(id)!);
  const untraced = rows.filter((p) => !p.last_session_id).slice(0, limits.untraced);
  let rest = untraced;
  // What a few can take. The next run goes on with the others, on the Free plan sooner, for the 10 ms a run may compute for.
  while (rest.length && queriesLeft(rt) >= 12 && !(rt.freePlan && before - queriesLeft(rt) >= 8)) {
    // On D1 what several ask at once is one query. Each may then still write by itself.
    const [now, later] = apart(rest, rt.db.limitedQueries ? Math.min(AT_ONCE, queriesLeft(rt) - 10) : 1);
    const done = await Promise.allSettled(
      now.map(async (p): Promise<Statement[]> => {
        const site = await siteOf(p.site_id);
        if (await linkLikeCustomer(rt.db, p.site_id, p)) return [];
        const reason = (site && (await explainUntraced(rt, site, p))) || "unknown";
        return [{ sql: "UPDATE payments SET match_reason = ? WHERE id = ? AND last_session_id IS NULL AND match_reason IS NULL", params: [reason, p.id] }];
      }),
    );
    const reasons = done.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
    if (reasons.length) await rt.db.batch(reasons);
    const failed = done.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    rest = later;
  }
  return traced.length + untraced.length;
}
