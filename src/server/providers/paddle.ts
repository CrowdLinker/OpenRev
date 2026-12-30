import { intervalFromPeriod, intervalMs, monthlyFactor, parseInterval, type BillingInterval } from "../lib/billing";
import type { FailedReason } from "../../shared/failed-reasons";
import type { FailedPayment, Settled } from "../services/failed-payments";
import type { NormalizedGoal, NormalizedPayment, PaymentLink } from "../services/payments";
import { call, KeyError, keyError, type Call } from "./one-key";
import { countsHere, isListed, normalizeProducts, PRODUCT_PAGES, productField, productFilter, type Product, type Sold } from "./products";
import type { ImportPage, OneKey, PaymentProvider, ProviderConfig, ProviderResult, RecentSales, RemoteWebhook, WebhookRequest } from "./types";
import { apiGet, currencyCode, num, parseJson, pickSessionId, pickVisitorId, str, toMs, verifyHmacSignature } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Paddle Billing (https://developer.paddle.com/webhooks/signature-verification).
 *
 * - Signature: `Paddle-Signature: ts=<unix>;h1=<hex>` where h1 = HMAC-SHA256(`${ts}:${rawBody}`) keyed with the
 *   notification destination's secret key (`pdl_ntfset_…`). Several `h1` values may be present during rotation.
 * - Amounts are strings in the lowest denomination of `currency_code` (e.g. "1999" = $19.99).
 * - `transaction.completed` is sent once per paid transaction: `origin` tells first purchases (`web`, `api`)
 *   from subscription charges (`subscription_recurring`, `subscription_update`, `subscription_charge`), so there is
 *   no double counting of a subscription's first payment.
 * - A free trial starts with a completed transaction of zero, and its end is billed like any renewal.
 * - A mid-cycle change (`subscription_update`) lists only what changed: the new items, and the old ones with a negative
 *   quantity. `proration` is set when they are billed for part of their period.
 * - Refunds/chargebacks are adjustments; Paddle must approve most refunds, so they are counted once `status` is
 *   `approved` (via `adjustment.created` or `adjustment.updated`).
 * - Every try to pay a transaction keeps its id, and `payments` lists them all, the newest first. No event says that
 *   Paddle has stopped trying.
 * - History import lists completed transactions (with their customer, for emails), then approved refund and
 *   chargeback adjustments, with an API key. Sandbox keys (`pdl_sdbx_…`) use the sandbox API.
 */

const TOLERANCE_SECONDS = 600;
const RENEWAL_ORIGINS = new Set(["subscription_recurring", "subscription_update", "subscription_charge"]);
const REFUND_ACTIONS = new Set(["refund", "chargeback"]);

export async function verifyPaddleSignature(rawBody: string, header: string | null, secret: string | undefined, now = Date.now()) {
  if (!header || !secret) return false;
  const parts = header.split(";").map((p) => {
    const i = p.indexOf("=");
    return i === -1 ? [p.trim(), ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  });
  const ts = parts.find(([k]) => k === "ts")?.[1];
  const h1 = parts.filter(([k]) => k === "h1").map(([, v]) => v);
  if (!ts || !/^\d+$/.test(ts) || !h1.length) return false;
  if (Math.abs(now / 1000 - Number(ts)) > TOLERANCE_SECONDS) return false;
  return verifyHmacSignature({ algorithm: "sha256", secret, data: `${ts}:${rawBody}`, signature: h1, encoding: "hex" });
}

interface Line {
  price: string;
  quantity: number;
  /** The price per unit and billing cycle, in the price's own currency and with or without tax, as the seller set it. */
  unit: number;
  interval: BillingInterval;
  /** The share of the billing cycle that is charged. */
  rate: number;
  prorated: boolean;
  /** The days that a prorated line is for (ms). */
  from: number | null;
  to: number | null;
  total: number;
}

/** The transaction's lines of recurring prices. */
function recurringLines(t: Obj): Line[] {
  const prices = new Map<string, Obj>((t.items ?? []).filter((i: Obj) => i?.price?.id).map((i: Obj) => [i.price.id, i.price]));
  const lines: Line[] = [];
  for (const l of (t.details?.line_items ?? []) as Obj[]) {
    const price = prices.get(l.price_id);
    const interval = parseInterval(price?.billing_cycle?.interval, price?.billing_cycle?.frequency);
    if (!interval) continue;
    const rate = l.proration ? (num(l.proration.rate) ?? 0) : 1;
    lines.push({ price: l.price_id, quantity: num(l.quantity) ?? 1, unit: num(price?.unit_price?.amount) ?? 0, interval, rate, prorated: !!l.proration, from: toMs(l.proration?.billing_period?.starts_at), to: toMs(l.proration?.billing_period?.ends_at), total: num(l.totals?.total) ?? 0 });
  }
  return lines;
}

const mainLine = (lines: Line[]) => lines.find((l) => l.quantity > 0 && !l.prorated) ?? lines.find((l) => l.quantity > 0);

/** What a line costs for a whole billing cycle, as billed: with its own tax, discount and price in the buyer's currency. */
function fullPrice(l: Line, lines: Line[], t: Obj): number {
  // A line of a few cents, for the last hours of a period, is too rounded to tell. The largest line's tax is used then.
  const largest = lines.reduce((a, b) => (Math.abs(b.total) > Math.abs(a.total) ? b : a));
  if (l !== largest && l.total && Math.abs(l.total) < 100 && largest.unit) return (l.unit * l.quantity * fullPrice(largest, lines, t)) / (largest.unit * largest.quantity);
  let rate = l.rate;
  if (l.quantity < 0 && l.prorated) {
    // After a second change in one period, an old price's rate counts from the first change. The new price's rate is for
    // the same days; without one, those days as a part of the cycle that ends with them.
    const now = lines.find((n) => n.quantity > 0 && n.prorated && Math.abs((n.to ?? 0) - (l.to ?? 0)) < 60_000 && n.interval.unit === l.interval.unit && n.interval.count === l.interval.count);
    if (now) rate = now.rate;
    else if (l.from && l.to) {
      const start = new Date(l.to);
      const { unit, count } = l.interval;
      // The bill's own period, unless a moved billing date made it longer or shorter than a cycle: months differ in length.
      const [from, to] = [toMs(t.billing_period?.starts_at), toMs(t.billing_period?.ends_at)];
      const cycle = intervalMs(l.interval);
      if (unit === "month" || unit === "year") {
        const day = start.getUTCDate();
        start.setUTCMonth(start.getUTCMonth() - count * (unit === "year" ? 12 : 1));
        // A shorter month doesn't have that day, so JavaScript went on into the next one: back to the month's last day.
        if (start.getUTCDate() !== day) start.setUTCDate(0);
      } else start.setUTCDate(start.getUTCDate() - count * (unit === "week" ? 7 : 1));
      const whole = from && to && Math.abs(to - l.to) < 60_000 && Math.abs(to - from - cycle) < cycle * 0.1 ? to - from : l.to - start.getTime();
      rate = (l.to - l.from) / whole;
    }
  }
  return rate > 0 ? l.total / rate : 0;
}

/** What MRR needs when a transaction isn't simply the plan's price for one billing period. */
function planLink(t: Obj, paid: boolean, occurredAt?: unknown): PaymentLink | null {
  const subscriptionId = str(t.subscription_id);
  const lines = recurringLines(t);
  const billedAt = toMs(t.billed_at) ?? toMs(occurredAt);
  if (!subscriptionId || !lines.length || !billedAt || (t.status !== "completed" && t.status !== "paid")) return null;
  const update = t.origin === "subscription_update";
  // A new billing date bills or credits the days between the two dates. They are still to come; the plan stays the same.
  const moved = update ? lines.filter((l) => l.from && l.from > billedAt + 60_000) : [];
  // A changed plan lists only what changed. With no old price and nothing prorated, it's the new plan in full.
  const change = update && !moved.length && lines.some((l) => l.quantity < 0 || l.prorated);
  const main = moved[0] ?? mainLine(lines) ?? (change ? lines[0] : undefined);
  if (!main) return null;
  // On a normal bill, one-time items, changes of the last period and credit from a downgrade don't change the plan's price.
  const plain = t.details.line_items.length === lines.length && lines.every((l) => l.quantity > 0 && !l.prorated) && !(num(t.details.totals?.credit) ?? 0);
  // A billing date moved by whole cycles is billed like a normal period, but covers more than one.
  const until = toMs(t.billing_period?.ends_at);
  const longer = update && !!until && until - billedAt > intervalMs(main.interval) * 1.5;
  // Next to the old price for the days that are left, it can be listed again to undo what moving the date had cost.
  const undone = (l: Line) => l.quantity < 0 && !l.prorated && lines.some((o) => o.price === l.price && o.quantity < 0 && o.prorated);
  if (paid && ((plain && !longer) || (!update && main.prorated))) return null;
  const same = (l: Line) => l.interval.unit === main.interval.unit && l.interval.count === main.interval.count;
  const now = moved.length ? moved : lines.filter((l) => l.quantity > 0 && (change || !l.prorated));
  const plan = Math.round(now.filter(same).reduce((n, l) => n + Math.abs(fullPrice(l, lines, t)), 0));
  const planChange = change ? Math.round(lines.filter((l) => !undone(l)).reduce((n, l) => n + fullPrice(l, lines, t) * monthlyFactor(l.interval), 0)) : null;
  if (!plan && !planChange) return null;
  return {
    transactionId: String(t.id),
    subscriptionId,
    planAmount: plan,
    partialTax: 1, // included already
    planInterval: main.interval,
    planChange,
    paidUntil: until,
    ...(paid ? {} : { interval: main.prorated ? null : main.interval, billedAt }),
  };
}

/** The subscription of a transaction that starts a free trial. What it's charged first is then a new customer's payment. */
function trialLink(t: Obj, occurredAt?: unknown): PaymentLink | null {
  const subscriptionId = str(t.subscription_id);
  const started = toMs(t.billed_at) ?? toMs(occurredAt);
  if (!subscriptionId || !started || t.status !== "completed" || !["web", "api"].includes(String(t.origin || ""))) return null;
  if ((num(t.details?.totals?.grand_total) ?? num(t.details?.totals?.total)) !== 0) return null;
  if (!(t.items ?? []).some((i: Obj) => i?.price?.trial_period)) return null;
  // The start, not the planned end: a trial can be ended early. Nothing was paid before it.
  return { transactionId: String(t.id), subscriptionId, trialEndedAt: started };
}

function transactionPayment(t: Obj, occurredAt?: unknown): NormalizedPayment | null {
  if (t.status && t.status !== "completed" && t.status !== "paid") return null;
  const totals: Obj = t.details?.totals ?? {};
  const amount = num(totals.grand_total) ?? num(totals.total) ?? 0;
  if (amount <= 0) return null;
  const origin = String(t.origin || "");
  const custom = t.custom_data && typeof t.custom_data === "object" ? t.custom_data : null;
  const firstItem: Obj = t.items?.[0] ?? {};
  const recurring = recurringLines(t);
  const main = mainLine(recurring);
  // Something extra billed on a subscription isn't what the subscription costs, nor is a set-up fee when the plan is free.
  const extra =
    (origin === "subscription_charge" && !!t.items?.length && t.items.every((i: Obj) => i?.price?.billing_cycle === null)) ||
    (recurring.length > 0 && recurring.every((l) => l.total === 0));
  return {
    provider: "paddle",
    transactionId: String(t.id),
    type: RENEWAL_ORIGINS.has(origin) ? "renewal" : "new",
    amount,
    currency: currencyCode(t.currency_code) ?? currencyCode(totals.currency_code) ?? "USD",
    timestamp: toMs(t.billed_at) ?? toMs(occurredAt) ?? toMs(t.created_at),
    visitorId: pickVisitorId(custom),
    sessionId: pickSessionId(custom),
    customerId: str(t.customer_id),
    // Only present when the transaction was listed with include=customer (history import).
    email: t.customer?.email ?? null,
    name: t.customer?.name ?? null,
    ref: String(t.id),
    subscriptionId: extra ? null : str(t.subscription_id),
    interval: extra || main?.prorated ? null : main?.interval ??
      parseInterval(firstItem.price?.billing_cycle?.interval, firstItem.price?.billing_cycle?.frequency) ??
      intervalFromPeriod(t.billing_period?.starts_at, t.billing_period?.ends_at),
    description: firstItem.price?.description ?? firstItem.price?.name ?? null,
  };
}

// ---- payments that failed ---

const FAILED_EVENTS = ["transaction.payment_failed", "transaction.canceled"];

/** https://developer.paddle.com/webhooks/transactions/transaction-payment-failed. "unknown" says nothing. */
const REASONS: Record<string, FailedReason> = {
  not_enough_balance: "insufficient_funds",
  expired_card: "expired",
  declined: "declined",
  declined_not_retryable: "declined",
  blocked_by_policy: "declined",
  authentication_failed: "authentication",
  invalid_payment_details: "wrong_details",
  blocked_card: "card_unusable",
  fraud: "suspected_fraud",
  preferred_network_not_supported: "not_supported",
  prepaid_card_not_supported: "not_supported",
  transaction_not_permitted: "not_supported",
  canceled: "canceled",
  payment_attempt_expired: "canceled",
  redacted_payment_method: "no_method",
  invalid_amount: "processing",
  issuer_unavailable: "processing",
  psp_error: "processing",
  system_error: "processing",
};

function failedPayment(t: Obj, occurredAt: unknown): FailedPayment | null {
  const totals: Obj = t.details?.totals ?? {};
  const amount = num(totals.grand_total) ?? num(totals.total) ?? 0;
  // Paid meanwhile: a try can fail next to the one that went through.
  if (!t.id || amount <= 0 || ["paid", "completed", "canceled"].includes(String(t.status))) return null;
  const tries = ((t.payments ?? []) as Obj[]).filter((p) => p?.error_code).sort((a, b) => (toMs(b.created_at) ?? 0) - (toMs(a.created_at) ?? 0));
  const custom = t.custom_data && typeof t.custom_data === "object" ? t.custom_data : null;
  return {
    paymentId: String(t.id),
    kind: RENEWAL_ORIGINS.has(String(t.origin || "")) ? "renewal" : "first",
    amount,
    currency: currencyCode(t.currency_code) ?? currencyCode(totals.currency_code) ?? "USD",
    at: toMs(occurredAt) ?? Date.now(),
    attempts: tries.length || null,
    reason: REASONS[String(tries[0]?.error_code)] ?? null,
    visitorId: pickVisitorId(custom),
    sessionId: pickSessionId(custom),
    customerId: str(t.customer_id),
    subscriptionId: str(t.subscription_id),
    ref: String(t.id),
  };
}

/** What an event says about a transaction that may have failed before. */
function settledIn(type: string, t: Obj, occurredAt: unknown): Settled | undefined {
  const as = ({ "transaction.completed": "paid", "transaction.paid": "paid", "transaction.canceled": "voided" } as const)[type];
  return as && t.id ? { paymentId: String(t.id), as, at: toMs(occurredAt) ?? Date.now() } : undefined;
}

function adjustmentRefund(adj: Obj, occurredAt?: unknown): NormalizedPayment | null {
  if (!REFUND_ACTIONS.has(String(adj.action || ""))) return null;
  if (adj.status !== "approved") return null;
  const amount = num(adj.totals?.total) ?? 0;
  if (amount <= 0) return null;
  return {
    provider: "paddle",
    transactionId: String(adj.id),
    type: "refund",
    amount,
    currency: currencyCode(adj.currency_code) ?? currencyCode(adj.totals?.currency_code) ?? "USD",
    timestamp: toMs(adj.updated_at) ?? toMs(occurredAt) ?? toMs(adj.created_at),
    customerId: str(adj.customer_id),
    subscriptionId: str(adj.subscription_id),
    relatedTransactionId: str(adj.transaction_id),
    description: adj.reason ? `${adj.action}: ${adj.reason}` : null,
  };
}

const PRODUCT_ID = "pro_01h1vjes1y163xfj1rh1tkfb65";

/** The products of a transaction's lines, or of its items when it has no lines. */
function linesOf(t: Obj): { product: Product; takenBack: boolean }[] {
  const items = ((t.items ?? []) as Obj[]).filter(Boolean);
  const byPrice = new Map(items.map((i) => [i.price?.id, i.price?.product_id]));
  const lines = ((t.details?.line_items ?? []) as Obj[]).filter(Boolean);
  const all = lines.length
    ? lines.map((l) => ({ id: l.product?.id ?? byPrice.get(l.price_id), name: l.product?.name, takenBack: (num(l.quantity) ?? 1) < 0 || (num(l.totals?.total) ?? 0) < 0 }))
    : items.map((i) => ({ id: i.price?.product_id, name: i.price?.name, takenBack: false }));
  return all.flatMap(({ id, name, takenBack }) => (str(id) ? [{ product: { id: String(id), name: str(name) }, takenBack }] : []));
}

/**
 * What a transaction is for. A change of plan takes the rest of the old one back in a line below zero: the money is for
 * the new one, so only that counts.
 */
function transactionSold(t: Obj, config: ProviderConfig, eventTime?: unknown): Sold & { products: Product[] } {
  const lines = linesOf(t);
  const billed = lines.filter((l) => !l.takenBack);
  const id = str(t.subscription_id);
  const at = toMs(t.billed_at) ?? toMs(eventTime);
  const list = productFilter(config);
  // A normal bill lists the whole subscription. A change lists only what changed: when that takes a listed product back,
  // the subscription is for the new ones.
  const whole = t.origin === "subscription_recurring" || (t.origin === "subscription_update" && !!list && isListed(list, lines.filter((l) => l.takenBack).map((l) => l.product)));
  return { what: "payment", products: (billed.length ? billed : lines).map((l) => l.product), ...(id && at && whole ? { subscription: { id, at } } : {}) };
}

/** A refund names only its transaction. That's enough when it's stored here. Otherwise a key can tell what was sold. */
async function refundedProducts(config: ProviderConfig, transaction: string | null): Promise<Product[]> {
  if (!config.apiKey || !transaction) return [];
  try {
    const t = (await paddleCall(config, `transactions/${encodeURIComponent(transaction)}`, { permission: "Transactions: Read" }))?.data;
    return t ? linesOf(t).filter((l) => !l.takenBack).map((l) => l.product) : [];
  } catch (err) {
    // Nobody needs a key for this, so one that can't tell is like none. No answer at all is worth another try.
    if (err instanceof KeyError && !["down", "slow"].includes(err.problem)) return [];
    throw err;
  }
}

/** What an event is for. */
function soldIn(event: Obj, config: ProviderConfig): Sold | undefined {
  const type = String(event.event_type || "");
  const data: Obj = event.data ?? {};
  if (type.startsWith("transaction.")) {
    const sold = transactionSold(data, config, event.occurred_at);
    // A bill that nobody paid doesn't move a subscription: a change of plan may not have happened.
    return FAILED_EVENTS.includes(type) ? { what: sold.what, products: sold.products } : sold;
  }
  if (type.startsWith("adjustment.")) return { what: "refund", products: () => refundedProducts(config, str(data.transaction_id)) };
  if (!type.startsWith("subscription.")) return undefined;
  const at = toMs(event.occurred_at);
  const products = ((data.items ?? []) as Obj[]).flatMap((i) => (str(i?.price?.product_id) ? [{ id: String(i.price.product_id), name: str(i.product?.name) }] : []));
  return { what: "subscription", products, ...(data.id && at ? { subscription: { id: String(data.id), at } } : {}) };
}

export function parsePaddleEvent(event: Obj): ProviderResult {
  const type = String(event.event_type || "");
  const data: Obj = event.data ?? {};
  const payments: NormalizedPayment[] = [];
  const goals: NormalizedGoal[] = [];
  const links: PaymentLink[] = [];
  const custom = data.custom_data && typeof data.custom_data === "object" ? data.custom_data : null;

  switch (type) {
    case "transaction.completed":
    case "transaction.paid": {
      // `transaction.paid` can arrive before `transaction.completed`; both map to the same transaction id.
      const p = transactionPayment(data, event.occurred_at);
      const link = trialLink(data, event.occurred_at) ?? planLink(data, !!p, event.occurred_at);
      if (!p && !link) return { payments, ignored: "transaction not completed or zero amount" };
      if (p) payments.push(p);
      if (link) links.push(link);
      break;
    }
    case "transaction.payment_failed": {
      const failed = failedPayment(data, event.occurred_at);
      return failed ? { payments, failed } : { payments, ignored: "failed payment of a transaction that is closed or has no amount" };
    }
    case "transaction.canceled":
      return { payments };
    case "adjustment.created":
    case "adjustment.updated": {
      const r = adjustmentRefund(data, event.occurred_at);
      if (!r) return { payments, ignored: `adjustment ${data.action ?? "?"} with status ${data.status ?? "?"} is not an approved refund` };
      payments.push(r);
      break;
    }
    case "subscription.created": {
      if (data.status === "trialing") goals.push({ name: "trial_started", visitorId: pickVisitorId(custom), customerId: str(data.customer_id) });
      break;
    }
    case "subscription.canceled": {
      goals.push({ name: "subscription_ended", visitorId: pickVisitorId(custom), customerId: str(data.customer_id) });
      break;
    }
    default:
      return { payments, ignored: `unhandled event ${type}` };
  }
  return { payments, goals, links };
}

const isSandbox = (key: string) => /_sdbx_/.test(key);
const apiBase = (key: string) => (isSandbox(key) ? "https://sandbox-api.paddle.com" : "https://api.paddle.com");

const WEBHOOK_WRITE = "Notification settings: Write";
const PRODUCTS_READ = "Products: Read";
/** What OpenRev reads with the key apart from webhooks. Each one is tried with the smallest request there is. */
const READS = [
  { label: "Transactions: Read", code: "transaction.read", why: "past payments", path: "transactions" },
  { label: "Adjustments: Read", code: "adjustment.read", why: "past refunds", path: "adjustments" },
  { label: "Customers: Read", code: "customer.read", why: "the buyers' emails, which can link past payments to visits", path: "customers" },
];

/** Paddle answers 403 to everything about keys, and says in `code` which it is (https://developer.paddle.com/errors). */
const PROBLEMS: Record<string, KeyError["problem"]> = {
  invalid_token: "key",
  authentication_malformed: "key",
  authentication_missing: "key",
  forbidden: "permission",
  paddle_billing_not_enabled: "refused",
  notification_maximum_active_settings_reached: "limit",
  // Only ours has this address, so an earlier request was carried out after all. The next try finds it.
  notification_setting_cannot_be_duplicate: "down",
};

const paddleCall = (config: ProviderConfig, path: string, c: Partial<Call> = {}) =>
  call<Obj>(`${apiBase(config.apiKey ?? "")}/${path}`, {
    provider: "Paddle",
    key: config.apiKey ?? "",
    permission: WEBHOOK_WRITE,
    problem: (_status, body) => PROBLEMS[String(parseJson<Obj>(body)?.error?.code)],
    ...c,
    headers: c.body === undefined ? {} : { "Content-Type": "application/json" },
  });

/** Paddle has no metadata for webhooks, so the marker is in the description. */
const markerOf = (description: unknown) => /^OpenRev \(([A-Za-z0-9_-]+)\)$/.exec(String(description ?? ""))?.[1] ?? null;

const oneKey: OneKey = {
  field: "apiKey",
  label: "Paddle API key",
  placeholder: "pdl_live_apikey_...",
  testName: "sandbox",
  uniqueUrls: true,
  options: ["productIds"],
  keyPage: "https://vendors.paddle.com",
  steps: [
    "Open Paddle, go to Settings → Authentication → API keys and click New API key.",
    "Choose only the permissions below. Once the key expires, you need a new one to import and to look after the webhook.",
    "Copy the key and paste it here. A key of Paddle's sandbox works too.",
  ],
  permissions: [
    { label: WEBHOOK_WRITE, code: "notification_setting.write", why: "making the webhook that tells OpenRev about sales", required: true },
    ...READS.map(({ label, code, why }) => ({ label, code, why })),
    { label: PRODUCTS_READ, code: "product.read", why: "picking the products to count by name" },
  ],
  webhooksPage: "https://vendors.paddle.com",

  async read(key) {
    if (/^pdl_ntfset_/.test(key)) throw new KeyError("refused", "This is a webhook's secret key. To use it, connect by hand. For one key, paste an API key. It starts with pdl_live_apikey_.");
    if (/^(live|test)_/.test(key)) throw new KeyError("refused", "This is a client-side token, which can't make a webhook. Paste an API key. It starts with pdl_live_apikey_.");
    if (/^[a-z0-9]{50}$/.test(key))
      throw new KeyError("refused", "This is one of Paddle's old keys, which have full access to your account. OpenRev doesn't need that. Make a new key with only the permissions listed here. It starts with pdl_live_apikey_.");
    const mode = /^pdl_(live|sdbx)_apikey_[A-Za-z0-9_]+$/.exec(key)?.[1];
    if (!mode) throw new KeyError("refused", "This isn't a Paddle API key. It starts with pdl_live_apikey_ or pdl_sdbx_apikey_. Copy the whole key.");
    return { test: mode === "sdbx", config: { apiKey: key } };
  },

  async list(config) {
    const out: RemoteWebhook[] = [];
    let after = "";
    for (let page = 0; page < 20; page++) {
      const list = await paddleCall(config, `notification-settings?per_page=200${after}`);
      if (!Array.isArray(list?.data)) throw keyError("Paddle", "down");
      const data = list.data as Obj[];
      for (const w of data) out.push({ id: String(w.id), url: String(w.destination), events: ((w.subscribed_events ?? []) as Obj[]).map((e) => String(e.name)), enabled: w.active !== false, marker: markerOf(w.description) });
      if (!list.meta?.pagination?.has_more || !data.length) break;
      after = `&after=${encodeURIComponent(String(data[data.length - 1].id))}`;
    }
    return out;
  },

  async create(config, { url, events, marker }) {
    // Only real events: a simulated sale would count as one.
    const body = { description: `OpenRev (${marker})`, type: "url", destination: url, subscribed_events: events, traffic_source: "platform" };
    const made = (await paddleCall(config, "notification-settings", { method: "POST", body: JSON.stringify(body) }))?.data;
    if (!made?.id || !made.endpoint_secret_key) throw keyError("Paddle", "down");
    return { id: String(made.id), secret: String(made.endpoint_secret_key) };
  },

  async update(config, id, { url, events, enabled }) {
    const body = { ...(url ? { destination: url } : {}), ...(events ? { subscribed_events: events } : {}), ...(enabled ? { active: true } : {}) };
    if (!(await paddleCall(config, `notification-settings/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }))) throw keyError("Paddle", "refused");
  },

  async remove(config, id) {
    await paddleCall(config, `notification-settings/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  async missing(config) {
    const lacks = await Promise.all(
      READS.map(({ label, path }) => paddleCall(config, `${path}?per_page=1`, { permission: label }).then(
        () => null,
        (err) => (err instanceof KeyError && err.problem === "permission" ? label : null),
      )),
    );
    return lacks.filter((l) => l !== null);
  },
};

/** When the money came in. An invoice can be paid long after it was billed. */
const paidAt = (t: Obj): number | null => Math.max(0, ...((t.payments ?? []) as Obj[]).filter((p) => p?.status === "captured").map((p) => toMs(p.captured_at) ?? 0)) || null;

const recentSales: RecentSales = {
  field: "apiKey",
  byProduct: true,
  async read(config, since, cursor) {
    // By the last update, as a sale can't be asked for by when it was paid. The older ones are left out later.
    const query = `status=completed,paid&include=adjustments_totals&per_page=30&order_by=id%5BDESC%5D&updated_at%5BGTE%5D=${encodeURIComponent(new Date(since).toISOString())}`;
    let answer = "";
    const list = await paddleCall(config, `transactions?${query}${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`, {
      problem: (_status, body) => {
        const code = String(parseJson<Obj>(body)?.error?.code);
        // Only a code we know: anything else could have a part of the key in it.
        if (Object.hasOwn(PROBLEMS, code)) answer = code;
        return PROBLEMS[code];
      },
    }).catch((err) => {
      if (!(err instanceof KeyError) || err.problem !== "permission") throw err;
      // Paddle doesn't say which one is missing. `include` needs the permission of what it includes.
      const needs = "Transactions: Read and Adjustments: Read";
      throw new KeyError("permission", `Paddle refused the key${answer && ` ("${answer}")`}. It needs two permissions: ${needs}. Edit the key in Paddle, then try again.`, needs);
    });
    if (!Array.isArray(list?.data)) throw keyError("Paddle", "down");
    const items = list.data as Obj[];
    const sales = items.flatMap((t) => {
      const p = countsHere(config, transactionSold(t, config)).counts === true ? transactionPayment(t) : null;
      if (!p) return [];
      const back: Obj = t.adjustments_totals?.breakdown ?? {};
      return [{ ids: [p.transactionId], amount: p.amount - (num(back.refund) ?? 0) - (num(back.chargeback) ?? 0), currency: p.currency, at: paidAt(t) ?? p.timestamp ?? 0, customer: [p.customerId], test: isSandbox(config.apiKey ?? "") }];
    });
    return { sales, nextCursor: list.meta?.pagination?.has_more && items.length ? String(items[items.length - 1].id) : null };
  },
};

export const paddle: PaymentProvider = {
  id: "paddle",
  name: "Paddle",
  website: "https://www.paddle.com",
  description:
    "Paddle Billing transactions (one-time and subscriptions, renewals included) and approved refunds/chargebacks. Pass the visitor id as customData when opening Paddle Checkout.",
  fields: [
    {
      key: "webhookSecret",
      label: "Webhook secret key",
      type: "password",
      required: true,
      placeholder: "pdl_ntfset_...",
      secret: true,
      help: "Paddle → Developer tools → Notifications → your destination → Secret key.",
    },
    productField("Paddle", PRODUCT_ID, (value) => normalizeProducts(value.toLowerCase(), "Paddle", PRODUCT_ID, /^pro_[a-z0-9]{26}$/), "You find the ids in Paddle under Catalog → Products."),
    {
      key: "apiKey",
      label: "API key for importing past transactions",
      type: "password",
      secret: true,
      placeholder: "pdl_live_apikey_...",
      help: "Paddle → Developer tools → Authentication → API keys, with read access to transactions, adjustments and customers.",
    },
  ],
  events: ["transaction.completed", "adjustment.created", "adjustment.updated", "subscription.created", "subscription.canceled", ...FAILED_EVENTS],
  failedEvents: FAILED_EVENTS,
  metadataHint: "customData: { openrev_visitor_id, openrev_session_id }",
  oneKey,
  recentSales,

  async verify(req: WebhookRequest, config) {
    return verifyPaddleSignature(req.rawBody, req.headers.get("paddle-signature"), config.webhookSecret);
  },

  async parse(req: WebhookRequest, config) {
    const event = parseJson<Obj>(req.rawBody);
    if (!event) return { payments: [], ignored: "invalid JSON" };
    const settled = settledIn(String(event.event_type || ""), event.data ?? {}, event.occurred_at);
    const { failed, ...result } = parsePaddleEvent(event);
    const sold = soldIn(event, config);
    return { ...result, ...(failed ? { failed: { ...failed, sold } } : {}), settled, sold, sentAt: toMs(event.occurred_at) };
  },

  async listProducts(config) {
    const products: (Product & { archived?: boolean })[] = [];
    let after = "";
    for (let page = 0; page < PRODUCT_PAGES; page++) {
      const list = await paddleCall(config, `products?per_page=200&status=active,archived${after}`, { permission: PRODUCTS_READ });
      if (!Array.isArray(list?.data)) throw keyError("Paddle", "down");
      const data = list.data as Obj[];
      for (const p of data) products.push({ id: String(p.id), name: str(p.name), archived: p.status === "archived" });
      if (!list.meta?.pagination?.has_more || !data.length) return { products, more: false };
      after = `&after=${encodeURIComponent(String(data[data.length - 1].id))}`;
    }
    return { products, more: true };
  },

  async importHistory(config, cursor): Promise<ImportPage> {
    const key = config.apiKey;
    if (!key) throw new Error("A Paddle API key is required to import past transactions.");
    const test = isSandbox(key);
    const base = apiBase(key);
    // cursor format: "<phase>:<after>" where phase is transactions | adjustments
    const [phase = "transactions", after = ""] = (cursor ?? "transactions:").split(":");
    if (phase !== "transactions" && phase !== "adjustments") throw new Error("Invalid import cursor");
    const from = after ? `&after=${encodeURIComponent(after)}` : "";
    const list =
      phase === "transactions"
        ? await apiGet<Obj>("Paddle", `${base}/transactions?status=completed,paid&include=customer&per_page=30&order_by=id%5BASC%5D${from}`, key)
        : await apiGet<Obj>("Paddle", `${base}/adjustments?action=refund,chargeback&status=approved&per_page=50&order_by=id%5BASC%5D${from}`, key);
    const payments: NormalizedPayment[] = [];
    const links: PaymentLink[] = [];
    const sold = new Map<string, Sold>();
    for (const item of (list.data ?? []) as Obj[]) {
      const p = phase === "transactions" ? transactionPayment(item) : adjustmentRefund(item);
      if (phase === "transactions") sold.set(String(item.id), transactionSold(item, config));
      if (p) payments.push(p);
      const link = phase === "transactions" && (trialLink(item) ?? planLink(item, !!p));
      if (link) links.push({ ...link, test });
    }
    const items = (list.data ?? []) as Obj[];
    const last = items[items.length - 1]?.id;
    let next: string | null = null;
    if (list.meta?.pagination?.has_more && last) next = `${phase}:${last}`;
    else if (phase === "transactions") next = "adjustments:";
    return { payments: payments.map((p) => ({ ...p, test })), links, sold, nextCursor: next };
  },
};
