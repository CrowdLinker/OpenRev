import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { getProvider } from "../src/server/providers";
import { decryptString, hmacHex } from "../src/server/lib/crypto";
import { testRuntime } from "./helpers";
import { standardWebhookHeaders } from "./providers/_helpers";
import { FakeDodo, FakePaddle, FakePolar, type FakeApi, type FakeHook } from "./providers/fake-api";

/** What every provider with one key has to do. tests/one-key.test.ts has the shared part in depth, with Stripe. */
interface Case {
  id: string;
  name: string;
  api: () => FakeApi;
  live: string;
  test: string;
  /** Another key of the right kind. */
  other: string;
  /** What a key can do: all of it, only what's required, and nothing that helps. */
  all: string[];
  least: string[];
  useless: string[];
  /** The labels that are named when they're missing. */
  requiredLabel: string;
  optionalLabels: string[];
  /** Keys of the wrong kind, and why. */
  wrong: [string, RegExp][];
  /** What its test mode is called in a sentence. */
  testName: string;
  /** Signed headers and body of a sale and of a trial that begins. */
  sale: (h: FakeHook, id: string) => Promise<{ body: string; headers: Record<string, string> }>;
  /** Left out when it tells of no trials. */
  trial?: (h: FakeHook, visitorId: string, at: number) => Promise<{ body: string; headers: Record<string, string> }>;
  transaction: (id: string) => string;
  /** What our webhook's address ends with. */
  suffix?: string;
}

const standard = async (secret: string, event: object) => {
  const body = JSON.stringify(event);
  return { body, headers: await standardWebhookHeaders(body, Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0))) };
};

const paddleSigned = async (secret: string, event: object) => {
  const body = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  return { body, headers: { "paddle-signature": `ts=${ts};h1=${await hmacHex("SHA-256", secret, `${ts}:${body}`)}` } };
};

const CASES: Case[] = [
  {
    id: "polar",
    name: "Polar",
    api: () => new FakePolar(),
    live: "polar_oat_LiveAbCdEfGh123",
    test: "polar_oat_TestAbCdEfGh123",
    other: "polar_oat_OtherAbCdEfGh",
    all: ["webhooks:write", "orders:read"],
    least: ["webhooks:write"],
    useless: ["webhooks:read"],
    requiredLabel: "webhooks:write",
    optionalLabels: ["orders:read"],
    wrong: [
      ["whsec_AbCdEfGh", /webhook's secret/],
      ["polar_pat_AbCdEfGh", /Polar organization.*polar_oat_/],
      ["AbCdEfGh", /polar_oat_/],
    ],
    testName: "the sandbox",
    sale: (h, id) => standard(h.secret, { type: "order.paid", timestamp: new Date().toISOString(), data: { id, paid: true, status: "paid", total_amount: 2900, currency: "usd", billing_reason: "purchase", created_at: new Date().toISOString() } }),
    trial: (h, visitorId, at) => standard(h.secret, { type: "subscription.created", timestamp: new Date(at).toISOString(), data: { status: "trialing", metadata: { openrev_visitor_id: visitorId } } }),
    transaction: (id) => id,
  },
  {
    id: "paddle",
    name: "Paddle",
    api: () => new FakePaddle(),
    // Shorter than real ones, so that nobody takes them for a leak.
    live: "pdl_live_apikey_AbCdEfGhLive",
    test: "pdl_sdbx_apikey_AbCdEfGhTest",
    other: "pdl_live_apikey_AbCdEfGhOther",
    all: ["notification_setting.write", "transaction.read", "adjustment.read", "customer.read"],
    least: ["notification_setting.write"],
    useless: ["notification_setting.read", "transaction.read"],
    requiredLabel: "Notification settings: Write",
    optionalLabels: ["Transactions: Read", "Adjustments: Read", "Customers: Read"],
    wrong: [
      ["pdl_ntfset_AbCdEfGh", /webhook's secret key/],
      ["live_AbCdEfGh", /client-side token/],
      ["a1".repeat(25), /full access/],
      ["AbCdEfGh", /pdl_live_apikey_/],
    ],
    testName: "the sandbox",
    sale: (h, id) => paddleSigned(h.secret, { event_type: "transaction.completed", occurred_at: new Date().toISOString(), data: { id: `txn_${id}`, status: "completed", origin: "web", currency_code: "USD", details: { totals: { grand_total: "2900" } }, billed_at: new Date().toISOString() } }),
    trial: (h, visitorId, at) => paddleSigned(h.secret, { event_type: "subscription.created", occurred_at: new Date(at).toISOString(), data: { status: "trialing", custom_data: { openrev_visitor_id: visitorId } } }),
    transaction: (id) => `txn_${id}`,
    suffix: "?by=openrev",
  },
  {
    id: "dodo",
    name: "Dodo Payments",
    api: () => new FakeDodo(),
    live: "dodo_live_AbCdEfGh.live12",
    test: "dodo_test_AbCdEfGh.test12",
    other: "dodo_live_AbCdEfGh.other1",
    all: ["webhooks:write", "payments:read", "refunds:read", "subscriptions:read"],
    least: ["webhooks:write"],
    useless: ["webhooks:read"],
    requiredLabel: "Webhooks: Write",
    optionalLabels: ["Payments: Read", "Refunds: Read", "Subscriptions: Read"],
    wrong: [
      ["whsec_AbCdEfGh", /signing secret/],
      ["AbCdEfGh.old", /dodo_live_ or dodo_test_/],
    ],
    testName: "test mode",
    sale: (h, id) => standard(h.secret, { type: "payment.succeeded", timestamp: new Date().toISOString(), data: { payment_id: `pay_${id}`, status: "succeeded", total_amount: 2900, currency: "USD", created_at: new Date().toISOString() } }),
    transaction: (id) => `pay_${id}`,
  },
];

const BASE = "https://stats.example.com";

/* eslint-disable @typescript-eslint/no-explicit-any */
describe.each(CASES)("one key for $name", (k) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";
  let api: FakeApi;
  let n = 0;
  const provider = getProvider(k.id)!;
  const url = (id: string) => `${BASE}/api/webhooks/${id}`;
  const ourUrl = (id: string) => url(id) + (k.suffix ?? "");

  const call = async (path: string, init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await app.request(BASE + path, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json", Cookie: cookie, ...init.headers }, body });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const at = (path = "") => `/api/sites/${siteId}/integrations${path}`;
  const connect = (key: string | undefined, extra: object = {}) => call(at("/one-key"), { body: { provider: k.id, key, ...extra } });
  const list = async () => (await call(at())).json.integrations as any[];
  const receive = (id: string, { body, headers }: { body: string; headers: Record<string, string> }) => call(`/api/webhooks/${id}`, { raw: body, headers });
  const sales = async () => (await rt.db.all<{ transaction_id: string }>("SELECT transaction_id FROM payments WHERE site_id = ? ORDER BY transaction_id", [siteId])).map((r) => r.transaction_id);
  const later = () => rt.db.run("DELETE FROM instance WHERE key LIKE 'webhook-state:%'");

  beforeAll(async () => {
    rt = await testRuntime();
    app = createApp(() => rt);
    cookie = (await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } })).cookie;
  });
  beforeEach(async () => {
    siteId = (await call("/api/sites", { body: { domain: `shop${++n}.example.com`, timezone: "UTC", currency: "USD" } })).json.site.id;
    api = k.api();
    api.keys = { [k.live]: { test: false, can: k.all }, [k.test]: { test: true, can: k.all } };
    vi.stubGlobal("fetch", api.fetch);
  });
  afterEach(() => void vi.unstubAllGlobals());

  it("makes the webhook with exactly the right events, and sales come in", async () => {
    const r = await connect(k.live);
    expect(r.json).toMatchObject({ test: false, existing: false, missing: [], others: [], integration: { missing: [], managed: { unfinished: false, state: "on", test: false } } });
    expect(api.hooks).toHaveLength(1);
    expect(api.hooks[0]).toMatchObject({ url: ourUrl(r.json.integration.id), test: false });
    expect(new Set(api.hooks[0].events)).toEqual(new Set(provider.events));
    expect((await receive(r.json.integration.id, await k.sale(api.hooks[0], "a"))).json).toMatchObject({ payments: 1 });
    expect(await sales()).toEqual([k.transaction("a")]);
  });

  it("keeps the key out of every answer, and encrypted", async () => {
    const r = await connect(k.live);
    for (const text of [r.text, JSON.stringify(await list())]) {
      expect(text).not.toContain(k.live.slice(-6));
      expect(text).not.toContain(api.hooks[0].secret);
    }
    const row = (await rt.db.first<{ config: string }>("SELECT config FROM integrations WHERE site_id = ?", [siteId]))!;
    expect(JSON.parse(await decryptString("test-secret", row.config))).toMatchObject({ [provider.oneKey!.field]: k.live, webhookSecret: api.hooks[0].secret });
  });

  it.each(k.wrong)("refuses %s without asking the provider", async (key, why) => {
    const r = await connect(key);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(why);
    expect(r.text).not.toContain("AbCdEfGh");
    expect(api.calls).toEqual([]);
  });

  it("says what's wrong with a key, and leaves nothing behind", async () => {
    const wrong = await connect(k.other);
    expect(wrong.json.error).toMatch(/doesn't accept this key/);
    api.keys[k.other] = { test: false, can: k.all, expired: true };
    expect((await connect(k.other)).json.error).toMatch(/expired/);
    api.keys[k.other] = { test: false, can: k.useless };
    const lacks = await connect(k.other);
    expect(lacks.json.error).toContain(k.requiredLabel);
    for (const r of [wrong, lacks]) expect(r.text).not.toContain(k.other);
    expect(await list()).toEqual([]);
    expect(api.hooks).toEqual([]);
  });

  it("connects without what's optional, and names it", async () => {
    api.keys[k.live].can = k.least;
    expect((await connect(k.live)).json).toMatchObject({ missing: k.optionalLabels, integration: { managed: { unfinished: false } } });
  });

  it("reads test or live from the key, and never mixes them", async () => {
    const test = (await connect(k.test)).json;
    expect(test).toMatchObject({ test: true, integration: { test_mode: true, managed: { test: true } } });
    expect(api.hooks[0].test).toBe(true);
    const refused = await connect(k.live, { integration_id: test.integration.id });
    expect(refused.json.error).toContain(`for live mode, and this connection is for ${k.testName}`);
    const live = (await connect(k.live)).json;
    expect(live.integration.id).not.toBe(test.integration.id);
    expect((await receive(test.integration.id, await k.sale(api.hooks[0], "t"))).json).toMatchObject({ test_payments: 1 });
    expect(await sales()).toEqual([]);
  });

  it("makes one webhook for two presses", async () => {
    const both = await Promise.all([connect(k.live), connect(k.live)]);
    expect(new Set(both.map((r) => r.json.integration.id)).size).toBe(1);
    expect(api.hooks).toHaveLength(1);
  });

  it("finds a webhook whose answer got lost", async () => {
    let posts = 0;
    api.after = (what) => {
      if (what.startsWith("POST") && !posts++) throw new Error("connection lost");
    };
    expect((await connect(k.live)).json.error).toMatch(/Try again/);
    expect(api.hooks).toHaveLength(1);
    const [half] = await list();
    expect(half.managed.unfinished).toBe(true);
    const lost = api.hooks[0].id;
    expect((await connect(undefined, { integration_id: half.id })).json.integration).toMatchObject({ id: half.id, managed: { unfinished: false } });
    expect(api.hooks).toHaveLength(1);
    expect(api.hooks[0].id).not.toBe(lost);
    expect((await receive(half.id, await k.sale(api.hooks[0], "a"))).json.payments).toBe(1);
  });

  it("says when there's no room for another webhook", async () => {
    if (api.max === Infinity) return;
    for (let i = 0; i < api.max; i++) api.add({ url: `https://other.example.com/${i}` });
    expect((await connect(k.live)).json.error).toMatch(/no room for another webhook/);
    expect(await list()).toEqual([]);
  });

  it("says when the provider is slow or down", async () => {
    api.before = () => new Response("<html>Bad gateway</html>", { status: 502 });
    expect((await connect(k.live)).json.error).toMatch(/didn't answer/);
    api.before = () => new Response("{}", { status: 429 });
    expect((await connect(k.live)).json.error).toMatch(/too many requests/);
    // Such as an address that no longer exists: that's not a list without webhooks.
    api.before = (what) => (what.startsWith("GET") ? Response.json({ error: "x" }, { status: 404 }) : undefined);
    expect((await connect(k.live)).status).toBe(400);
    expect(await list()).toEqual([]);
  });

  it("goes over from by hand without losing or doubling anything", async () => {
    const hand = (await call(at(), { body: { provider: k.id, config: { webhookSecret: "x" } } })).json.integration;
    const old = api.add({ url: url(hand.id), events: provider.events });
    await call(at(`/${hand.id}`), { method: "PATCH", body: { config: { webhookSecret: old.secret } } });
    expect((await receive(hand.id, await k.sale(old, "before"))).json.payments).toBe(1);
    const r = await connect(k.live);
    expect(r.json).toMatchObject({ existing: true, integration: { id: hand.id }, others: [{ id: old.id }] });
    expect(api.hooks).toHaveLength(2);
    const ours = api.hooks.find((h) => h !== old)!;
    for (const h of [old, ours]) expect((await receive(hand.id, await k.sale(h, "both"))).status).toBe(200);
    expect(await sales()).toEqual([k.transaction("before"), k.transaction("both")]);

    const now = Date.now();
    const visitor = "3f1c2a9e-1b2c-4d5e-8f90-123456789abc";
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, ?, ?, 1)", [siteId, visitor, now, now]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, ?, ?, ?, 'Direct')", [`s-${siteId}`, siteId, visitor, now, now]);
    for (const h of [old, ours]) if (k.trial) expect((await receive(hand.id, await k.trial(h, visitor, now + 1000))).status).toBe(200);
    if (k.trial) expect(await rt.db.first("SELECT COUNT(*) AS n FROM events WHERE site_id = ? AND type = 'goal'", [siteId])).toEqual({ n: 1 });

    await call(at(`/${hand.id}`), { method: "DELETE" });
    expect(api.hooks).toEqual([old]);
  });

  it("switches the webhook on again, puts events back and moves it", async () => {
    const { integration } = (await connect(k.live)).json;
    const hook = api.hooks[0];
    hook.enabled = false;
    hook.events = hook.events.slice(1);
    hook.url = `https://old.example.com/api/webhooks/${integration.id}`;
    await later();
    const seen = (await call(at(`/${integration.id}/check`), { method: "POST" })).json.integration.managed;
    expect(seen).toMatchObject({ state: "off", lacks: [provider.events[0]] });
    expect((await connect(undefined, { integration_id: integration.id })).status).toBe(200);
    expect(api.hooks).toHaveLength(1);
    expect(api.hooks[0]).toMatchObject({ id: hook.id, enabled: true, url: ourUrl(integration.id) });
    expect((await list())[0].managed).toMatchObject({ moved: false, state: "on", lacks: [] });
    expect(new Set(api.hooks[0].events)).toEqual(new Set(provider.events));
  });

  it("removes the key, disconnects, and says what's left", async () => {
    const { integration } = (await connect(k.live)).json;
    expect((await call(at(`/${integration.id}/key`), { method: "DELETE" })).json.integration.managed).toMatchObject({ has_key: false });
    expect((await receive(integration.id, await k.sale(api.hooks[0], "a"))).json.payments).toBe(1);
    expect((await call(at(`/${integration.id}`), { method: "DELETE" })).json.webhook_left).toMatchObject({ provider: k.name, id: api.hooks[0].id });
    api.hooks = [];
    const again = (await connect(k.live)).json.integration;
    expect((await call(at(`/${again.id}`), { method: "DELETE" })).json.webhook_left).toBeNull();
    expect(api.hooks).toEqual([]);
  });

  it("disconnects while the provider is down", async () => {
    const { integration } = (await connect(k.live)).json;
    api.before = () => new Response("", { status: 503 });
    expect((await call(at(`/${integration.id}`), { method: "DELETE" })).json.webhook_left).toMatchObject({ id: api.hooks[0].id, why: expect.stringMatching(/didn't answer/) });
    expect(await list()).toEqual([]);
  });
});

describe("Dodo Payments: what only it has", () => {
  const one = getProvider("dodo")!.oneKey!;
  const live = "dodo_live_AbCdEfGh.live12";
  const config = { apiKey: live, environment: "live" };
  let api: FakeDodo;
  beforeEach(() => {
    api = new FakeDodo();
    api.keys = { [live]: { test: false, can: ["webhooks:write"] } };
    vi.stubGlobal("fetch", api.fetch);
  });
  afterEach(() => void vi.unstubAllGlobals());

  it.each(["refunds:write", "payments:write", "subscriptions:write", "customers:write", "*"])("refuses a key with %s", async (scope) => {
    api.keys[live].can.push(scope);
    await expect(one.read(live)).rejects.toThrow(/OpenRev doesn't need that/);
  });

  it("says when the key only works from certain addresses", async () => {
    api.keys[live].can = ["ip"];
    await expect(one.read(live)).rejects.toThrow(/certain IP addresses/);
  });

  it("leaves no webhook behind when its secret can't be read", async () => {
    api.before = (what) => (what.endsWith("/secret") ? Response.json({ code: "INSUFFICIENT_PERMISSION" }, { status: 403 }) : undefined);
    const create = () => one.create(config, { url: "https://a.example.com", events: ["payment.succeeded"], marker: "m" });
    await expect(create()).rejects.toMatchObject({ problem: "down" });
    expect(api.hooks).toEqual([]);
    // When it can't be deleted either, the next set-up finds it by its marker.
    api.before = (what) => (what.endsWith("/secret") || what.startsWith("DELETE") ? new Response("", { status: 500 }) : undefined);
    await expect(create()).rejects.toMatchObject({ problem: "down" });
    expect(await one.list(config)).toMatchObject([{ marker: "m" }]);
  });

  it("takes a webhook without a list of events for one with all of them", async () => {
    api.add({ url: "https://a.example.com", events: [] });
    expect(await one.list(config)).toMatchObject([{ events: ["*"] }]);
  });
});

describe("Polar: products to count", () => {
  it("takes them along with the key, and checks them", async () => {
    const rt = await testRuntime();
    const app = createApp(() => rt);
    const api = new FakePolar();
    api.keys = { polar_oat_a: { test: false, can: ["webhooks:write", "orders:read"] } };
    vi.stubGlobal("fetch", api.fetch);
    const post = async (path: string, body: object, cookie = "") => {
      const res = await app.request(BASE + path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
      return { json: (await res.json()) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
    };
    const { cookie } = await post("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
    const id = (await post("/api/sites", { domain: "a.example.com", timezone: "UTC", currency: "USD" }, cookie)).json.site.id;
    const connect = (config: object) => post(`/api/sites/${id}/integrations/one-key`, { provider: "polar", key: "polar_oat_a", config }, cookie);
    expect((await connect({ productIds: "nope" })).json.error).toMatch(/not a Polar product id/);
    expect(api.calls).toEqual([]);
    // Nothing else can come in this way.
    const r = await connect({ productIds: "3F1C2A9E-1b2c-4d5e-8f90-123456789abc", environment: "sandbox", webhookSecret: "x" });
    expect(r.json.integration.config).toMatchObject({ productIds: "3f1c2a9e-1b2c-4d5e-8f90-123456789abc", environment: "production" });
    vi.unstubAllGlobals();
  });
});
