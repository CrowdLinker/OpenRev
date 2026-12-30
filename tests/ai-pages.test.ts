import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { resolveRange } from "../src/server/lib/time";
import { aiPages, type AiPageRow } from "../src/server/services/ai-pages";
import { recordCrawls } from "../src/server/services/crawlers";
import { ingestEvent } from "../src/server/services/ingest";
import { getSite, type Site } from "../src/server/services/sites";
import type { StatsQuery } from "../src/server/services/stats";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const bot = (name: string) => `Mozilla/5.0 (compatible; ${name}/1.0)`;
const DAY = 86_400_000;

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("AI reads, visits and revenue per page (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let site: Site;
  let cookie = "";
  let key = "";
  let nth = 0;

  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}, method = body ? "POST" : "GET") => {
    const res = await app.request("http://openrev.test" + path, {
      method,
      headers: { "User-Agent": CHROME, ...(cookie && !headers.Authorization ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    return { status: res.status, json: await res.json() };
  };
  /** A visit from ChatGPT unless told otherwise, and what the visitor pays in it. */
  async function visit(href: string, opts: { referrer?: string; paid?: number; type?: string } = {}) {
    const id = `visitor-aipages-${++nth}`;
    const session = `session-aipages-${nth}`;
    const url = new URL(href, "https://example.com").toString();
    const seen = await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: url, referrer: opts.referrer ?? "https://chatgpt.com/", visitorId: id, sessionId: session }, { ip: "1.2.3.4", userAgent: CHROME, geo: null });
    expect(seen.ok).toBe(true);
    if (opts.paid) {
      const now = Date.now();
      await db.run(
        `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, first_session_id, last_session_id, touch_session_id, created_at)
         VALUES (?, ?, 'stripe', ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?, ?, ?, ?)`,
        [`pay-${nth}`, site.id, `tx-${nth}`, opts.type ?? "new", opts.paid, opts.paid, now, id, session, session, session, now],
      );
    }
  }
  const query = (over: Partial<StatsQuery> = {}): StatsQuery => ({ site, range: resolveRange("UTC", { period: "7d" }, Date.now()), filters: [], ...over });
  const table = async (opts: Partial<Parameters<typeof aiPages>[2]> = {}, over: Partial<StatsQuery> = {}) => aiPages(db, query(over), { timezone: "UTC", ...opts });
  const paths = (rows: AiPageRow[]) => rows.map((r) => r.path);

  beforeAll(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    app = createApp(() => rt);
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
    const id = (await call("/api/sites", { domain: "example.com", timezone: "UTC", currency: "USD" })).json.site.id;
    site = (await getSite(db, id))!;
    key = (await call(`/api/sites/${id}/keys`, { name: "server" })).json.key;
    const read = (path: string, name: string, times: number) => Array.from({ length: times }, () => ({ path, userAgent: bot(name) }));
    await recordCrawls(db, site, [
      ...read("/Pricing/?ref=x", "GPTBot", 3),
      ...read("/pricing", "OAI-SearchBot", 2),
      ...read("/pricing", "ChatGPT-User", 1),
      ...read("/pricing", "Googlebot", 50),
      ...read("/de/pricing", "ClaudeBot", 4),
      ...read("/docs", "GPTBot", 9),
      ...read("/caf%C3%A9", "PerplexityBot", 1),
      ...read("/only-google", "Googlebot", 7),
      ...read("/robots.txt", "GPTBot", 99),
      ...read("/sitemap.xml", "ClaudeBot", 99),
    ]);
    await visit("/pricing/?utm_term=a", { paid: 5000 });
    await visit("/PRICING#plans", { paid: 700, type: "renewal" });
    await visit("/pricing");
    await visit("/de/pricing", { referrer: "https://claude.ai/" });
    await visit("/café?x=1", { referrer: "https://www.perplexity.ai/", paid: 9000 });
    await visit("/never-read", { paid: 100 });
    // Not from AI: a search engine, and a paid click on an ad in ChatGPT.
    await visit("/docs", { referrer: "https://www.google.com/", paid: 100_000 });
    await visit("/docs?utm_source=chatgpt.com&utm_medium=cpc", { paid: 200_000 });
  }, 60_000);
  afterAll(async () => db?.close?.());

  it("puts reads, visitors, buyers and revenue in one row, however the path was written", async () => {
    const { rows, total, from } = await table();
    expect(from).toBeNull();
    expect(total).toBe(5);
    expect(rows).toEqual([
      { path: "/docs", reads: 9, ai_training: 9, ai_search: 0, ai_user: 0, visitors: 0, sessions: 0, customers: 0, revenue: 0 },
      { path: "/pricing", reads: 6, ai_training: 3, ai_search: 2, ai_user: 1, visitors: 3, sessions: 3, customers: 1, revenue: 5700 },
      { path: "/de/pricing", reads: 4, ai_training: 4, ai_search: 0, ai_user: 0, visitors: 1, sessions: 1, customers: 0, revenue: 0 },
      { path: "/café", reads: 1, ai_training: 0, ai_search: 1, ai_user: 0, visitors: 1, sessions: 1, customers: 1, revenue: 9000 },
      { path: "/never-read", reads: 0, ai_training: 0, ai_search: 0, ai_user: 0, visitors: 1, sessions: 1, customers: 1, revenue: 100 },
    ]);
  });

  it("adds up to the AI visits and revenue above it", async () => {
    const { summary } = (await call(`/api/sites/${site.id}/stats/crawlers?period=7d`)).json;
    const { rows } = await table();
    expect(rows.reduce((n, r) => n + r.revenue, 0)).toBe(summary.ai_revenue);
    expect(rows.reduce((n, r) => n + r.sessions, 0)).toBe(summary.ai_sessions);
  });

  it("sorts by each column, and lists the pages that AI reads and sends nobody to", async () => {
    expect(paths((await table({ sort: "revenue" })).rows).slice(0, 3)).toEqual(["/café", "/pricing", "/never-read"]);
    expect(paths((await table({ sort: "visitors" })).rows)[0]).toBe("/pricing");
    expect(paths((await table({ sort: "ai_search" })).rows)[0]).toBe("/pricing");
    expect(paths((await table({ sort: "ai_user" })).rows)[0]).toBe("/pricing");
    expect(paths((await table({ sort: "ai_training" })).rows)[0]).toBe("/docs");
    expect(paths((await table({ sort: "customers" })).rows)[0]).toBe("/pricing");
    expect((await table({ sort: "path; DROP TABLE sites" })).sort).toBe("reads");
    expect(await table({ unvisited: true })).toMatchObject({ total: 1, rows: [{ path: "/docs", reads: 9 }] });
    expect(await table({ sort: "visitors", limit: 2 })).toMatchObject({ total: 5, rows: [{ path: "/pricing" }, {}] });
  });

  it("starts every column on the same day when older visits are gone or too many", async () => {
    const today = Math.floor(Date.now() / DAY) * DAY;
    const long = resolveRange("UTC", { period: "90d" }, Date.now());
    await recordCrawls(db, site, [{ path: "/old", userAgent: bot("GPTBot"), timestamp: today - 40 * DAY + 1000 }]);
    const over = (more: Partial<Site>) => ({ range: long, site: { ...site, rolled_until: today, ...more } });
    expect(paths((await table({}, over({ rolled_until: undefined }))).rows)).toContain("/old");
    const gone = await table({}, over({ raw_from: today - 30 * DAY }));
    expect(gone.from).toBe(new Date(today - 30 * DAY).toISOString().slice(0, 10));
    expect(paths(gone.rows)).not.toContain("/old");
    expect(gone.total).toBe(5);
    // 4 times the days that other reports read there.
    const busy = await table({}, over({ raw_days: 5 }));
    expect(busy.from).toBe(new Date(long.to - 20 * DAY + (long.to % DAY ? DAY : 0)).toISOString().slice(0, 10));
    expect(busy.total).toBe(5);
  });

  it("starts on a day of the website when the report is asked for in another time zone", async () => {
    // Crawler reads are stored per day of the website (UTC here), so the visits have to start at that same midnight.
    const start = Math.floor(Date.now() / DAY) * DAY - 30 * DAY;
    await recordCrawls(db, site, [{ path: "/first-day", userAgent: bot("GPTBot"), timestamp: start + 3_600_000 }]);
    await visit("/first-day");
    await db.run("UPDATE sessions SET started_at = ? WHERE id = ?", [start + 2 * 3_600_000, `session-aipages-${nth}`]);
    for (const timezone of ["America/New_York", "Asia/Tokyo"]) {
      const range = resolveRange(timezone, { period: "90d" }, Date.now());
      const seen = await table({}, { range, site: { ...site, timezone, rolled_until: start + 30 * DAY, raw_from: start } });
      expect(seen.from, timezone).toBe(new Date(start).toISOString().slice(0, 10));
      expect(seen.rows.find((r) => r.path === "/first-day"), timezone).toMatchObject({ reads: 1, visitors: 1 });
    }
  });

  it("is part of the API's report and of the MCP tool", async () => {
    const auth = { Authorization: `Bearer ${key}` };
    const { data } = (await call("/api/v1/analytics/crawlers?period=7d&page_sort=revenue&limit=1", undefined, auth)).json;
    expect(data.ai_pages).toMatchObject({ total: 5, sort: "revenue", rows: [{ path: "/café", revenue: 9000 }] });
    expect(data.pages[0].path).toBe("/robots.txt");
    const tool = await call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_crawlers", arguments: { period: "7d", unvisited: true } } }, auth);
    expect(JSON.parse(tool.json.result.content[0].text).ai_pages.rows).toMatchObject([{ path: "/docs", reads: 9 }]);
  });

  it("has no buyers, no money and no order by them without “Can see revenue”", async () => {
    const seen = await table({ sort: "revenue" }, { revenue: false });
    expect(seen.sort).toBe("reads");
    expect(seen.rows.every((r) => r.customers === 0 && r.revenue === 0)).toBe(true);

    await call(`/api/sites/${site.id}`, { settings: { hideRevenue: true } }, {}, "PATCH");
    const token = (await call(`/api/sites/${site.id}/share`, { enabled: true })).json.share_token;
    const shared = await call(`/api/share/${token}/stats/crawlers/pages?period=7d&page_sort=revenue`);
    expect(shared.status).toBe(200);
    expect(paths(shared.json.rows)[0]).toBe("/docs");
    expect(JSON.stringify(shared.json)).not.toMatch(/revenue|customers/);

    await call(`/api/sites/${site.id}`, { settings: { shareSections: ["dashboard"] } }, {}, "PATCH");
    expect((await call(`/api/share/${token}/stats/crawlers/pages?period=7d`)).status).toBe(403);
  });
});
