import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { ingestEvent } from "../src/server/services/ingest";
import { runScheduled } from "../src/server/services/scheduler";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// D1 bills every row an UPDATE touches, index entries included. A visitor's row is written once per session, not on
// every pageview and engagement ping; readers take the latest activity from the session.

// The scheduler's FX job would fetch rates from the network.
vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const BASE = "http://openrev.test";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("visitor last seen (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";
  const call = async (path: string, body?: unknown) => {
    const res = await app.request(BASE + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "User-Agent": CHROME, ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = res.headers.get("set-cookie");
    if (sc?.startsWith("openrev_auth=")) cookie = sc.split(";")[0];
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const at = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(ms);
  const send = (event: Record<string, unknown>) =>
    ingestEvent(rt, { websiteId: siteId, href: "https://example.com/pricing", visitorId: "visitor-last-0001", sessionId: "session-last-0001", ...event }, {
      ip: "1.2.3.4",
      userAgent: CHROME,
      geo: { country: "CA" },
    });

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
    siteId = (await call("/api/sites", { domain: "example.com", timezone: "UTC", currency: "USD" })).site.id;
  });
  afterEach(() => vi.restoreAllMocks());

  it("writes the visitor's row when a session starts, not on every pageview or engagement ping", async () => {
    at(T0);
    expect((await send({ type: "pageview" })).ok).toBe(true);
    at(T0 + 60_000);
    expect((await send({ type: "engagement", engagedMs: 30_000 })).ok).toBe(true);
    at(T0 + 120_000);
    expect((await send({ type: "pageview", href: "https://example.com/docs" })).ok).toBe(true);
    at(T0 + 180_000);
    expect((await send({ type: "engagement", engagedMs: 40_000 })).ok).toBe(true);
    vi.restoreAllMocks();

    const visitor = await rt.db.first<{ last_seen: number; sessions: number }>("SELECT last_seen, sessions FROM visitors WHERE site_id = ? AND id = ?", [
      siteId,
      "visitor-last-0001",
    ]);
    expect(Number(visitor?.last_seen)).toBe(T0);
    expect(Number(visitor?.sessions)).toBe(1);
    const session = await rt.db.first<{ last_seen_at: number; pageviews: number; duration: number }>(
      "SELECT last_seen_at, pageviews, duration FROM sessions WHERE id = ?",
      ["session-last-0001"],
    );
    expect(Number(session?.last_seen_at)).toBe(T0 + 180_000);
    expect(Number(session?.pageviews)).toBe(2);
    expect(Number(session?.duration)).toBe(70_000);
  });

  it("still shows the latest activity in the visitors list, the profile and the export", async () => {
    const range = `from=2026-12-01&to=2026-12-01`;
    const list = await call(`/api/sites/${siteId}/stats/visitors?${range}`);
    const row = list.visitors.find((v: { id: string }) => v.id === "visitor-last-0001");
    expect(Number(row.last_seen)).toBe(T0 + 180_000);
    expect(Number(row.first_seen)).toBe(T0);

    const profile = await call(`/api/sites/${siteId}/stats/visitors/visitor-last-0001`);
    expect(Number(profile.visitor.last_seen)).toBe(T0 + 180_000);

    const csv: string = await call(`/api/sites/${siteId}/export/visitors`);
    const [head, line] = csv.split("\n");
    const cols = head.split(",");
    expect(cols).toEqual(["site_id", "id", "first_seen", "last_seen", "sessions", "user_id", "name", "email", "image", "props"]);
    expect(Number(line.split(",")[cols.indexOf("last_seen")])).toBe(T0 + 180_000);
  });

  it("takes the profile's last activity from every session, not only the 200 it lists", async () => {
    // 201 sessions; the oldest one is the latest to see activity, so it falls outside the listed 200.
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, 'visitor-many-0001', ?, ?, 201)", [siteId, T0, T0 + 200 * 1000]);
    for (let i = 0; i < 201; i++) {
      await rt.db.run(
        "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, 'visitor-many-0001', ?, ?, 'Direct')",
        [`session-many-${String(i).padStart(4, "0")}`, siteId, T0 + i * 1000, i === 0 ? T0 + 999_999 : T0 + i * 1000 + 10],
      );
    }
    const profile = await call(`/api/sites/${siteId}/stats/visitors/visitor-many-0001`);
    expect(profile.sessions).toHaveLength(200);
    expect(Number(profile.visitor.last_seen)).toBe(T0 + 999_999);
  });

  it("keeps the last activity on the visitor's row when old sessions are deleted", async () => {
    rt.config.retentionDays = 1;
    try {
      expect(await runScheduled(rt, T0 + 3 * 86_400_000)).toContain("cleanup");
    } finally {
      rt.config.retentionDays = undefined;
    }
    expect(await rt.db.first("SELECT id FROM sessions WHERE id = ?", ["session-last-0001"])).toBeNull();
    const visitor = await rt.db.first<{ last_seen: number }>("SELECT last_seen FROM visitors WHERE site_id = ? AND id = ?", [siteId, "visitor-last-0001"]);
    expect(Number(visitor?.last_seen)).toBe(T0 + 180_000);
    const profile = await call(`/api/sites/${siteId}/stats/visitors/visitor-last-0001`);
    expect(Number(profile.visitor.last_seen)).toBe(T0 + 180_000);
  });

  it("keeps a linked visitor's last activity in the profile when retention deletes its session", async () => {
    // Two visitors with the same user id share one profile. B's old session has the latest activity; once retention
    // moves it onto B's row and deletes the session, A's profile still shows it.
    for (const [id, start, last] of [
      ["visitor-link-a", T0 + 1_000, T0 + 2_000],
      ["visitor-link-b", T0, T0 + 500_000],
    ] as const) {
      await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions, user_id) VALUES (?, ?, ?, ?, 1, 'user-link')", [siteId, id, start, start]);
      await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, ?, ?, ?, 'Direct')", [
        `session-${id}`,
        siteId,
        id,
        start,
        last,
      ]);
    }
    expect(Number((await call(`/api/sites/${siteId}/stats/visitors/visitor-link-a`)).visitor.last_seen)).toBe(T0 + 500_000);
    rt.config.retentionDays = 1;
    try {
      expect(await runScheduled(rt, T0 + 4 * 86_400_000)).toContain("cleanup");
    } finally {
      rt.config.retentionDays = undefined;
    }
    expect(await rt.db.first("SELECT id FROM sessions WHERE id = ?", ["session-visitor-link-b"])).toBeNull();
    expect(Number((await call(`/api/sites/${siteId}/stats/visitors/visitor-link-a`)).visitor.last_seen)).toBe(T0 + 500_000);
  });
});
