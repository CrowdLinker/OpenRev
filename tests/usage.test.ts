import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database, SqlValue, Statement } from "../src/server/db/types";
import { ingestEvent, recordServerGoal } from "../src/server/services/ingest";
import { getSite } from "../src/server/services/sites";
import { usageCountQuery } from "../src/server/services/usage";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// GET /api/usage: pageviews per calendar month in UTC, for the whole instance and per website. It counts from the
// events table (nothing is added to the pageview path) and reads the (site_id, type, ts) index, not every event.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const BASE = "http://openrev.test";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
// Friday 11 December 2026, 09:30 UTC: the report covers December 2025 to December 2026 by default.
const NOW = Date.UTC(2026, 11, 11, 9, 30);
const SECRET = "provisioning-secret-for-tests";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

describe.each(DATABASES)("instance usage (%s)", (name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let clients = 0;

  /** One person with their own session cookie. `headers` are sent as given (e.g. Authorization). */
  function client() {
    let cookie = "";
    const ip = `10.2.0.${++clients}`;
    return async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { "X-Forwarded-For": ip, "User-Agent": CHROME, ...init.headers };
      if (cookie) headers.Cookie = cookie;
      if (init.body !== undefined) headers["Content-Type"] = "application/json";
      const res = await app.request(BASE + path, {
        method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
      const text = await res.text();
      let json: Json = text;
      try {
        json = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, json };
    };
  }

  let admin: ReturnType<typeof client>;
  let member: ReturnType<typeof client>;
  let nobody: ReturnType<typeof client>;
  let alpha: Json;
  let beta: Json;
  let gamma: Json;
  let adminToken = "";
  let memberToken = "";
  let siteKey = "";

  const at = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(ms);
  const event = (siteId: string, ts: number, type = "pageview"): Statement => ({
    sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path, hostname) VALUES (?, ?, ?, ?, ?, ?, ?, '/', 'example.com')",
    params: [`ev-${Math.random().toString(36).slice(2)}`, siteId, "session-usage-0001", "visitor-usage-0001", ts, type, type === "pageview" ? null : "signup"],
  });
  /** The report as of NOW, read by the admin. */
  const usage = async (query = "") => {
    at(NOW);
    const res = await admin(`/api/usage${query}`);
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    return res.json;
  };
  const byMonth = (months: { month: string; pageviews: number }[]) => Object.fromEntries(months.filter((m) => m.pageviews).map((m) => [m.month, m.pageviews]));

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    admin = client();
    member = client();
    nobody = client();
    expect((await admin("/api/auth/signup", { body: { email: "admin@example.com", password: "supersecret" } })).json.user.is_admin).toBe(1);
    expect((await admin("/api/admin/settings", { method: "PATCH", body: { signupEnabled: true } })).status).toBe(200);
    expect((await member("/api/auth/signup", { body: { email: "member@example.com", password: "supersecret" } })).json.user.is_admin).toBe(0);
    // Created a day apart, so the report lists them in this order.
    at(NOW - 3 * 86_400_000);
    alpha = (await admin("/api/sites", { body: { domain: "alpha.example.com", name: "Alpha" } })).json.site;
    at(NOW - 2 * 86_400_000);
    beta = (await admin("/api/sites", { body: { domain: "beta.example.com", name: "Beta", timezone: "America/Los_Angeles" } })).json.site;
    at(NOW - 86_400_000);
    gamma = (await admin("/api/sites", { body: { domain: "gamma.example.com", name: "Gamma" } })).json.site;
    vi.restoreAllMocks();
    adminToken = (await admin("/api/account/tokens", { body: { name: "Usage" } })).json.key;
    memberToken = (await member("/api/account/tokens", { body: { name: "Usage" } })).json.key;
    siteKey = (await admin(`/api/sites/${alpha.id}/keys`, { body: { name: "Alpha key" } })).json.key;
    expect(adminToken).toMatch(/^ort_/);
    expect(memberToken).toMatch(/^ort_/);
    expect(siteKey).toMatch(/^or_/);
  });
  beforeEach(async () => {
    await rt.db.run("DELETE FROM events");
    delete rt.config.provisioningSecret;
  });
  afterEach(() => vi.restoreAllMocks());

  it("counts pageviews per calendar month in UTC, whatever the website's timezone", async () => {
    await rt.db.batch([
      event(alpha.id, Date.UTC(2025, 10, 30, 23, 59, 59, 999)), // before the first month: not counted
      event(alpha.id, Date.UTC(2025, 11, 1)),
      event(alpha.id, Date.UTC(2025, 11, 31, 23, 59, 59, 999)),
      event(alpha.id, Date.UTC(2026, 0, 1)),
      event(alpha.id, Date.UTC(2026, 1, 28, 23, 59, 59, 999)),
      event(alpha.id, Date.UTC(2026, 2, 1)),
      event(alpha.id, Date.UTC(2026, 10, 30, 23, 59, 59, 999)),
      event(alpha.id, Date.UTC(2026, 11, 1)),
      event(alpha.id, NOW - 1),
      event(alpha.id, NOW),
      // After the report's `to`: the next report counts it.
      event(alpha.id, NOW + 1),
      // 7pm on 30 November in Los Angeles, but 1 December in UTC.
      event(beta.id, Date.UTC(2026, 11, 1, 3)),
    ]);
    const report = await usage();
    expect(report.timezone).toBe("UTC");
    expect(report.from).toBe("2025-12-01T00:00:00.000Z");
    expect(report.to).toBe(new Date(NOW).toISOString());
    expect(report.months.map((m: Json) => m.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
    ]);
    expect(byMonth(report.months)).toEqual({ "2025-12": 2, "2026-01": 1, "2026-02": 1, "2026-03": 1, "2026-11": 1, "2026-12": 4 });
    const beta_ = report.sites.find((s: Json) => s.id === beta.id);
    expect(byMonth(beta_.months)).toEqual({ "2026-12": 1 });
  });

  it("counts pageviews only, not goals, outbound clicks, engagement, identify or payment calls", async () => {
    at(NOW);
    const send = (body: Record<string, unknown>) =>
      ingestEvent(
        rt,
        { websiteId: alpha.id, href: "https://alpha.example.com/about", visitorId: "visitor-usage-0002", sessionId: "session-usage-0002", ...body },
        { ip: "1.2.3.4", userAgent: CHROME, geo: null },
      );
    expect((await send({ type: "pageview" })).ok).toBe(true);
    expect((await send({ type: "pageview", href: "https://alpha.example.com/docs" })).ok).toBe(true);
    expect((await send({ type: "goal", name: "signup" })).ok).toBe(true);
    expect((await send({ type: "outbound", url: "https://elsewhere.example.org/" })).ok).toBe(true);
    expect((await send({ type: "engagement", engagedMs: 20_000 })).ok).toBe(true);
    expect((await send({ type: "identify", userId: "user-1", email: "someone@example.org" })).ok).toBe(true);
    expect((await send({ type: "payment", ref: "cs_test_usage" })).ok).toBe(true);
    expect((await recordServerGoal(rt, (await getSite(rt.db, alpha.id))!, { name: "server_goal", visitorId: "visitor-usage-0002" })).ok).toBe(true);
    vi.restoreAllMocks();
    // Imported history and crawler hits have their own tables, and aren't counted either.
    await rt.db.batch([
      { sql: "INSERT INTO imported_stats (site_id, import_id, ts, dim, value, pageviews) VALUES (?, 'imp-usage', ?, '', '', 500)", params: [alpha.id, Date.UTC(2026, 11, 2)] },
      { sql: "INSERT INTO crawler_stats (site_id, ts, bot, path, hits) VALUES (?, ?, 'GPTBot', '/', 40)", params: [alpha.id, Date.UTC(2026, 11, 2)] },
    ]);
    const stored = await rt.db.all<{ type: string; n: number }>("SELECT type, COUNT(*) AS n FROM events WHERE site_id = ? GROUP BY type ORDER BY type", [alpha.id]);
    expect(stored.map((r) => [r.type, Number(r.n)])).toEqual([["goal", 2], ["outbound", 1], ["pageview", 2]]);

    const report = await usage();
    expect(byMonth(report.months)).toEqual({ "2026-12": 2 });
    await rt.db.batch([
      { sql: "DELETE FROM imported_stats WHERE import_id = 'imp-usage'" },
      { sql: "DELETE FROM crawler_stats WHERE site_id = ?", params: [alpha.id] },
    ]);
  });

  it("splits pageviews by website, listing every website in the order it was added", async () => {
    await rt.db.batch([
      ...[1, 2, 3].map((d) => event(alpha.id, Date.UTC(2026, 11, d))),
      event(alpha.id, Date.UTC(2026, 9, 15)),
      event(alpha.id, Date.UTC(2026, 9, 16), "goal"),
      ...[4, 5].map((d) => event(beta.id, Date.UTC(2026, 11, d))),
    ]);
    const report = await usage();
    expect(report.sites.map((s: Json) => [s.id, s.name, s.domain])).toEqual([
      [alpha.id, "Alpha", "alpha.example.com"],
      [beta.id, "Beta", "beta.example.com"],
      [gamma.id, "Gamma", "gamma.example.com"],
    ]);
    const [a, b, g] = report.sites;
    expect(byMonth(a.months)).toEqual({ "2026-10": 1, "2026-12": 3 });
    expect(byMonth(b.months)).toEqual({ "2026-12": 2 });
    expect(g.months).toHaveLength(13);
    expect(g.months.every((m: Json) => m.pageviews === 0)).toBe(true);
    expect(byMonth(report.months)).toEqual({ "2026-10": 1, "2026-12": 5 });
  });

  it("covers 1 to 24 months before the current one", async () => {
    await rt.db.batch([event(alpha.id, Date.UTC(2024, 11, 1)), event(alpha.id, Date.UTC(2026, 10, 2)), event(alpha.id, Date.UTC(2026, 11, 2))]);
    const one = await usage("?months=1");
    expect(one.from).toBe("2026-11-01T00:00:00.000Z");
    expect(one.months).toEqual([
      { month: "2026-11", pageviews: 1 },
      { month: "2026-12", pageviews: 1 },
    ]);
    expect(one.sites[0].months).toHaveLength(2);

    const most = await usage("?months=24");
    expect(most.months).toHaveLength(25);
    expect(most.months[0]).toEqual({ month: "2024-12", pageviews: 1 });
    expect(most.months.at(-1)).toEqual({ month: "2026-12", pageviews: 1 });

    const standard = await usage();
    expect(standard.months).toHaveLength(13);
    expect(byMonth(standard.months)).toEqual({ "2026-11": 1, "2026-12": 1 });

    for (const bad of ["", "0", "25", "-1", "1.5", "abc", "12abc", "1e1"]) {
      const res = await admin(`/api/usage?months=${bad}`);
      expect(res.status, bad).toBe(400);
      expect(res.json.error).toBe("`months` must be a whole number from 1 to 24");
    }
  });

  it("says what holds up the deletes, only while RAW_MAX_GB is set", async () => {
    const put = (key: string, value: unknown) => rt.db.run("INSERT INTO instance (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
    await put(`delete-problem:${alpha.id}`, { day: NOW - 90 * 86_400_000, since: NOW - 86_400_000, tries: 3, differs: ["archive: not found"] });
    // Tried twice so far: that can still be a goal that came in late.
    await put(`rollup-problem:${beta.id}`, { day: NOW - 90 * 86_400_000, since: NOW, tries: 2, differs: ["day goals: 1 instead of 2"] });
    await put("make-room", { expected: 0, dropped: 0, at: NOW, full: { since: NOW, size: 2e9, max: 1e9, said: NOW } });
    const off = await usage();
    expect([off.problems, off.full]).toEqual([undefined, undefined]);
    rt.config.rawMaxGb = 1;
    const on = await usage();
    rt.config.rawMaxGb = undefined;
    await rt.db.run("DELETE FROM instance WHERE key = 'make-room' OR key LIKE '%-problem:%'");
    expect(on.problems).toEqual([{ site: alpha.id, day: new Date(NOW - 90 * 86_400_000).toISOString().slice(0, 10), since: new Date(NOW - 86_400_000).toISOString(), differs: ["archive: not found"] }]);
    expect(on.full).toEqual({ since: new Date(NOW).toISOString(), size: 2e9, max: 1e9 });
  });

  it("is for instance admins: by session or with their account token", async () => {
    const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
    expect((await nobody("/api/usage")).status).toBe(401);
    expect((await admin("/api/usage")).status).toBe(200);
    expect((await member("/api/usage")).status).toBe(403);
    expect((await member("/api/usage")).json.error).toBe("Admins only");

    const viaToken = await nobody("/api/usage", bearer(adminToken));
    expect(viaToken.status).toBe(200);
    expect(viaToken.json.sites.map((s: Json) => s.id)).toEqual([alpha.id, beta.id, gamma.id]);
    // A member's account token, and a website key (even an admin's), aren't enough.
    expect((await nobody("/api/usage", bearer(memberToken))).status).toBe(403);
    expect((await nobody("/api/usage", bearer(siteKey))).status).toBe(403);
    // Unknown or malformed tokens are no credentials at all.
    expect((await nobody("/api/usage", bearer("ort_" + "0".repeat(48)))).status).toBe(401);
    expect((await nobody("/api/usage", bearer("not-a-token"))).status).toBe(401);
    // A member who also holds an admin's token is let in by the token.
    expect((await member("/api/usage", bearer(adminToken))).status).toBe(200);
    // Bad parameters are only reported to callers who may read usage.
    expect((await nobody("/api/usage?months=99")).status).toBe(401);
  });

  it("accepts Authorization: Bearer <PROVISIONING_SECRET> only when it's set and matches", async () => {
    const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
    // Unset: the secret's value means nothing.
    expect((await nobody("/api/usage", bearer(SECRET))).status).toBe(401);

    rt.config.provisioningSecret = SECRET;
    expect((await nobody("/api/usage")).status).toBe(401);
    expect((await nobody("/api/usage", bearer("wrong"))).status).toBe(401);
    expect((await nobody("/api/usage", bearer(SECRET + "x"))).status).toBe(401);
    expect((await nobody("/api/usage", bearer(SECRET.slice(0, -1)))).status).toBe(401);
    expect((await nobody("/api/usage", { headers: { Authorization: SECRET } })).status).toBe(401);
    // A signed-in member with a wrong secret is still just a member.
    expect((await member("/api/usage", bearer("wrong"))).status).toBe(403);

    await rt.db.batch([event(beta.id, Date.UTC(2026, 11, 3))]);
    at(NOW);
    const res = await nobody("/api/usage?months=2", bearer(SECRET));
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    expect(res.json.months).toEqual([
      { month: "2026-10", pageviews: 0 },
      { month: "2026-11", pageviews: 0 },
      { month: "2026-12", pageviews: 1 },
    ]);
    expect(res.json.sites.map((s: Json) => s.domain)).toEqual(["alpha.example.com", "beta.example.com", "gamma.example.com"]);
    expect((await member("/api/usage", bearer(SECRET))).status).toBe(200);
  });

  it("reads the (site_id, type, ts) index for the requested months, not every event", async () => {
    // A few thousand events over three years on every website: mostly pageviews, some goals and outbound clicks.
    const rows: SqlValue[][] = [];
    const sites = [alpha.id, beta.id, gamma.id];
    for (let i = 0; i < 6000; i++) {
      const ts = NOW - Math.floor((i / 6000) * 3 * 365 * 86_400_000);
      rows.push([`plan-${i}`, sites[i % 3], `session-${i % 97}`, `visitor-${i % 89}`, ts, i % 10 === 0 ? "goal" : i % 10 === 1 ? "outbound" : "pageview"]);
    }
    const inserts: Statement[] = [];
    for (let i = 0; i < rows.length; i += 50) {
      const part = rows.slice(i, i + 50);
      inserts.push({
        sql: `INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, hostname) VALUES ${part.map(() => "(?, ?, ?, ?, ?, ?, '/', 'example.com')").join(", ")}`,
        params: part.flat(),
      });
    }
    await rt.db.batch(inserts);

    // The counts match a count done here.
    const report = await usage();
    const q = usageCountQuery(NOW, 12);
    const expected = q.labels.map((_, m) =>
      rows.filter((r) => r[5] === "pageview" && (r[4] as number) >= q.starts[m] && (r[4] as number) < q.starts[m + 1]).length,
    );
    expect(report.months.map((m: Json) => m.pageviews)).toEqual(expected);
    expect(expected.reduce((a, b) => a + b, 0)).toBeGreaterThan(1000);

    if (name === "sqlite") {
      // D1 runs SQLite: one seek of the covering index per website, no table rows read.
      for (const months of [1, 12, 24]) {
        const query = usageCountQuery(NOW, months);
        const plan = (await rt.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query.sql, query.params)).map((r) => r.detail);
        expect(plan).toContain("SEARCH events USING COVERING INDEX events_site_type_ts (site_id=? AND type=? AND ts>? AND ts<?)");
        expect(plan.some((line) => /SCAN events/.test(line))).toBe(false);
      }
    }
    if (name === "pglite") {
      // Once Postgres has statistics (autovacuum gathers them), it reads the same index, without table rows.
      await rt.db.exec("VACUUM ANALYZE events");
      await rt.db.exec("VACUUM ANALYZE sites");
      const plan = (await rt.db.all<Record<string, string>>("EXPLAIN (COSTS OFF) " + q.sql, q.params)).map((r) => Object.values(r)[0]).join("\n");
      expect(plan).toContain("Index Only Scan using events_site_type_ts on events");
      expect(plan).toMatch(/Index Cond: .*type = 'pageview'.*ts >= .*ts < /);
      expect(plan).not.toContain("Seq Scan on events");
    }
  });
});
