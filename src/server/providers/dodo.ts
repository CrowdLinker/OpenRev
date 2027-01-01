import { parseInterval } from "../lib/billing";
import type { NormalizedPayment } from "../services/payments";
import { call, KeyError, keyError, type Call } from "./one-key";
import { IMPORT_PAGE, isListed, normalizeProducts, PRODUCT_PAGES, productField, productFilter, productsOf, type Product, type Sold } from "./products";
import type { ImportPage, OneKey, PaymentProvider, ProviderConfig, ProviderResult, RemoteWebhook, WebhookRequest } from "./types";
import { apiGet, currencyCode, num, parseJson, pickSessionId, pickVisitorId, str, toMs, verifyStandardWebhook } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Dodo Payments (https://docs.dodopayments.com/developer-resources/webhooks).
 *
 * - Signature: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`); the secret is
 *   `whsec_<base64>` and is base64-decoded (strict mode).
 * - Envelope: `{ business_id, type, timestamp, data: { payload_type, ... } }`.
 * - `payment.succeeded`: `total_amount` (incl. tax) in the currency's smallest unit. `charge_type` is `new` for the
 *   first payment of a subscription (or one-time carts) and `renewal` / `plan_change` / `on_demand` for later charges.
 *   Each payment fires once, so a subscription's first payment is never double counted.
 * - `refund.succeeded`: `amount` refunded, `payment_id` of the original payment.
 * - `ref` is the payment id: Dodo appends `?payment_id=…&status=succeeded` to the return URL, which the tracker reports.
 * - History import lists succeeded payments, then succeeded refunds (100 per page) with an API key. Listed payments
 *   have no billing interval, so it's read from their subscription. Refunds in the list have no customer; they inherit
 *   the attribution of the payment they refund.
 */

const RENEWAL_CHARGES = new Set(["renewal", "plan_change", "on_demand"]);

function paymentFrom(d: Obj, eventTime?: unknown): NormalizedPayment | null {
  if (d.status && d.status !== "succeeded") return null;
  if (d.is_update_payment_method === true) return null;
  const amount = num(d.total_amount) ?? 0;
  if (amount <= 0) return null;
  const bags = [d.metadata, d.customer?.metadata].filter(Boolean);
  const chargeType = String(d.charge_type || "");
  return {
    provider: "dodo",
    transactionId: String(d.payment_id),
    type: RENEWAL_CHARGES.has(chargeType) ? "renewal" : "new",
    amount,
    currency: currencyCode(d.currency) ?? "USD",
    timestamp: toMs(d.created_at) ?? toMs(eventTime),
    visitorId: pickVisitorId(...bags),
    sessionId: pickSessionId(...bags),
    customerId: str(d.customer?.customer_id),
    email: d.customer?.email ?? null,
    name: d.customer?.name ?? null,
    ref: String(d.payment_id),
    subscriptionId: str(d.subscription_id) ?? str(d.subscription_ids?.[0]),
    interval: parseInterval(
      d.payment_frequency_interval ?? d.subscription?.payment_frequency_interval,
      d.payment_frequency_count ?? d.subscription?.payment_frequency_count,
    ),
  };
}

export function parseDodoEvent(event: Obj): ProviderResult {
  const type = String(event.type || "");
  const d: Obj = event.data ?? {};
  const payments: NormalizedPayment[] = [];

  switch (type) {
    case "payment.succeeded": {
      if (!d.payment_id) return { payments, ignored: "payment without payment_id" };
      const p = paymentFrom(d, event.timestamp);
      if (!p) return { payments, ignored: "payment not succeeded, payment-method update or zero amount" };
      payments.push(p);
      break;
    }
    case "refund.succeeded": {
      const amount = num(d.amount) ?? 0;
      if (!d.refund_id || amount <= 0) return { payments, ignored: "refund without id or amount" };
      if (d.status && d.status !== "succeeded") return { payments, ignored: `refund status ${d.status}` };
      payments.push({
        provider: "dodo",
        transactionId: String(d.refund_id),
        type: "refund",
        amount,
        currency: currencyCode(d.currency) ?? "USD",
        timestamp: toMs(d.created_at) ?? toMs(event.timestamp),
        visitorId: pickVisitorId(d.metadata, d.customer?.metadata),
        customerId: str(d.customer?.customer_id),
        email: d.customer?.email ?? null,
        relatedTransactionId: str(d.payment_id),
        description: d.reason ?? null,
      });
      break;
    }
    default:
      return { payments, ignored: `unhandled event ${type}` };
  }
  return { payments };
}

const apiBase = (config: ProviderConfig) => (config.environment === "test" ? "https://test.dodopayments.com" : "https://live.dodopayments.com");

const WEBHOOK_WRITE = "Webhooks: Write";
const PAYMENTS_READ = "Payments: Read";
const SUBSCRIPTIONS_READ = "Subscriptions: Read";
const PRODUCTS_READ = "Products: Read";
/** What OpenRev reads with the key apart from webhooks. Each one is tried with the smallest request there is. */
const READS = [
  { label: PAYMENTS_READ, why: "past payments", path: "payments" },
  { label: "Refunds: Read", why: "past refunds", path: "refunds" },
  { label: SUBSCRIPTIONS_READ, why: "how often past subscriptions bill, for MRR", path: "subscriptions" },
];
/** Access that moves money or changes who pays what. Dodo Payments marks it as a risk too. */
const RISKY = /^(payments?|refunds?|subscriptions?|customers?):write$|^(\*|all|write|full_access)$/i;

/** https://docs.dodopayments.com/api-reference/error-codes */
const PROBLEMS: Record<string, KeyError["problem"]> = { API_KEY_EXPIRED: "expired", IP_ADDRESS_NOT_ALLOWED: "ip", INSUFFICIENT_PERMISSION: "permission" };

const dodoCall = (config: ProviderConfig, path: string, c: Partial<Call> = {}) =>
  call<Obj>(`${apiBase(config)}/${path}`, {
    provider: "Dodo Payments",
    key: config.apiKey ?? "",
    permission: WEBHOOK_WRITE,
    problem: (_status, body) => PROBLEMS[String(parseJson<Obj>(body)?.code)],
    ...c,
    headers: c.body === undefined ? {} : { "Content-Type": "application/json" },
  });

const MARKER = "openrev_setup";

// ---- what was sold ----------------------------------------------------------------------------------------------

const PRODUCT_ID = "pdt_0NbHLBjcDnVvJwBsLhGQj";

const needsKey = (labels: string[]) =>
  `Dodo Payments doesn't say what a subscription's payment is for, so OpenRev has to ask. For that it needs a key with this access in Dodo Payments: ${labels.join(", ")}.`;

async function ask(config: ProviderConfig, path: string, permission: string): Promise<Obj> {
  if (!config.apiKey) throw new Error(needsKey([permission]));
  const answer = await dodoCall(config, path, { permission });
  if (!answer) throw new Error("Dodo Payments doesn't know this sale with the saved key, which may be for another account or mode.");
  return answer;
}

const subscriptionsOf = (d: Obj): string[] => [...new Set([d.subscription_id, ...(d.subscription_ids ?? [])].map(str).filter((id): id is string => !!id))];
const inCart = (d: Obj): Product[] => productsOf(...((d.product_cart ?? []) as Obj[]).map((i) => i?.product_id));

/** A plan is changed once its payment went through, which can be a moment after the payment's event. */
const PLAN_CHANGE_MS = 3000;

/** The one-time products are in the payment. What a subscription is for has to be asked. */
async function paymentProducts(config: ProviderConfig, d: Obj): Promise<Product[]> {
  const subscriptions = subscriptionsOf(d);
  if (d.charge_type === "plan_change" && subscriptions.length) await new Promise((resolve) => setTimeout(resolve, PLAN_CHANGE_MS));
  const plans = await Promise.all(subscriptions.map((id) => ask(config, `subscriptions/${encodeURIComponent(id)}`, SUBSCRIPTIONS_READ)));
  return [...inCart(d), ...productsOf(...plans.map((s) => s.product_id))];
}

function paymentSold(config: ProviderConfig, d: Obj, eventTime?: unknown): Sold {
  const subscriptions = subscriptionsOf(d);
  const at = toMs(d.created_at) ?? toMs(eventTime);
  return {
    what: "payment",
    products: subscriptions.length ? () => paymentProducts(config, d) : inCart(d),
    // The subscription's own product was asked for, whatever the charge is.
    ...(subscriptions.length === 1 && at ? { subscription: { id: subscriptions[0], at } } : {}),
  };
}

const refundSold = (config: ProviderConfig, d: Obj): Sold => ({
  what: "refund",
  products: async () => (d.payment_id ? paymentProducts(config, { ...(await ask(config, `payments/${encodeURIComponent(String(d.payment_id))}`, PAYMENTS_READ)), charge_type: null }) : []),
});

const oneKey: OneKey = {
  field: "apiKey",
  sets: ["environment"],
  options: ["productIds"],
  label: "Dodo Payments API key",
  placeholder: "dodo_live_...",
  keyPage: "https://app.dodopayments.com",
  steps: [
    "Open Dodo Payments, go to Developer → API Keys and click Create API key.",
    "Set only the access below, and leave everything else on None. Leave IP Allowlist empty, unless OpenRev always has the same address.",
    "Copy the key and paste it here. A key of test mode works too.",
  ],
  permissions: [{ label: WEBHOOK_WRITE, why: "making the webhook that tells OpenRev about sales", required: true }, ...READS.map(({ label, why }) => ({ label, why })), { label: PRODUCTS_READ, why: "picking the products to count by name" }],
  webhooksPage: "https://app.dodopayments.com",

  async read(key) {
    if (/^whsec_/.test(key)) throw new KeyError("refused", "This is a webhook's signing secret. To use it, connect by hand. For one key, paste an API key. It starts with dodo_live_.");
    const mode = /^dodo_(live|test)_[A-Za-z0-9._-]+$/.exec(key)?.[1];
    // Keys from before the prefix can't be told apart by mode, and most of them reach everything.
    if (!mode) throw new KeyError("refused", "This isn't a Dodo Payments API key with chosen access. It starts with dodo_live_ or dodo_test_. If yours is older and doesn't, make a new one with only the access listed here.");
    const config = { apiKey: key, environment: mode };
    const me = await dodoCall(config, "me");
    if (!me) throw keyError("Dodo Payments", "down");
    const scopes = Array.isArray(me.credential?.scopes) ? me.credential.scopes.map(String) : [];
    if (scopes.some((s: string) => RISKY.test(s)))
      throw new KeyError("refused", "This key can also change payments, refunds, subscriptions or customers, and OpenRev doesn't need that. Make a key with only the access listed here, or take the rest off this one with Edit Permissions.");
    return { test: mode === "test", config };
  },

  async list(config) {
    const out: RemoteWebhook[] = [];
    let from = "";
    for (let page = 0; page < 20; page++) {
      const list = await dodoCall(config, `webhooks?limit=100${from}`);
      if (!Array.isArray(list?.data)) throw keyError("Dodo Payments", "down");
      // Without a list of events, a webhook gets all of them.
      for (const w of list.data as Obj[]) out.push({ id: String(w.id), url: String(w.url), events: w.filter_types?.length ? w.filter_types : ["*"], enabled: w.disabled !== true, marker: str(w.metadata?.[MARKER]) });
      if (list.done !== false || !list.iterator) break;
      from = `&iterator=${encodeURIComponent(String(list.iterator))}`;
    }
    return out;
  },

  async create(config, { url, events, marker }) {
    const body = { url, description: "Made by OpenRev, which counts your sales with it", filter_types: events, metadata: { [MARKER]: marker } };
    const made = await dodoCall(config, "webhooks", { method: "POST", body: JSON.stringify(body) });
    if (!made?.id) throw keyError("Dodo Payments", "down");
    const id = String(made.id);
    // The secret takes a second request. When that fails, for whatever reason, the webhook is there already: "down"
    // keeps its marker, so that the next try finds it if it can't be deleted now.
    const secret = await dodoCall(config, `webhooks/${encodeURIComponent(id)}/secret`).then((r) => str(r?.secret), () => null);
    if (secret) return { id, secret };
    await oneKey.remove(config, id).catch(() => {});
    throw keyError("Dodo Payments", "down");
  },

  async update(config, id, { url, events, enabled }) {
    const body = { ...(url ? { url } : {}), ...(events ? { filter_types: events } : {}), ...(enabled ? { disabled: false } : {}) };
    if (!(await dodoCall(config, `webhooks/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }))) throw keyError("Dodo Payments", "refused");
  },

  async remove(config, id) {
    await dodoCall(config, `webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  async missing(config) {
    const lacks = await Promise.all(
      READS.map(({ label, path }) => dodoCall(config, `${path}?page_size=1`, { permission: label }).then(
        () => null,
        (err) => (err instanceof KeyError && err.problem === "permission" ? label : null),
      )),
    );
    return lacks.filter((l) => l !== null);
  },
};

export const dodo: PaymentProvider = {
  id: "dodo",
  name: "Dodo Payments",
  website: "https://dodopayments.com",
  description:
    "One-time payments, subscription renewals and refunds. Pass the visitor id in the checkout session metadata (or as metadata_openrev_visitor_id on payment links).",
  fields: [
    {
      key: "webhookSecret",
      label: "Webhook signing secret",
      type: "password",
      required: true,
      placeholder: "whsec_...",
      secret: true,
      help: "Dodo Payments → Developer → Webhooks → your endpoint → Overview → Signing secret.",
    },
    productField(
      "Dodo Payments",
      PRODUCT_ID,
      (value) => normalizeProducts(value, "Dodo Payments", PRODUCT_ID, /^pdt_[A-Za-z0-9_]+$/),
      "It needs a key that can read payments and subscriptions, because Dodo Payments doesn't say what a subscription's payment is for. You find the ids in Dodo Payments under Products.",
    ),
    {
      key: "apiKey",
      label: "API key for importing past payments and Products to count",
      type: "password",
      secret: true,
      help: "Dodo Payments → Developer → API keys. Only used to read payments, refunds, subscriptions and products.",
    },
    {
      key: "environment",
      label: "Environment",
      type: "select",
      options: [
        { value: "live", label: "Live mode" },
        { value: "test", label: "Test mode" },
      ],
      help: "Which mode the API key belongs to.",
    },
  ],
  events: ["payment.succeeded", "refund.succeeded"],
  metadataHint: "metadata: { openrev_visitor_id, openrev_session_id }",
  oneKey,

  async verify(req: WebhookRequest, config) {
    return verifyStandardWebhook(req, config.webhookSecret, 600, "base64");
  },

  async parse(req: WebhookRequest, config) {
    const event = parseJson<Obj>(req.rawBody);
    if (!event) return { payments: [], ignored: "invalid JSON" };
    const d: Obj = event.data ?? {};
    const sold = event.type === "payment.succeeded" ? paymentSold(config, d, event.timestamp) : event.type === "refund.succeeded" ? refundSold(config, d) : undefined;
    return { ...parseDodoEvent(event), sold, sentAt: toMs(event.timestamp) };
  },

  async listProducts(config) {
    const products: (Product & { archived?: boolean })[] = [];
    let more = false;
    for (const archived of [false, true])
      for (let page = 0; page < PRODUCT_PAGES; page++) {
        const list = await dodoCall(config, `products?page_size=100&page_number=${page}&archived=${archived}`, { permission: PRODUCTS_READ });
        if (!Array.isArray(list?.items)) throw keyError("Dodo Payments", "down");
        for (const p of list.items as Obj[]) if (!products.some((x) => x.id === p.product_id)) products.push({ id: String(p.product_id), name: str(p.name), archived });
        if (list.items.length < 100) break;
        if (page === PRODUCT_PAGES - 1) more = true;
      }
    return { products, more };
  },

  async checkProducts(config) {
    const reads = READS.filter((r) => [PAYMENTS_READ, SUBSCRIPTIONS_READ].includes(r.label));
    if (!config.apiKey) throw new KeyError("permission", needsKey(reads.map((r) => r.label)));
    const lacks: string[] = [];
    for (const { label, path } of reads)
      await dodoCall(config, `${path}?page_size=1`, { permission: label }).catch((err) => {
        if (!(err instanceof KeyError && err.problem === "permission")) throw err;
        lacks.push(label);
      });
    if (lacks.length) throw new KeyError("permission", `${needsKey(lacks)} Edit the key in Dodo Payments to add it, then try again.`);
  },

  async importHistory(config, cursor): Promise<ImportPage> {
    const key = config.apiKey;
    if (!key) throw new Error("A Dodo Payments API key is required to import past payments.");
    const test = config.environment === "test";
    const base = apiBase(config);
    // cursor format: "<phase>:<page>" where phase is payments | refunds; pages count from 0
    const [phase = "payments", pageStr] = (cursor ?? "payments:0").split(":");
    if (phase !== "payments" && phase !== "refunds") throw new Error("Invalid import cursor");
    const page = Math.max(0, Number(pageStr) || 0);
    const list = await apiGet<Obj>("Dodo Payments", `${base}/${phase}?page_size=${IMPORT_PAGE}&page_number=${page}&status=succeeded`, key);
    const items = (list.items ?? []) as Obj[];
    const payments: NormalizedPayment[] = [];
    // Listed payments don't carry the billing interval, so it's read from each subscription (once per page).
    const subscriptions = new Map<string, Obj | null>();
    const subscription = async (id: string): Promise<Obj | null> => {
      if (!subscriptions.has(id)) {
        const answer = await apiGet<Obj>("Dodo Payments", `${base}/subscriptions/${encodeURIComponent(id)}`, key).catch((err) => {
          if ((err as { status?: number }).status === 404) return null;
          throw err;
        });
        subscriptions.set(id, answer);
      }
      return subscriptions.get(id) ?? null;
    };
    const wanted = productFilter(config);
    const sold = new Map<string, Sold>();
    // Nor do they say what was sold once. Ten at a time, so that a page doesn't take a minute.
    const once = new Map<string, Product[]>();
    if (phase === "payments" && wanted) {
      const ids = items.filter((d) => !subscriptionsOf(d).length && (num(d.total_amount) ?? 0) > 0).map((d) => String(d.payment_id));
      for (let i = 0; i < ids.length; i += 10)
        await Promise.all(ids.slice(i, i + 10).map(async (id) => once.set(id, inCart(await apiGet<Obj>("Dodo Payments", `${base}/payments/${encodeURIComponent(id)}`, key)))));
    }
    for (const d of items) {
      if (phase === "payments") {
        const p = paymentFrom(d);
        if (!p) continue;
        let products = once.get(p.transactionId) ?? [];
        if (p.subscriptionId && (!p.interval || wanted)) {
          const sub = await subscription(p.subscriptionId);
          p.interval ??= parseInterval(sub?.payment_frequency_interval, sub?.payment_frequency_count);
          products = productsOf(sub?.product_id);
          // A payment can be for several subscriptions. The others are only read while none of its products is listed,
          // as a Worker on the free plan has few requests left for them.
          if (wanted)
            for (const id of subscriptionsOf(d).slice(1)) {
              if (isListed(wanted, products)) break;
              products = [...products, ...productsOf((await subscription(id))?.product_id)];
            }
        }
        sold.set(p.transactionId, { what: "payment", products });
        payments.push(p);
      } else {
        payments.push(...parseDodoEvent({ type: "refund.succeeded", data: d }).payments);
      }
    }
    let next: string | null = null;
    if (items.length === IMPORT_PAGE) next = `${phase}:${page + 1}`;
    else if (phase === "payments") next = "refunds:0";
    return { payments: payments.map((p) => ({ ...p, test })), sold, nextCursor: next };
  },
};
