import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { decryptString } from "../src/server/lib/crypto";
import { getProvider } from "../src/server/providers";
import { withoutKeys } from "../src/server/providers/util";
import { digestMessage } from "../src/server/services/alerts";
import { addressProblem } from "../src/server/services/one-key";
import { getSite } from "../src/server/services/sites";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { ALL, FakeStripe, sale, signed } from "./providers/fake-stripe";

const BASE = "https://stats.example.com";
const LIVE = "rk_live_AbCdEfGh1234KeyEnd";
const OTHER = "rk_live_Zz9Zz9Zz9Zz98765";
const TEST = "rk_test_AbCdEfGh1234KeyEnd";
const EVENTS = getProvider("stripe")!.events;

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

/* eslint-disable @typescript-eslint/no-explicit-any */
describe.each(DATABASES)("connecting with one key (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let owner = "";
  let siteId = "";
  let stripe: FakeStripe;
  let n = 0;
  const work: Promise<unknown>[] = [];
  const logged: string[] = [];

  const call = async (path: string, init: { method?: string; body?: unknown; raw?: string; headers?: Record<string, string>; cookie?: string; base?: string } = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await app.request((init.base ?? BASE) + path, {
      method: init.method ?? (body === undefined ? "GET" : "POST"),
      headers: { "Content-Type": "application/json", Cookie: init.cookie ?? owner, ...init.headers },
      body,
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const at = (path = "") => `/api/sites/${siteId}/integrations${path}`;
  /** With `null` for the key that's stored already. */
  const connect = (key: string | null = LIVE, extra: object = {}, init: object = {}) => call(at("/one-key"), { body: { provider: "stripe", ...(key ? { key } : {}), ...extra }, ...init });
  const list = async () => (await call(at())).json.integrations as any[];
  const send = async (integrationId: string, secret: string, event: Record<string, unknown>) => {
    const { raw, headers } = await signed(secret, event);
    return call(`/api/webhooks/${integrationId}`, { raw, headers });
  };
  const payments = () => rt.db.all<{ transaction_id: string }>("SELECT transaction_id FROM payments WHERE site_id = ? ORDER BY transaction_id", [siteId]);
  /** The provider's last answer is kept for five minutes. */
  const later = () => rt.db.run("DELETE FROM instance WHERE key LIKE 'webhook-state:%'");
  const byHand = async (extra: object = {}) => {
    const i = (await call(at(), { body: { provider: "stripe", config: { webhookSecret: "whsec_hand" }, ...extra } })).json.integration;
    return { id: i.id as string, webhook: stripe.add({ url: `${BASE}/api/webhooks/${i.id}`, secret: "whsec_hand", enabled_events: ["checkout.session.completed"] }) };
  };

  beforeAll(async () => {
    rt = { ...(await testRuntime(await makeDb())), waitUntil: (p) => void work.push(p.catch(() => {})) };
    app = createApp(() => rt);
    owner = (await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } })).cookie;
  }, 60_000);
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    siteId = (await call("/api/sites", { body: { domain: `shop${++n}.example.com`, timezone: "UTC", currency: "USD" } })).json.site.id;
    stripe = new FakeStripe();
    stripe.keys = { [LIVE]: ALL, [TEST]: ALL };
    vi.stubGlobal("fetch", stripe.fetch);
    logged.length = 0;
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const line of logged) expect(line).not.toMatch(/AbCdEfGh|Zz9Zz9/);
  });

  it("makes the webhook with exactly the right events, and sales come in", async () => {
    const r = await connect();
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ test: false, existing: false, missing: [], others: [] });
    const i = r.json.integration;
    expect(stripe.webhooks).toHaveLength(1);
    expect(stripe.webhooks[0]).toMatchObject({ url: `${BASE}/api/webhooks/${i.id}`, enabled_events: EVENTS, api_version: "2025-03-31.basil" });
    expect(i.managed).toMatchObject({ unfinished: false, id: "we_1", test: false, has_key: true, moved: false, state: "on" });
    expect(i.missing).toEqual([]);
    expect((await send(i.id, "whsec_we_1", sale("a"))).json).toMatchObject({ received: true, payments: 1 });
    expect(await payments()).toEqual([{ transaction_id: "pi_a" }]);
  });

  it("never sends the key back, and stores it encrypted", async () => {
    const r = await connect();
    const seen = [r.text, JSON.stringify(await list()), (await call(`/api/sites/${siteId}/setup`)).text, (await call(`/api/sites/${siteId}`)).text];
    for (const text of seen) expect(text).not.toMatch(/AbCdEfGh|KeyEnd|whsec_we/);
    const row = (await rt.db.first<{ config: string }>("SELECT config FROM integrations WHERE site_id = ?", [siteId]))!;
    expect(row.config).not.toContain("rk_live");
    expect(JSON.parse(await decryptString("test-secret", row.config))).toMatchObject({ apiKey: LIVE, webhookSecret: "whsec_we_1" });
  });

  it.each([
    ["a full secret key", "sk_live_AbCdEfGh1234KeyEnd", /full access/],
    ["a publishable key", "pk_live_AbCdEfGh1234KeyEnd", /publishable/],
    ["a signing secret", "whsec_AbCdEfGh1234KeyEnd", /signing secret/],
    ["something else", "AbCdEfGh", /rk_live_/],
    ["nothing", "", /Paste a Stripe key/],
  ])("refuses %s without asking Stripe", async (_what, key, why) => {
    const r = await connect(key);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(why);
    expect(r.text).not.toContain("AbCdEfGh");
    expect(stripe.calls).toEqual([]);
    expect(await list()).toEqual([]);
  });

  it("says what's wrong with a key, in its own words, and leaves nothing behind", async () => {
    stripe.keys = { [LIVE]: "expired", [TEST]: ["webhook_read"] };
    const wrong = await connect(OTHER);
    expect(wrong.json.error).toMatch(/doesn't accept this key/);
    const expired = await connect(LIVE);
    expect(expired.json.error).toMatch(/expired/);
    const reads = await connect(TEST);
    expect(reads.json.error).toMatch(/Webhook Endpoints: Write.*Edit the key in Stripe/);
    for (const r of [wrong, expired, reads]) {
      expect(r.status).toBe(400);
      expect(r.text).not.toMatch(/\*\*\*|AbCdEfGh|Zz9Zz9|rak_/);
    }
    expect(await list()).toEqual([]);
    expect(stripe.webhooks).toEqual([]);
  });

  it("connects without the permissions to read, and names them", async () => {
    stripe.keys[LIVE] = ["webhook_write", "checkout_session_read"];
    const r = await connect();
    expect(r.status).toBe(200);
    expect(r.json.missing).toEqual(["Invoices: Read", "Charges and Refunds: Read"]);
  });

  it("says when there's no room for another webhook", async () => {
    stripe.max = 1;
    stripe.add({ url: "https://other.example.com/hook" });
    const r = await connect();
    expect(r.json.error).toMatch(/no room for another webhook/);
    expect(stripe.webhooks).toHaveLength(1);
    expect(await list()).toEqual([]);
  });

  it("refuses an address that Stripe can't reach before it looks at the key", async () => {
    const http = await connect(LIVE, {}, { base: "http://stats.example.com" });
    expect(http.json.error).toMatch(/only send to https/);
    const local = await connect(LIVE, {}, { base: "http://localhost:3000" });
    expect(local.json.error).toMatch(/local address/);
    expect(stripe.calls).toEqual([]);
    expect((await call(at(), { base: "http://localhost:3000" })).json.address).toEqual({ url: "http://localhost:3000", problem: "local" });
  });

  it("uses the address the instance is known under, with its path", async () => {
    rt.config.publicUrl = "https://example.com/analytics";
    try {
      const { integration } = (await connect(LIVE, {}, { base: "http://10.0.0.5:3000" })).json;
      expect(stripe.webhooks[0].url).toBe(`https://example.com/analytics/api/webhooks/${integration.id}`);
    } finally {
      delete rt.config.publicUrl;
    }
  });

  it("makes one webhook when Connect is pressed twice, or in two tabs", async () => {
    const [a, b] = await Promise.all([connect(), connect()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json.integration.id).toBe(b.json.integration.id);
    expect([a.json.existing, b.json.existing].sort()).toEqual([false, true]);
    expect(stripe.webhooks).toHaveLength(1);
    // Another key of the same account finds it as well.
    stripe.keys[OTHER] = ALL;
    expect((await connect(OTHER)).json).toMatchObject({ existing: true, integration: { id: a.json.integration.id } });
    expect(stripe.webhooks).toHaveLength(1);
    expect(await list()).toHaveLength(1);
  });

  it("takes over the turn of a request that was cut off", async () => {
    await rt.db.run("INSERT INTO instance (key, value) VALUES (?, ?)", [`one-key:${siteId}`, `${Date.now() - 1}:gone`]);
    expect((await connect()).status).toBe(200);
    expect(await rt.db.first("SELECT value FROM instance WHERE key = ?", [`one-key:${siteId}`])).toBeNull();
  });

  it("finds a webhook whose answer never came, and makes no second one", async () => {
    stripe.after = (what) => {
      if (what === "POST webhook_endpoints") throw new Error("connection lost");
    };
    const lost = await connect();
    expect(lost.status).toBe(400);
    expect(lost.json.error).toMatch(/Try again/);
    expect(stripe.webhooks).toHaveLength(1);
    const [half] = await list();
    expect(half.managed).toMatchObject({ unfinished: true, has_key: true });
    expect((await call(`/api/sites/${siteId}/setup`)).json.steps[2]).toMatchObject({ state: "problem", reason: "unfinished" });
    // Its events are refused for now, so Stripe sends them again.
    expect((await send(half.id, "whsec_we_1", sale("early"))).status).toBe(401);
    stripe.after = () => {};
    const again = await connect(null, { integration_id: half.id });
    expect(again.status).toBe(200);
    expect(again.json.integration).toMatchObject({ id: half.id, last_error: null, managed: { unfinished: false, id: "we_2" } });
    expect(stripe.webhooks.map((w) => w.id)).toEqual(["we_2"]);
    expect((await send(half.id, "whsec_we_2", sale("early"))).json.payments).toBe(1);
  });

  it("finds it from the start too, and disconnecting removes it", async () => {
    stripe.after = (what) => {
      if (what === "POST webhook_endpoints") throw new Error("connection lost");
    };
    await connect();
    await connect();
    expect(await list()).toHaveLength(1);
    expect(stripe.webhooks).toHaveLength(1);
    const [half] = await list();
    expect((await call(at(`/${half.id}`), { method: "DELETE" })).json).toEqual({ ok: true, webhook_left: null });
    expect(stripe.webhooks).toEqual([]);
  });

  it("finds a webhook that turns up only after the next try", async () => {
    // Stripe got the request, but carries it out late.
    let late: (() => void) | null = null;
    stripe.before = (what) => {
      if (what !== "POST webhook_endpoints" || late) return;
      const marker = {};
      late = () => stripe.add({ url: `${BASE}/api/webhooks/x`, metadata: marker });
      throw new Error("timeout");
    };
    await connect();
    const row = (await rt.db.first<{ id: string; config: string }>("SELECT id, config FROM integrations WHERE site_id = ?", [siteId]))!;
    const { pending } = JSON.parse(JSON.parse(await decryptString("test-secret", row.config)).managed);
    expect((await connect()).status).toBe(200);
    stripe.add({ url: `${BASE}/api/webhooks/${row.id}`, metadata: { openrev_setup: pending[0].marker } });
    await later();
    await call(at(`/${row.id}/check`), { method: "POST" });
    expect(stripe.webhooks.map((w) => w.id)).toEqual(["we_1"]);
  });

  it("deletes the webhook again when its secret couldn't be saved", async () => {
    const run = rt.db.run.bind(rt.db);
    stripe.after = (what) => {
      if (what === "POST webhook_endpoints")
        rt.db.run = async (sql, params) => {
          if (sql.startsWith("UPDATE integrations")) throw new Error("disk full");
          return run(sql, params);
        };
    };
    try {
      expect((await connect()).status).toBe(500);
    } finally {
      rt.db.run = run;
      stripe.after = () => {};
    }
    expect(stripe.webhooks).toEqual([]);
    expect((await connect()).status).toBe(200);
    expect(stripe.webhooks).toHaveLength(1);
    expect(await list()).toHaveLength(1);
  });

  it("says when Stripe is slow or down, and stores nothing if that's before the webhook", async () => {
    stripe.before = () => new Response("Bad gateway", { status: 502 });
    expect((await connect()).json.error).toMatch(/Stripe didn't answer/);
    stripe.before = () => new Response("{}", { status: 429 });
    expect((await connect()).json.error).toMatch(/too many requests/);
    stripe.before = () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    };
    expect((await connect()).json.error).toMatch(/Stripe didn't answer/);
    expect(await list()).toEqual([]);
  });

  it("goes over from by hand without losing or doubling a sale", async () => {
    const hand = await byHand();
    await send(hand.id, "whsec_hand", sale("before"));
    const r = await connect();
    expect(r.json).toMatchObject({ existing: true, integration: { id: hand.id, managed: { id: "we_2" } }, others: [{ id: "we_1" }] });
    // The old webhook isn't touched, and both send now.
    expect(stripe.webhooks.map((w) => [w.id, w.status, w.enabled_events.length])).toEqual([["we_1", "enabled", 1], ["we_2", "enabled", EVENTS.length]]);
    for (const secret of ["whsec_hand", "whsec_we_2"]) expect((await send(hand.id, secret, sale("both"))).status).toBe(200);
    expect(await payments()).toEqual([{ transaction_id: "pi_before" }, { transaction_id: "pi_both" }]);
    expect((await list())[0].last_error).toBeNull();
    // A secret that was never ours is still refused.
    expect((await send(hand.id, "whsec_else", sale("fake"))).status).toBe(401);
  });

  it("counts a trial once when both webhooks tell of it", async () => {
    const hand = await byHand();
    const now = Date.now();
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, 'visitor-1234', ?, ?, 1)", [siteId, now, now]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, 'visitor-1234', ?, ?, 'Direct')", [`s-${siteId}`, siteId, now, now]);
    const trial = (id: string, created: number) => ({ id, type: "customer.subscription.created", created: Math.floor(created / 1000), livemode: true, data: { object: { status: "trialing", metadata: { openrev_visitor_id: "visitor-1234" } } } });
    await connect();
    const goals = async () => Number((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE site_id = ? AND type = 'goal'", [siteId]))!.n);
    // Only the old webhook existed then.
    await send(hand.id, "whsec_hand", trial("evt_1", now - 60_000));
    expect(await goals()).toBe(1);
    const both = trial("evt_2", Date.now() + 1000);
    await send(hand.id, "whsec_hand", both);
    await send(hand.id, "whsec_we_2", both);
    expect(await goals()).toBe(2);
  });

  it("gives a connection by hand its settings back when Stripe refuses", async () => {
    const hand = await byHand();
    stripe.keys[LIVE] = ["webhook_read"];
    expect((await connect()).status).toBe(400);
    const [i] = await list();
    expect(i).toMatchObject({ id: hand.id, managed: null, config: { apiKey: null } });
    expect((await send(hand.id, "whsec_hand", sale("still"))).json.payments).toBe(1);
  });

  it("never mixes test and live mode, or two accounts, in one connection", async () => {
    const hand = await byHand();
    await send(hand.id, "whsec_hand", sale("live"));
    // The webhook by hand is in live mode, so a key for test mode doesn't see it.
    expect((await connect(TEST, { integration_id: hand.id })).json.error).toMatch(/isn't in the Stripe account of this key \(test mode\)/);
    const test = (await connect(TEST)).json;
    expect(test).toMatchObject({ test: true, existing: false, integration: { test_mode: true, managed: { test: true } } });
    expect(test.integration.id).not.toBe(hand.id);
    expect((await connect(LIVE, { integration_id: test.integration.id })).json.error).toMatch(/for live mode, and this connection is for test mode/);
    // Nobody can say that a test key's sales are real.
    await call(at(`/${test.integration.id}`), { method: "PATCH", body: { test_mode: false } });
    const made = stripe.webhooks.find((w) => w.id === test.integration.managed.id)!;
    expect((await send(test.integration.id, made.secret, sale("test", { livemode: false }))).json).toMatchObject({ payments: 0, test_payments: 1 });
    expect(await payments()).toEqual([{ transaction_id: "pi_live" }]);
  });

  it("refuses the key of another account for a connection", async () => {
    const { integration } = (await connect()).json;
    const mine = stripe.webhooks;
    // The other account has no webhooks.
    stripe.keys[OTHER] = ALL;
    let other: FakeStripe["webhooks"] = [];
    const real = stripe.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const isOther = String((init.headers as Record<string, string>).Authorization).includes(OTHER);
      stripe.webhooks = isOther ? other : mine;
      const res = await real(url, init);
      if (isOther) other = stripe.webhooks;
      return res;
    });
    expect((await connect(OTHER, { integration_id: integration.id })).json.error).toMatch(/another Stripe account/);
    expect(other).toEqual([]);
    // Nor when OpenRev can't look any more: the webhook may well still be there.
    await call(at(`/${integration.id}/key`), { method: "DELETE" });
    expect((await connect(OTHER, { integration_id: integration.id })).json.error).toMatch(/isn't in the Stripe account of this key/);
    expect(other).toEqual([]);
    // As a connection of its own, it's fine.
    expect((await connect(OTHER)).json.existing).toBe(false);
    expect(await list()).toHaveLength(2);
  });

  it("refuses another key that can't look after the webhook", async () => {
    const { integration } = (await connect()).json;
    stripe.keys[OTHER] = ["webhook_read"];
    expect((await connect(OTHER, { integration_id: integration.id })).json.error).toMatch(/Webhook Endpoints/);
    stripe.keys = { [LIVE]: ALL };
    // The old key is still the one that's stored.
    expect((await connect(null, { integration_id: integration.id })).status).toBe(200);
  });

  it("clears up in the first account before an unfinished set-up gets the key of another one", async () => {
    stripe.keys[OTHER] = ALL;
    const accounts = { mine: stripe.webhooks, other: [] as FakeStripe["webhooks"] };
    const real = stripe.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const account = String((init.headers as Record<string, string>).Authorization).includes(OTHER) ? "other" : "mine";
      stripe.webhooks = accounts[account];
      try {
        return await real(url, init);
      } finally {
        accounts[account] = stripe.webhooks;
      }
    });
    stripe.after = (what) => {
      if (what === "POST webhook_endpoints") throw new Error("connection lost");
    };
    await connect();
    stripe.after = () => {};
    const [half] = await list();
    expect(accounts.mine).toHaveLength(1);
    // Without the first key, nobody could tell what's in that account.
    delete stripe.keys[LIVE];
    expect((await connect(OTHER, { integration_id: half.id })).json.error).toMatch(/Finish with that key first/);
    expect(accounts.other).toEqual([]);
    stripe.keys[LIVE] = ALL;
    expect((await connect(OTHER, { integration_id: half.id })).status).toBe(200);
    expect(accounts.mine).toEqual([]);
    expect(accounts.other).toHaveLength(1);
  });

  it("takes no other key while the first account may still make the webhook", async () => {
    stripe.keys[OTHER] = ALL;
    stripe.before = (what) => {
      if (what === "POST webhook_endpoints") throw new Error("timeout");
    };
    await connect();
    stripe.before = () => {};
    const [half] = await list();
    expect((await connect(OTHER, { integration_id: half.id })).json.error).toMatch(/may still turn up there/);
    expect(stripe.webhooks).toEqual([]);
    // With the first key it goes on, and then another key of the same account is fine.
    expect((await connect(null, { integration_id: half.id })).status).toBe(200);
    expect((await connect(OTHER, { integration_id: half.id })).status).toBe(200);
  });

  it("says when disconnecting that a webhook may still turn up", async () => {
    stripe.before = (what) => {
      if (what === "POST webhook_endpoints") throw new Error("timeout");
    };
    await connect();
    const [half] = await list();
    expect((await call(at(`/${half.id}`), { method: "DELETE" })).json.webhook_left).toMatchObject({ provider: "Stripe", id: null, why: expect.stringMatching(/may still turn up/) });
    expect(await list()).toEqual([]);
  });

  it("removes the key and keeps the webhook working", async () => {
    const { integration } = (await connect()).json;
    const r = await call(at(`/${integration.id}/key`), { method: "DELETE" });
    expect(r.json.integration).toMatchObject({ config: { apiKey: null }, managed: { has_key: false, id: "we_1" } });
    expect((await send(integration.id, "whsec_we_1", sale("after"))).json.payments).toBe(1);
    expect((await call(at(`/${integration.id}/import`), { body: {} })).json.error).toMatch(/API key is required/);
    const gone = await call(at(`/${integration.id}`), { method: "DELETE" });
    expect(gone.json.webhook_left).toMatchObject({ provider: "Stripe", id: "we_1", webhooksPage: "https://dashboard.stripe.com/webhooks" });
    expect(await list()).toEqual([]);
  });

  it("keeps the key while a webhook may still turn up", async () => {
    stripe.before = (what) => {
      if (what === "POST webhook_endpoints") throw new Error("timeout");
    };
    const hand = await byHand();
    expect((await connect(LIVE, { integration_id: hand.id })).status).toBe(400);
    stripe.before = () => {};
    expect((await connect(null, { integration_id: hand.id })).status).toBe(200);
    const refused = await call(at(`/${hand.id}/key`), { method: "DELETE" });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/may still turn up there.*Try again in an hour, or disconnect/);
    expect((await list())[0].managed).toMatchObject({ has_key: true });
    // An hour later nothing can turn up any more.
    vi.useFakeTimers({ now: Date.now() + 61 * 60_000, toFake: ["Date"] });
    try {
      expect((await call(at(`/${hand.id}/key`), { method: "DELETE" })).json.integration.managed).toMatchObject({ has_key: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still says that the webhook stopped when the key is refused too", async () => {
    const { integration } = (await connect()).json;
    await send(integration.id, "whsec_we_1", sale("x"));
    const look = async () => {
      // Ten minutes ago, but not forgotten.
      const key = `webhook-state:${integration.id}`;
      const { value } = (await rt.db.first<{ value: string }>("SELECT value FROM instance WHERE key = ?", [key]))!;
      await rt.db.run("UPDATE instance SET value = ? WHERE key = ?", [JSON.stringify({ ...JSON.parse(value), at: Date.now() - 600_000 }), key]);
      await call(`/api/sites/${siteId}/setup`);
      await Promise.all(work.splice(0));
      return { step: (await call(`/api/sites/${siteId}/setup`)).json.steps[2], managed: (await list())[0].managed };
    };
    // The webhook works: the key alone is no reason to say that sales don't come in.
    stripe.keys[LIVE] = [];
    expect(await look()).toMatchObject({ step: { state: "done" }, managed: { state: "on", key_refused: true } });
    stripe.keys[LIVE] = ALL;
    expect((await look()).managed).toMatchObject({ state: "on", key_refused: false });
    stripe.webhooks[0].status = "disabled";
    expect((await look()).managed).toMatchObject({ state: "off", key_refused: false });
    stripe.keys[LIVE] = [];
    expect(await look()).toMatchObject({ step: { state: "problem", reason: "switched_off" }, managed: { state: "off", key_refused: true } });
    const email = await digestMessage(rt, (await getSite(rt.db, siteId))!, "weekly", Date.now());
    expect(email.look!.map((l) => l.text)).toEqual(["Stripe switched the webhook off, so new sales don't come in."]);
    // An outage in between doesn't make the key good again.
    stripe.before = () => new Response("", { status: 500 });
    expect((await look()).managed).toMatchObject({ state: "off", key_refused: true });
    stripe.before = () => {};
    // A new key puts both right.
    stripe.keys[OTHER] = ALL;
    expect((await connect(OTHER, { integration_id: integration.id })).json.integration.managed).toMatchObject({ state: "on", key_refused: false });
    expect(stripe.webhooks.map((w) => w.status)).toEqual(["enabled"]);
  });

  it("removes only its own webhook when disconnected, and disconnects when it can't", async () => {
    const hand = await byHand();
    await connect();
    expect((await call(at(`/${hand.id}`), { method: "DELETE" })).json.webhook_left).toBeNull();
    expect(stripe.webhooks.map((w) => w.id)).toEqual(["we_1"]);

    const { integration } = (await connect()).json;
    stripe.keys = {};
    const r = await call(at(`/${integration.id}`), { method: "DELETE" });
    expect(r.json.webhook_left).toMatchObject({ id: integration.managed.id, url: integration.webhook_url, why: expect.stringMatching(/doesn't accept this key/) });
    expect(await list()).toEqual([]);
    expect(await rt.db.all("SELECT key FROM instance WHERE key LIKE ?", [`%${integration.id}`])).toEqual([]);
  });

  it("removes the webhooks of a website that's deleted", async () => {
    const { integration } = (await connect()).json;
    expect((await call(`/api/sites/${siteId}`, { method: "DELETE" })).json).toEqual({ ok: true, webhooks_left: [] });
    expect(stripe.webhooks).toEqual([]);
    expect(await rt.db.all("SELECT key FROM instance WHERE key LIKE ? OR key LIKE ?", [`%${integration.id}`, `one-key:${siteId}`])).toEqual([]);
  });

  it("can be disconnected while it imports", async () => {
    const { integration } = (await connect()).json;
    stripe.before = async (what) => {
      if (what !== "GET checkout/sessions") return;
      stripe.before = () => {};
      await call(at(`/${integration.id}`), { method: "DELETE" });
    };
    // The page that was being read is finished, and the next one isn't found.
    const first = await call(at(`/${integration.id}/import`), { body: {} });
    expect(first.status).toBe(200);
    expect((await call(at(`/${integration.id}/import`), { body: { cursor: first.json.nextCursor } })).status).toBe(404);
    expect(stripe.webhooks).toEqual([]);
  });

  it("tells waiting, working, switched off and deleted apart", async () => {
    const step = async () => {
      await later();
      await call(`/api/sites/${siteId}/setup`);
      await Promise.all(work.splice(0));
      return (await call(`/api/sites/${siteId}/setup`)).json.steps[2];
    };
    const { integration } = (await connect()).json;
    expect(await step()).toMatchObject({ state: "waiting", managed: true });
    await send(integration.id, "whsec_we_1", sale("x"));
    expect(await step()).toMatchObject({ state: "done" });
    stripe.webhooks[0].status = "disabled";
    expect(await step()).toMatchObject({ state: "problem", reason: "switched_off" });
    expect((await connect(null, { integration_id: integration.id })).json.integration.managed.state).toBe("on");
    expect(stripe.webhooks[0].status).toBe("enabled");
    stripe.webhooks = [];
    expect(await step()).toMatchObject({ state: "problem", reason: "deleted" });
    expect((await connect(null, { integration_id: integration.id })).status).toBe(200);
    expect(stripe.webhooks).toHaveLength(1);
    expect(await step()).toMatchObject({ state: "done" });
    // A provider that doesn't answer, or not with a list, says nothing new.
    for (const res of [new Response("", { status: 500 }), new Response("{}", { status: 404 }), Response.json({})]) {
      stripe.before = () => res.clone();
      expect(await step()).toMatchObject({ state: "done" });
    }
  });

  it("says in the weekly email what's wrong, without asking the provider for it", async () => {
    const look = async () => {
      const m = await digestMessage(rt, (await getSite(rt.db, siteId))!, "weekly", Date.now());
      await Promise.all(work.splice(0));
      return m.look!.map((l) => l.text);
    };
    const see = async () => {
      await later();
      await call(`/api/sites/${siteId}/setup`);
      await Promise.all(work.splice(0));
    };
    await connect();
    stripe.webhooks[0].status = "disabled";
    await see();
    await later();
    const asked = stripe.calls.length;
    expect(await look()).toEqual([]);
    expect(stripe.calls.length).toBe(asked);
    await see();
    expect(await look()).toEqual(["Stripe switched the webhook off, so new sales don't come in."]);
    stripe.webhooks = [];
    await see();
    expect(await look()).toEqual(["The webhook that OpenRev made was deleted in Stripe, so new sales don't come in."]);
  });

  it("adds events that a new release needs, only to its own webhook, and shows them", async () => {
    const provider = getProvider("stripe")!;
    const before = provider.events;
    try {
      provider.events = before.filter((e) => e !== "invoice_payment.paid");
      const hand = await byHand();
      const { integration } = (await connect()).json;
      provider.events = before;
      await later();
      const r = await call(at(`/${hand.id}/check`), { method: "POST" });
      expect(r.json.integration.managed).toMatchObject({ added: { events: ["invoice_payment.paid"] }, lacks: [] });
      expect(new Set(stripe.webhooks.find((w) => w.id === integration.managed.id)!.enabled_events)).toEqual(new Set(before));
      expect(stripe.webhooks.find((w) => w.id === hand.webhook.id)!.enabled_events).toEqual(["checkout.session.completed"]);
      // What someone took off at Stripe is reported, not put back.
      const own = stripe.webhooks.find((w) => w.id === integration.managed.id)!;
      own.enabled_events = own.enabled_events.filter((e) => e !== "charge.refunded");
      await later();
      expect((await call(at(`/${hand.id}/check`), { method: "POST" })).json.integration.managed.lacks).toEqual(["charge.refunded"]);
      expect(own.enabled_events).not.toContain("charge.refunded");
      await connect(null, { integration_id: hand.id });
      expect(stripe.webhooks.find((w) => w.id === own.id)!.enabled_events).toContain("charge.refunded");
    } finally {
      provider.events = before;
    }
  });

  it("moves the webhook to a new address when it's asked to", async () => {
    const { integration } = (await connect()).json;
    const base = "https://new.example.com";
    expect((await call(at(), { base })).json.integrations[0].managed.moved).toBe(true);
    expect(stripe.webhooks[0].url).toContain(BASE);
    const r = await connect(null, { integration_id: integration.id }, { base });
    expect(r.json.integration.managed.moved).toBe(false);
    expect(stripe.webhooks).toMatchObject([{ id: "we_1", url: `${base}/api/webhooks/${integration.id}` }]);
  });

  it("keeps the settings that belong to the key, and a webhook that's made meanwhile", async () => {
    const { integration } = (await connect()).json;
    const patch = (config: object) => call(at(`/${integration.id}`), { method: "PATCH", body: { config } });
    expect((await patch({ apiKey: OTHER })).status).toBe(400);
    expect((await patch({ apiKey: "" })).status).toBe(400);
    expect((await patch(integration.config)).status).toBe(200);
    expect((await send(integration.id, "whsec_we_1", sale("x"))).status).toBe(200);
  });

  /** Runs something right after the first time a row is read this way. */
  const afterRead = (sql: string, then: () => Promise<unknown>) => {
    const first = rt.db.first.bind(rt.db);
    const spy = vi.spyOn(rt.db, "first").mockImplementation(async (q: string, params?: unknown[]) => {
      const row = await first(q, params as never);
      if (q === sql) {
        spy.mockRestore();
        await then();
      }
      return row as never;
    });
  };

  it("doesn't let another change undo that a key is for test mode", async () => {
    const hand = await byHand();
    afterRead("SELECT * FROM integrations WHERE id = ? AND site_id = ?", async () => expect((await connect(TEST, { integration_id: hand.id })).status).toBe(200));
    expect((await call(at(`/${hand.id}`), { method: "PATCH", body: { name: "Shop" } })).status).toBe(409);
    expect((await list())[0]).toMatchObject({ test_mode: true, managed: { test: true } });
    expect((await call(at(`/${hand.id}`), { method: "PATCH", body: { name: "Shop" } })).json.integration).toMatchObject({ name: "Shop", test_mode: true });
  });

  it("doesn't undo that someone says the connection is for test mode while it connects", async () => {
    const { integration } = (await connect()).json;
    const patch = (test_mode: boolean) => call(at(`/${integration.id}`), { method: "PATCH", body: { test_mode } });
    let changed = 0;
    stripe.before = async (what) => {
      if (what.startsWith("GET webhook_endpoints") && !changed++) expect((await patch(true)).status).toBe(200);
    };
    expect((await connect(null, { integration_id: integration.id })).status).toBe(409);
    expect((await list())[0].test_mode).toBe(true);
    expect((await connect(null, { integration_id: integration.id })).status).toBe(200);
    expect((await list())[0].test_mode).toBe(true);
    expect(stripe.webhooks).toHaveLength(1);
  });

  it("gives the old settings back after a refusal, and leaves test mode as someone just set it", async () => {
    const hand = await byHand();
    const refuse = (then: () => Promise<unknown>) => {
      stripe.before = async (what) => {
        if (what !== "POST webhook_endpoints") return;
        await then();
        return Response.json({ error: { message: "The provided key does not have the required permissions for this endpoint. Having the 'rak_webhook_write' permission would allow this request to continue." } }, { status: 403 });
      };
    };
    const patch = () => call(at(`/${hand.id}`), { method: "PATCH", body: { test_mode: true } });
    // Nobody changed anything: also the test mode of the refused key is gone.
    refuse(async () => {});
    expect((await connect(TEST, { integration_id: hand.id })).status).toBe(400);
    expect((await list())[0]).toMatchObject({ test_mode: false, managed: null, config: { apiKey: null } });
    refuse(async () => expect((await patch()).status).toBe(200));
    const r = await connect(LIVE, { integration_id: hand.id });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/permission|Webhook/);
    expect((await list())[0]).toMatchObject({ test_mode: true, managed: null, config: { apiKey: null } });
    expect((await send(hand.id, "whsec_hand", sale("still"))).json.received).toBe(true);
  });

  it("finishes at the next try when test mode was changed while the webhook was made", async () => {
    const hand = await byHand();
    let changed = 0;
    stripe.after = async (what) => {
      if (what === "POST webhook_endpoints" && !changed++) expect((await call(at(`/${hand.id}`), { method: "PATCH", body: { test_mode: true } })).status).toBe(200);
    };
    expect((await connect(LIVE, { integration_id: hand.id })).status).toBe(409);
    // Only the one by hand is left, and it still works.
    expect(stripe.webhooks.map((w) => w.id)).toEqual([hand.webhook.id]);
    expect((await send(hand.id, "whsec_hand", sale("still"))).json.received).toBe(true);
    expect((await list())[0]).toMatchObject({ test_mode: true, managed: { unfinished: true, has_key: true } });
    expect((await connect(null, { integration_id: hand.id })).status).toBe(200);
    expect((await list())[0]).toMatchObject({ test_mode: true, managed: { unfinished: false } });
    expect(stripe.webhooks).toHaveLength(2);
  });

  it("keeps a signing secret that's saved while it connects", async () => {
    const hand = await byHand();
    const all = rt.db.all.bind(rt.db);
    const spy = vi.spyOn(rt.db, "all").mockImplementation(async (q: string, params?: unknown[]) => {
      const rows = await all(q, params as never);
      if (q.includes("AND provider = ? ORDER BY created_at")) {
        spy.mockRestore();
        expect((await call(at(`/${hand.id}`), { method: "PATCH", body: { config: { webhookSecret: "whsec_newer" } } })).status).toBe(200);
      }
      return rows as never;
    });
    expect((await connect()).status).toBe(200);
    // The webhook made by hand sends with the newer one.
    expect((await send(hand.id, "whsec_newer", sale("kept"))).json.payments).toBe(1);
  });

  it("is only for the people who may connect a provider", async () => {
    const { integration } = (await connect()).json;
    const calls = stripe.calls.length;
    const invite = (await call(`/api/sites/${siteId}/invites`, { body: { email: `viewer${n}@example.com`, role: "viewer" } })).json;
    const token = invite.invite?.token ?? new URL(invite.url ?? invite.invite.url).searchParams.get("invite") ?? String(invite.url ?? invite.invite.url).split("/").pop();
    const viewer = (await call("/api/auth/signup", { body: { email: `viewer${n}@example.com`, password: "supersecret", invite: token }, cookie: "" })).cookie;
    expect(viewer).toContain("openrev_auth=");
    const key = (await call(`/api/sites/${siteId}/keys`, { body: { name: "k" } })).json.key;
    for (const as of [{ cookie: viewer, status: 403 }, { cookie: "", status: 401 }, { cookie: "", headers: { Authorization: `Bearer ${key}` }, status: 401 }]) {
      const { status, ...init } = as;
      expect((await connect(LIVE, {}, init)).status).toBe(status);
      expect((await call(at(`/${integration.id}/check`), { method: "POST", ...init })).status).toBe(status);
      expect((await call(at(`/${integration.id}/key`), { method: "DELETE", ...init })).status).toBe(status);
      expect((await call(at(`/${integration.id}`), { method: "DELETE", ...init })).status).toBe(status);
    }
    expect(stripe.calls).toHaveLength(calls);
  });
});

describe("addresses and texts", () => {
  it("knows which addresses a provider can reach", () => {
    expect(addressProblem("https://stats.example.com/analytics")).toBeNull();
    expect(addressProblem("http://stats.example.com")).toBe("http");
    for (const a of ["http://localhost:3000", "https://localhost", "https://192.168.1.4", "https://openrev.local", "http://nas:3000"]) expect(addressProblem(a)).toBe("local");
  });

  it("takes keys out of what a provider says", () => {
    const said = withoutKeys(`Invalid API Key provided: rk_live_****KeyEnd or ${LIVE}, whsec_abc, and secret-token`, "secret-token");
    expect(said).toBe("Invalid API Key provided: [key] or [key], [key], and [key]");
  });
});
