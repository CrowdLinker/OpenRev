import { parseInterval } from "../lib/billing";
import type { NormalizedPayment } from "../services/payments";
import type { ImportPage, PaymentProvider, ProviderResult, WebhookRequest } from "./types";
import { apiGet, asObject, currencyCode, num, pairsToObject, parseJson, pickSessionId, pickVisitorId, str, toMs, verifyHmacSignature } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Paystack (https://paystack.com/docs/payments/webhooks/).
 *
 * - Signature: `x-paystack-signature` = hex HMAC-SHA512 of the raw body keyed with your secret key
 *   (`sk_live_…` / `sk_test_…`, the same key used for API calls).
 * - Envelope: `{ event, data }`. Amounts are integers in the currency's subunit (kobo, pesewas, cents).
 * - `charge.success` → payment keyed by the transaction `reference`; `refund.processed` → refund whose
 *   `transaction_reference` points at the original payment.
 * - `metadata` may be an object or a JSON string and may contain a `custom_fields` array
 *   (`[{ display_name, variable_name, value }]`); both are searched for the visitor id.
 * - Subscriptions: Paystack does not flag renewals explicitly. A charge on a plan whose metadata carries no
 *   OpenRev visitor id (renewal charges are created by Paystack, not by your checkout code) is treated as a renewal.
 * - History import uses the same secret key: successful transactions (100 per page), then refunds. Listed refunds
 *   name the transaction by id, so each one's transaction is fetched for its reference and customer. A charge
 *   refunded in full is marked reversed, which the successful list leaves out, so it's imported with its refund.
 */

const API = "https://api.paystack.co";

function metadataBags(meta: unknown): Obj[] {
  const m = asObject(meta);
  if (!m) return [];
  const bags: Obj[] = [m];
  const fields = Array.isArray(m.custom_fields) ? m.custom_fields : null;
  if (fields) {
    bags.push(pairsToObject(fields, "variable_name", "value"));
    bags.push(pairsToObject(fields, "display_name", "value"));
  }
  return bags;
}

function chargePayment(d: Obj): NormalizedPayment | null {
  // A charge refunded in full is marked reversed later (history import): it was still paid.
  if (d.status && d.status !== "success" && d.status !== "reversed") return null;
  const amount = num(d.amount) ?? 0;
  if (amount <= 0) return null;
  const reference = str(d.reference) ?? str(d.id);
  if (!reference) return null;
  const bags = metadataBags(d.metadata);
  const visitorId = pickVisitorId(...bags);
  const plan = asObject(d.plan);
  const onPlan = !!(plan && (plan.plan_code || plan.id));
  const meta = asObject(d.metadata);
  const renewal = onPlan && (!!meta?.invoice_action || !visitorId);
  const customer: Obj = d.customer ?? {};
  const name = [customer.first_name, customer.last_name].filter(Boolean).join(" ") || null;
  return {
    provider: "paystack",
    transactionId: reference,
    type: renewal ? "renewal" : "new",
    amount,
    currency: currencyCode(d.currency) ?? "NGN",
    timestamp: toMs(d.paid_at) ?? toMs(d.paidAt) ?? toMs(d.created_at),
    visitorId,
    sessionId: pickSessionId(...bags),
    customerId: str(customer.customer_code) ?? str(customer.id),
    email: customer.email ?? null,
    name,
    ref: reference,
    subscriptionId: str(d.subscription?.subscription_code) ?? str(d.subscription_code),
    // Plans bill hourly, daily, weekly, monthly, quarterly, biannually or annually (hourly isn't recognized).
    interval: parseInterval(plan?.interval),
    description: plan?.name ? String(plan.name) : null,
  };
}

export function parsePaystackEvent(event: Obj): ProviderResult {
  const type = String(event.event || "");
  const d: Obj = event.data ?? {};
  const payments: NormalizedPayment[] = [];

  switch (type) {
    case "charge.success": {
      const p = chargePayment(d);
      if (!p) return { payments, ignored: "charge not successful or zero amount" };
      payments.push(p);
      break;
    }
    case "refund.processed": {
      const amount = num(d.amount) ?? 0;
      const txRef = str(d.transaction_reference) ?? str(d.transaction?.reference);
      if (amount <= 0 || !txRef) return { payments, ignored: "refund without amount or transaction reference" };
      const refundId = str(d.id) ?? str(d.refund_reference) ?? `${txRef}_${amount}`;
      const customer: Obj = d.customer ?? {};
      payments.push({
        provider: "paystack",
        transactionId: `refund_${refundId}`,
        type: "refund",
        amount,
        currency: currencyCode(d.currency) ?? "NGN",
        timestamp: toMs(d.refunded_at) ?? toMs(d.updatedAt) ?? toMs(d.updated_at) ?? toMs(d.createdAt) ?? toMs(d.created_at),
        visitorId: pickVisitorId(...metadataBags(d.metadata)),
        customerId: str(customer.customer_code),
        email: customer.email ?? null,
        relatedTransactionId: txRef,
      });
      break;
    }
    default:
      return { payments, ignored: `unhandled event ${type}` };
  }
  return { payments };
}

export const paystack: PaymentProvider = {
  id: "paystack",
  name: "Paystack",
  website: "https://paystack.com",
  description:
    "Successful charges (one-time and subscription) and processed refunds. Pass the visitor id in the transaction metadata when initializing a payment or opening Paystack Popup.",
  fields: [
    {
      key: "secretKey",
      label: "Secret key",
      type: "password",
      required: true,
      placeholder: "sk_live_...",
      secret: true,
      help: "Paystack signs webhooks with your secret key: Settings → API Keys & Webhooks. Use the live key for live mode (test events are signed with sk_test_…). Import history reads past transactions with it.",
    },
  ],
  events: ["charge.success", "refund.processed"],
  metadataHint: "metadata: { openrev_visitor_id, openrev_session_id }",

  marksTests: true,

  async verify(req: WebhookRequest, config) {
    return verifyHmacSignature({
      algorithm: "sha512",
      secret: config.secretKey,
      data: req.rawBody,
      signature: req.headers.get("x-paystack-signature"),
      encoding: "hex",
    });
  },

  async parse(req: WebhookRequest) {
    const event = parseJson<Obj>(req.rawBody);
    if (!event) return { payments: [], ignored: "invalid JSON" };
    return { ...parsePaystackEvent(event), test: event.data?.domain === "test" };
  },

  async importHistory(config, cursor): Promise<ImportPage> {
    const key = config.secretKey;
    if (!key) throw new Error("The Paystack secret key is required to import past transactions.");
    // cursor format: "<phase>:<page>" where phase is transactions | refunds; pages count from 1
    const [phase = "transactions", pageStr] = (cursor ?? "transactions:1").split(":");
    if (phase !== "transactions" && phase !== "refunds") throw new Error("Invalid import cursor");
    const page = Math.max(1, Number(pageStr) || 1);
    const payments: NormalizedPayment[] = [];
    const list =
      phase === "transactions"
        ? await apiGet<Obj>("Paystack", `${API}/transaction?perPage=100&page=${page}&status=success`, key)
        : await apiGet<Obj>("Paystack", `${API}/refund?perPage=100&page=${page}`, key);
    const items: Obj[] = Array.isArray(list.data) ? list.data : [];
    for (const item of items) {
      if (phase === "transactions") {
        const p = chargePayment(item);
        if (p) payments.push({ ...p, test: item.domain === "test" });
        continue;
      }
      if (item.status && item.status !== "processed") continue;
      let tx = asObject(item.transaction);
      if (!tx?.reference && item.transaction) tx = (await apiGet<Obj>("Paystack", `${API}/transaction/${encodeURIComponent(String(item.transaction))}`, key)).data ?? null;
      // A charge refunded in full is reversed, so the successful transactions skipped it: import it before its refund.
      if (tx?.status === "reversed") {
        const original = chargePayment(tx);
        if (original) payments.push({ ...original, test: tx.domain === "test" });
      }
      const refund = { ...item, transaction_reference: tx?.reference, customer: item.customer ?? tx?.customer, metadata: item.metadata ?? tx?.metadata };
      const test = (item.domain ?? tx?.domain) === "test";
      payments.push(...parsePaystackEvent({ event: "refund.processed", data: refund }).payments.map((p) => ({ ...p, test })));
    }
    const pageCount = Number(list.meta?.pageCount) || page;
    let next: string | null = null;
    if (page < pageCount) next = `${phase}:${page + 1}`;
    else if (phase === "transactions") next = "refunds:1";
    return { payments, nextCursor: next };
  },
};
