import { parseInterval } from "../lib/billing";
import type { NormalizedGoal, NormalizedPayment, PaymentLink } from "../services/payments";
import { call, KeyError, keyError, type Call } from "./one-key";
import { countsHere, normalizeProducts, PRODUCT_PAGES, productField, productFilter, productsOf, type Product, type Sold } from "./products";
import type { ImportPage, OneKey, PaymentProvider, ProviderConfig, ProviderResult, RecentSales, RemoteWebhook, WebhookRequest } from "./types";
import { apiGet, currencyCode, num, parseJson, pickSessionId, pickVisitorId, str, toMs, verifyStandardWebhook } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Polar (https://polar.sh/docs/integrate/webhooks/delivery).
 *
 * - Signature: Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`).
 *   Secrets created before 8 Sep 2026 use "Polar HMAC" (key = UTF-8 bytes of the whole `whsec_…` string, which is
 *   what `@polar-sh/sdk` `validateEvent` does by base64-encoding the secret before handing it to standardwebhooks);
 *   newer secrets are plain Standard Webhooks (`whsec_<base64>`). Like Polar's SDKs we try both keys.
 * - `order.paid` is sent once per paid order. `billing_reason`: `purchase` / `subscription_create` → new;
 *   `subscription_cycle` / `subscription_update` / `subscription_meter_cycle` → renewal.
 * - Amounts are integers in cents. `order.refunded` carries cumulative `refunded_amount` (+ `refunded_tax_amount`).
 * - Checkout `metadata` is copied to the order and subscription; `customer_metadata` to the customer.
 * - History import lists orders (GET /v1/orders, oldest first, 100 per page) with an organization access token; a
 *   refunded order also yields its cumulative refund.
 * - "Products to count" (`productIds`) limits a website to some of the organization's products, for an organization
 *   that sells several apps. Empty counts every product.
 */

const RENEWAL_REASONS = new Set(["subscription_cycle", "subscription_update", "subscription_meter_cycle"]);
const SUBSCRIPTION_EVENTS = new Set(["subscription.created", "subscription.canceled", "subscription.revoked"]);

const PRODUCT_ID = "3f1c2a9e-1b2c-4d5e-8f90-123456789abc";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const productIds = (value: string) => normalizeProducts(value.toLowerCase(), "Polar", PRODUCT_ID, UUID);

/**
 * What an order is for. A Polar order is for one product: a checkout that offers several lets the buyer pick one,
 * and the line items (base price, seats, metered usage, prorations) are prices of that product. Items carry a price id
 * but no product id today; one that names its product is matched too.
 */
function orderSold(o: Obj, eventTime?: unknown): Sold & { products: Product[] } {
  const items: Obj[] = Array.isArray(o.items) ? o.items : [];
  const id = str(o.subscription_id);
  const at = toMs(o.created_at) ?? toMs(eventTime);
  return {
    what: "order",
    products: [...(o.product_id || o.product?.id ? [{ id: String(o.product_id ?? o.product.id), name: str(o.product?.name) }] : []), ...productsOf(...items.map((i) => i?.product_id))],
    ...(id && at ? { subscription: { id, at } } : {}),
  };
}

/** What an event is for. A refund is the order's own event (order.refunded carries the order), so it has the order's product. */
function soldIn(event: Obj): Sold | undefined {
  const type = String(event.type || "");
  const data: Obj = event.data ?? {};
  if (type === "order.paid") return orderSold(data, event.timestamp);
  // A refund of an old order says nothing about what the subscription is for now.
  if (type === "order.refunded") return { ...orderSold(data), subscription: undefined };
  if (!SUBSCRIPTION_EVENTS.has(type)) return undefined;
  const at = toMs(event.timestamp);
  return { what: "subscription", products: productsOf(data.product_id ?? data.product?.id), ...(data.id && at ? { subscription: { id: String(data.id), at } } : {}) };
}

function orderBags(o: Obj): Obj[] {
  return [o.metadata, o.subscription?.metadata, o.customer?.metadata, o.custom_field_data].filter(Boolean);
}

function orderPayment(o: Obj, eventTime?: unknown): NormalizedPayment | null {
  if (o.paid === false) return null;
  if (o.status && !["paid", "refunded", "partially_refunded"].includes(String(o.status))) return null;
  const amount = num(o.total_amount) ?? (num(o.net_amount) ?? 0) + (num(o.tax_amount) ?? 0);
  if (!amount || amount <= 0) return null;
  const bags = orderBags(o);
  return {
    provider: "polar",
    transactionId: String(o.id),
    type: RENEWAL_REASONS.has(String(o.billing_reason || "")) ? "renewal" : "new",
    amount,
    currency: currencyCode(o.currency) ?? "USD",
    timestamp: toMs(o.created_at) ?? toMs(eventTime),
    visitorId: pickVisitorId(...bags),
    sessionId: pickSessionId(...bags),
    customerId: str(o.customer_id) ?? str(o.customer?.id),
    email: o.customer?.email ?? null,
    name: o.customer?.name ?? o.billing_name ?? null,
    ref: str(o.checkout_id),
    subscriptionId: str(o.subscription_id),
    interval: parseInterval(
      o.subscription?.recurring_interval ?? o.product?.recurring_interval,
      o.subscription?.recurring_interval_count ?? o.product?.recurring_interval_count,
    ),
    description: o.description ?? o.product?.name ?? null,
  };
}

function orderRefund(o: Obj, eventTime?: unknown): NormalizedPayment | null {
  const amount = (num(o.refunded_amount) ?? 0) + (num(o.refunded_tax_amount) ?? 0);
  if (amount <= 0) return null;
  const bags = orderBags(o);
  return {
    provider: "polar",
    transactionId: `refund_${o.id}`,
    type: "refund",
    amount,
    currency: currencyCode(o.currency) ?? "USD",
    timestamp: toMs(eventTime) ?? toMs(o.modified_at),
    visitorId: pickVisitorId(...bags),
    customerId: str(o.customer_id) ?? str(o.customer?.id),
    email: o.customer?.email ?? null,
    subscriptionId: str(o.subscription_id),
    relatedTransactionId: String(o.id),
    cumulative: true,
  };
}

export function parsePolarEvent(event: Obj): ProviderResult {
  const type = String(event.type || "");
  const data: Obj = event.data ?? {};
  const payments: NormalizedPayment[] = [];
  const goals: NormalizedGoal[] = [];
  const links: PaymentLink[] = [];
  const subBags = [data.metadata, data.customer?.metadata].filter(Boolean);
  const subGoal = (name: string): NormalizedGoal => ({
    name,
    visitorId: pickVisitorId(...subBags),
    customerId: str(data.customer_id) ?? str(data.customer?.id),
    email: data.customer?.email ?? null,
    ref: str(data.checkout_id),
  });

  switch (type) {
    case "order.paid": {
      const p = orderPayment(data, event.timestamp);
      if (!p) {
        if (data.billing_reason === "subscription_create" && (num(data.total_amount) ?? 0) === 0) {
          goals.push({ ...subGoal("free_trial"), visitorId: pickVisitorId(...orderBags(data)) });
          return { payments, goals };
        }
        return { payments, ignored: "unpaid or zero-amount order" };
      }
      payments.push(p);
      break;
    }
    case "order.refunded": {
      const r = orderRefund(data, event.timestamp);
      if (!r) return { payments, ignored: "nothing refunded" };
      payments.push(r);
      break;
    }
    case "subscription.created": {
      if (data.status === "trialing") {
        goals.push(subGoal("trial_started"));
        const started = toMs(data.trial_start) ?? toMs(data.created_at) ?? toMs(event.timestamp);
        // What it's charged first is then a new customer's payment. Nothing was paid before the trial, so its start will do.
        if (data.id && started) links.push({ transactionId: `trial_${data.id}`, subscriptionId: String(data.id), trialEndedAt: started });
      }
      break;
    }
    case "subscription.canceled": {
      if (data.cancel_at_period_end) goals.push(subGoal("subscription_cancel_scheduled"));
      break;
    }
    case "subscription.revoked": {
      goals.push(subGoal("subscription_ended"));
      break;
    }
    default:
      return { payments, ignored: `unhandled event ${type}` };
  }
  return { payments, goals, links };
}

const apiBase = (config: ProviderConfig) => (config.environment === "sandbox" ? "https://sandbox-api.polar.sh" : "https://api.polar.sh");

/**
 * Without a `Polar-Version`: a version is removed about nine months after it came out, and then answers 404. An OpenRev
 * that nobody updates would stop finding its webhook. What's read here is the same in every version so far.
 */
const polarCall = <T = Obj>(config: ProviderConfig, path: string, c: Partial<Call> = {}) =>
  call<T>(`${apiBase(config)}/v1/${path}`, { provider: "Polar", key: config.accessToken ?? "", permission: "webhooks:write", ...c, headers: c.body === undefined ? {} : { "Content-Type": "application/json" } });

/** Polar has no metadata for webhooks, so the marker is in the name. Renaming the webhook later changes nothing: by then its id is stored. */
const markerOf = (name: unknown) => /^OpenRev \(([A-Za-z0-9_-]+)\)$/.exec(String(name ?? ""))?.[1] ?? null;

const PRODUCTS_READ = "products:read";

const oneKey: OneKey = {
  field: "accessToken",
  sets: ["environment"],
  label: "Polar access token",
  placeholder: "polar_oat_...",
  testName: "sandbox",
  options: ["productIds"],
  keyPage: "https://polar.sh/to/dashboard/settings/access-tokens",
  steps: [
    "Open Settings → Access Tokens in Polar and click Create token.",
    "Choose only the scopes below. If you pick an expiration, you need a new token by then to import and to look after the webhook.",
    "Copy the token and paste it here. A token of Polar's sandbox works too.",
  ],
  permissions: [
    { label: "webhooks:write", why: "making the webhook that tells OpenRev about sales", required: true },
    { label: "orders:read", why: "past payments" },
    { label: PRODUCTS_READ, why: "picking the products to count by name" },
  ],
  webhooksPage: "https://polar.sh/to/dashboard/settings/webhooks",

  async read(key) {
    if (/^whsec_/.test(key)) throw new KeyError("refused", "This is a webhook's secret. To use it, connect by hand. For one key, paste an access token. It starts with polar_oat_.");
    if (!/^polar_oat_[A-Za-z0-9_-]+$/.test(key)) throw new KeyError("refused", "This isn't an access token of a Polar organization. It starts with polar_oat_. Copy the whole token.");
    // The token doesn't say where it belongs, but only one of the two knows it.
    for (const environment of ["production", "sandbox"]) {
      const config = { accessToken: key, environment };
      const known = await polarCall(config, "webhooks/endpoints?limit=1").then(
        () => true,
        (err) => {
          if (err instanceof KeyError && err.problem === "key") return false;
          throw err;
        },
      );
      if (known) return { test: environment === "sandbox", config };
    }
    throw keyError("Polar", "key");
  },

  async list(config) {
    const out: RemoteWebhook[] = [];
    for (let page = 1; page <= 20; page++) {
      const list = await polarCall(config, `webhooks/endpoints?limit=100&page=${page}`);
      if (!Array.isArray(list?.items)) throw keyError("Polar", "down");
      for (const w of list.items as Obj[]) out.push({ id: String(w.id), url: String(w.url), events: w.events ?? [], enabled: w.enabled !== false, marker: markerOf(w.name) });
      if (page >= (Number(list.pagination?.max_page) || 1)) break;
    }
    return out;
  },

  async create(config, { url, events, marker }) {
    const made = await polarCall(config, "webhooks/endpoints", { method: "POST", body: JSON.stringify({ url, events, format: "raw", name: `OpenRev (${marker})` }) });
    // Polar shows the secret only now. Without it, the webhook is found by its marker and made again.
    if (!made?.id || !made.secret) throw keyError("Polar", "down");
    return { id: String(made.id), secret: String(made.secret) };
  },

  async update(config, id, change) {
    if (!(await polarCall(config, `webhooks/endpoints/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(change) }))) throw keyError("Polar", "refused");
  },

  async remove(config, id) {
    await polarCall(config, `webhooks/endpoints/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  async missing(config) {
    try {
      await polarCall(config, "orders/?limit=1", { permission: "orders:read" });
    } catch (err) {
      if (err instanceof KeyError && err.problem === "permission") return ["orders:read"];
    }
    return [];
  },
};

const recentSales: RecentSales = {
  field: "accessToken",
  byProduct: true,
  async read(config, since, cursor) {
    const page = Math.max(1, Number(cursor) || 1);
    const products = productFilter(config);
    const statuses = ["paid", "refunded", "partially_refunded"].map((s) => `&status=${s}`).join("");
    const productQuery = products ? [...products].map((id) => `&product_id=${encodeURIComponent(id)}`).join("") : "";
    const list = await polarCall(config, `orders/?page=${page}&limit=100&sorting=-created_at${statuses}${productQuery}`, { permission: "orders:read" });
    if (!Array.isArray(list?.items)) throw keyError("Polar", "down");
    const orders = list.items as Obj[];
    const sales = orders.flatMap((o) => {
      const p = countsHere(config, orderSold(o)).counts === true ? orderPayment(o) : null;
      if (!p) return [];
      return [{ ids: [p.transactionId], amount: p.amount - (orderRefund(o)?.amount ?? 0), currency: p.currency, at: p.timestamp ?? 0, customer: p.email?.toLowerCase() ?? p.customerId ?? null, test: config.environment === "sandbox" }];
    });
    const older = orders.some((o) => (toMs(o.created_at) ?? since) < since);
    return { sales, nextCursor: !older && page < (Number(list.pagination?.max_page) || page) ? String(page + 1) : null };
  },
};

export const polar: PaymentProvider = {
  id: "polar",
  name: "Polar",
  website: "https://polar.sh",
  description:
    "One-time purchases and subscriptions (renewals included) and refunds. Pass the visitor id as checkout metadata, or add checkout_id={CHECKOUT_ID} to your success URL so the tracker links the order.",
  fields: [
    {
      key: "webhookSecret",
      label: "Webhook secret",
      type: "password",
      required: true,
      placeholder: "whsec_...",
      secret: true,
      help: "Polar → Settings → Webhooks → your endpoint → Secret. Paste it exactly as shown.",
    },
    productField("Polar", PRODUCT_ID, productIds, "To copy an id: Polar → Products → the product's ⋯ menu → Copy Product ID."),
    {
      key: "accessToken",
      label: "Organization access token for importing past orders",
      type: "password",
      secret: true,
      placeholder: "polar_oat_...",
      help: "Polar → Settings → Access Tokens, with the orders:read scope. Only used to read orders.",
    },
    {
      key: "environment",
      label: "Environment",
      type: "select",
      options: [
        { value: "production", label: "Production" },
        { value: "sandbox", label: "Sandbox" },
      ],
      help: "Which Polar the access token belongs to.",
    },
  ],
  events: ["order.paid", "order.refunded", "subscription.created", "subscription.canceled", "subscription.revoked"],
  metadataHint: "metadata: { openrev_visitor_id, openrev_session_id }",
  oneKey,
  recentSales,

  async verify(req: WebhookRequest, config) {
    return verifyStandardWebhook(req, config.webhookSecret, 600, "auto");
  },

  async parse(req: WebhookRequest) {
    const event = parseJson<Obj>(req.rawBody);
    if (!event) return { payments: [], ignored: "invalid JSON" };
    return { ...parsePolarEvent(event), sold: soldIn(event), sentAt: toMs(event.timestamp) };
  },

  async listProducts(config) {
    const products: (Product & { archived?: boolean })[] = [];
    for (let page = 1; page <= PRODUCT_PAGES; page++) {
      const list = await polarCall(config, `products/?limit=100&page=${page}`, { permission: PRODUCTS_READ });
      if (!Array.isArray(list?.items)) throw keyError("Polar", "down");
      for (const p of list.items as Obj[]) products.push({ id: String(p.id), name: str(p.name), archived: p.is_archived === true });
      if (page >= (Number(list.pagination?.max_page) || 1)) return { products, more: false };
    }
    return { products, more: true };
  },

  async importHistory(config, cursor): Promise<ImportPage> {
    const token = config.accessToken;
    if (!token) throw new Error("A Polar organization access token is required to import past orders.");
    const test = config.environment === "sandbox";
    const page = Math.max(1, Number(cursor) || 1);
    const statuses = ["paid", "refunded", "partially_refunded"].map((s) => `&status=${s}`).join("");
    // Every order, also with Products to count: one that isn't listed can be a refund of a stored sale, or a sale
    // without a product that's this website's anyway.
    const list = await apiGet<Obj>("Polar", `${apiBase(config)}/v1/orders/?page=${page}&limit=100&sorting=created_at${statuses}`, token);
    const payments: NormalizedPayment[] = [];
    const sold = new Map<string, Sold>();
    for (const o of (list.items ?? []) as Obj[]) {
      for (const p of [orderPayment(o), orderRefund(o, o.modified_at)]) {
        if (!p) continue;
        payments.push(p);
        sold.set(p.transactionId, orderSold(o));
      }
    }
    const maxPage = Number(list.pagination?.max_page) || page;
    return { payments: payments.map((p) => ({ ...p, test })), sold, nextCursor: page < maxPage ? String(page + 1) : null };
  },
};
