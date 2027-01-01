/** Stripe's webhook endpoints API, as far as OpenRev uses it. No test calls the real one. */
import { hmacHex } from "../../src/server/lib/crypto";

export interface FakeWebhook {
  id: string;
  url: string;
  enabled_events: string[];
  status: "enabled" | "disabled";
  metadata: Record<string, string>;
  api_version: string | null;
  secret: string;
}
export interface Line {
  product: string | null;
  name?: string;
  amount?: number;
}
type Permission = "webhook_write" | "webhook_read" | "checkout_session_read" | "invoice_read" | "charge_read" | "product_read";
export const ALL: Permission[] = ["webhook_write", "checkout_session_read", "invoice_read", "charge_read"];

export class FakeStripe {
  webhooks: FakeWebhook[] = [];
  /** Per key: what it can do, or that it expired. Any other key is refused. */
  keys: Record<string, Permission[] | "expired"> = {};
  calls: string[] = [];
  /** Runs before each request is answered. May throw, for a connection that breaks, or return an answer. */
  before: (what: string) => Response | void | Promise<Response | void> = () => {};
  /** Runs after a request was carried out. A connection can break here too: Stripe did it, and nobody heard. */
  after: (what: string) => void | Promise<void> = () => {};
  max = 16;
  products: { id: string; name: string; active?: boolean }[] = [];
  /** What was sold, by the id of the checkout, invoice or charge. A product may be null: a price without one. */
  sessions: Record<string, { payment_intent?: string; lines: Line[]; [key: string]: unknown }> = {};
  invoices: Record<string, { lines: Line[]; [key: string]: unknown }> = {};
  charges: Record<string, Record<string, unknown>> = {};
  /** Lines per page. */
  page = 100;
  private n = 0;

  add(w: Partial<FakeWebhook> & { url: string }): FakeWebhook {
    const id = `we_${++this.n}`;
    const made: FakeWebhook = { id, enabled_events: ["*"], status: "enabled", metadata: {}, api_version: null, secret: `whsec_${id}`, ...w };
    this.webhooks.push(made);
    return made;
  }

  /** Stripe's own wording, which repeats a part of the key. */
  private error(status: number, key: string, code: string | null, message: string) {
    return Response.json({ error: { type: "invalid_request_error", code, message: `${message} (${key.slice(0, 8)}*****${key.slice(-4)}, ${key})` } }, { status });
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    if (url.host !== "api.stripe.com") throw new Error(`A test tried to reach ${url.host}`);
    const method = init.method ?? "GET";
    const what = `${method} ${url.pathname.replace("/v1/", "").replace(/we_\d+/, ":id")}`;
    this.calls.push(what);
    const early = await this.before(what);
    if (early) return early;
    const res = this.answer(method, url, init);
    await this.after(what);
    return res;
  };

  /** What OpenRev asks to find out what was sold. */
  private sold(path: string, url: URL, lacks: (p: Permission) => boolean, denied: (p: Permission) => Response, key: string): Response | null {
    const missing = () => this.error(404, key, "resource_missing", "No such object");
    const paged = <T extends { id: string }>(all: T[], size = this.page) => {
      const from = all.findIndex((x) => x.id === url.searchParams.get("starting_after")) + 1;
      return { object: "list", data: all.slice(from, from + size), has_more: all.length > from + size };
    };
    const lines = (of: Line[]) => of.map((l, n) => ({ id: `li_${n}`, description: l.name ?? null, amount: l.amount ?? 1000, price: { id: `price_${n}`, product: l.product } }));
    if (path === "products") return lacks("product_read") ? denied("product_read") : Response.json(paged(this.products.map((p) => ({ active: true, ...p }))));
    const [kind, id, rest] = path.replace("checkout/sessions", "checkout").split("/");
    if (kind === "products") {
      if (lacks("product_read")) return denied("product_read");
      const p = this.products.find((x) => x.id === decodeURIComponent(id));
      return p ? Response.json(p) : missing();
    }
    const permission = ({ checkout: "checkout_session_read", invoices: "invoice_read", charges: "charge_read" } as Record<string, Permission>)[kind];
    if (!permission) return null;
    if (lacks(permission)) return denied(permission);
    const from = { checkout: this.sessions, invoices: this.invoices, charges: this.charges }[kind as "checkout"] as Record<string, Record<string, unknown>>;
    if (id) {
      const one = from[id];
      if (!one) return missing();
      return Response.json(rest ? paged(lines(one.lines as Line[])) : { id, ...one });
    }
    const [intent, subscription] = [url.searchParams.get("payment_intent"), url.searchParams.get("subscription")];
    const all = Object.entries(from)
      .filter(([, o]) => (!intent || o.payment_intent === intent) && (!subscription || o.subscription === subscription))
      .map(([x, o]) => {
        const { lines: sold, ...shown } = o as { lines?: Line[] };
        const inside = { data: lines(sold ?? []).slice(0, 10), has_more: (sold?.length ?? 0) > 10 };
        return { id: x, livemode: true, ...shown, ...(kind === "invoices" ? { lines: inside } : {}), ...(url.searchParams.has("expand[]") ? { line_items: inside } : {}) };
      });
    return Response.json(paged(all));
  }

  private answer(method: string, url: URL, init: RequestInit): Response {
    const key = String((init.headers as Record<string, string>).Authorization).slice(7);
    const can = this.keys[key];
    if (!can) return this.error(401, key, null, "Invalid API Key provided");
    if (can === "expired") return this.error(401, key, "api_key_expired", "Expired API Key provided");
    const lacks = (p: Permission) => !can.includes(p) && !(p === "webhook_read" && can.includes("webhook_write"));
    const denied = (p: Permission) => this.error(403, key, null, `The provided key does not have the required permissions for this endpoint. Having the 'rak_${p}' permission would allow this request to continue.`);
    const path = url.pathname.replace("/v1/", "");
    const sold = this.sold(path, url, lacks, denied, key);
    if (sold) return sold;
    const read = ({ "checkout/sessions": "checkout_session_read", invoices: "invoice_read", charges: "charge_read" } as Record<string, Permission>)[path];
    if (read) return lacks(read) ? denied(read) : Response.json({ data: [], has_more: false });
    const test = key.startsWith("rk_test_");
    const shown = ({ secret: _secret, ...w }: FakeWebhook) => ({ object: "webhook_endpoint", livemode: !test, ...w });
    const mine = this.webhooks.filter((w) => (w.metadata.fake_mode ?? "live") === (test ? "test" : "live"));
    if (method === "GET") return lacks("webhook_read") ? denied("webhook_read") : Response.json({ data: mine.map(shown), has_more: false });
    if (lacks("webhook_write")) return denied("webhook_write");
    const form = new URLSearchParams(String(init.body ?? ""));
    if (method === "POST" && path === "webhook_endpoints") {
      if (mine.length >= this.max) return this.error(400, key, null, `You have reached the maximum of ${this.max} test webhook endpoints.`);
      const metadata: Record<string, string> = { openrev_setup: form.get("metadata[openrev_setup]")!, ...(test ? { fake_mode: "test" } : {}) };
      const made = this.add({ url: form.get("url")!, enabled_events: form.getAll("enabled_events[]"), api_version: form.get("api_version"), metadata });
      return Response.json({ ...shown(made), secret: made.secret });
    }
    const id = path.split("/")[1];
    const w = mine.find((x) => x.id === id);
    if (!w) return this.error(404, key, "resource_missing", "No such webhook endpoint");
    if (method === "DELETE") {
      this.webhooks = this.webhooks.filter((x) => x !== w);
      return Response.json({ id, deleted: true });
    }
    if (form.get("url")) w.url = form.get("url")!;
    if (form.has("disabled")) w.status = form.get("disabled") === "true" ? "disabled" : "enabled";
    if (form.has("enabled_events[]")) w.enabled_events = form.getAll("enabled_events[]");
    return Response.json(shown(w));
  }
}

/** A sale as Stripe sends it, signed with a webhook's secret. */
export async function signed(secret: string, event: Record<string, unknown>) {
  const raw = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  return { raw, headers: { "stripe-signature": `t=${t},v1=${await hmacHex("SHA-256", secret, `${t}.${raw}`)}` } };
}
export const sale = (id: string, extra: Record<string, unknown> = {}) => ({
  id: `evt_${id}`, type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), livemode: true,
  data: { object: { id: `cs_${id}`, mode: "payment", status: "complete", payment_status: "paid", amount_total: 2900, currency: "usd", payment_intent: `pi_${id}`, created: Math.floor(Date.now() / 1000) } },
  ...extra,
});
