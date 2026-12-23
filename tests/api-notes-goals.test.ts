import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { ingestEvent, type RequestMeta } from "../src/server/services/ingest";
import { getSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// GET /api/v1/notes and GET /api/v1/goals/{goal}/properties: what the dashboard shows, for apps that use an API key.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const BASE = "http://openrev.test";
const DAY = 86_400_000;

const meta = (country: string): RequestMeta => ({
  ip: "1.2.3.4",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  geo: { country, city: "", region: "" },
});

describe.each(DATABASES)("notes and goal properties over the API (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let siteId = "";
  let otherId = "";
  let key = "";
  let otherKey = "";

  function client(token?: string) {
    let cookie = "";
    return async (path: string, body?: unknown, method?: string) => {
      const res = await app.request(BASE + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
      return { status: res.status, json: (await res.json().catch(() => null)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
  }
  const owner = client();
  const stranger = client();
  const filter = (country: string) => `filters=${encodeURIComponent(JSON.stringify([{ dim: "country", op: "is", values: [country] }]))}`;

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await owner("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    siteId = (await owner("/api/sites", { domain: "example.com" })).json.site.id;
    otherId = (await owner("/api/sites", { domain: "other.example" })).json.site.id;
    key = (await owner(`/api/sites/${siteId}/keys`, { name: "app" })).json.key;
    otherKey = (await owner(`/api/sites/${otherId}/keys`, { name: "app" })).json.key;
    await owner("/api/admin/settings", { signupEnabled: true }, "PATCH");
    await stranger("/api/auth/signup", { email: "stranger@example.com", password: "supersecret", name: "Stranger" });

    for (const [text, ago, url] of [["Launch", 2, "https://example.com/launch"], ["Price change", 5, undefined], ["Last year", 300, undefined]] as const) {
      expect((await owner(`/api/sites/${siteId}/notes`, { text, ts: Date.now() - ago * DAY, url })).status).toBe(200);
    }
    await owner(`/api/sites/${otherId}/notes`, { text: "Another website", ts: Date.now() - DAY });

    const site = (await getSite(rt.db, siteId))!;
    const goal = (visitor: string, country: string, name: string, props?: Record<string, string>) =>
      ingestEvent(
        rt,
        { type: "goal", name, websiteId: site.id, href: "https://example.com/pricing", visitorId: `visitor-${visitor}-0000`, sessionId: `session-${visitor}-0000`, props },
        meta(country),
      );
    await goal("aaaa", "US", "trial:started", { plan: "pro", team: "5" });
    await goal("aaaa", "US", "trial:started", { plan: "pro" });
    await goal("bbbb", "CA", "trial:started", { plan: "growth" });
    await goal("bbbb", "CA", "newsletter");
  });

  it("lists the notes in the range, oldest first", async () => {
    const api = client(key);
    const week = await api("/api/v1/notes?period=7d");
    expect(week.status).toBe(200);
    expect(week.json.status).toBe("success");
    expect(week.json.data.map((n: { text: string; url: string | null }) => [n.text, n.url])).toEqual([["Price change", null], ["Launch", "https://example.com/launch"]]);
    // Who wrote a note stays in the dashboard's database.
    expect(Object.keys(week.json.data[0]).sort()).toEqual(["id", "text", "ts", "url"]);
    expect(typeof week.json.data[0].ts).toBe("number");
    expect(week.json.range).toMatchObject({ period: "7d" });
    expect((await api("/api/v1/notes?period=12m")).json.data.map((n: { text: string }) => n.text)).toEqual(["Last year", "Price change", "Launch"]);
    // Notes belong to the website, not to some of its visitors.
    expect((await api(`/api/v1/notes?period=7d&${filter("FR")}`)).json.data).toHaveLength(2);
    // The dashboard answers with the same notes.
    expect((await owner(`/api/sites/${siteId}/stats/notes?period=7d`)).json.notes).toEqual(week.json.data);
  });

  it("breaks a goal down by the properties sent with it", async () => {
    const api = client(key);
    const path = `/api/v1/goals/${encodeURIComponent("trial:started")}/properties?period=7d`;
    const all = await api(path);
    expect(all.status).toBe(200);
    expect(all.json.goal).toBe("trial:started");
    const plan = (r: typeof all) => r.json.data.find((p: { key: string }) => p.key === "plan")?.values;
    expect(all.json.data.map((p: { key: string }) => p.key).sort()).toEqual(["plan", "team"]);
    expect(plan(all)).toHaveLength(2);
    expect(plan(all)).toEqual(expect.arrayContaining([{ value: "pro", completions: 2, visitors: 1 }, { value: "growth", completions: 1, visitors: 1 }]));
    expect(plan(await api(`${path}&${filter("CA")}`))).toEqual([{ value: "growth", completions: 1, visitors: 1 }]);
    expect((await api("/api/v1/goals/newsletter/properties")).json.data).toEqual([]);
    expect((await api("/api/v1/goals/never_seen/properties")).json.data).toEqual([]);
    expect((await owner(`/api/sites/${siteId}/stats/goals/${encodeURIComponent("trial:started")}/properties?period=7d`)).json.properties).toEqual(all.json.data);
  });

  it("answers only for the key's own website", async () => {
    for (const path of ["/api/v1/notes", "/api/v1/goals/trial:started/properties"]) {
      expect((await client()(path)).status, path).toBe(401);
      const other = await client(otherKey)(`${path}?period=7d&websiteId=${siteId}`);
      expect(JSON.stringify(other.json), path).not.toMatch(/Launch|Price change|growth/);
      const token = (await stranger("/api/account/tokens", { name: "app" })).json.key as string;
      expect((await client(token)(`${path}?websiteId=${siteId}`)).status, path).toBe(404);
      expect((await client(token)(path)).status, path).toBe(400);
    }
    expect((await client(otherKey)("/api/v1/notes?period=7d")).json.data.map((n: { text: string }) => n.text)).toEqual(["Another website"]);
  });

  it("is in the API's own description", async () => {
    const { paths } = (await client()("/api/v1/openapi.json")).json;
    expect(paths).toHaveProperty(["/notes", "get"]);
    expect(paths).toHaveProperty(["/goals/{goal}/properties", "get"]);
  });
});
