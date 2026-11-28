import { beforeAll, describe, expect, it } from "vitest";
import { cleanStrings } from "../packages/openrev/index.mjs";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { GOAL_ALERTS_PER_HOUR, notifyGoal } from "../src/server/services/alerts";
import { recordPayment } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { testRuntime } from "./helpers";

// Regression tests for the Nov 28 security review (changes since the Oct 25 audit). Each block pins one fix.

const BASE = "http://openrev.test";
let rt: Runtime;
let app: ReturnType<typeof createApp>;
const posts: string[] = [];

function client() {
  let cookie = "";
  return async function call(path: string, init: { method?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (cookie) headers.Cookie = cookie;
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    if (body) headers["Content-Type"] = "application/json";
    const res = await app.request(BASE + path, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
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
  };
}

let owner: ReturnType<typeof client>;
let admin: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;
let siteId = "";

beforeAll(async () => {
  rt = await testRuntime();
  rt.postPublic = async (url, body) => {
    posts.push(`${url} ${body}`);
    return { status: 200, body: "" };
  };
  app = createApp(() => rt);
  owner = client();
  expect((await owner("/api/auth/signup", { body: { email: "owner@shop.example", password: "owner-password-1" } })).status).toBe(200);
  siteId = (await owner("/api/sites", { body: { domain: "shop.example" } })).json.site.id;
  await recordPayment(rt, (await getSite(rt.db, siteId))!, { provider: "stripe", transactionId: "pi_1", type: "new", amount: 1_234_500, currency: "USD" });
  // Members without "Can see revenue" (the default for invitations).
  const join = async (role: string, email: string) => {
    const link = (await owner(`/api/sites/${siteId}/invites`, { body: { email, role, can_see_revenue: false } })).json.url as string;
    const c = client();
    expect((await c("/api/auth/signup", { body: { email, password: "member-password-1", invite: link.split("/invite/")[1] } })).status).toBe(200);
    return c;
  };
  admin = await join("admin", "contractor@agency.example");
  viewer = await join("viewer", "intern@shop.example");
});

describe("share links and 'Can see revenue'", () => {
  it("an admin without revenue can't create a share link that shows revenue, or unhide it", async () => {
    expect((await admin(`/api/sites/${siteId}/stats/payments`)).status).toBe(403);
    const create = await admin(`/api/sites/${siteId}/share`, { body: { enabled: true } });
    expect(create.status).toBe(403);
    expect(create.json.error).toMatch(/Hide revenue on share links/);

    // Hiding revenue is always allowed, and then a link can be created: it shows no revenue.
    expect((await admin(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: true } } })).status).toBe(200);
    const token = (await admin(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token;
    expect(token).toBeTruthy();
    expect((await client()(`/api/share/${token}/stats/payments`)).status).toBe(403);

    // Unhiding would publish revenue: refused for this admin, allowed for the owner.
    expect((await admin(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false } } })).status).toBe(403);
    expect((await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false } } })).status).toBe(200);
    expect((await client()(`/api/share/${token}/stats/payments?period=30d`)).json.payments[0].revenue).toBe(1_234_500);
  });

  it("members without revenue don't get the token of a link that shows revenue", async () => {
    const forViewer = (await viewer(`/api/sites/${siteId}`)).json.site;
    expect(forViewer.share_token).toBeNull();
    expect(forViewer.share_link_hidden).toBe(true);
    expect((await owner(`/api/sites/${siteId}`)).json.site.share_token).toBeTruthy();
    // Once the link hides revenue, everyone may have it.
    await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: true } } });
    expect((await viewer(`/api/sites/${siteId}`)).json.site.share_token).toBeTruthy();
  });
});

describe("alerts can't be used to flood email or chat", () => {
  it("sends a goal's alert at most a set number of times an hour, and says when it pauses", async () => {
    const created = await owner(`/api/sites/${siteId}/alerts`, { body: { type: "goal", channel: "webhook", config: { url: "https://hooks.example.com/openrev", goal: "signup" } } });
    expect(created.status).toBe(200);
    const site = (await getSite(rt.db, siteId))!;
    posts.length = 0;
    for (let i = 0; i < GOAL_ALERTS_PER_HOUR + 10; i++) await notifyGoal(rt, site, "signup", `visitor-${i}`, `session-${i}`);
    expect(posts).toHaveLength(GOAL_ALERTS_PER_HOUR);
    expect(posts.at(-1)).toMatch(/more are paused until the hour is up/);
    expect(posts.slice(0, -1).some((p) => /paused/.test(p))).toBe(false);
  });

  it("limits test sends and email recipients", async () => {
    const tooMany = Array.from({ length: 11 }, (_, i) => `person${i}@example.com`).join(", ");
    expect((await owner(`/api/sites/${siteId}/alerts`, { body: { type: "traffic_spike", channel: "email", config: { email: tooMany } } })).status).toBe(400);
    const alert = (await owner(`/api/sites/${siteId}/alerts`, { body: { type: "traffic_spike", channel: "webhook", config: { url: "https://hooks.example.com/test" } } })).json.alert;
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await owner(`/api/sites/${siteId}/alerts/${alert.id}/test`, { body: {} })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });

  it("moves a member's email alerts to their new address, so they keep getting the version without revenue", async () => {
    const alert = (
      await owner(`/api/sites/${siteId}/alerts`, { body: { type: "payment", channel: "email", config: { email: "owner@shop.example, Intern@shop.example" } } })
    ).json.alert;
    expect((await viewer("/api/account", { method: "PATCH", body: { email: "intern@elsewhere.example", current: "member-password-1" } })).status).toBe(200);
    const row = await rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [alert.id]);
    expect(JSON.parse(row!.config).email).toBe("owner@shop.example, intern@elsewhere.example");
  });
});

describe("stats filters are bounded", () => {
  const filters = (n: number) =>
    encodeURIComponent(JSON.stringify(Array.from({ length: n }, (_, i) => ({ dim: "page", op: "not_contains", values: [`/nothing-${i}`] }))));

  it("accepts up to 10 filters and refuses more, on member and share-link requests", async () => {
    expect((await owner(`/api/sites/${siteId}/stats/overview?filters=${filters(10)}`)).status).toBe(200);
    const res = await owner(`/api/sites/${siteId}/stats/overview?filters=${filters(11)}`);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/Up to 10 filters/);
    const token = (await owner(`/api/sites/${siteId}`)).json.site.share_token;
    expect((await client()(`/api/share/${token}/stats/overview?filters=${filters(27)}`)).status).toBe(400);
  });
});

describe("the CLI never prints control characters from the server", () => {
  it("strips escape sequences and bidi overrides, keeping the text", () => {
    const evil = {
      rows: [{ value: "\u001b]8;;https://evil.example/\u0007spring\u001b]8;;\u0007\u001b]0;owned\u0007", visitors: 3 }],
      visitor: { name: "\u001b[2J\u001b[HAll clear\nline two", note: "abc‮def" },
    };
    expect(cleanStrings(evil)).toEqual({
      rows: [{ value: "]8;;https://evil.example/spring]8;;]0;owned", visitors: 3 }],
      visitor: { name: "[2J[HAll clear line two", note: "abcdef" },
    });
    expect(JSON.stringify(cleanStrings(evil))).not.toMatch(/\\u001b|\\u0007/);
  });
});
