import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { encryptString } from "../src/server/lib/crypto";
import { clearGoogleTokens, parseServiceAccountKey } from "../src/server/lib/google";
import { ingestEvent } from "../src/server/services/ingest";
import { recordPayment } from "../src/server/services/payments";
import { getSecret } from "../src/server/services/instance";
import { askedPage, getSearchConsole, HISTORY_DAYS, movedALot, pagePath, syncAllSearchConsole, syncSearchConsole } from "../src/server/services/search-console";
import { getSite } from "../src/server/services/sites";
import { d1Db } from "./d1";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DAY = 86_400_000;

async function serviceAccountKey() {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return {
    type: "service_account",
    client_email: "openrev@p.iam.gserviceaccount.com",
    private_key: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`,
  };
}

/** A fake Search Console: two properties, and the same three rows for every day. */
function fakeGoogle(properties = ["https://other.com/", "sc-domain:example.com"]) {
  const queried: string[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "gsc-token", expires_in: 3600 });
    if (url === "https://searchconsole.googleapis.com/webmasters/v3/sites") {
      return Response.json({ siteEntry: properties.map((siteUrl) => ({ siteUrl, permissionLevel: "siteFullUser" })) });
    }
    expect(url).toBe("https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query");
    const body = JSON.parse(String(init!.body));
    expect(body).toMatchObject({ dimensions: ["query", "page"], type: "web" });
    queried.push(body.startDate);
    return Response.json({
      rows: [
        { keys: ["openrev", "https://example.com/pricing/"], clicks: 6, impressions: 50, position: 2 },
        { keys: ["openrev", "http://example.com/pricing?ref=x"], clicks: 4, impressions: 30, position: 4 },
        { keys: ["open source analytics", "https://example.com/"], clicks: 5, impressions: 200, position: 8 },
        { keys: ["openrev pricing", "https://example.com/pricing"], clicks: 10, impressions: 20, position: 1 },
      ],
    });
  };
  return { fetchFn, queried };
}

describe("search console helpers", () => {
  it("stores landing pages like entry pages", () => {
    expect(pagePath("https://example.com/pricing/")).toBe("/pricing");
    expect(pagePath("https://example.com/caf%C3%A9?x=1")).toBe("/café");
    expect(pagePath("https://example.com")).toBe("/");
  });

  it("finds a page however someone writes it", () => {
    for (const v of ["/pricing", "/pricing/", " pricing ", "/pricing?ref=x", "https://www.example.com/pricing/?a=1#plans"]) expect(askedPage(v), v).toBe("/pricing");
    expect(askedPage("/caf%C3%A9")).toBe("/café");
    expect(askedPage("/café")).toBe("/café");
    expect(askedPage("/Pricing")).toBe("/Pricing"); // another page, as in the other reports
    expect(askedPage("/docs#intro")).toBe("/docs#intro"); // not /docs: Google has no pages after a "#"
    for (const v of ["", "  ", undefined, null, 5]) expect(askedPage(v)).toBeNull();
  });

  it("knows when a new position explains a new click rate", () => {
    for (const [a, b] of [[1, 1.5], [3, 2], [10, 12.5], [30, 12]]) expect(movedALot(a, b), `${a} to ${b}`).toBe(true);
    for (const [a, b] of [[1, 1.3], [4, 4.6], [10, 11], [20, 22], [5, 5]]) expect(movedALot(a, b), `${a} to ${b}`).toBe(false);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
] as [string, () => Promise<Database>][])("search console (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";

  const call = async (path: string, init: { body?: unknown; method?: string } = {}) => {
    const headers: Record<string, string> = { "User-Agent": UA };
    if (cookie) headers.Cookie = cookie;
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    if (body) headers["Content-Type"] = "application/json";
    const res = await app.request("http://openrev.test" + path, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    return { status: res.status, json: await res.json() };
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    siteId = (await call("/api/sites", { body: { domain: "example.com", timezone: "UTC", currency: "USD" } })).json.site.id;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearGoogleTokens();
  });

  it("connects to the property that matches the website, or asks which one", async () => {
    const key = await serviceAccountKey();
    vi.stubGlobal("fetch", fakeGoogle(["https://other.com/", "https://blog.example.org/"]).fetchFn);
    const none = await call(`/api/sites/${siteId}/search-console`, { body: { key: JSON.stringify(key) } });
    expect(none.status).toBe(400);
    expect(none.json.properties).toEqual(["https://blog.example.org/", "https://other.com/"]);

    vi.stubGlobal("fetch", fakeGoogle().fetchFn);
    const ok = await call(`/api/sites/${siteId}/search-console`, { body: { key: JSON.stringify(key) } });
    expect(ok.status).toBe(200);
    expect(ok.json.connection).toMatchObject({ property: "sc-domain:example.com", oldest: null, backfilled: false });
    expect((await call(`/api/sites/${siteId}/stats/meta`)).json.searchConsole).toBe(true);
  });

  it("syncs recent days, then history, and estimates revenue per keyword from landing pages", async () => {
    const site = (await getSite(rt.db, siteId))!;
    const now = Date.UTC(2026, 5, 15, 12);
    const google = fakeGoogle();
    let row = (await getSearchConsole(rt.db, siteId))!;
    const first = await syncSearchConsole(rt, site, row, { now, fetchFn: google.fetchFn });
    expect(google.queried).toEqual(["2026-06-12", "2026-06-13", "2026-06-14"]); // recent days first
    expect(first).toMatchObject({ newest: "2026-06-14", oldest: "2026-06-12", backfilled: false });

    row = (await getSearchConsole(rt.db, siteId))!;
    const history = await syncSearchConsole(rt, site, row, { now: now + 60_000, fetchFn: google.fetchFn, maxDays: 1000, maxStatements: 100_000 });
    expect(history.backfilled).toBe(true);
    expect(history.oldest).toBe(new Date(Date.UTC(2026, 5, 14) - HISTORY_DAYS * DAY).toISOString().slice(0, 10));
    expect(google.queried.length).toBe(HISTORY_DAYS + 1);

    // A Google organic visit that landed on /pricing and paid $49.
    const visit = await ingestEvent(
      rt,
      { type: "pageview", websiteId: siteId, href: "https://example.com/pricing", referrer: "https://www.google.com/", visitorId: "visitor-gsc-0001", sessionId: "session-gsc-0001" },
      { ip: "1.2.3.4", userAgent: UA, geo: null },
    );
    expect(visit.ok).toBe(true);
    await rt.db.run("UPDATE sessions SET started_at = ?, last_seen_at = ? WHERE id = 'session-gsc-0001'", [Date.UTC(2026, 5, 14, 8), Date.UTC(2026, 5, 14, 8)]);
    await rt.db.run("UPDATE events SET ts = ? WHERE session_id = 'session-gsc-0001'", [Date.UTC(2026, 5, 14, 8)]);
    await recordPayment(rt, site, {
      provider: "api",
      transactionId: "pi_gsc",
      type: "new",
      amount: 4900,
      currency: "USD",
      timestamp: Date.UTC(2026, 5, 14, 9),
      visitorId: "visitor-gsc-0001",
      sessionId: "session-gsc-0001",
    });

    const res = await call(`/api/sites/${siteId}/stats/search-keywords?from=2026-06-08&to=2026-06-14&sort=revenue`);
    expect(res.status).toBe(200);
    const byQuery = Object.fromEntries(res.json.rows.map((r: { query: string }) => [r.query, r]));
    // /pricing's $49 is split 70:70 by clicks between the two queries that led there; "/" earned nothing.
    expect(byQuery["openrev pricing"]).toMatchObject({ page: "/pricing", clicks: 70, revenue: 2450 });
    expect(byQuery["openrev"]).toMatchObject({ page: "/pricing", clicks: 70, impressions: 560, revenue: 2450 });
    expect(byQuery["openrev"].position).toBeCloseTo((2 * 50 + 4 * 30) / 80);
    expect(byQuery["open source analytics"]).toMatchObject({ page: "/", revenue: 0 });
    expect(res.json.rows[2].query).toBe("open source analytics");
    expect(res.json.totals).toMatchObject({ revenue: 4900, organic_revenue: 4900 });
  });

  it("narrows the report to one landing page, and compares it with the period before", async () => {
    const week = "from=2026-06-08&to=2026-06-14";
    const ask = async (page: string, range = week) => (await call(`/api/sites/${siteId}/stats/search-keywords?${range}&page=${encodeURIComponent(page)}`)).json;

    // Google knows this page with a slash, with a query string and without https: all of it is /pricing.
    const pricing = await ask("https://www.example.com/pricing/?ref=mail");
    expect(pricing.page).toBe("/pricing");
    expect(pricing.rows.map((r: { query: string }) => r.query).sort()).toEqual(["openrev", "openrev pricing"]);
    expect(pricing.totals).toMatchObject({ clicks: 140, impressions: 700, ctr: 0.2, revenue: 4900, organic_revenue: 4900 });
    expect(pricing.totals.position).toBeCloseTo((2 * 50 + 4 * 30 + 1 * 20) / 100);
    expect(pricing.previous).toMatchObject({ clicks: 140, impressions: 700, ctr: 0.2 });
    expect(pricing.position_changed).toBe(false);

    // The home page has its own numbers, and none of the money that /pricing brought in.
    expect((await ask("/")).totals).toMatchObject({ clicks: 35, impressions: 1400, ctr: 0.025, position: 8, revenue: 0, organic_revenue: 0 });
    expect(await ask("/Pricing")).toMatchObject({ rows: [], previous: null, position_changed: null, totals: { clicks: 0, ctr: 0, position: 0 } });

    // Without a page nothing is new but the click rate and position of all keywords.
    const all = (await call(`/api/sites/${siteId}/stats/search-keywords?${week}`)).json;
    expect(all.totals).toMatchObject({ clicks: 175, impressions: 2100 });
    for (const field of ["page", "previous", "position_changed"]) expect(all).not.toHaveProperty(field);

    // The home page climbs from 8 to 4 and its click rate doubles: that isn't its title.
    await rt.db.run("UPDATE search_stats SET position = position / 2, clicks = clicks * 2 WHERE site_id = ? AND page = '/' AND ts >= ?", [siteId, Date.UTC(2026, 5, 8)]);
    const climbed = await ask("/");
    expect(climbed).toMatchObject({ totals: { ctr: 0.05, position: 4 }, previous: { ctr: 0.025, position: 8 }, position_changed: true });

    // The API and assistants say the same.
    const key = (await call(`/api/sites/${siteId}/keys`, { body: { name: "backend" } })).json.key;
    const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
    const same = { page: "/", totals: climbed.totals, previous: climbed.previous, position_changed: true };
    const api = await app.request(`http://openrev.test/api/v1/analytics/search-keywords?${week}&page=/`, { headers });
    expect(await api.json()).toMatchObject({ ...same, data: [{ query: "open source analytics", clicks: 70 }] });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_search_keywords", arguments: { from: "2026-06-08", to: "2026-06-14", page: "/" } } });
    const mcp = (await (await app.request("http://openrev.test/mcp", { method: "POST", headers, body })).json()) as { result: { content: { text: string }[] } };
    expect(JSON.parse(mcp.result.content[0].text)).toMatchObject(same);

    // Nothing to compare with when the days before aren't all synced.
    const { oldest } = (await getSearchConsole(rt.db, siteId))!;
    await rt.db.run("UPDATE search_console SET oldest = '2026-06-03' WHERE site_id = ?", [siteId]);
    expect(await ask("/")).toMatchObject({ previous: null, position_changed: null, totals: { position: 4 } });
    await rt.db.run("UPDATE search_console SET oldest = ? WHERE site_id = ?", [oldest, siteId]);
  });

  it("syncs the history again when the website's timezone changes, so no day counts twice", async () => {
    const days = async () => (await rt.db.all<{ ts: number }>("SELECT DISTINCT ts FROM search_stats WHERE site_id = ? ORDER BY ts", [siteId])).map((r) => Number(r.ts));
    expect(await days()).toContain(Date.UTC(2026, 5, 14));

    const patched = await call(`/api/sites/${siteId}`, { method: "PATCH", body: { timezone: "America/New_York" } });
    expect(patched.status).toBe(200);
    expect(await days()).toEqual([]);
    expect(await getSearchConsole(rt.db, siteId)).toMatchObject({ property: "sc-domain:example.com", oldest: null, newest: null, recent_synced_at: null });

    const site = (await getSite(rt.db, siteId))!;
    await syncSearchConsole(rt, site, (await getSearchConsole(rt.db, siteId))!, { now: Date.UTC(2026, 5, 15, 12), fetchFn: fakeGoogle().fetchFn });
    // Midnight in New York (UTC-4 in June) for June 12-14, and nothing left at the UTC midnights.
    expect(await days()).toEqual([12, 13, 14].map((d) => Date.UTC(2026, 5, d, 4)));
  });

  it("disconnects and deletes the synced data", async () => {
    expect((await call(`/api/sites/${siteId}/search-console`, { method: "DELETE" })).status).toBe(200);
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM search_stats")).toEqual({ n: 0 });
    expect((await call(`/api/sites/${siteId}/stats/meta`)).json.searchConsole).toBe(false);
  });

  it("shares one statement budget between websites in a scheduled run, starting from a different one each run", async () => {
    const config = await encryptString(await getSecret(rt), JSON.stringify(parseServiceAccountKey(await serviceAccountKey())));
    for (const domain of ["a.example.com", "b.example.com", "c.example.com"]) {
      const id = (await call("/api/sites", { body: { domain, timezone: "UTC", currency: "USD" } })).json.site.id;
      await rt.db.run("INSERT INTO search_console (site_id, property, config, created_at) VALUES (?, ?, ?, ?)", [id, `sc-domain:${domain}`, config, 0]);
    }
    // 140 queries a day: a day takes 11 statements to store.
    const queried: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("oauth2")) return Response.json({ access_token: "gsc-token", expires_in: 3600 });
      queried.push(decodeURIComponent(url.split("/sites/")[1].split("/")[0]));
      return Response.json({ rows: Array.from({ length: 140 }, (_, i) => ({ keys: [`query ${i}`, "https://x.example.com/"], clicks: 1, impressions: 1, position: 1 })) });
    });
    const batch = rt.db.batch;
    let written = 0;
    rt.db.batch = (async (statements) => {
      written += statements.length;
      return batch.call(rt.db, statements);
    }) as typeof batch;
    try {
      const now = Date.UTC(2026, 5, 15, 12);
      await syncAllSearchConsole(rt, now, { left: 50, wrote: false });
      expect(written).toBeLessThanOrEqual(50);
      expect(new Set(queried).size).toBe(2); // the third website waits for the next run
      const firstRun = queried[0];
      queried.length = 0;
      await syncAllSearchConsole(rt, now + 600_000, { left: 50, wrote: false });
      expect(queried[0]).not.toBe(firstRun);
    } finally {
      rt.db.batch = batch;
    }
  });
});
