import { onTestFinished, vi } from "vitest";
import { createApp } from "../../src/server/app";
import type { Database } from "../../src/server/db/types";
import type { PaymentRow } from "../../src/server/services/payments";
import { testRuntime } from "../helpers";
import { signHex, standardWebhookHeaders } from "./_helpers";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SECRET = "replay-signing-secret";

/** Signs a body the way each provider does, at the (mocked) current time. */
const SIGN: Record<string, (raw: string) => Promise<Record<string, string>>> = {
  stripe: async (raw) => {
    const t = Math.floor(Date.now() / 1000);
    return { "stripe-signature": `t=${t},v1=${await signHex("SHA-256", SECRET, `${t}.${raw}`)}` };
  },
  paddle: async (raw) => {
    const t = Math.floor(Date.now() / 1000);
    return { "paddle-signature": `ts=${t};h1=${await signHex("SHA-256", SECRET, `${t}:${raw}`)}` };
  },
  lemonsqueezy: async (raw) => ({ "x-signature": await signHex("SHA-256", SECRET, raw) }),
  creem: async (raw) => ({ "creem-signature": await signHex("SHA-256", SECRET, raw) }),
  revenuecat: async (raw) => {
    const t = Math.floor(Date.now() / 1000);
    return { "x-revenuecat-webhook-signature": `t=${t},v1=${await signHex("SHA-256", SECRET, `${t}.${raw}`)}` };
  },
  polar: async (raw) => standardWebhookHeaders(raw, new TextEncoder().encode(SECRET), { id: `msg_${await signHex("SHA-256", SECRET, raw)}` }),
};

/** Replays started so far. Each comes from its own address, since the app limits signups per address. */
let started = 0;

/**
 * Replays a provider's webhook payloads through the whole app (signed HTTP request → payments → MRR), with the clock
 * set to when things happened. Call `vi.useRealTimers()` after each test.
 */
export async function replay(provider: keyof typeof SIGN, makeDb: () => Promise<Database>, opts: { currency?: string; start: number }) {
  const at = (ms: number) => vi.setSystemTime(ms);
  vi.useFakeTimers({ toFake: ["Date"], now: opts.start });
  const ip = `10.0.${++started >> 8}.${started & 255}`;
  const rt = await testRuntime(await makeDb());
  // PostgreSQL only has so many connections, and every test file shares them.
  onTestFinished(async () => void (await rt.db.close?.()));
  const app = createApp(() => rt);
  let cookie = "";
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}, method = body === undefined ? "GET" : "POST") => {
    const raw = body === undefined || typeof body === "string" ? (body as string | undefined) : JSON.stringify(body);
    const res = await app.request(`http://openrev.test${path}`, {
      method,
      headers: { "User-Agent": UA, "Content-Type": "application/json", "X-Forwarded-For": ip, ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: raw,
    });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    const json = (await res.json().catch(() => null)) as Json;
    if (res.status >= 400) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
  await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
  const siteId = (await call("/api/sites", { domain: "shop.example.com", currency: opts.currency ?? "USD", timezone: "UTC" })).site.id as string;
  const integrationId = (await call(`/api/sites/${siteId}/integrations`, { provider, config: { webhookSecret: SECRET } })).integration.id as string;

  return {
    rt,
    siteId,
    at,
    /** A pageview by `visitorId` at `ms`. */
    async visit(ms: number, visitorId: string, sessionId: string, utmSource: string) {
      at(ms);
      await call("/api/events", { websiteId: siteId, type: "pageview", visitorId, sessionId, href: `https://shop.example.com/pricing?utm_source=${utmSource}` });
    },
    /** Delivers one event at `ms`. */
    async deliver(ms: number, event: object) {
      at(ms);
      const raw = JSON.stringify(event);
      return call(`/api/webhooks/${integrationId}`, raw, await SIGN[provider](raw));
    },
    /** Delivers a body with these headers, which may be signed wrong. */
    async raw(ms: number, body: string, headers: Record<string, string>) {
      at(ms);
      return call(`/api/webhooks/${integrationId}`, body, headers);
    },
    /** An identify call of the tracker, now. */
    identify: (visitorId: string, sessionId: string, userId: string) => call("/api/events", { websiteId: siteId, type: "identify", visitorId, sessionId, userId, href: "https://shop.example.com/" }),
    /** Changes the connection's settings. */
    configure: (config: Json) => call(`/api/sites/${siteId}/integrations/${integrationId}`, { config }, {}, "PATCH"),
    /** The connection as Settings shows it. */
    settings: async () => ((await call(`/api/sites/${siteId}/integrations`)).integrations as Json[]).find((i) => i.id === integrationId)!,
    /** Stored payments, with the utm_source each one is credited to (last touch). */
    payments: () =>
      rt.db.all<PaymentRow & { source: string | null }>(
        `SELECT p.*, s.utm_source AS source FROM payments p LEFT JOIN sessions s ON s.id = p.last_session_id AND s.site_id = p.site_id
          WHERE p.site_id = ? ORDER BY p.ts, p.transaction_id`,
        [siteId],
      ),
    /** The MRR report's summary for the 30 days up to `ms`. */
    async mrr(ms: number) {
      at(ms);
      // The clock may have moved past the sign-in's lifetime.
      cookie = "";
      await call("/api/auth/login", { email: "owner@example.com", password: "supersecret" });
      return (await call(`/api/sites/${siteId}/stats/mrr?period=30d`)).summary as Json;
    },
  };
}
