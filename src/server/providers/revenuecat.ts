import { intervalFromPeriod } from "../lib/billing";
import { isValidCurrency, toMinor } from "../lib/currency";
import type { NormalizedGoal, NormalizedPayment } from "../services/payments";
import { normalizeProducts, productField, productsOf, type Sold } from "./products";
import type { PaymentProvider, ProviderConfig, ProviderResult, WebhookRequest } from "./types";
import { asObject, currencyCode, num, parseJson, pickSessionId, pickVisitorId, str, toMs, verifyHmacSignature } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * RevenueCat: subscriptions and purchases in apps (https://www.revenuecat.com/docs/integrations/webhooks).
 *
 * - Signature: `X-RevenueCat-Webhook-Signature: t=<unix>,v1=<hex>`, where v1 = HMAC-SHA256(`${t}.${rawBody}`). RevenueCat
 *   only signs when that's switched on for the webhook. Its Authorization header is a fixed text and proves less, so it
 *   isn't enough here.
 * - Fields: https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields. Which events follow each other:
 *   https://www.revenuecat.com/docs/integrations/webhooks/event-flows
 * - `price_in_purchased_currency` is what the buyer paid, with tax and the store's share, in major units. It's 0 in a
 *   trial and negative for a refund.
 * - An event is sent again until it's answered, with the same `id`, and events can arrive in another order.
 * - One key isn't offered: the API can make a webhook, but its documentation has no way to get the signing secret.
 * - No history import: the API lists transactions per subscription, only for the App Store and Google Play, and doesn't say
 *   which were refunded, were trials or were renewals.
 */

/**
 * RevenueCat tries again for about 80 minutes, but signs every try anew with the time of that try, also when someone
 * clicks Retry: https://www.revenuecat.com/docs/integrations/webhooks ("Signature timestamp on retries"). So this only
 * has to cover clocks that are off, and a late try isn't refused.
 */
const TOLERANCE_SECONDS = 600;

const PRODUCT_ID = "com.example.app.monthly";

/** Events that can change something here, to select on the webhook. */
const EVENTS = ["INITIAL_PURCHASE", "RENEWAL", "NON_RENEWING_PURCHASE", "CANCELLATION", "REFUND_REVERSED", "EXPIRATION", "SUBSCRIPTION_EXTENDED"];

/** Why the other events change nothing. */
const IGNORED: Record<string, string> = {
  TEST: "test event: the webhook works",
  UNCANCELLATION: "the subscription goes on, nothing was charged",
  SUBSCRIPTION_PAUSED: "the subscription pauses later, nothing was charged",
  // A failed payment, with `grace_period_expiration_at_ms` if the store gives time to fix it. Reporting failed payments would
  // start here, by moving it to EVENTS and giving it a case in parseRevenueCatEvent.
  BILLING_ISSUE: "nothing was charged: a payment that works later sends RENEWAL",
  PRODUCT_CHANGE: "only announces the new plan: its charge sends RENEWAL or INITIAL_PURCHASE",
  INVOICE_ISSUANCE: "the invoice isn't paid yet",
  TRANSFER: "nothing was charged: the sale stays with who bought it",
  TEMPORARY_ENTITLEMENT_GRANT: "the store hasn't confirmed the purchase yet",
  VIRTUAL_CURRENCY_TRANSACTION: "not money: the purchase itself sends its own event",
  EXPERIMENT_ENROLLMENT: "nothing was charged",
  EXPERIMENT_EXPOSURE: "nothing was charged",
  PURCHASE_REDEEMED: "nothing was charged: the purchase sent its own event",
  SUBSCRIBER_ALIAS: "nothing was charged",
  PRICE_INCREASE_CONSENT_REQUIRED: "nothing was charged",
  PRICE_INCREASE_CONSENT_APPROVED: "nothing was charged",
};

const APP_STORES = new Set(["APP_STORE", "MAC_APP_STORE", "PLAY_STORE", "AMAZON", "ROKU", "TEST_STORE"]);
/**
 * Stores whose transaction ids are each for one payment. Stripe's aren't
 * (https://www.revenuecat.com/docs/integrations/scheduled-data-exports/transactions, "Handling updated transactions"),
 * and RevenueCat doesn't say so of the others by name. For those the event's own id is used.
 */
const OWN_TRANSACTION_IDS = new Set(["APP_STORE", "MAC_APP_STORE", "PLAY_STORE"]);

const ignored = (reason: string): ProviderResult => ({ payments: [], ignored: reason });

export async function verifyRevenueCatSignature(rawBody: string, header: string | null, secret: string | undefined, now = Date.now()): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => {
    const i = p.indexOf("=");
    return [p.slice(0, Math.max(0, i)).trim(), p.slice(i + 1).trim()];
  });
  const t = parts.find(([k]) => k === "t")?.[1];
  const v1 = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !/^\d+$/.test(t) || !v1.length) return false;
  if (Math.abs(now / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;
  return verifyHmacSignature({ algorithm: "sha256", secret, data: `${t}.${rawBody}`, signature: v1, encoding: "hex" });
}

/** The event's price in minor units and the part of it that counts, or null when it has none. Negative for a refund. */
function money(e: Obj, config: ProviderConfig): { amount: number; currency: string; share: number } | null {
  const own = currencyCode(e.currency);
  const local = num(e.price_in_purchased_currency);
  // `price` is the same amount in US dollars.
  const [price, currency] = local !== null && own && isValidCurrency(own) ? [local, own] : [num(e.price), "USD"];
  if (price === null) return null;
  // Both are shares of the price: https://www.revenuecat.com/docs/dashboard-and-metrics/taxes-and-commissions
  const share = config.revenue === "proceeds" ? Math.min(1, Math.max(0, 1 - (num(e.tax_percentage) ?? 0) - (num(e.commission_percentage) ?? 0))) : 1;
  return { amount: toMinor(price, currency), currency, share };
}

/** Who bought. The attributes and ids belong to RevenueCat's customer, so they stay when an anonymous id gets a name. */
function buyer(e: Obj) {
  const attributes: Record<string, unknown> = {};
  for (const [key, a] of Object.entries(asObject(e.subscriber_attributes) ?? {})) attributes[key] = asObject(a)?.value;
  const aliases: unknown[] = Array.isArray(e.aliases) ? e.aliases : [];
  const ids = [e.app_user_id, e.original_app_user_id, ...aliases].map(str).filter((id): id is string => !!id && !id.startsWith("$RCAnonymousID:"));
  return {
    visitorId: pickVisitorId(attributes),
    sessionId: pickSessionId(attributes),
    // The first id RevenueCat knew the customer by. app_user_id is the one used last, so it changes at login.
    customerId: str(e.original_app_user_id) ?? str(e.app_user_id),
    userIds: [...new Set(ids)].slice(0, 20),
    email: str(attributes.$email),
    name: str(attributes.$displayName),
  };
}

export function parseRevenueCatEvent(body: Obj, config: ProviderConfig = {}): ProviderResult {
  const e = asObject(body.event);
  const type = str(e?.type);
  if (!e || !type) return ignored("not a RevenueCat event");
  if (type in IGNORED) return ignored(`${type}: ${IGNORED[type]}`);
  if (!EVENTS.includes(type)) return ignored(`${type}: unknown event`);

  const store = str(e.store)?.toUpperCase() ?? "";
  if (e.is_family_share === true) return ignored("shared by a family member, who has the sale");
  if (store === "PROMOTIONAL" || e.period_type === "PROMOTIONAL") return ignored("granted for free");
  if (config.stores === "apps" && !APP_STORES.has(store)) return ignored(`sold through ${store || "an unknown store"}, and this connection only counts app stores`);

  const eventId = str(e.id);
  const transaction = str(e.transaction_id);
  const ownId = OWN_TRANSACTION_IDS.has(store);
  const id = ownId ? (transaction ?? eventId) : (eventId ?? transaction);
  if (!id) return ignored(`${type}: no transaction id`);

  const test = e.environment === "SANDBOX" || store === "TEST_STORE";
  const sentAt = toMs(e.event_timestamp_ms);
  const boughtAt = toMs(e.purchased_at_ms);
  const until = toMs(e.expiration_at_ms);
  // The App Store charges a renewal up to a day before the period it's for, so its date can be in the future.
  const timestamp = boughtAt && sentAt ? Math.min(boughtAt, sentAt) : (boughtAt ?? sentAt);
  const subscriptionId = type === "NON_RENEWING_PURCHASE" ? null : str(e.original_transaction_id);
  const who = buyer(e);
  const price = money(e, config);
  const free = (num(e.price_in_purchased_currency) ?? num(e.price)) === 0;
  const goal = (name: string): NormalizedGoal[] => [
    { name, visitorId: who.visitorId, customerId: who.customerId, userIds: who.userIds, email: who.email, timestamp: sentAt, eventId, props: str(e.product_id) ? { product: String(e.product_id) } : undefined },
  ];

  switch (type) {
    case "INITIAL_PURCHASE":
      if (free) {
        return {
          payments: [],
          goals: e.period_type === "TRIAL" ? goal("trial_started") : [],
          // The first charge arrives as a renewal, also when someone comes back long after the trial.
          links: subscriptionId && boughtAt ? [{ transactionId: id, subscriptionId, trialEndedAt: boughtAt }] : [],
          ignored: "free so far: the first charge counts as the sale",
          test,
        };
      }
      break;
    case "RENEWAL":
      if (free) {
        // A free period for a subscriber, such as an offer code. MRR goes on at the last price.
        return {
          payments: [],
          links: subscriptionId && timestamp ? [{ transactionId: id, subscriptionId, partialTax: 1, interval: intervalFromPeriod(boughtAt, until), billedAt: timestamp, paidUntil: until }] : [],
          ignored: "nothing was charged for this period",
          test,
        };
      }
      break;
    case "CANCELLATION": {
      const refunded = !!price && (price.amount < 0 || (e.cancel_reason === "CUSTOMER_SUPPORT" && price.amount > 0));
      if (refunded) return { payments: [refund(price)], test };
      if (e.cancel_reason === "CUSTOMER_SUPPORT") return { ...ignored("refunded or taken back by the store, without an amount"), test };
      if (e.cancel_reason === "BILLING_ERROR") return { ...ignored("the payment failed, the customer didn't cancel"), test };
      return { payments: [], goals: goal("subscription_cancel_scheduled"), test };
    }
    case "REFUND_REVERSED":
      return { payments: [refund({ amount: 0, currency: price?.currency ?? "USD", share: 1 })], test };
    case "EXPIRATION":
      if (e.expiration_reason === "SUBSCRIPTION_PAUSED") return { ...ignored("paused, not ended"), test };
      return { payments: [], goals: goal("subscription_ended"), test };
    case "SUBSCRIPTION_EXTENDED":
      // Only when the payment that was extended can be found by its transaction id.
      if (!ownId || !transaction || !subscriptionId || !until) return { ...ignored("the extended payment isn't known"), test };
      return { payments: [], links: [{ transactionId: transaction, subscriptionId, partialTax: 1, paidUntil: until }], test };
  }

  if (!price || price.amount <= 0) return { ...ignored(`${type}: no price`), test };
  const renewal = type === "RENEWAL" && e.is_trial_conversion !== true;
  return {
    payments: [
      {
        provider: "revenuecat",
        transactionId: id,
        type: renewal ? "renewal" : "new",
        ...price,
        timestamp,
        ...who,
        // Reinstalling the app makes a new visitor, whose id then replaces the one that was there at the purchase.
        subscriptionFirst: true,
        ref: ownId ? null : transaction,
        subscriptionId,
        interval: subscriptionId ? intervalFromPeriod(boughtAt, until) : null,
        description: str(e.product_id),
        test,
      },
    ],
    test,
  };

  function refund({ amount, currency, share }: { amount: number; currency: string; share: number }): NormalizedPayment {
    return {
      provider: "revenuecat",
      transactionId: `refund_${id}`,
      type: "refund",
      amount: Math.abs(amount),
      currency,
      share,
      timestamp: sentAt,
      customerId: who.customerId,
      userIds: who.userIds,
      email: who.email,
      relatedTransactionId: transaction,
      subscriptionId,
      description: str(e!.product_id),
      // A reversed refund goes back to 0, whichever of the two events arrives first.
      cumulative: true,
      latestWins: true,
      test,
    };
  }
}

/**
 * What an event is for. `product_id` is always there: the store's id, for Google Play with the plan (`premium:monthly`)
 * (https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields). A purchase or renewal also says what the
 * subscription is for from then on: a changed plan shows with its first charge.
 */
function soldIn(e: Obj, result: ProviderResult): Sold | undefined {
  const { payments, goals = [], links = [] } = result;
  // An event that's ignored for another reason, such as one of family sharing, says nothing about the subscription.
  if (!payments.length && !goals.length && !links.length) return undefined;
  const type = str(e.type) ?? "";
  const products = productsOf(e.product_id);
  const id = str(e.original_transaction_id);
  const at = payments[0]?.timestamp ?? links[0]?.billedAt ?? toMs(e.purchased_at_ms);
  const charged = type === "INITIAL_PURCHASE" || type === "RENEWAL";
  return { what: charged || type === "NON_RENEWING_PURCHASE" ? "purchase" : payments[0]?.type === "refund" ? "refund" : "subscription", products, ...(charged && id && at ? { subscription: { id, at } } : {}) };
}

export const revenuecat: PaymentProvider = {
  id: "revenuecat",
  name: "RevenueCat",
  website: "https://www.revenuecat.com",
  beta: true,
  description: "Subscriptions, renewals, one-time purchases and refunds in your iPhone, Android and other apps. One line in your app tells RevenueCat who the visitor is.",
  marksTests: true,
  fields: [
    {
      key: "webhookSecret",
      label: "Webhook signing secret",
      type: "password",
      required: true,
      secret: true,
      help: "In RevenueCat, switch on HMAC webhook signing on the webhook. It shows the secret once. OpenRev refuses requests without a signature.",
    },
    {
      key: "revenue",
      label: "Revenue counts",
      type: "select",
      options: [
        { value: "gross", label: "What customers paid (as with other providers)" },
        { value: "proceeds", label: "What's left after the store's share and taxes" },
      ],
      help: "What customers paid, unless you choose otherwise. That includes taxes and the share Apple or Google keeps. What's left is RevenueCat's estimate. A change only applies to later sales.",
    },
    {
      key: "stores",
      label: "Sales to count",
      type: "select",
      options: [
        { value: "all", label: "All stores in RevenueCat" },
        { value: "apps", label: "Only app stores" },
      ],
      help: "All stores, unless you choose otherwise. RevenueCat also sends sales from Stripe, Paddle and its own web checkout. If you connected Stripe or Paddle to OpenRev too, choose only app stores, or those sales count twice.",
    },
    // Any id is taken: every store has its own form, and Stripe's are passed on as they are.
    productField(
      "RevenueCat",
      PRODUCT_ID,
      (value) => normalizeProducts(value, "RevenueCat", PRODUCT_ID, /^[^\s,]{1,255}$/),
      "Use the store's identifier as RevenueCat shows it under Product catalog → Products, for Google Play with the plan, such as premium:monthly. The App Store and Google Play have their own ids, so list both.",
    ),
  ],
  events: EVENTS,
  async verify(req: WebhookRequest, config) {
    return verifyRevenueCatSignature(req.rawBody, req.headers.get("x-revenuecat-webhook-signature"), config.webhookSecret);
  },
  async parse(req, config) {
    const body = parseJson<Obj>(req.rawBody);
    if (!body || typeof body !== "object") return ignored("invalid JSON");
    const result = parseRevenueCatEvent(body, config);
    return { ...result, sold: soldIn(asObject(body.event) ?? {}, result) };
  },
};
