import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { runScheduledAlerts } from "../src/server/services/alerts";
import { testRuntime } from "./helpers";

// A daily digest goes out once a day at its hour. Pressing "Send test" in between must not count as that day's digest.

const BASE = "http://openrev.test";
const HOUR = 3_600_000;

describe("scheduled digests", () => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";
  let sent: string[] = [];

  async function call(path: string, body?: unknown, method?: string) {
    const res = await app.request(BASE + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    return { status: res.status, json: (await res.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  beforeAll(async () => {
    rt = await testRuntime();
    rt.config.resendApiKey = "re_test";
    app = createApp(() => rt);
    const read = rt.db.first.bind(rt.db);
    realAlert = (id) => read("SELECT * FROM alerts WHERE id = ?", [id]);
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    siteId = (await call("/api/sites", { domain: "example.com", timezone: "UTC" })).json.site.id;
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")).subject);
      return new Response("{}", { status: 200 });
    });
  });
  afterEach(() => {
    sent = [];
  });
  let realAlert: (id: string) => Promise<unknown>;

  it("sends the next digest after a test send, once, and again the day after", async () => {
    // The digest's hour starts within the next hour, so the test send comes shortly before it.
    const next = Math.ceil(Date.now() / HOUR) * HOUR;
    const hour = new Date(next).getUTCHours();
    const alert = (await call(`/api/sites/${siteId}/alerts`, { type: "digest", channel: "email", config: { email: "owner@example.com", frequency: "daily", hour } })).json.alert;
    expect((await call(`/api/sites/${siteId}/alerts/${alert.id}/test`, {})).status).toBe(200);
    expect(sent).toHaveLength(1);
    sent = [];

    await runScheduledAlerts(rt, next + 60_000);
    expect(sent).toHaveLength(1);
    // Later in the same hour, and from a second instance at the same moment: nothing more.
    await runScheduledAlerts(rt, next + 11 * 60_000);
    await Promise.all([runScheduledAlerts(rt, next + 21 * 60_000), runScheduledAlerts(rt, next + 21 * 60_000)]);
    expect(sent).toHaveLength(1);

    // A test send during the day doesn't cancel tomorrow's either.
    expect((await call(`/api/sites/${siteId}/alerts/${alert.id}/test`, {})).status).toBe(200);
    sent = [];
    await runScheduledAlerts(rt, next + 24 * HOUR + 60_000);
    expect(sent).toHaveLength(1);
  });

  it("doesn't repeat a digest an earlier version sent this hour", async () => {
    const next = Math.ceil(Date.now() / HOUR) * HOUR + 5 * HOUR;
    const hour = new Date(next).getUTCHours();
    const alert = (await call(`/api/sites/${siteId}/alerts`, { type: "digest", channel: "email", config: { email: "owner@example.com", frequency: "daily", hour } })).json.alert;
    // Sent at five past by the version before, which only recorded it on the alert.
    await rt.db.run("UPDATE alerts SET last_triggered_at = ? WHERE id = ?", [next + 5 * 60_000, alert.id]);
    await runScheduledAlerts(rt, next + 15 * 60_000);
    expect(sent).toHaveLength(0);
    await runScheduledAlerts(rt, next + 24 * HOUR + 60_000);
    expect(sent).toHaveLength(1);
  });

  it("tries again later in the hour when the digest's reports failed", async () => {
    const next = Math.ceil(Date.now() / HOUR) * HOUR + 9 * HOUR;
    const hour = new Date(next).getUTCHours();
    const alert = (await call(`/api/sites/${siteId}/alerts`, { type: "digest", channel: "email", config: { email: "owner@example.com", frequency: "daily", hour } })).json.alert;
    // The database fails while the digest's figures are read (a timeout, say).
    const reports = /FROM (sessions|events|payments)\b/;
    const all = vi.spyOn(rt.db, "all").mockImplementation(async (sql: string) => {
      if (reports.test(sql)) throw new Error("statement timeout");
      return [];
    });
    const first = vi.spyOn(rt.db, "first").mockImplementation(async (sql: string) => {
      if (reports.test(sql)) throw new Error("statement timeout");
      return null;
    });
    // Only this alert is looked at: the mocked reads return no others.
    all.mockImplementationOnce(async () => [(await realAlert(alert.id))!] as never);
    await runScheduledAlerts(rt, next + 60_000);
    all.mockRestore();
    first.mockRestore();
    expect(sent).toHaveLength(0);
    expect(await rt.db.first("SELECT name FROM jobs WHERE name = ?", [`digest:${alert.id}`])).toBeNull();

    await rt.db.run("UPDATE alerts SET enabled = 0 WHERE id <> ?", [alert.id]);
    await runScheduledAlerts(rt, next + 2 * 60_000);
    expect(sent).toHaveLength(1);
  });
});
