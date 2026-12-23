import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { ingestEvent } from "../src/server/services/ingest";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// What the API tells about the chart's notes and a goal's properties, which were only in the dashboard before.

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("notes and goal properties in the API (%s)", (_name, makeDb) => {
  it("reads a website's own notes of the range, and the values sent with a goal", async () => {
    const rt = await testRuntime(await makeDb());
    const app = createApp(() => rt);
    let cookie = "";
    const call = async (path: string, body?: unknown, key?: string) => {
      const res = await app.request("http://openrev.test" + path, {
        method: body ? "POST" : "GET",
        headers: { "User-Agent": CHROME, "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const set = res.headers.get("set-cookie");
      if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
      return { status: res.status, json: await res.json() };
    };
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
    const site = async (domain: string) => (await call("/api/sites", { domain, timezone: "UTC", currency: "USD" })).json.site.id as string;
    const [siteId, other] = [await site("example.com"), await site("other.example")];
    const key = (await call(`/api/sites/${siteId}/keys`, { name: "app" })).json.key as string;

    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    await call(`/api/sites/${siteId}/notes`, { date: day(1), text: "New pricing" });
    await call(`/api/sites/${siteId}/notes`, { date: day(3), text: "Launch" });
    await call(`/api/sites/${siteId}/notes`, { date: day(40), text: "Long ago" });
    await call(`/api/sites/${other}/notes`, { date: day(1), text: "Someone else's" });

    const notes = await call("/api/v1/notes?period=7d", undefined, key);
    expect(notes.json.data.map((n: { text: string }) => n.text)).toEqual(["Launch", "New pricing"]);
    expect(notes.json.data[0]).toMatchObject({ id: expect.any(String), ts: expect.any(Number), url: null });
    expect(notes.json.range.period).toBe("7d");
    // The dashboard still gets the same ones.
    expect((await call(`/api/sites/${siteId}/stats/notes?period=7d`)).json.notes).toEqual(notes.json.data);
    expect((await call("/api/v1/notes")).status).toBe(401);

    const goal = (visitor: string, props: Record<string, string>, country: string) =>
      ingestEvent(
        rt,
        { type: "goal", name: "signup:trial", websiteId: siteId, href: "https://example.com/", visitorId: `visitor-${visitor}-0000`, sessionId: `session-${visitor}-0000`, props },
        { ip: "1.2.3.4", userAgent: CHROME, geo: { country, city: "", region: "" } },
      );
    await goal("aaaa", { plan: "pro" }, "US");
    await goal("aaaa", { plan: "pro" }, "US");
    await goal("bbbb", { plan: "pro" }, "DE");
    await goal("cccc", { plan: "solo" }, "US");

    const properties = (query = "") => call(`/api/v1/goals/${encodeURIComponent("signup:trial")}/properties?period=7d${query}`, undefined, key);
    expect((await properties()).json.data).toEqual([
      { key: "plan", values: [{ value: "pro", completions: 3, visitors: 2 }, { value: "solo", completions: 1, visitors: 1 }] },
    ]);
    const german = encodeURIComponent(JSON.stringify([{ dim: "country", op: "is", values: ["DE"] }]));
    expect((await properties(`&filters=${german}`)).json.data).toEqual([{ key: "plan", values: [{ value: "pro", completions: 1, visitors: 1 }] }]);
    expect((await call("/api/v1/goals/nothing/properties", undefined, key)).json.data).toEqual([]);
  });
});
