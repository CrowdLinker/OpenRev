import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { CHANNELS } from "../src/server/lib/referrers";
import { ingestEvent } from "../src/server/services/ingest";
import { recordPayment } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { isAd } from "../src/shared/ads";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// "Google" is the name of its ads and of its search results: the channel tells them apart where one visit is named.

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

it("marks the channels of ads, and no others", () => {
  expect(CHANNELS.filter(isAd)).toEqual(["Paid Search", "Paid Social", "Display", "Paid Other"]);
  for (const none of [null, undefined, "", "paid search"]) expect(isAd(none)).toBe(false);
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("the channel in the realtime feed (%s)", (_name, makeDb) => {
  let app: ReturnType<typeof createApp>;
  let db: Database;
  let siteId = "";
  let owner = "";
  let member = "";
  let share = "";

  const call = async (path: string, init: { cookie?: string; key?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.cookie) headers.Cookie = init.cookie;
    if (init.key) headers.Authorization = `Bearer ${init.key}`;
    const res = await app.request(`http://openrev.test${path}`, { method: init.body ? "POST" : "GET", headers, body: init.body ? JSON.stringify(init.body) : undefined });
    return { status: res.status, json: (await res.json()) as Json, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const keyOf = async (cookie: string) => (await call("/api/account/tokens", { cookie, body: { name: "t" } })).json.key as string;
  const channels = (rows: Json[]) => rows.map((r) => `${r.source}: ${r.channel}`).sort();
  const BOTH = ["Google: Organic Search", "Google: Paid Search"];

  beforeAll(async () => {
    db = await makeDb();
    const rt = await testRuntime(db);
    app = createApp(() => rt);
    owner = (await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } })).cookie;
    siteId = (await call("/api/sites", { cookie: owner, body: { domain: "example.com", timezone: "UTC", currency: "USD" } })).json.site.id;
    const { url } = (await call(`/api/sites/${siteId}/invites`, { cookie: owner, body: { email: "member@example.com", role: "viewer" } })).json;
    member = (await call("/api/auth/signup", { body: { email: "member@example.com", password: "supersecret", invite: new URL(url).pathname.split("/").pop() } })).cookie;
    share = (await call(`/api/sites/${siteId}/share`, { cookie: owner, body: { enabled: true } })).json.share_token;
    const site = (await getSite(db, siteId))!;
    for (const [n, href] of [["1", "https://example.com/?gclid=abc"], ["2", "https://example.com/"]]) {
      const visitorId = `visitor-paid-000${n}`;
      await ingestEvent(rt, { type: "pageview", websiteId: siteId, href, referrer: "https://www.google.com/", visitorId, sessionId: `session-paid-000${n}` }, { ip: `1.2.3.${n}`, userAgent: CHROME, geo: { country: "CA" } });
      await recordPayment(rt, site, { provider: "stripe", transactionId: `pi_${n}`, type: "new", amount: 4900, currency: "USD", visitorId });
    }
  }, 60_000);
  afterAll(() => db.close?.());

  it("is in visits, events and payments, in the dashboard, the API and over MCP", async () => {
    const live = (await call(`/api/sites/${siteId}/stats/realtime`, { cookie: owner })).json;
    for (const part of ["sessions", "events", "payments"]) expect(channels(live[part]), part).toEqual(BOTH);
    const key = await keyOf(owner);
    const v1 = (await call(`/api/v1/analytics/realtime?websiteId=${siteId}`, { key })).json.data;
    for (const part of ["sessions", "recent_events", "recent_payments"]) expect(channels(v1[part]), part).toEqual(BOTH);
    const mcp = (await call("/mcp", { key, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_realtime", arguments: { websiteId: siteId } } } })).json.result;
    expect(channels(JSON.parse(mcp.content[0].text).recent_payments)).toEqual(BOTH);
  });

  it("gives no payments to a member without revenue", async () => {
    const live = (await call(`/api/sites/${siteId}/stats/realtime`, { cookie: member })).json;
    expect(live).not.toHaveProperty("payments");
    expect(channels(live.sessions)).toEqual(BOTH);
    expect((await call(`/api/v1/analytics/realtime?websiteId=${siteId}`, { key: await keyOf(member) })).json.data).not.toHaveProperty("recent_payments");
  });

  it("isn't in the events and payments of a share link, which stay as they were", async () => {
    const live = (await call(`/api/share/${share}/stats/realtime`)).json;
    expect([live.events.length, live.payments.length]).toEqual([2, 2]);
    for (const row of [...live.events, ...live.payments]) {
      expect(row.source).toBe("Google");
      expect(row).not.toHaveProperty("channel");
    }
  });
});
