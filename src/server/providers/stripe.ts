import { intervalDays, intervalFromPeriod, parseInterval, type BillingInterval } from "../lib/billing";
import { hmacHex, safeEqual } from "../lib/crypto";
import { isValidClientId } from "../lib/ids";
import type { FailedReason } from "../../shared/failed-reasons";
import type { FailedAnswer, FailedPayment, Settled } from "../services/failed-payments";
import type { NormalizedGoal, NormalizedPayment, PaymentLink } from "../services/payments";
import { call, KeyError, keyError, type Call } from "./one-key";
import { IMPORT_PAGE, isListed, normalizeProducts, notAProduct, PRODUCT_PAGES, productField, productFilter, productsOf, type Product, type Sold } from "./products";
import type { ImportPage, OneKey, PaymentProvider, ProviderConfig, ProviderResult, RecentSales, RemoteWebhook, WebhookRequest } from "./types";
import { currencyCode, num, parseJson, pickSessionId, pickVisitorId, str, toMs, withoutKeys } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TOLERANCE_SECONDS = 600;

export async function verifyStripeSignature(rawBody: string, signatureHeader: string | null, secret: string | undefined, now = Date.now()) {
  if (!signatureHeader || !secret) return false;
  const parts = signatureHeader.split(",").map((p) => p.trim().split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  const v1 = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !/^\d{1,12}$/.test(t) || !v1.length) return false;
  if (Math.abs(now / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;
  const expected = await hmacHex("SHA-256", secret.trim(), `${t}.${rawBody}`);
  return v1.some((sig) => safeEqual(sig, expected));
}

/** Subscription metadata lives in different places depending on the Stripe API version. */
function invoiceMetadata(invoice: Obj): Obj[] {
  return [
    invoice.metadata,
    invoice.subscription_details?.metadata,
    invoice.parent?.subscription_details?.metadata,
    invoice.lines?.data?.[0]?.metadata,
  ].filter(Boolean);
}

const isProration = (l: Obj) => !!(l.proration ?? l.parent?.subscription_item_details?.proration ?? l.parent?.invoice_item_details?.proration);
const isOneOff = (l: Obj) => l.type === "invoiceitem" || l.parent?.type === "invoice_item_details";
/** The first interval that the lines' prices tell. Only API versions before 2025-03-31 have it. */
const recurringInterval = (lines: Obj[]) =>
  lines.map((l) => l.price?.recurring ?? l.plan).map((r?: Obj) => parseInterval(r?.interval, r?.interval_count)).find(Boolean) ?? null;

/**
 * The billing interval of a subscription invoice, from the plan's own line: its price's recurring interval, or (since
 * API version 2025-03-31, which leaves the price out) the period the line covers.
 *
 * Every line has a period, but only a whole one tells the interval. A mid-cycle change adds lines for the rest of the
 * old period, a trial a free line for its length, and a setup fee no period at all. When only such lines are there the
 * interval is null, and MRR uses that of the subscription's other payments (or partialLink's). The longest line wins, because
 * usage can be billed for part of the plan's period.
 *
 * A first invoice is the exception: with a fixed billing date its only line is marked as partial, but the amount is for
 * the period it covers, however long.
 */
function invoiceInterval(invoice: Obj): BillingInterval | null {
  const lines: Obj[] = (invoice.lines?.data ?? []).filter(Boolean);
  if (!lines.length) return intervalFromPeriod(invoice.period_start, invoice.period_end);
  const whole = lines.filter((l) => !isProration(l) && !isOneOff(l));
  const partial = lines.filter((l) => isProration(l) && !(l.amount < 0));
  const longest = (from: Obj[]) =>
    from
      .filter((l) => l.amount !== 0)
      .map((l) => intervalFromPeriod(l.period?.start, l.period?.end))
      .reduce((a, b) => (a && (!b || intervalDays(a) >= intervalDays(b)) ? a : b), null);
  const known = recurringInterval(whole) ?? longest(whole);
  return known ?? (invoice.billing_reason === "subscription_create" ? (recurringInterval(partial) ?? longest(partial)) : null);
}

/** For an invoice that bills only the rest of a period, after a mid-cycle change: what MRR needs to count the plan in full. */
function partialLink(invoice: Obj): PaymentLink | null {
  const lines: Obj[] = (invoice.lines?.data ?? []).filter(Boolean);
  const subscriptionId = invoiceSubscription(invoice);
  // A webhook carries the first lines only. A renewal can list a whole period of small changes before the plan itself.
  if (!subscriptionId || !lines.some(isProration) || !lines.every((l) => isProration(l) || isOneOff(l)) || invoice.lines.has_more) return null;
  if (invoice.billing_reason === "subscription_cycle" || invoiceInterval(invoice)) return null;
  const total = num(invoice.total) ?? 0;
  const taxes: Obj[] = invoice.total_taxes ?? invoice.total_tax_amounts ?? [];
  // The plan's price leaves out only tax that is added on top of it.
  const added = taxes.filter((t) => t.tax_behavior === "exclusive" || t.inclusive === false).reduce((n, t) => n + (num(t.amount) ?? 0), 0);
  return {
    transactionId: invoice.id,
    subscriptionId,
    partialTax: total > added && added > 0 ? total / (total - added) : 1,
    planInterval: recurringInterval(lines.filter((l) => isProration(l) && !(l.amount < 0))),
  };
}

function invoiceSubscription(invoice: Obj): string | null {
  return str(invoice.subscription) ?? str(invoice.parent?.subscription_details?.subscription) ?? null;
}

/** How often all of a subscription's items bill, or null when they differ. */
function planInterval(sub: Obj): BillingInterval | null {
  const all: (BillingInterval | null)[] = (sub.items?.data ?? []).map((i: Obj) => parseInterval(i.price?.recurring?.interval, i.price?.recurring?.interval_count));
  return all.length && all.every((i) => i && i.unit === all[0]?.unit && i.count === all[0].count) ? all[0] : null;
}

/**
 * What a subscription costs per billing period, or null when it can't be told: usage-based or tiered prices, discounts, a
 * price's amount in another currency, or a change that waits for its payment (`pending_if_incomplete`).
 */
function planAmount(sub: Obj): number | null {
  const items: Obj[] = sub.items?.data ?? [];
  if (!items.length || sub.items?.has_more || sub.discount || sub.discounts?.length || sub.pending_update) return null;
  if (!planInterval(sub)) return null;
  let total = 0;
  for (const item of items) {
    const price: Obj = item.price ?? {};
    if (item.discounts?.length || (sub.currency && price.currency && price.currency !== sub.currency)) return null;
    if (price.recurring?.usage_type === "metered" || typeof price.unit_amount !== "number" || price.transform_quantity) return null;
    total += price.unit_amount * (num(item.quantity) ?? 1);
  }
  return total;
}

/**
 * What a subscription's update says about the invoice it just got: whether that ends a free trial, and the plan's full
 * price, which an invoice for part of a period doesn't show. Stripe creates that invoice before anyone pays it.
 */
function invoiceLink(sub: Obj, previous: Obj, at: unknown): PaymentLink | null {
  const invoice = str(sub.latest_invoice);
  const id = str(sub.id);
  // A change that waited for its payment is applied by a later update, without a new invoice.
  if (!invoice || !id || !("latest_invoice" in previous || previous.pending_update)) return null;
  // A trial given long after the start only moves a paying subscription's billing date.
  const firstTrial = !((num(sub.trial_start) ?? 0) - (num(sub.created) ?? Infinity) > 86_400);
  return {
    transactionId: invoice,
    subscriptionId: id,
    trialEndedAt: previous.status === "trialing" && sub.status !== "canceled" && firstTrial ? (toMs(sub.trial_end) ?? toMs(at)) : null,
    planAmount: planAmount(sub),
    planInterval: planInterval(sub),
  };
}

function fromCheckoutSession(s: Obj): NormalizedPayment | null {
  if (s.payment_status && s.payment_status !== "paid") return null;
  return s.amount_total ? checkoutSession(s) : null;
}

/** A Checkout Session, whether it's paid or not. */
function checkoutSession(s: Obj): NormalizedPayment {
  const visitor = pickVisitorId(s.metadata) ?? (isValidClientId(s.client_reference_id) ? s.client_reference_id : null);
  return {
    provider: "stripe",
    transactionId: s.mode === "subscription" ? (str(s.invoice) ?? s.id) : (str(s.payment_intent) ?? s.id),
    type: "new",
    amount: s.amount_total ?? 0,
    currency: String(s.currency || "usd").toUpperCase(),
    timestamp: toMs(s.created),
    visitorId: visitor,
    sessionId: pickSessionId(s.metadata),
    customerId: str(s.customer),
    email: s.customer_details?.email ?? s.customer_email ?? null,
    name: s.customer_details?.name ?? null,
    ref: s.id,
    subscriptionId: str(s.subscription),
    origin: "checkout",
  };
}

function fromInvoice(inv: Obj, eventCreated?: number): NormalizedPayment | null {
  const subscription = invoiceSubscription(inv);
  // One-off invoices are created by Checkout (counted via checkout.session.completed) or sent manually.
  if (!subscription) return null;
  const amount = num(inv.amount_paid) ?? 0;
  if (amount <= 0) return null;
  const reason = String(inv.billing_reason || "");
  const isNew = reason === "subscription_create" || reason === "manual";
  const meta = invoiceMetadata(inv);
  return {
    provider: "stripe",
    transactionId: inv.id,
    type: isNew ? "new" : "renewal",
    amount,
    currency: String(inv.currency || "usd").toUpperCase(),
    timestamp: toMs(inv.status_transitions?.paid_at) ?? toMs(eventCreated) ?? toMs(inv.created),
    visitorId: pickVisitorId(...meta),
    sessionId: pickSessionId(...meta),
    customerId: str(inv.customer),
    email: inv.customer_email ?? null,
    name: inv.customer_name ?? null,
    subscriptionId: subscription,
    interval: invoiceInterval(inv),
    description: inv.lines?.data?.[0]?.description ?? null,
  };
}

export function parseStripeEvent(event: Obj): ProviderResult {
  const type = String(event.type || "");
  const obj: Obj = event.data?.object ?? {};
  const payments: NormalizedPayment[] = [];
  const goals: NormalizedGoal[] = [];
  const links: PaymentLink[] = [];

  switch (type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      if (obj.status && obj.status !== "complete") return { payments, ignored: "checkout not complete" };
      const p = fromCheckoutSession(obj);
      const visitor = pickVisitorId(obj.metadata) ?? (isValidClientId(obj.client_reference_id) ? obj.client_reference_id : null);
      if (!p) {
        if (obj.mode === "subscription" && (obj.amount_total === 0 || obj.payment_status === "no_payment_required")) {
          goals.push({ name: "free_trial", visitorId: visitor, customerId: str(obj.customer), email: obj.customer_details?.email ?? null, ref: obj.id });
          return { payments, goals };
        }
        return { payments, ignored: "unpaid or zero-amount checkout" };
      }
      payments.push(p);
      break;
    }
    case "invoice.paid":
    case "invoice.payment_succeeded": {
      const p = fromInvoice(obj, event.created);
      if (!p) return { payments, ignored: "not a paid subscription invoice" };
      // A subscription started in Checkout also sends checkout.session.completed, which then has the last word.
      if (p.type === "new") p.origin = obj.billing_reason === "manual" ? "invoice" : "no_checkout";
      payments.push(p);
      const link = partialLink(obj);
      if (link) links.push(link);
      break;
    }
    case "invoice_payment.paid": {
      // Since API version 2025-03-31 a refund names only the PaymentIntent, and nothing else ties that to the invoice.
      const invoice = str(obj.invoice);
      const intent = str(obj.payment?.payment_intent);
      if (!invoice || !intent) return { payments, ignored: "invoice not paid with a payment intent" };
      return { payments, refs: [{ ref: intent, transactionId: invoice }] };
    }
    case "payment_intent.succeeded": {
      // Custom flows (Elements / PaymentIntent API): only when the developer attached a visitor id.
      const visitor = pickVisitorId(obj.metadata);
      if (!visitor) return { payments, ignored: "payment intent without openrev_visitor_id metadata" };
      payments.push({
        provider: "stripe",
        transactionId: obj.id,
        type: "new",
        amount: num(obj.amount_received) ?? num(obj.amount) ?? 0,
        currency: String(obj.currency || "usd").toUpperCase(),
        timestamp: toMs(obj.created),
        visitorId: visitor,
        sessionId: pickSessionId(obj.metadata),
        customerId: str(obj.customer),
        email: obj.receipt_email ?? null,
        description: obj.description ?? null,
      });
      break;
    }
    case "charge.refunded": {
      const refunded = num(obj.amount_refunded) ?? 0;
      if (refunded <= 0) return { payments, ignored: "nothing refunded" };
      payments.push({
        provider: "stripe",
        transactionId: `refund_${obj.id}`,
        type: "refund",
        amount: refunded,
        currency: String(obj.currency || "usd").toUpperCase(),
        timestamp: toMs(event.created) ?? toMs(obj.created),
        visitorId: pickVisitorId(obj.metadata),
        customerId: str(obj.customer),
        email: obj.billing_details?.email ?? obj.receipt_email ?? null,
        relatedTransactionId: str(obj.invoice) ?? str(obj.payment_intent),
        cumulative: true,
      });
      break;
    }
    case "customer.subscription.created": {
      if (obj.status === "trialing") {
        goals.push({ name: "trial_started", visitorId: pickVisitorId(obj.metadata), customerId: str(obj.customer) });
      }
      break;
    }
    case "customer.subscription.updated": {
      const prev = event.data?.previous_attributes ?? {};
      const link = invoiceLink(obj, prev, event.created);
      if (link) links.push(link);
      if (obj.cancel_at_period_end && prev.cancel_at_period_end === false) {
        goals.push({ name: "subscription_cancel_scheduled", visitorId: pickVisitorId(obj.metadata), customerId: str(obj.customer) });
      } else if (prev.status === "trialing" && obj.status === "active") {
        goals.push({ name: "trial_converted", visitorId: pickVisitorId(obj.metadata), customerId: str(obj.customer) });
      }
      break;
    }
    case "customer.subscription.deleted": {
      goals.push({ name: "subscription_ended", visitorId: pickVisitorId(obj.metadata), customerId: str(obj.customer) });
      break;
    }
    case "invoice.payment_failed":
    case "payment_intent.payment_failed":
    case "checkout.session.async_payment_failed": {
      const failed = failedPayment(event);
      return failed ? { payments, failed } : { payments, ignored: "failed payment that wouldn't count as a sale" };
    }
    case "invoice.voided":
    case "invoice.marked_uncollectible":
      return { payments };
    default:
      return { payments, ignored: `unhandled event ${type}` };
  }
  return { payments, goals, links };
}

const FAILED_EVENTS = ["invoice.payment_failed", "payment_intent.payment_failed", "checkout.session.async_payment_failed", "invoice.voided", "invoice.marked_uncollectible"];

// ---- payments that failed ---------------------------------------------------------------------------------------

/** Stripe's decline codes, and the error codes that come without one: https://docs.stripe.com/declines/codes. */
const REASONS: Record<FailedReason, string> = {
  insufficient_funds: "insufficient_funds card_velocity_exceeded withdrawal_count_limit_exceeded payment_limit_exceeded",
  expired: "expired_card invalid_expiry_month invalid_expiry_year expired_payment_information",
  declined:
    "generic_decline do_not_honor call_issuer card_declined do_not_try_again no_action_taken not_permitted transaction_not_allowed try_again_later approve_with_id partner_generic_decline klarna_payment_declined payment_method_provider_decline",
  authentication: "authentication_required authentication_not_handled mobile_device_authentication_required payment_intent_authentication_failure",
  wrong_details:
    "incorrect_address incorrect_cvc incorrect_number incorrect_pin incorrect_zip invalid_cvc invalid_number invalid_pin pin_try_exceeded offline_pin_required online_or_offline_pin_required code_invalid code_expired invalid_payment_information",
  card_unusable:
    "lost_card stolen_card lost_or_stolen_card pickup_card restricted_card invalid_account new_account_information_available invalid_customer_account account_closed bank_account_restricted bank_account_unusable debit_not_authorized",
  suspected_fraud: "fraudulent merchant_blacklist security_violation partner_high_risk_customer",
  not_supported: "card_not_supported currency_not_supported service_not_allowed invalid_amount recurring_not_supported_by_bank partner_action_not_supported testmode_decline",
  canceled: "customer_declined stop_payment_order revocation_of_authorization revocation_of_all_authorizations invalid_authorization invalid_billing_agreement payment_disputed",
  no_method: "payment_method_missing missing",
  processing: "processing_error issuer_not_available reenter_transaction duplicate_transaction payment_intent_payment_attempt_expired payment_method_provider_timeout",
};
const REASON_OF = new Map(Object.entries(REASONS).flatMap(([reason, codes]) => codes.split(" ").map((code) => [code, reason as FailedReason])));

/** The first code we know. Stripe gives a general one along with a precise one. */
const reasonOf = (...codes: unknown[]): FailedReason | null => codes.map((c) => REASON_OF.get(String(c))).find(Boolean) ?? null;

/** An invoice's own events don't say why. Those of a PaymentIntent do, but not which invoice they're for. */
function failedPayment(event: Obj): FailedPayment | null {
  const obj: Obj = event.data?.object ?? {};
  const at = toMs(event.created) ?? Date.now();
  const type = String(event.type);
  if (type === "invoice.payment_failed") {
    const subscriptionId = invoiceSubscription(obj);
    if (!subscriptionId || !obj.id) return null;
    const meta = invoiceMetadata(obj);
    const reason = String(obj.billing_reason || "");
    return {
      paymentId: String(obj.id),
      kind: reason === "subscription_create" || reason === "manual" ? "first" : "renewal",
      amount: num(obj.amount_remaining) ?? num(obj.amount_due) ?? 0,
      currency: String(obj.currency || "usd"),
      at,
      attempts: num(obj.attempt_count),
      nextTryAt: toMs(obj.next_payment_attempt),
      visitorId: pickVisitorId(...meta),
      sessionId: pickSessionId(...meta),
      customerId: str(obj.customer),
      subscriptionId,
      email: obj.customer_email ?? null,
    };
  }
  if (!obj.id) return null;
  if (type === "payment_intent.payment_failed") {
    // Before API version 2025-03-31 it names its invoice, which has an event of its own.
    if (obj.invoice) return null;
    const error: Obj = obj.last_payment_error ?? {};
    const visitorId = pickVisitorId(obj.metadata);
    return {
      paymentId: String(obj.id),
      kind: "first",
      amount: num(obj.amount) ?? 0,
      currency: String(obj.currency || "usd"),
      at,
      reason: reasonOf(error.decline_code, error.code),
      visitorId,
      sessionId: pickSessionId(obj.metadata),
      customerId: str(obj.customer),
      email: obj.receipt_email ?? null,
      // Checkout's own, a subscription's, or of something else that isn't counted here at all.
      unsure: !visitorId,
    };
  }
  const p = checkoutSession(obj);
  return { paymentId: p.transactionId, kind: "first", amount: p.amount, currency: p.currency, at, visitorId: p.visitorId, sessionId: p.sessionId, customerId: p.customerId, subscriptionId: p.subscriptionId, email: p.email, ref: p.ref };
}

/** What an event says about a payment that may have failed before. */
function settledIn(event: Obj): Settled | undefined {
  const obj: Obj = event.data?.object ?? {};
  const at = toMs(event.created) ?? Date.now();
  if (!obj.id) return undefined;
  switch (event.type) {
    case "invoice.paid":
    case "invoice.payment_succeeded":
    case "payment_intent.succeeded":
      return { paymentId: String(obj.id), as: "paid", at };
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return obj.payment_status === "paid" ? { paymentId: checkoutSession(obj).transactionId, as: "paid", at } : undefined;
    case "invoice.voided":
      return { paymentId: String(obj.id), as: "voided", at };
    case "invoice.marked_uncollectible":
      return { paymentId: String(obj.id), as: "given_up", at };
    default:
      return undefined;
  }
}

/** The last charge. Empty without one, or without the permission to read charges. */
async function lastCharge(config: ProviderConfig, path: string): Promise<Obj> {
  try {
    const answer = await ask(config, path, READ_CHARGES);
    return Array.isArray(answer.data) ? (answer.data[0] ?? {}) : answer;
  } catch (err) {
    if (err instanceof KeyError && err.problem === "permission") return {};
    throw err;
  }
}

const chargeReason = (charge: Obj): FailedReason | null => (charge.status === "failed" ? reasonOf(charge.outcome?.reason, charge.failure_code) : null);

const sessionOf = async (config: ProviderConfig, which: string): Promise<Obj | undefined> => ((await ask(config, `checkout/sessions?limit=1&${which}`, READ_CHECKOUTS)).data ?? [])[0];

async function askFailed(config: ProviderConfig, paymentId: string): Promise<FailedAnswer> {
  if (paymentId.startsWith("in_")) {
    const invoice = await ask(config, `invoices/${encodeURIComponent(paymentId)}`, READ_INVOICES);
    const as = ({ paid: "paid", void: "voided", uncollectible: "given_up" } as const)[String(invoice.status)];
    const times: Obj = invoice.status_transitions ?? {};
    // A subscription's first bill doesn't say which checkout it came from.
    const subscription = invoice.billing_reason === "subscription_create" && !pickVisitorId(...invoiceMetadata(invoice)) ? invoiceSubscription(invoice) : null;
    const session = subscription ? await sessionOf(config, `subscription=${encodeURIComponent(subscription)}`) : null;
    const from = session && checkoutSession(session);
    return {
      sale: true,
      ...(as ? { settled: { as, at: toMs(times.paid_at ?? times.voided_at ?? times.marked_uncollectible_at) ?? Date.now() } } : {}),
      // An event leaves it out when automations plan the tries.
      nextTryAt: toMs(invoice.next_payment_attempt),
      reason: str(invoice.charge) ? chargeReason(await lastCharge(config, `charges/${encodeURIComponent(str(invoice.charge)!)}`)) : null,
      products: () => allInvoiceProducts(config, paymentId),
      ...(from ? { visitorId: from.visitorId, sessionId: from.sessionId, ref: from.ref } : {}),
    };
  }
  const session = await sessionOf(config, `payment_intent=${encodeURIComponent(paymentId)}`);
  if (!session) return { sale: false, products: [] };
  const p = checkoutSession(session);
  const charge = await lastCharge(config, `charges?limit=1&payment_intent=${encodeURIComponent(paymentId)}`);
  return {
    sale: true,
    // Paid means that its own event is late or got lost.
    ...(session.payment_status === "paid" ? { settled: { as: "paid" as const, at: (charge.status === "succeeded" && toMs(charge.created)) || Date.now() } } : {}),
    reason: chargeReason(charge),
    products: () => sessionProducts(config, String(session.id)),
    visitorId: p.visitorId,
    sessionId: p.sessionId,
    email: p.email,
    ref: p.ref,
  };
}

// ---- what was sold ----------------------------------------------------------------------------------------------

const PRODUCT_ID = "prod_NWjs8kKbJWmuuc";

/** The products of a checkout's or invoice's lines. The id is in another place since API version 2025-03-31. */
function lineProducts(lines: Obj[]): Product[] {
  return lines.filter(Boolean).flatMap((l) => {
    const id = str(l.price?.product?.id ?? l.price?.product) ?? str(l.pricing?.price_details?.product) ?? str(l.plan?.product);
    return id ? [{ id, name: str(l.description) }] : [];
  });
}

const takesBack = (line: Obj) => (num(line?.amount) ?? 0) < 0;

/**
 * What an invoice bills for. A change of plan takes the rest of the old one back in a line below zero: the money is for
 * the new one, so only that counts.
 */
function invoiceProducts(lines: Obj[]): Product[] {
  const billed = lines.filter((l) => !takesBack(l));
  // Its description is a sentence about the period, not the product's name.
  return lineProducts(billed.length ? billed : lines).map(({ id }) => ({ id }));
}

const READ_CHECKOUTS = "Checkout Sessions: Read";
const READ_INVOICES = "Invoices: Read";
const READ_CHARGES = "Charges and Refunds: Read";
const READ_PRODUCTS = "Products: Read";

const needsKey = (labels: string[]) =>
  `Stripe's events don't say what was sold, so OpenRev has to ask. For that it needs a key with ${labels.length > 1 ? "these permissions" : "this permission"} in Stripe: ${labels.join(", ")}.`;

/** Asks Stripe what an event leaves out. Throws unless there's an answer. */
async function ask(config: ProviderConfig, path: string, permission: string): Promise<Obj> {
  if (!config.apiKey) throw new Error(needsKey([permission]));
  // This version still says which invoice a charge paid.
  const answer = await webhookCall(config, path, { permission, version: "2024-06-20" });
  if (!answer) throw new Error("Stripe doesn't know this sale with the saved key, which may be for another account or mode.");
  return answer;
}

/** Every line of a list, 100 at a time. */
async function allLines(config: ProviderConfig, path: string, permission: string): Promise<Obj[]> {
  const lines: Obj[] = [];
  for (let page = 0, after = ""; page < 10; page++) {
    const list = await ask(config, `${path}?limit=100${after}`, permission);
    const data = (list.data ?? []) as Obj[];
    lines.push(...data);
    if (!list.has_more || !data.length) break;
    after = `&starting_after=${encodeURIComponent(String(data[data.length - 1].id))}`;
  }
  return lines;
}

const sessionProducts = async (config: ProviderConfig, id: string) => lineProducts(await allLines(config, `checkout/sessions/${encodeURIComponent(id)}/line_items`, READ_CHECKOUTS));
const allInvoiceProducts = async (config: ProviderConfig, id: string) => invoiceProducts(await allLines(config, `invoices/${encodeURIComponent(id)}/lines`, READ_INVOICES));

/** Of a payment that Checkout made. Any other PaymentIntent has no product. */
async function intentProducts(config: ProviderConfig, intent: string): Promise<Product[]> {
  const session = ((await ask(config, `checkout/sessions?limit=1&payment_intent=${encodeURIComponent(intent)}`, READ_CHECKOUTS)).data ?? [])[0];
  return session?.id ? sessionProducts(config, String(session.id)) : [];
}

async function chargeProducts(config: ProviderConfig, charge: Obj): Promise<Product[]> {
  // Since API version 2025-03-31 an event leaves the invoice out.
  const invoice = str(charge.invoice) ?? str((await ask(config, `charges/${encodeURIComponent(String(charge.id))}`, READ_CHARGES)).invoice);
  if (invoice) return allInvoiceProducts(config, invoice);
  const intent = str(charge.payment_intent);
  return intent ? intentProducts(config, intent) : [];
}

/** An invoice in an event or a list has its first lines only. The others are read when none of these is listed. */
function invoiceSold(config: ProviderConfig, invoice: Obj): Sold {
  const shown = invoiceProducts(invoice.lines?.data ?? []);
  const list = productFilter(config);
  // What it takes back says nothing: another line may be what it bills for.
  const billed = lineProducts(((invoice.lines?.data ?? []) as Obj[]).filter((l) => !takesBack(l)));
  return { what: "payment", products: invoice.lines?.has_more && list && !isListed(list, billed) ? () => allInvoiceProducts(config, String(invoice.id)) : shown };
}

/** What an event is for. */
function soldIn(event: Obj, config: ProviderConfig): Sold | undefined {
  const type = String(event.type || "");
  const obj: Obj = event.data?.object ?? {};
  if (type.startsWith("checkout.session.")) return { what: "payment", products: () => sessionProducts(config, String(obj.id)) };
  if (type === "invoice.paid" || type === "invoice.payment_succeeded" || type === "invoice.payment_failed") return invoiceSold(config, obj);
  if (type === "payment_intent.succeeded" || type === "payment_intent.payment_failed") return { what: "payment", products: () => intentProducts(config, String(obj.id)) };
  if (type === "charge.refunded") return { what: "refund", products: () => chargeProducts(config, obj) };
  if (type.startsWith("customer.subscription.")) {
    const items = obj.items ?? {};
    const at = toMs(event.created);
    return { what: "subscription", products: productsOf(...lineProducts(items.data ?? []).map((p) => p.id)), more: !!items.has_more, ...(obj.id && at ? { subscription: { id: String(obj.id), at } } : {}) };
  }
  return undefined;
}

async function stripeGet(key: string, path: string): Promise<Obj> {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Stripe API error ${res.status}: ${withoutKeys(body, key).slice(0, 300)}`);
  }
  return res.json() as Promise<Obj>;
}

/**
 * The version our own webhooks send, whatever the account's default is. It's the first one with `invoice_payment.paid`,
 * and an endpoint keeps the version it was made with.
 */
const WEBHOOK_VERSION = "2025-03-31.basil";
const WEBHOOK_WRITE = "Webhook Endpoints: Write";
/** What OpenRev reads with the key apart from webhooks. Each one is tried with the smallest request there is. */
const READS = [
  { label: READ_CHECKOUTS, code: "checkout_session_read", why: "past payments, and trying your checkout", path: "checkout/sessions" },
  { label: READ_INVOICES, code: "invoice_read", why: "past subscription payments", path: "invoices" },
  { label: READ_CHARGES, code: "charge_read", why: "past refunds", path: "charges" },
];

/** The marker is in the webhook's metadata, which the owner can see but has no reason to change. */
const MARKER = "openrev_setup";

function webhookCall<T = Obj>(config: ProviderConfig, path: string, { version = WEBHOOK_VERSION, ...c }: Partial<Call> & { version?: string } = {}) {
  return call<T>(`https://api.stripe.com/v1/${path}`, {
    provider: "Stripe",
    key: config.apiKey ?? "",
    permission: WEBHOOK_WRITE,
    problem(status, body) {
      const error = parseJson<Obj>(body)?.error ?? {};
      if (error.code === "api_key_expired") return "expired";
      if (status === 400 && /\b(maximum|limit|too many)\b/i.test(String(error.message))) return "limit";
      return undefined;
    },
    ...c,
    headers: { "Stripe-Version": version, ...(c.body === undefined ? {} : { "Content-Type": "application/x-www-form-urlencoded" }) },
  });
}

const oneKey: OneKey = {
  field: "apiKey",
  label: "Stripe key",
  options: ["productIds"],
  placeholder: "rk_live_...",
  keyPage: "https://dashboard.stripe.com/apikeys",
  steps: ["Open your API keys in Stripe and click Create secret key.", "Choose custom permissions, and set only the ones below.", "Create the key and paste it here. It starts with rk_."],
  permissions: [
    { label: WEBHOOK_WRITE, code: "webhook_write", why: "making the webhook that tells OpenRev about sales", required: true },
    ...READS.map(({ label, code, why }) => ({ label, code, why })),
    { label: READ_PRODUCTS, code: "product_read", why: "picking the products to count by name" },
  ],
  webhooksPage: "https://dashboard.stripe.com/webhooks",

  async read(key) {
    if (/^sk_/.test(key))
      throw new KeyError("refused", "This key has full access to your Stripe account, and OpenRev doesn't need that. Make a key with only the permissions listed here. It starts with rk_.");
    if (/^pk_/.test(key)) throw new KeyError("refused", "This is a publishable key, which can't make a webhook. Make a key with the permissions listed here. It starts with rk_.");
    if (/^whsec_/.test(key)) throw new KeyError("refused", "This is a webhook's signing secret. To use it, connect by hand. For one key, paste one that starts with rk_.");
    const mode = /^rk_(live|test)_[A-Za-z0-9]+$/.exec(key)?.[1];
    if (!mode) throw new KeyError("refused", "This isn't a Stripe key with chosen permissions. It starts with rk_live_ or rk_test_. Copy the whole key.");
    return { test: mode === "test", config: { apiKey: key } };
  },

  async list(config) {
    const out: RemoteWebhook[] = [];
    let after = "";
    // Stripe allows 16. The end is for an answer that never stops.
    for (let page = 0; page < 10; page++) {
      const list = await webhookCall(config, `webhook_endpoints?limit=100${after}`);
      // An address that isn't there says nothing about the webhooks, least of all that ours was deleted.
      if (!Array.isArray(list?.data)) throw keyError("Stripe", "down");
      const data = list.data as Obj[];
      for (const w of data) out.push({ id: String(w.id), url: String(w.url), events: w.enabled_events ?? [], enabled: w.status === "enabled", marker: str(w.metadata?.[MARKER]) });
      if (!list.has_more || !data.length) break;
      after = `&starting_after=${encodeURIComponent(String(data[data.length - 1].id))}`;
    }
    return out;
  },

  async create(config, { url, events, marker }) {
    const body = new URLSearchParams({ url, api_version: WEBHOOK_VERSION, description: "Made by OpenRev, which counts your sales with it", [`metadata[${MARKER}]`]: marker });
    for (const e of events) body.append("enabled_events[]", e);
    const made = await webhookCall(config, "webhook_endpoints", { method: "POST", body: body.toString() });
    // Without its secret, which Stripe shows only now, the webhook is no use: it's found by its marker and made again.
    if (!made?.id || !made.secret) throw keyError("Stripe", "down");
    return { id: String(made.id), secret: String(made.secret) };
  },

  async update(config, id, { url, events, enabled }) {
    const body = new URLSearchParams();
    if (url) body.set("url", url);
    if (enabled) body.set("disabled", "false");
    for (const e of events ?? []) body.append("enabled_events[]", e);
    if (!(await webhookCall(config, `webhook_endpoints/${encodeURIComponent(id)}`, { method: "POST", body: body.toString() }))) throw keyError("Stripe", "refused");
  },

  async remove(config, id) {
    await webhookCall(config, `webhook_endpoints/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  async missing(config) {
    const lacks = await Promise.all(
      READS.map(({ label, path }) => webhookCall(config, `${path}?limit=1`, { permission: label }).then(
        () => null,
        // Anything else says nothing about the permission. An import would show it.
        (err) => (err instanceof KeyError && err.problem === "permission" ? label : null),
      )),
    );
    return lacks.filter((l) => l !== null);
  },
};

/**
 * Every charge, so nothing that was only marked as paid counts. The version is the last one whose charges name their
 * invoice, which is how OpenRev stores a subscription's payment.
 */
const recentSales: RecentSales = {
  field: "apiKey",
  async read(config, since, cursor) {
    const list = await call<Obj>(`https://api.stripe.com/v1/charges?limit=100&created[gte]=${Math.floor(since / 1000)}${cursor ? `&starting_after=${encodeURIComponent(cursor)}` : ""}`, {
      provider: "Stripe",
      key: config.apiKey ?? "",
      permission: "Charges and Refunds: Read",
      headers: { "Stripe-Version": "2024-06-20" },
      problem: (_status, body) => (parseJson<Obj>(body)?.error?.code === "api_key_expired" ? "expired" : undefined),
    });
    if (!Array.isArray(list?.data)) throw keyError("Stripe", "down");
    const charges = list.data as Obj[];
    const sales = charges
      .filter((ch) => ch.paid && ch.status === "succeeded")
      .map((ch) => ({
        ids: [String(ch.id), str(ch.invoice), str(ch.payment_intent)].filter((id) => id !== null),
        // A disputed charge counts for nothing, also while it's undecided.
        amount: ch.disputed ? 0 : (num(ch.amount_captured) ?? 0) - (num(ch.amount_refunded) ?? 0),
        currency: currencyCode(ch.currency) ?? "USD",
        at: toMs(ch.created) ?? 0,
        customer: str(ch.billing_details?.email)?.toLowerCase() ?? str(ch.customer),
        test: ch.livemode === false,
      }));
    return { sales, nextCursor: list.has_more && charges.length ? String(charges[charges.length - 1].id) : null };
  },
};

export const stripe: PaymentProvider = {
  id: "stripe",
  name: "Stripe",
  website: "https://stripe.com",
  description:
    "Checkout Sessions, Payment Links, subscriptions (renewals included), PaymentIntents and refunds. Pass the visitor id as metadata, or let the tracker tag Payment Links and detect the checkout success page automatically.",
  fields: [
    {
      key: "webhookSecret",
      label: "Webhook signing secret",
      type: "password",
      required: true,
      placeholder: "whsec_...",
      secret: true,
      help: "Stripe Dashboard → Developers → Webhooks → your endpoint → Signing secret.",
    },
    productField(
      "Stripe",
      PRODUCT_ID,
      (value) => normalizeProducts(value, "Stripe", PRODUCT_ID, /^(?!(price|plan|sub|si|cus|pi|ch|in|cs|sk|rk|pk|whsec)_)[^\s,]{1,255}$/),
      "It needs a key that can read Checkout Sessions, Invoices, and Charges and Refunds, because Stripe's events don't say what was sold. You find a product's id in Stripe under Product catalog, on its page.",
    ),
    {
      key: "apiKey",
      label: "Restricted API key (for importing past payments, testing your checkout and Products to count)",
      type: "password",
      placeholder: "rk_live_...",
      secret: true,
      help: "Read-only access to Checkout Sessions, Invoices and Charges is enough.",
    },
  ],
  events: [
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "invoice.paid",
    "invoice_payment.paid",
    "payment_intent.succeeded",
    "charge.refunded",
    ...FAILED_EVENTS,
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
  ],
  failedEvents: FAILED_EVENTS,
  saysLastTry: true,
  metadataHint: "metadata: { openrev_visitor_id, openrev_session_id }",

  marksTests: true,
  oneKey,
  recentSales,

  async verify(req: WebhookRequest, config) {
    return verifyStripeSignature(req.rawBody, req.headers.get("stripe-signature"), config.webhookSecret);
  },

  async parse(req: WebhookRequest, config) {
    const event = parseJson<Obj>(req.rawBody);
    if (!event) return { payments: [], ignored: "invalid JSON" };
    const { failed, ...result } = parseStripeEvent(event);
    const sold = soldIn(event, config);
    return { ...result, ...(failed ? { failed: { ...failed, sold } } : {}), settled: settledIn(event), sold, test: event.livemode === false, sentAt: toMs(event.created) };
  },

  async listProducts(config) {
    const products: (Product & { archived?: boolean })[] = [];
    let after = "";
    for (let page = 0; page < PRODUCT_PAGES; page++) {
      const list = await webhookCall(config, `products?limit=100${after}`, { permission: READ_PRODUCTS });
      if (!Array.isArray(list?.data)) throw keyError("Stripe", "down");
      const data = list.data as Obj[];
      for (const p of data) products.push({ id: String(p.id), name: str(p.name), archived: p.active === false });
      if (!list.has_more || !data.length) return { products, more: false };
      after = `&starting_after=${encodeURIComponent(String(data[data.length - 1].id))}`;
    }
    return { products, more: true };
  },

  async checkProducts(config) {
    if (!config.apiKey) throw new KeyError("permission", needsKey(READS.map((r) => r.label)));
    const lacks: string[] = [];
    for (const { label, path } of READS)
      await webhookCall(config, `${path}?limit=1`, { permission: label }).catch((err) => {
        if (!(err instanceof KeyError && err.problem === "permission")) throw err;
        lacks.push(label);
      });
    if (lacks.length) throw new KeyError("permission", `${needsKey(lacks)} Edit the key in Stripe to add ${lacks.length > 1 ? "them" : "it"}, then try again.`);
    // An account can give its products ids of its own. Anything else is likely a name.
    for (const id of (config.productIds ?? "").split("\n").filter((x) => x && !/^prod_[A-Za-z0-9]+$/.test(x)))
      if (!(await webhookCall(config, `products/${encodeURIComponent(id)}`, { permission: READ_PRODUCTS }))) throw new KeyError("refused", `Products to count: ${notAProduct(id, "Stripe", PRODUCT_ID)}`);
  },

  askFailed,

  async lastCheckout(config, since) {
    if (!config.apiKey) throw new Error("A Stripe API key is required to look for checkouts.");
    const list = await stripeGet(config.apiKey, `checkout/sessions?limit=20&created[gte]=${Math.floor(since / 1000)}`);
    // Newest first. One that only saves a card isn't a sale.
    const s = ((list.data ?? []) as Obj[]).find((x) => x.mode !== "setup");
    return s ? { ...checkoutSession(s), test: s.livemode === false } : null;
  },

  async importHistory(config, cursor): Promise<ImportPage> {
    const key = config.apiKey;
    if (!key) throw new Error("A Stripe API key is required to import past payments.");
    // cursor format: "<phase>:<starting_after>" where phase is sessions | invoices | charges
    const [phase = "sessions", after] = (cursor ?? "sessions:").split(":");
    if (!["sessions", "invoices", "charges"].includes(phase)) throw new Error("Invalid import cursor");
    const only = productFilter(config);
    // With a list, the lines of a long sale may have to be asked for.
    const qs = `limit=${only ? IMPORT_PAGE : 100}${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`;
    const payments: NormalizedPayment[] = [];
    const links: PaymentLink[] = [];
    const sold = new Map<string, Sold>();
    let list: Obj;
    if (phase === "sessions") {
      list = await stripeGet(key, `checkout/sessions?${qs}&status=complete${only ? "&expand[]=data.line_items" : ""}`);
      for (const s of list.data ?? []) {
        if (s.mode === "subscription") continue; // counted through invoices
        const p = fromCheckoutSession(s);
        if (!p) continue;
        payments.push({ ...p, test: s.livemode === false });
        const shown = lineProducts(s.line_items?.data ?? []);
        if (only) sold.set(p.transactionId, { what: "payment", products: s.line_items?.has_more && !isListed(only, shown) ? () => sessionProducts(config, String(s.id)) : shown });
      }
    } else if (phase === "invoices") {
      list = await stripeGet(key, `invoices?${qs}&status=paid`);
      for (const inv of list.data ?? []) {
        const p = fromInvoice(inv);
        const test = inv.livemode === false;
        const link = p && partialLink(inv);
        if (p) payments.push({ ...p, test });
        if (p && only) sold.set(p.transactionId, invoiceSold(config, inv));
        if (link) links.push({ ...link, test });
      }
    } else {
      list = await stripeGet(key, `charges?${qs}`);
      for (const ch of list.data ?? []) {
        if (!ch.amount_refunded) continue;
        const r = parseStripeEvent({ type: "charge.refunded", created: ch.created, data: { object: ch } });
        payments.push(...r.payments.map((p) => ({ ...p, test: ch.livemode === false })));
      }
    }
    const data = (list.data ?? []) as Obj[];
    const last = data[data.length - 1]?.id;
    let next: string | null = null;
    if (list.has_more && last) next = `${phase}:${last}`;
    else if (phase === "sessions") next = "invoices:";
    else if (phase === "invoices") next = "charges:";
    return { payments, links, sold, account: str(data.find((x) => x.account_name)?.account_name), nextCursor: next };
  },
};
