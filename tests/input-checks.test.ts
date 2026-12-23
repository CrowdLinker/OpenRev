import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Input that used to be read wrongly: LIKE wildcards in a "contains" filter, payment amounts that aren't amounts,
// MCP bodies that aren't requests, and sign-in fields that aren't text.

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const BASE = "http://openrev.test";

describe.each<[string, () => Promise<Database>]>([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
])("input checks (%s)", (_name, makeDb) => {
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let auth: Record<string, string> = {};
  let siteId = "";

  async function call(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { "User-Agent": UA, ...(cookie && !init.headers?.Authorization ? { Cookie: cookie } : {}), ...(init.headers ?? {}) };
    const body = init.body === undefined ? undefined : JSON.stringify(init.body);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await app.request(BASE + path, { method: init.method ?? (body !== undefined ? "POST" : "GET"), headers, body });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json };
  }

  const event = (visitor: string, data: Record<string, unknown>) =>
    call("/api/events", { body: { websiteId: siteId, visitorId: visitor, sessionId: visitor.replace("v", "s"), href: "https://example.com/pricing", ...data } });

  beforeAll(async () => {
    const rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret", name: "Owner" } });
    siteId = (await call("/api/sites", { body: { domain: "example.com" } })).json.site.id;
    auth = { Authorization: `Bearer ${(await call(`/api/sites/${siteId}/keys`, { body: { name: "backend" } })).json.key}` };
    for (const [visitor, goal] of [
      ["v1111111-aaaa", "checkout_started"],
      ["v2222222-bbbb", "checkoutxstarted"],
      ["v3333333-cccc", "plan_a"],
      ["v4444444-dddd", "planxa"],
    ]) {
      expect((await event(visitor, { type: "pageview" })).status).toBe(202);
      expect((await event(visitor, { type: "goal", name: goal })).status).toBe(202);
    }
  });

  it("matches % and _ in a contains filter as themselves", async () => {
    const visitors = async (op: string, value: string) =>
      (await call(`/api/v1/analytics/overview?period=today&filters=${encodeURIComponent(JSON.stringify([{ dim: "goal", op, values: [value] }]))}`, { headers: auth })).json.data.visitors;
    expect(await visitors("contains", "checkout")).toBe(2);
    expect(await visitors("contains", "checkout_started")).toBe(1);
    expect(await visitors("contains", "CHECKOUT_")).toBe(1);
    expect(await visitors("contains", "plan_a")).toBe(1);
    expect(await visitors("contains", "plan")).toBe(2);
    // A wildcard on its own matches nothing here, instead of everything.
    expect(await visitors("contains", "%")).toBe(0);
    expect(await visitors("contains", "\\")).toBe(0);
    expect(await visitors("not_contains", "checkout_started")).toBe(3);
  });

  it("refuses payment amounts that aren't amounts, and stores nothing", async () => {
    for (const amount of [null, true, [], {}, "", "abc", 1e15, 1e300, -1]) {
      const res = await call("/api/v1/payments", { headers: auth, body: { amount, currency: "USD", transaction_id: `bad_${JSON.stringify(amount)}` } });
      expect(res.status, JSON.stringify(amount)).toBe(422);
    }
    expect((await call("/api/v1/payments", { headers: auth, body: { amount: 5, currency: "USD", transaction_id: { a: 1 } } })).status).toBe(422);
    expect((await call("/api/v1/payments", { headers: auth, body: { amount: "29.99", currency: "USD", transaction_id: 1001 } })).status).toBe(201);
    expect((await call("/api/v1/payments", { headers: auth, body: { amount: 1_000_000_000, currency: "USD", transaction_id: "big" } })).status).toBe(201);
    const list = await call("/api/v1/payments?period=today", { headers: auth });
    expect(list.json.data.map((p: { transaction_id: string }) => p.transaction_id).sort()).toEqual(["1001", "big"]);
    // The reports still work with the largest amount in them.
    const overview = await call("/api/v1/analytics/overview?period=today", { headers: auth });
    expect(overview.status).toBe(200);
    expect(overview.json.data.revenue).toBe(100_000_002_999);
  });

  it("answers MCP bodies that aren't requests with Invalid Request", async () => {
    for (const body of [{}, null, 5, { jsonrpc: "2.0", id: 7 }, { jsonrpc: "2.0", id: 7, method: 3 }]) {
      const res = await call("/mcp", { headers: auth, body });
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(res.json.error.code).toBe(-32600);
    }
    const batch = await call("/mcp", { headers: auth, body: [1, { jsonrpc: "2.0", id: 2, method: "ping" }] });
    expect(batch.json).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });

  it("refuses sign-in and password fields that aren't text", async () => {
    expect((await call("/api/auth/login", { body: { email: { a: 1 }, password: "supersecret" } })).status).toBe(400);
    expect((await call("/api/auth/login", { body: { email: "owner@example.com", password: ["supersecret"] } })).status).toBe(400);
    expect((await call("/api/account/password", { body: { current: "supersecret", password: [1, 2, 3, 4, 5, 6, 7, 8] } })).status).toBe(400);
    expect((await call("/api/auth/login", { body: { email: "owner@example.com", password: "supersecret" } })).status).toBe(200);
  });
});
