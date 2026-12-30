import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { digestMessage } from "../src/server/services/alerts";
import { saveCosts } from "../src/server/services/costs";
import { ingestEvent } from "../src/server/services/ingest";
import { getSite, type Site } from "../src/server/services/sites";
import { CLICK_ID_PARAMS, hashWithoutClickIds } from "../src/shared/click-ids";
import { paths } from "../src/tracker/clicks";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// OpenAI adds `oppref` to the address of a ChatGPT ad. Such a visit is paid, and the value is never kept.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const BASE = "http://openrev.test";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SECRET = "Zq7oneClickOfOnePerson";
const DAY = 86_400_000;

describe("click ids in the hash", () => {
  it("go, and everything else stays as it is", () => {
    for (const name of CLICK_ID_PARAMS) {
      expect(hashWithoutClickIds(`#/pricing?${name}=x`), name).toBe("#/pricing");
      expect(hashWithoutClickIds(`#/pricing?a=1&${name}=x&b=2`), name).toBe("#/pricing?a=1&b=2");
    }
    expect(hashWithoutClickIds("#/p?oppref=x&gclid=y&a=1")).toBe("#/p?a=1");
    expect(hashWithoutClickIds("#/p?a=1&oppref=x&gclid=y")).toBe("#/p?a=1");
    expect(hashWithoutClickIds("#oppref=x")).toBe("");
    for (const same of ["", "#/pricing", "#/oppref", "#/p?my_oppref=1&a=&&b", "#/p?", "#features"]) expect(hashWithoutClickIds(same)).toBe(same);
  });
  it("aren't in the paths recordings and heatmaps name", () => {
    expect(paths({ pathname: "/app/", hash: `#/pricing?oppref=${SECRET}` })).toEqual(["/app#/pricing", "/app"]);
  });
});

describe.each(DATABASES)("clicks on ChatGPT ads (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let site: Site;
  let cookie = "";
  let key = "";
  let nth = 0;
  let logged: string[] = [];
  let outside: string[] = [];

  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(BASE + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "User-Agent": CHROME, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    const text = await res.text();
    let json: Json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // a CSV
    }
    return { status: res.status, text, json };
  };
  const api = (path: string) => call(`/api/v1${path}`, undefined, { Authorization: `Bearer ${key}` });

  /** A visit as the tracker sends it. */
  const visit = async (query: string, opts: { referrer?: string; at?: number; visitor?: string } = {}) => {
    const n = String(nth++).padStart(4, "0");
    const visitorId = opts.visitor ?? `visitor-${n}`;
    const at = opts.at ?? Date.now();
    const body = { type: "pageview", websiteId: site.id, href: `https://example.com/pricing${query}`, referrer: opts.referrer, visitorId, sessionId: `session-${n}` };
    expect(await ingestEvent(rt, body, { ip: "1.2.3.4", userAgent: CHROME, geo: null }, { id: `event-${n}`, at })).toMatchObject({ ok: true });
    const row = await db.first<Record<string, string | null>>("SELECT source, channel, utm_source, utm_medium, utm_campaign, referrer_domain, ad_platform, campaign_id FROM sessions WHERE id = ?", [`session-${n}`]);
    return { ...row!, sessionId: `session-${n}`, visitorId } as Record<"sessionId" | "visitorId", string> & Record<string, string | null>;
  };
  const pay = (v: { sessionId: string; visitorId: string }, amount: number, at = Date.now()) =>
    db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, visitor_id, customer_id, ts, type, amount, currency, revenue, revenue_currency, first_session_id, last_session_id, touch_session_id, created_at)
       VALUES (?, ?, 'api', ?, ?, ?, ?, 'new', ?, 'USD', ?, 'USD', ?, ?, ?, ?)`,
      [`p${nth}`, site.id, `t${nth++}`, v.visitorId, v.visitorId, at, amount, amount, v.sessionId, v.sessionId, v.sessionId, at],
    );
  const today = () => new Date().toISOString().slice(0, 10);

  beforeEach(async () => {
    cookie = "";
    logged = [];
    outside = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      outside.push(`${String(url)} ${String(init?.body ?? "")}`);
      return new Response("{}");
    });
    db = await makeDb();
    rt = await testRuntime(db);
    rt.config.resendApiKey = "re_test";
    app = createApp(() => rt);
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    const id = (await call("/api/sites", { domain: "example.com", timezone: "UTC", currency: "USD" })).json.site.id;
    key = (await call(`/api/sites/${id}/keys`, { name: "app" })).json.key;
    site = (await getSite(db, id))!;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await db.close?.();
  });

  it("are paid visits from ChatGPT, whatever the referrer", async () => {
    for (const referrer of [undefined, "https://chatgpt.com/", "https://www.google.com/", "https://blog.example/post", "https://example.com/", "android-app://com.openai.chatgpt"]) {
      expect(await visit("?oppref=x", { referrer }), referrer).toMatchObject({ source: "ChatGPT", channel: "Paid Other" });
    }
    // The referrer is still told as it was.
    expect((await visit("?oppref=x", { referrer: "https://blog.example/post" })).referrer_domain).toBe("blog.example");
    // The same visit without an ad stays free.
    expect(await visit("", { referrer: "https://chatgpt.com/" })).toMatchObject({ source: "ChatGPT", channel: "AI" });
    expect(await visit("?utm_source=chatgpt.com")).toMatchObject({ source: "ChatGPT", channel: "AI" });
    // Someone shares or bookmarks the ad's address: counted like the ad, as with gclid.
    expect(await visit("?gclid=x")).toMatchObject({ channel: "Paid Search" });
    expect(await visit("?gclid=x", { visitor: "visitor-other" })).toMatchObject({ channel: "Paid Search" });
    expect(await visit("?oppref=x", { visitor: "visitor-other" })).toMatchObject({ source: "ChatGPT", channel: "Paid Other" });
  });

  it("keep their campaign tags", async () => {
    expect(await visit("?utm_source=chatgpt&utm_medium=cpc&utm_campaign=spring&utm_id=7&oppref=x")).toMatchObject({
      source: "ChatGPT", channel: "Paid Other", utm_source: "chatgpt", utm_medium: "cpc", utm_campaign: "spring", ad_platform: null, campaign_id: null,
    });
  });

  it("leave the click reference nowhere: not in a table, a log, an answer, an export or a message", async () => {
    expect((await call(`/api/sites/${site.id}/alerts`, { type: "goal", channel: "email", config: { email: "owner@example.com", goal: "signup" } })).status).toBeLessThan(300);
    const send = (type: string, n: number, address: string, more: object = {}) =>
      call("/api/events", { type, websiteId: site.id, href: address, referrer: `https://chatgpt.com/c?oppref=${SECRET}`, visitorId: `visitor-secret-${n}`, sessionId: `session-secret-${n}`, ...more });
    const ad = `https://example.com/pricing?oppref=${SECRET}&utm_campaign=spring`;
    for (const [n, address, more] of [[1, ad, {}], [2, `https://example.com/#/pricing?oppref=${SECRET}`, { hash: true }], [3, `https://example.com/?oppref=${SECRET}#/pricing`, { hash: true }]] as const) {
      expect((await send("pageview", n, address, more)).json.ok).toBe(true);
      expect((await send("goal", n, address, { ...more, name: "signup" })).json.ok).toBe(true);
      expect((await send("outbound", n, address, { ...more, url: "https://elsewhere.example/" })).json.ok).toBe(true);
      expect((await send("identify", n, address, { ...more, userId: `u${n}`, email: `u${n}@example.org` })).json.ok).toBe(true);
      expect((await send("payment", n, address, { ...more, ref: `cs_${n}` })).json.ok).toBe(true);
      expect((await send("engagement", n, address, { ...more, engagedMs: 5000 })).json.ok).toBe(true);
    }
    await send("speed", 1, ad, { pages: [{ href: ad, lcp: 900 }] });
    // Refused ones too: another website's address, and a bot.
    await send("pageview", 4, `https://evil.example/?oppref=${SECRET}`);
    await call("/api/events", { type: "pageview", websiteId: site.id, href: ad }, { "User-Agent": "Googlebot/2.1" });
    await call("/api/v1/crawls", { url: ad, user_agent: "Mozilla/5.0 (compatible; GPTBot/1.1)" }, { Authorization: `Bearer ${key}` });
    await new Promise((done) => setTimeout(done, 50));

    // The visits are there, so there was something to find.
    const pages = await db.all<{ path: string }>("SELECT DISTINCT path FROM events WHERE type = 'pageview' ORDER BY path");
    expect(pages.map((p) => p.path)).toEqual(["/#/pricing", "/pricing"]);

    const tables = await db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .catch(() => db.all<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()"));
    expect(tables.length).toBeGreaterThan(30);
    for (const { name } of tables) expect(JSON.stringify(await db.all(`SELECT * FROM ${name}`)), name).not.toContain(SECRET);

    const answers = [
      ...(await Promise.all(["/visitors", "/visitors/visitor-secret-1", "/analytics/realtime", "/analytics/entry_page", "/analytics/page", "/analytics/referrer", "/analytics/source", "/analytics/crawlers"].map(api))),
      ...(await Promise.all(["sessions", "events", "visitors", "goals", "payments"].map((kind) => call(`/api/sites/${site.id}/export/${kind}`)))).filter((r) => r.status !== 404),
    ];
    expect(answers.filter((r) => r.status === 200).length).toBeGreaterThan(9);
    for (const r of answers) expect(r.text).not.toContain(SECRET);
    // The goal's message went out, without it.
    expect(outside.some((m) => m.includes("signup"))).toBe(true);
    expect(outside.join("\n")).not.toContain(SECRET);
    expect(logged.join("\n")).not.toContain(SECRET);
  });

  it("stand next to what the ads cost, apart from free visits from ChatGPT", async () => {
    // Typed in before the first click came: only the source is named.
    const cost = (c: object) => saveCosts(rt, site, [c], { origin: "manual" });
    await cost({ amount: 40, date: today(), source: "chatgpt" });
    expect(await db.first("SELECT source, channel FROM costs")).toEqual({ source: "ChatGPT", channel: "Paid Other" });

    const paid = await visit("?oppref=x&utm_campaign=spring");
    const free = await visit("", { referrer: "https://chatgpt.com/" });
    await pay(paid, 10_000);
    await pay(free, 77_000);
    const profit = async (group: string, more = "") => (await call(`/api/sites/${site.id}/stats/profit?period=today&group=${group}${more}`)).json;
    const { rows } = await profit("source");
    expect(rows.find((r: Json) => r.cost)).toMatchObject({ value: "ChatGPT", channel: "Paid Other", cost: 4000, revenue: 10_000, profit: 6000, new_customers: 1, note: null });
    expect(rows.find((r: Json) => !r.cost)).toMatchObject({ value: "ChatGPT", channel: "AI", revenue: 77_000, note: "revenue_without_costs" });
    expect((await profit("channel")).rows.find((r: Json) => r.value === "Paid Other")).toMatchObject({ cost: 4000, revenue: 10_000, visitors: 1 });
    // Alone, with their own visitors.
    const only = `&filters=${encodeURIComponent(JSON.stringify([{ dim: "source", op: "is", values: ["ChatGPT"] }, { dim: "channel", op: "is", values: ["Paid Other"] }]))}`;
    expect((await profit("source", only)).rows).toEqual([expect.objectContaining({ value: "ChatGPT", visitors: 1, cost: 4000, revenue: 10_000, profit: 6000 })]);

    // By campaign, when the cost names it like the links do.
    await db.run("DELETE FROM costs");
    await cost({ amount: 25, date: today(), source: "ChatGPT", campaign: "Spring" });
    expect((await profit("utm_campaign")).rows[0]).toMatchObject({ value: "spring", cost: 2500, revenue: 10_000, profit: 7500 });
  });

  it("aren't AI visits in the crawlers report, the seller's report, the digest's channels or an assistant's tools", async () => {
    await db.run("UPDATE sites SET created_at = ?", [Date.parse("2026-01-01")]);
    const at = Date.parse("2026-02-10T12:00:00Z");
    // The seller's report hides channels with fewer than five customers.
    for (let i = 0; i < 6; i++) await pay(await visit("?oppref=x", { referrer: "https://chatgpt.com/", at }), 1000, at);
    for (let i = 0; i < 5; i++) await pay(await visit("", { referrer: "https://chatgpt.com/", at }), 2000, at);
    const range = "from=2026-02-01&to=2026-02-28";
    expect((await api(`/analytics/crawlers?${range}`)).json.data.summary).toMatchObject({ ai_visitors: 5, ai_sessions: 5, ai_revenue: 10_000 });

    const tool = async (name: string, args: object) =>
      JSON.parse((await call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { website_id: site.id, from: "2026-02-01", to: "2026-02-28", ...args } } }, { Authorization: `Bearer ${key}`, Accept: "application/json, text/event-stream" })).json.result.content[0].text);
    expect(JSON.stringify(await tool("get_crawlers", {}))).toMatch(/"ai_visitors":5\b/);
    const channels = JSON.stringify(await tool("get_breakdown", { dimension: "channel" }));
    expect(channels).toMatch(/"value":"Paid Other"[^}]*"visitors":6\b/);
    expect(channels).toMatch(/"value":"AI"[^}]*"visitors":5\b/);

    const reports = `/api/sites/${site.id}/reports`;
    const { id } = (await call(reports, { from: "2026-02", to: "2026-02" })).json.report;
    await call(`${reports}/${id}/freeze`, {});
    const data = JSON.parse((await call(`${reports}/${id}`)).json.data);
    expect(data.channels.map((c: Json) => [c.name, c.customers, c.revenue]).sort()).toEqual([["AI", 5, 10_000], ["Paid Other", 5, 6000]]);
    expect(data.sources.map((c: Json) => [c.channel, c.name]).sort()).toEqual([["AI", "ChatGPT"], ["Paid Other", "ChatGPT"]]);
    expect(Object.fromEntries(data.traffic.channels.map((c: Json) => [c.name, c.visitors]))).toEqual({ "Paid Other": 6, AI: 5 });

    // The digest names sources only, and never calls them free or AI.
    const digest = await digestMessage(rt, site, "daily", at + DAY);
    expect(digest.lines.join("\n")).toContain("ChatGPT: 11 visitors");
    expect(JSON.stringify(digest)).not.toMatch(/\bAI\b/);
  });
});
