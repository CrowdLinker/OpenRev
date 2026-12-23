import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { buildStatsQuery } from "../src/server/routes/helpers";
import { adAccount, syncAds, syncAllAds } from "../src/server/services/ads";
import { adsConfigFromEnv } from "../src/server/lib/ad-ids";
import { profitReport, type ProfitGroup } from "../src/server/services/profit";
import { saveCosts } from "../src/server/services/costs";
import { getSecret } from "../src/server/services/instance";
import { sealMetaToken } from "../src/server/services/meta-ads";
import { decryptString } from "../src/server/lib/crypto";
import { getSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const BASE = "http://openrev.test";
const NOW = Date.parse("2026-06-20T15:00:00Z");
const TOKEN = "EAABtesttokentesttokentesttoken";
const HOURLY = "hourly_stats_aggregated_by_advertiser_time_zone";

interface Spend {
  at: string;
  campaign: string;
  set: string;
  ad: string;
  spend: number;
  clicks?: number;
  status?: string;
}

/** A fake Meta: ad accounts, and what their ads spent by the hour. No request leaves the test. */
function fakeMeta() {
  const state = {
    accounts: [{ account_id: "111", name: "Shop", currency: "USD", timezone_name: "UTC" }],
    names: { c1: "Launch", c2: "Retargeting" } as Record<string, string>,
    spend: [] as Spend[],
    error: null as null | { status: number; code: number; error_subcode?: number; message?: string },
    /** Levels with more rows than Meta gives. */
    tooMuch: [] as string[],
    requests: [] as URL[],
    auth: [] as (string | null)[],
  };
  const local = (tz: string, at: string) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, hour: p.hour };
  };
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== "https://graph.facebook.com") throw new Error(`unexpected request to ${url}`);
    if ((init?.method ?? "GET") !== "GET") throw new Error("only reads");
    state.requests.push(url);
    state.auth.push(new Headers(init?.headers).get("authorization"));
    const fail = (status: number, error: object) => Response.json({ error: { type: "OAuthException", message: "Nope", ...error } }, { status });
    if (state.error) return fail(state.error.status, state.error);
    if (url.pathname === "/v27.0/me/adaccounts") return Response.json({ data: state.accounts.map((a) => ({ ...a, id: `act_${a.account_id}` })) });
    const account = state.accounts.find((a) => url.pathname === `/v27.0/act_${a.account_id}/insights`)!;
    const q = url.searchParams;
    const level = q.get("level")!;
    if (state.tooMuch.includes(level)) return fail(400, { code: 100, error_subcode: 1487534 });
    const { since, until } = JSON.parse(q.get("time_range")!);
    const filter = JSON.parse(q.get("filtering") ?? "[]")[0];
    const rows = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const s of state.spend) {
      const { date, hour } = local(account.timezone_name, s.at);
      if (date < since || date > until) continue;
      // Unlike the account's total, lists leave out ads in a state that isn't asked for.
      if (level !== "account" && !(filter?.value ?? ["ACTIVE"]).includes(s.status ?? "ACTIVE")) continue;
      const hourly = q.get("breakdowns") === HOURLY;
      const ids = level === "ad" ? [s.campaign, s.set, s.ad] : level === "adset" ? [s.campaign, s.set] : level === "campaign" ? [s.campaign] : [];
      const key = [date, hourly ? hour : "", ...ids].join("|");
      const r = rows.get(key) ?? {
        date_start: date, date_stop: date, spend: 0, impressions: 0, inline_link_clicks: 0,
        ...(hourly ? { [HOURLY]: `${hour}:00:00 - ${hour}:59:59` } : {}),
        ...(ids[0] ? { campaign_id: ids[0], campaign_name: state.names[`c${ids[0]}`] ?? `Campaign ${ids[0]}` } : {}),
        ...(ids[1] ? { adset_id: ids[1], adset_name: `Set ${ids[1]}` } : {}),
        ...(ids[2] ? { ad_id: ids[2], ad_name: `Ad ${ids[2]}` } : {}),
      };
      r.spend += s.spend;
      r.impressions += 10;
      r.inline_link_clicks += s.clicks ?? 1;
      rows.set(key, r);
    }
    // Numbers arrive as text, without those that are zero, two rows a page.
    const all = [...rows.values()].map((r) => ({ ...r, spend: r.spend.toFixed(2), impressions: String(r.impressions), inline_link_clicks: r.inline_link_clicks ? String(r.inline_link_clicks) : undefined }));
    const start = Number(q.get("after") ?? 0);
    const more = start + 2 < all.length;
    return Response.json({ data: all.slice(start, start + 2), paging: { cursors: { after: String(start + 2) }, ...(more ? { next: `${url}&access_token=secret` } : {}) } });
  };
  return { state, fetchFn };
}

describe.each(DATABASES)("Meta Ads (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let site: Site;
  let meta: ReturnType<typeof fakeMeta>;
  let cookie = "";
  let nth = 0;

  const call = async (path: string, body?: unknown, method?: string) => {
    const res = await app.request(BASE + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    return { status: res.status, json: (await res.json().catch(() => null)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const connect = (body: object = {}) => call(`/api/sites/${site.id}/ads/meta_ads`, { token: TOKEN, ...body });
  const row = async () => (await adAccount(rt.db, site.id, "meta_ads"))!;
  const sync = async (now = NOW) => syncAds(rt, site, await row(), { now });
  const stored = async () =>
    (await rt.db.all<Record<string, unknown>>("SELECT day, campaign_id, ad_group_id, ad_id, cost, clicks FROM ad_costs WHERE site_id = ? ORDER BY day, campaign_id, ad_group_id, ad_id", [site.id])).map((r) => [r.day, r.campaign_id, r.ad_group_id, r.ad_id, Number(r.cost), Number(r.clicks)]);
  const report = async (group: ProfitGroup) => profitReport(rt.db, await buildStatsQuery(rt.db, site, { from: "2026-06-01", to: "2026-06-30" }, { revenue: true }), group, { now: NOW });
  const buy = async (day: string, amount: number, v: { campaign?: string; set?: string; ad?: string; platform?: string; source?: string } = {}) => {
    const id = `x${nth++}`;
    const t = Date.parse(`${day}T12:00:00Z`);
    await rt.db.run(
      "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, ad_platform, campaign_id, ad_group_id, ad_id) VALUES (?, ?, ?, ?, ?, 'Paid Social', ?, ?, ?, ?, ?)",
      [id, site.id, id, t, t, v.source ?? "Facebook", v.campaign ? (v.platform ?? "meta_ads") : null, v.campaign ?? null, v.set ?? null, v.ad ?? null],
    );
    await rt.db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, visitor_id, ts, type, amount, currency, revenue, revenue_currency, first_session_id, last_session_id, touch_session_id, created_at)
       VALUES (?, ?, 'api', ?, ?, ?, 'new', ?, 'USD', ?, 'USD', ?, ?, ?, ?)`,
      [`p${id}`, site.id, id, id, t + 1000, amount, amount, id, id, id, t],
    );
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    rt.config = { ...rt.config, metaAds: true };
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    site = (await getSite(rt.db, (await call("/api/sites", { domain: "example.com" })).json.site.id))!;
  });
  beforeEach(async () => {
    meta = fakeMeta();
    vi.stubGlobal("fetch", meta.fetchFn);
    for (const t of ["costs", "payments", "sessions", "ad_accounts", "ad_costs", "ad_names", "ad_tags", "jobs"]) await rt.db.run(`DELETE FROM ${t}`);
    site = { ...site, timezone: "UTC", currency: "USD", created_at: Date.parse("2026-05-01T00:00:00Z") };
    await rt.db.run("UPDATE sites SET timezone = 'UTC', currency = 'USD', created_at = ? WHERE id = ?", [site.created_at, site.id]);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("stores costs by ad and matches them with visits by campaign, ad set and ad", async () => {
    meta.state.spend = [
      { at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5, clicks: 4 },
      { at: "2026-06-18T11:00:00Z", campaign: "1", set: "11", ad: "112", spend: 2.5 },
      { at: "2026-06-19T10:00:00Z", campaign: "2", set: "21", ad: "211", spend: 1.25, clicks: 0 },
    ];
    expect((await connect()).json.account).toMatchObject({ ad_platform: "meta_ads", account_id: "111", account_name: "Shop" });
    await sync();
    expect(await stored()).toEqual([["2026-06-18", "1", "11", "111", 500, 4], ["2026-06-18", "1", "11", "112", 250, 1], ["2026-06-19", "2", "21", "211", 125, 0]]);
    await buy("2026-06-18", 900, { campaign: "1", set: "11", ad: "111", source: "Instagram" });
    const by = async (g: ProfitGroup) => (await report(g)).rows.map((r) => [r.value, r.cost, r.revenue, r.note]);
    expect(await by("source")).toEqual([["Facebook", 875, 900, null]]);
    expect(await by("utm_campaign")).toEqual([["Launch", 750, 900, null], ["Retargeting", 125, 0, "costs_without_visits"]]);
    expect(await by("ad_group")).toEqual([["Set 11", 750, 900, null], ["Set 21", 125, 0, "costs_without_visits"]]);
    expect(await by("ad")).toEqual([["Ad 111", 500, 900, null], ["Ad 112", 250, 0, "costs_without_visits"], ["Ad 211", 125, 0, "costs_without_visits"]]);
    // Only reads, and the token never in an address
    expect(new Set(meta.state.auth)).toEqual(new Set([`Bearer ${TOKEN}`]));
    expect(meta.state.requests.map(String).join()).not.toMatch(/access_token|EAAB/);
  });

  it("counts deleted and archived ads, and what the account spent on ads Meta doesn't list", async () => {
    meta.state.spend = [
      { at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5, status: "ARCHIVED" },
      { at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "112", spend: 3, status: "DELETED" },
      { at: "2026-06-18T10:00:00Z", campaign: "2", set: "21", ad: "211", spend: 2, status: "SOMETHING_NEW" },
    ];
    await connect();
    await sync();
    const { totals, rows } = await report("utm_campaign");
    expect(totals.cost).toBe(1000);
    expect(rows.map((r) => [r.value, r.cost, r.note])).toEqual([["Launch", 800, "costs_without_visits"], ["Ads Meta doesn't list", 200, null]]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source) VALUES ('old', ?, 'old', ?, ?, 'Direct', 'Direct')", [site.id, Date.now() - 86_400_000 * 300, 0]);
    expect((await call(`/api/sites/${site.id}/ads`)).json.unmatched.map((u: { campaign_id: string }) => u.campaign_id)).not.toContain("0");
  });

  it("reads by ad set, then by campaign, when an account has too many ads", async () => {
    meta.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }, { at: "2026-06-18T10:00:00Z", campaign: "1", set: "12", ad: "121", spend: 4 }];
    await connect();
    meta.state.tooMuch = ["ad"];
    await sync();
    expect((await stored()).map((r) => r.slice(1, 5))).toEqual([["1", "11", "", 500], ["1", "12", "", 400]]);
    // Its ads are one row then, also when some days were read by ad
    await buy("2026-06-18", 700, { campaign: "1", set: "11", ad: "111" });
    expect((await report("ad")).rows.map((r) => [r.ad_group, r.cost, r.revenue])).toEqual([["Set 11", 500, 700], ["Set 12", 400, 0]]);
    meta.state.tooMuch = ["ad", "adset"];
    await syncAds(rt, site, await row(), { now: NOW, recent: true });
    expect((await stored()).map((r) => r.slice(1, 5))).toEqual([["1", "", "", 900]]);
    for (const group of ["ad_group", "ad"] as const) expect((await report(group)).rows.map((r) => [r.campaign, r.ad_group_id, r.cost, r.revenue]), group).toEqual([["Launch", "", 900, 700]]);
    // The last days by ad again, the older ones still by campaign
    meta.state.tooMuch = [];
    meta.state.spend.push({ at: "2026-06-20T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 1 });
    await rt.db.run("UPDATE ad_costs SET day = '2026-06-10'");
    await syncAds(rt, site, { ...(await row()), settled_at: NOW }, { now: NOW, recent: true });
    expect((await stored()).map((r) => r.slice(0, 5))).toEqual([["2026-06-10", "1", "", "", 900], ["2026-06-18", "1", "11", "111", 500], ["2026-06-18", "1", "12", "121", 400], ["2026-06-20", "1", "11", "111", 100]]);
    expect((await report("ad")).rows.map((r) => [r.campaign, r.cost, r.revenue])).toEqual([["Launch", 1900, 700]]);
  });

  it("puts hours on the website's days, while Meta still has hours", async () => {
    meta.state.accounts[0].timezone_name = "America/Los_Angeles";
    site = { ...site, created_at: NOW - 430 * 86_400_000 };
    await rt.db.run("UPDATE sites SET created_at = ? WHERE id = ?", [site.created_at, site.id]);
    // 23:00 on the 17th in Los Angeles is the 18th in UTC
    meta.state.spend = [{ at: "2026-06-18T06:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }, { at: "2025-04-26T06:00:00Z", campaign: "1", set: "11", ad: "111", spend: 3 }];
    await connect();
    for (let i = 0; i < 20 && !(await sync()).done; i++);
    expect((await stored()).map((r) => [r[0], r[4]])).toEqual([["2025-04-25", 300], ["2026-06-18", 500]]);
  });

  it("splits each ad's days by its campaign's hours", async () => {
    meta.state.accounts[0].timezone_name = "America/Los_Angeles";
    // The 17th in Los Angeles: 13:00 is still the 17th in UTC, 23:00 is the 18th. Only campaign 1 spent at both.
    meta.state.spend = [
      ...["111", "112"].flatMap((ad) => [{ at: "2026-06-17T20:00:00Z", campaign: "1", set: "11", ad, spend: 3, clicks: 3 }, { at: "2026-06-18T06:00:00Z", campaign: "1", set: "11", ad, spend: 1, clicks: 1 }]),
      { at: "2026-06-18T06:00:00Z", campaign: "2", set: "21", ad: "211", spend: 5, clicks: 2 },
      { at: "2026-06-17T20:00:00Z", campaign: "3", set: "31", ad: "311", spend: 2, status: "SOMETHING_NEW" },
    ];
    await connect();
    await sync();
    const all = await stored();
    expect(all.filter((r) => r[1] !== "0")).toEqual([
      ["2026-06-17", "1", "11", "111", 300, 3], ["2026-06-17", "1", "11", "112", 300, 3],
      ["2026-06-18", "1", "11", "111", 100, 1], ["2026-06-18", "1", "11", "112", 100, 1], ["2026-06-18", "2", "21", "211", 500, 2],
    ]);
    expect(all.filter((r) => r[1] === "0").reduce((sum, r) => sum + Number(r[4]), 0)).toBe(200);
    // Hours are never asked for by ad
    expect(meta.state.requests.filter((u) => u.searchParams.get("breakdowns")).map((u) => u.searchParams.get("level"))).not.toContain("ad");
  });

  it("doesn't take rounding for ads that aren't listed, nor a tag of 0 for them", async () => {
    const get = meta.fetchFn;
    // The total is a cent more than the three ads, as each was rounded.
    vi.stubGlobal("fetch", async (u: string, i?: RequestInit) => {
      const res = await get(u, i);
      if (new URL(u).searchParams.get("level") !== "account") return res;
      const body = (await res.json()) as { data: { spend: string }[] };
      return Response.json({ ...body, data: body.data.map((r) => ({ ...r, spend: (Number(r.spend) + 0.01).toFixed(2) })) });
    });
    meta.state.spend = ["111", "112", "113"].map((ad) => ({ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad, spend: 1 }));
    await connect();
    await sync();
    expect((await stored()).map((r) => r[1])).toEqual(["1", "1", "1"]);
    vi.stubGlobal("fetch", get);
    meta.state.spend.push({ at: "2026-06-18T10:00:00Z", campaign: "9", set: "91", ad: "911", spend: 2, status: "SOMETHING_NEW" });
    await syncAds(rt, site, await row(), { now: NOW, recent: true });
    await buy("2026-06-18", 500, { source: "Newsletter" });
    await rt.db.run("UPDATE sessions SET utm_campaign = '0', channel = 'Email'");
    expect((await report("source")).rows.map((r) => [r.value, r.cost, r.revenue])).toEqual([["Facebook", 500, 0], ["Newsletter", 0, 500]]);
  });

  it("says what to do about an error, and takes a new token for the same account", async () => {
    expect((await connect({ token: "short" })).json.error).toMatch(/Paste the access token/);
    meta.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }];
    await connect();
    await sync();
    for (const [error, says, hours] of [
      [{ status: 400, code: 190 }, /Paste a new one/, 6],
      [{ status: 403, code: 200 }, /ads_read/, 6],
      [{ status: 400, code: 100, error_subcode: 3191001 }, /ads_read/, 6],
      // Every read times out, also by campaign
      [{ status: 400, code: 100, error_subcode: 1504018 }, /at once/, 6],
      [{ status: 400, code: 80000 }, /limit/, 1],
      [{ status: 500, code: 2 }, /right now/, 1],
    ] as const) {
      meta.state.error = error;
      await expect(syncAds(rt, site, await row(), { now: NOW, recent: true })).rejects.toThrow(says);
      expect((await row()).retry_at).toBe(NOW + hours * 3_600_000);
    }
    expect((await connect()).status).toBe(429);
    meta.state.error = null;
    const before = await row();
    expect((await connect({ token: `${TOKEN}new`, account: "111" })).status).toBe(200);
    expect(await row()).toMatchObject({ last_error: null, retry_at: null, oldest: before.oldest });
    expect(await stored()).toHaveLength(1);
    await syncAds(rt, site, await row(), { now: NOW, recent: true });
    expect(meta.state.auth.at(-1)).toBe(`Bearer ${TOKEN}new`);
  });

  it("keeps the token sealed, offers a choice of accounts, and disconnects", async () => {
    meta.state.accounts.push({ account_id: "222", name: "Agency", currency: "EUR", timezone_name: "Europe/Berlin" });
    expect((await connect()).json).toEqual({ account: null, accounts: [{ id: "222", name: "Agency", currency: "EUR" }, { id: "111", name: "Shop", currency: "USD" }] });
    await connect({ account: "111" });
    expect((await row()).config).not.toContain("EAAB");
    expect(JSON.stringify((await call(`/api/sites/${site.id}/ads`)).json)).not.toMatch(/EAAB|config/);
    expect((await call(`/api/sites/${site.id}/ads/meta_ads`, undefined, "DELETE")).status).toBe(200);
    expect(await adAccount(rt.db, site.id, "meta_ads")).toBeNull();
  });

  it.each(["UTC", "Asia/Tokyo"])("skips rows whose day isn't one, for a website in %s", async (timezone) => {
    site = { ...site, timezone };
    await rt.db.run("UPDATE sites SET timezone = ? WHERE id = ?", [timezone, site.id]);
    meta.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }];
    await connect();
    const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
      const body = (await (await meta.fetchFn(url as string, init)).json()) as { data: Record<string, unknown>[] };
      const bad = ["2026-06-18', '1', '', '', 1, 1, 1, 1), ('2026-06-18", "2026-02-30", undefined].map((date_start) => ({ ...body.data[0], date_start, spend: "9" }));
      return Response.json({ ...body, data: [...body.data, ...bad] });
    };
    await syncAds(rt, site, await row(), { now: NOW, fetchFn: fetchFn as typeof fetch });
    expect(await stored()).toEqual([["2026-06-18", "1", "11", "111", 500, 1]]);
  });

  it("is off without META_ADS, but a connected account can still get a new token", async () => {
    expect([adsConfigFromEnv({}), adsConfigFromEnv({ META_ADS: "0" }), adsConfigFromEnv({ META_ADS: "1" })]).toEqual([{ metaAds: false }, { metaAds: false }, { metaAds: true }]);
    const on = rt.config;
    try {
      rt.config = { ...on, metaAds: false };
      expect((await call("/api/instance")).json.metaAds).toBe(false);
      expect((await connect()).json.error).toMatch(/META_ADS/);
      expect(meta.state.requests).toHaveLength(0);
      rt.config = on;
      expect((await call("/api/instance")).json.metaAds).toBe(true);
      expect((await connect()).status).toBe(200);
      rt.config = { ...on, metaAds: false };
      expect((await connect({ token: `${TOKEN}new`, account: "111" })).status).toBe(200);
      await sync();
      expect(meta.state.auth.at(-1)).toBe(`Bearer ${TOKEN}new`);
    } finally {
      rt.config = on;
    }
  });

  it("stands beside Google Ads, and takes over hand-added costs for Facebook only", async () => {
    await saveCosts(rt, site, [{ amount: 9, date: "2026-06-18", source: "Facebook" }, { amount: 7, date: "2026-06-18", source: "Google" }], { origin: "manual", now: NOW });
    meta.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }];
    await connect();
    // Google's costs come by ad group: a visit's ad counts with it
    await rt.db.run("INSERT INTO ad_accounts (site_id, ad_platform, account_id, currency, timezone, config, retry_at, created_at) VALUES (?, 'google_ads', '9', 'USD', 'UTC', 'x', ?, 1)", [site.id, NOW * 2]);
    await rt.db.run("INSERT INTO ad_costs (site_id, ad_platform, day, campaign_id, ad_group_id, amount, currency, cost) VALUES (?, 'google_ads', '2026-06-18', '1', '51', 100, 'USD', 100)", [site.id]);
    await rt.db.run("INSERT INTO ad_names (site_id, ad_platform, level, id, name) VALUES (?, 'google_ads', 'campaign', '1', 'Brand')", [site.id]);
    await syncAllAds(rt, NOW);
    await buy("2026-06-18", 300, { campaign: "1", set: "51", ad: "77", platform: "google_ads", source: "Google" });
    await buy("2026-06-18", 800, { campaign: "1", set: "11", ad: "111" });
    const r = await report("ad");
    expect(r.ad_platforms).toEqual(["google_ads", "meta_ads"]);
    expect(r.totals.cost).toBe(500 + 700 + 100);
    expect(r.rows.map((x) => [x.ad_platform, x.campaign, x.cost, x.revenue, x.note])).toEqual([["meta_ads", "Launch", 500, 800, null], ["google_ads", "Brand", 100, 300, null]]);
  });

  it("tries again after an answer that was cut off, instead of taking it for all there is", async () => {
    meta.state.spend = ["111", "112", "113"].map((ad) => ({ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad, spend: 5 }));
    await connect();
    await sync();
    const before = await stored();
    for (const broken of ['{"data":[{"campaign_id":"1"', "{}"]) {
      vi.stubGlobal("fetch", async (input: string) => (new URL(input).searchParams.get("after") ? new Response(broken) : meta.fetchFn(input)));
      await expect(syncAds(rt, site, await row(), { now: NOW + 7 * 3_600_000 })).rejects.toThrow(/tries again later/);
      expect(await stored()).toEqual(before);
    }
  });

  it("keeps clicks on ads that aren't listed, also when they cost nothing", async () => {
    meta.state.spend = [
      { at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 10, clicks: 3 },
      { at: "2026-06-18T10:00:00Z", campaign: "2", set: "21", ad: "211", spend: 0, clicks: 2, status: "SOMETHING_NEW" },
    ];
    await connect();
    await sync();
    expect(await stored()).toEqual([["2026-06-18", "0", "", "", 0, 2], ["2026-06-18", "1", "11", "111", 1000, 3]]);
  });

  it("neither gains nor loses clicks when hours fall on two days", async () => {
    meta.state.accounts[0].timezone_name = "America/Los_Angeles";
    // Half of the campaign's clicks came on each day, one click for each ad
    meta.state.spend = ["1", "2", "3", "4", "5", "6"].map((ad, i) => ({ at: i % 2 ? "2026-06-17T20:00:00Z" : "2026-06-18T06:00:00Z", campaign: "1", set: "11", ad, spend: 1, clicks: 1 }));
    await connect();
    await sync();
    const clicks = (day: string) => stored().then((all) => all.filter((r) => r[0] === day).reduce((sum, r) => sum + Number(r[5]), 0));
    expect([await clicks("2026-06-17"), await clicks("2026-06-18")]).toEqual([3, 3]);
    const seen = await rt.db.all<{ n: number }>("SELECT SUM(impressions) AS n FROM ad_costs GROUP BY ad_id");
    expect(seen.map((r) => Number(r.n))).toEqual([10, 10, 10, 10, 10, 10]);
  });

  it("never mixes up two accounts connected at the same time", async () => {
    meta.state.accounts.push({ account_id: "222", name: "Other", currency: "EUR", timezone_name: "UTC" });
    const secret = await getSecret(rt);
    for (let i = 0; i < 5; i++) {
      await rt.db.run("DELETE FROM ad_accounts");
      const both = await Promise.all(["111", "222"].map((account) => connect({ token: `${TOKEN}${account}`, account })));
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      const now = await row();
      expect([await decryptString(secret, now.config), now.currency]).toEqual([`${TOKEN}${now.account_id}`, now.account_id === "111" ? "USD" : "EUR"]);
    }
  });

  it("counts someone who came by two ads once where those are one row", async () => {
    meta.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }, { at: "2026-06-18T10:00:00Z", campaign: "1", set: "12", ad: "121", spend: 5 }];
    await connect();
    await buy("2026-06-18", 700, { campaign: "1", set: "11", ad: "111" });
    await buy("2026-06-18", 700, { campaign: "1", set: "11", ad: "112" });
    await buy("2026-06-18", 700, { campaign: "1", set: "12", ad: "121" });
    await rt.db.run("UPDATE sessions SET visitor_id = 'same'");
    const visitors = async (g: ProfitGroup) => (await report(g)).rows.map((r) => [r.ad_group_id, r.ad_id, r.visitors]);
    await sync();
    expect(await visitors("ad")).toEqual(expect.arrayContaining([["11", "111", 1], ["11", "112", 1], ["12", "121", 1]]));
    meta.state.tooMuch = ["ad"];
    await syncAds(rt, site, await row(), { now: NOW, recent: true });
    expect(await visitors("ad")).toEqual([["11", "", 1], ["12", "", 1]]);
    expect(await visitors("ad_group")).toEqual([["11", undefined, 1], ["12", undefined, 1]]);
    meta.state.tooMuch = ["ad", "adset"];
    await syncAds(rt, site, await row(), { now: NOW, recent: true });
    expect(await visitors("ad")).toEqual([["", "", 1]]);
    expect(await visitors("ad_group")).toEqual([["", undefined, 1]]);
  });

  it("tells campaigns of the same name apart in filters, and gives no ids for both together", async () => {
    meta.state.names = { c1: "Sale", c2: "Sale" };
    meta.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }, { at: "2026-06-18T10:00:00Z", campaign: "2", set: "21", ad: "211", spend: 3 }];
    await connect();
    await buy("2026-06-18", 700, { campaign: "1", set: "11" });
    await buy("2026-06-18", 200, { campaign: "2", set: "21" });
    await rt.db.run("UPDATE sessions SET utm_campaign = CASE campaign_id WHEN '1' THEN 'alpha' ELSE 'beta' END");
    await sync();
    const q = await buildStatsQuery(rt.db, site, { from: "2026-06-01", to: "2026-06-30", filters: JSON.stringify([{ dim: "utm_campaign", op: "is", values: ["alpha"] }]) }, { revenue: true });
    expect(q.filters).toHaveLength(1);
    expect((await profitReport(rt.db, q, "utm_campaign", { now: NOW })).totals).toMatchObject({ cost: 500, revenue: 700 });
    const all = (await report("utm_campaign")).rows;
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ value: "Sale", cost: 800, revenue: 900, clicks: 2, visitors: 2, note: null });
    for (const key of ["ad_platform", "campaign_id", "campaign"]) expect(all[0]).not.toHaveProperty(key);
    expect((await report("ad_group")).rows.map((r) => [r.campaign_id, r.cost])).toEqual([["1", 500], ["2", 300]]);
    // Also when one of them only had sales in the range
    await rt.db.run("DELETE FROM ad_costs WHERE campaign_id = '2'");
    const [half] = (await report("utm_campaign")).rows;
    expect(half).toMatchObject({ value: "Sale", cost: 500, revenue: 900, visitors: 2 });
    expect(half).not.toHaveProperty("campaign_id");
    await syncAds(rt, site, await row(), { now: NOW, recent: true });
    // Who came by both is one visitor, and visits of either are visits of the row
    await rt.db.run("UPDATE sessions SET visitor_id = 'same', utm_campaign = NULL");
    expect((await report("utm_campaign")).rows[0]).toMatchObject({ value: "Sale", visitors: 1 });
    for (const only of ["1", "2"]) {
      await rt.db.run("DELETE FROM payments");
      await rt.db.run("UPDATE sessions SET campaign_id = ?", [only]);
      expect((await report("utm_campaign")).rows[0], only).toMatchObject({ value: "Sale", visitors: 1, note: "costs_without_revenue" });
    }
  });

  describe("with several websites", () => {
    const sites = ["a", "b", "c"].map((id) => `turn-${id}`);
    const costsOf = async () => (await rt.db.all<{ site_id: string; n: number }>("SELECT site_id, COUNT(*) AS n FROM ad_costs GROUP BY site_id ORDER BY site_id")).map((r) => [r.site_id, Number(r.n)]);
    const waiting = async () => (await rt.db.all<{ site_id: string }>("SELECT site_id FROM ad_accounts WHERE retry_at IS NOT NULL ORDER BY site_id")).map((r) => r.site_id);
    beforeEach(async () => {
      const config = await sealMetaToken(rt, TOKEN);
      for (const id of sites) {
        await rt.db.run("INSERT INTO sites (id, name, domain, timezone, currency, settings, created_at) VALUES (?, ?, ?, 'UTC', 'USD', '{}', ?)", [id, id, `${id}.example.com`, Date.parse("2026-06-01T00:00:00Z")]);
        await rt.db.run("INSERT INTO ad_accounts (site_id, ad_platform, account_id, currency, timezone, config, version, created_at) VALUES (?, 'meta_ads', '111', 'USD', 'UTC', ?, ?, 1)", [id, config, id]);
      }
    });
    afterEach(async () => {
      for (const id of sites) await rt.db.run("DELETE FROM sites WHERE id = ?", [id]);
    });

    it("gives every account its turn when the other syncs leave no room", async () => {
      meta.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: "111", spend: 5 }];
      // Two runs of three have too little left for any account; in the third, ads go first, with room for one.
      for (let i = 0; i < 9; i++) await syncAllAds(rt, NOW + i * 600_000, i % 3 === 2 ? { left: 7, wrote: false } : { left: i % 3 ? 6 : 0, wrote: true });
      expect(await costsOf()).toEqual(sites.map((id) => [id, 1]));
      // Once there's nothing left to read, none of them stays in front.
      for (let i = 9; i < 14; i++) await syncAllAds(rt, NOW + i * 600_000);
      expect(await waiting()).toEqual([]);
    });

    it("doesn't blame an account for the run's limit on requests", async () => {
      meta.state.spend = Array.from({ length: 42 }, (_, i) => ({ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: String(100 + i), spend: 1 }));
      await rt.db.run("UPDATE ad_accounts SET retry_at = CASE site_id WHEN 'turn-a' THEN 1 WHEN 'turn-b' THEN 2 ELSE 3 END");
      // 22 requests for the first; the second has more ads by then, and would need 26
      let asked = 0;
      vi.stubGlobal("fetch", (input: string) => {
        if (++asked === 23) meta.state.spend.push(...Array.from({ length: 8 }, (_, i) => ({ at: "2026-06-18T10:00:00Z", campaign: "1", set: "11", ad: String(200 + i), spend: 1 })));
        return meta.fetchFn(input);
      });
      await syncAllAds(rt, NOW);
      expect(asked).toBe(45);
      expect(await costsOf()).toEqual([["turn-a", 42]]);
      expect(await rt.db.all("SELECT site_id FROM ad_accounts WHERE last_error IS NOT NULL")).toEqual([]);
      expect(await waiting()).toEqual(["turn-b", "turn-c"]);
      asked = 100;
      await syncAllAds(rt, NOW + 600_000);
      expect(await costsOf()).toEqual([["turn-a", 42], ["turn-b", 50]]);
    });
  });
});
