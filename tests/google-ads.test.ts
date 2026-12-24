import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { adIds } from "../src/server/lib/ad-ids";
import { clearGoogleTokens } from "../src/server/lib/google";
import { buildStatsQuery, rangeInfo } from "../src/server/routes/helpers";
import { adAccount, onSiteDays, resyncAdStatements, syncAds, syncAllAds } from "../src/server/services/ads";
import { listCosts, saveCosts } from "../src/server/services/costs";
import { profitNotes, profitReport, type ProfitGroup } from "../src/server/services/profit";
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
const DAY = 86_400_000;

interface Spend {
  /** The start of the hour it was spent in. */
  at: string;
  campaign: string;
  group?: string;
  micros: number;
  clicks?: number;
}
/** A fake Google Ads: accounts, and what their campaigns and ad groups spent by the hour. No request leaves the test. */
function fakeAds() {
  const state = {
    accounts: { "111": { name: "Shop", currency: "USD", tz: "UTC", manager: false, tagging: true } } as Record<string, { name: string; currency: string; tz: string; manager: boolean; tagging: boolean }>,
    clients: {} as Record<string, string[]>,
    names: { "9001": "Brand", "9002": "Everything Max", "501": "Shoes", "502": "Hats" } as Record<string, string>,
    spend: [] as Spend[],
    error: null as null | { status: number; code: string },
    queries: [] as { url: string; query?: string; login: string | null }[],
  };
  const local = (tz: string, at: string) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
  };
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "at", expires_in: 3600 });
    if (url.startsWith("https://api.frankfurter.dev/v1/2")) return Response.json({ rates: { "2026-06-10": { EUR: 0.5 }, "2026-06-18": { EUR: 0.8 } } });
    if (!url.startsWith("https://googleads.googleapis.com/v26/")) throw new Error(`unexpected request to ${url}`);
    const headers = new Headers(init?.headers);
    const query = init?.body ? (JSON.parse(String(init.body)) as { query: string; pageToken?: string }) : undefined;
    state.queries.push({ url, query: query?.query, login: headers.get("login-customer-id") });
    if (state.error) {
      return Response.json({ error: { code: state.error.status, message: "The caller does not have permission", status: "PERMISSION_DENIED", details: [{ errors: [{ errorCode: { authorizationError: state.error.code }, message: "Nope" }] }] } }, { status: state.error.status });
    }
    if (url.endsWith("customers:listAccessibleCustomers")) return Response.json({ resourceNames: Object.keys(state.accounts).filter((id) => !Object.values(state.clients).flat().includes(id)).map((id) => `customers/${id}`) });
    const id = url.match(/customers\/(\d+)\/googleAds:search$/)![1];
    const account = state.accounts[id];
    const q = query!.query;
    if (/FROM customer LIMIT/.test(q)) return Response.json({ results: [{ customer: { id, descriptiveName: account.name, currencyCode: account.currency, timeZone: account.tz, manager: account.manager, autoTaggingEnabled: account.tagging } }] });
    if (/FROM customer_client/.test(q)) {
      return Response.json({ results: (state.clients[id] ?? []).map((k) => ({ customerClient: { id: k, descriptiveName: state.accounts[k].name, currencyCode: state.accounts[k].currency, timeZone: state.accounts[k].tz } })) });
    }
    const [, from, to] = q.match(/BETWEEN '([\d-]+)' AND '([\d-]+)'/)!;
    const hourly = q.includes("segments.hour");
    const byGroup = q.includes("FROM ad_group");
    const rows = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const s of state.spend) {
      if (byGroup && !s.group) continue;
      const { date, hour } = local(account.tz, s.at);
      if (date < from || date > to) continue;
      const key = [date, hourly ? hour : "", s.campaign, byGroup ? s.group : ""].join("|");
      const r = rows.get(key) ?? {
        ...(byGroup ? { adGroup: { id: s.group, name: state.names[s.group!] } } : { customer: { autoTaggingEnabled: account.tagging } }),
        campaign: { id: s.campaign, name: state.names[s.campaign] },
        segments: { date, ...(hourly ? { hour } : {}) },
        metrics: { costMicros: "0", clicks: "0", impressions: "0" },
      };
      // int64s arrive as text
      r.metrics.costMicros = String(Number(r.metrics.costMicros) + s.micros);
      r.metrics.clicks = String(Number(r.metrics.clicks) + (s.clicks ?? 1));
      r.metrics.impressions = String(Number(r.metrics.impressions) + 10);
      rows.set(key, r);
    }
    const all = [...rows.values()];
    // Two rows a page, to see that every page is read
    const start = Number(query!.pageToken ?? 0);
    return Response.json({ results: all.slice(start, start + 2), ...(start + 2 < all.length ? { nextPageToken: String(start + 2) } : {}) });
  };
  return { state, fetchFn };
}

describe("ad ids on a landing page", () => {
  const ids = (q: string) => Object.values(adIds(new URLSearchParams(q)));
  it("reads what the platforms and tags say, and nothing that may be the website's own", () => {
    expect(ids("gclid=x&gad_campaignid=9001")).toEqual(["google_ads", "9001", null, null]);
    expect(ids("gad_campaignid=9001&ad_group_id=501&ad_id=77")).toEqual(["google_ads", "9001", "501", "77"]);
    expect(ids("fbclid=x&utm_id=123456&ad_group_id=5&ad_id=6")).toEqual(["meta_ads", "123456", "5", "6"]);
    expect(ids("utm_source=Facebook&campaign_id=12")).toEqual(["meta_ads", "12", null, null]);
    for (const q of ["campaign_id=12", "gclid=x", "gclid=x&campaign_id={campaignid}", "utm_source=newsletter&utm_id=7", "gclid=x&utm_id=spring", "utm_source=constructor&campaign_id=12", "utm_source=__proto__&campaign_id=12"]) expect(ids(q), q).toEqual([null, null, null, null]);
  });
});

describe.each(DATABASES)("Google Ads (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let site: Site;
  let google: ReturnType<typeof fakeAds>;
  let pem = "";
  let nth = 0;

  function client() {
    let cookie = "";
    return async (path: string, body?: unknown, method?: string) => {
      const res = await app.request(BASE + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get("set-cookie");
      if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
      return { status: res.status, json: (await res.json().catch(() => null)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
  }
  const owner = client();
  const blind = client();
  const key = () => ({ type: "service_account", client_email: "ads@test.iam.gserviceaccount.com", private_key: pem });
  const connect = (body: object = {}) => owner(`/api/sites/${site.id}/ads/google_ads`, { key: key(), ...body });
  const sync = async (now = NOW) => syncAds(rt, site, (await adAccount(rt.db, site.id, "google_ads"))!, { now });
  const stored = async () =>
    (await rt.db.all<Record<string, unknown>>("SELECT day, campaign_id, ad_group_id, amount, cost, clicks FROM ad_costs WHERE site_id = ? ORDER BY day, campaign_id, ad_group_id", [site.id])).map((r) => [r.day, r.campaign_id, r.ad_group_id, Number(r.amount), Number(r.cost), Number(r.clicks)]);
  const visit = async (visitor: string, day: string, v: { channel?: string; source?: string; tag?: string; campaign?: string; group?: string } = {}) => {
    const id = `s${nth++}`;
    const t = Date.parse(`${day}T12:00:00Z`);
    await rt.db.run(
      "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, utm_campaign, ad_platform, campaign_id, ad_group_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, site.id, visitor, t, t, v.channel ?? "Paid Search", v.source ?? "Google", v.tag ?? null, v.campaign ? "google_ads" : null, v.campaign ?? null, v.group ?? null],
    );
    return id;
  };
  const pay = (visitor: string, day: string, amount: number, session: string | null) => {
    const t = Date.parse(`${day}T12:30:00Z`);
    return rt.db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, visitor_id, ts, type, amount, currency, revenue, revenue_currency, first_session_id, last_session_id, touch_session_id, created_at)
       VALUES (?, ?, 'api', ?, ?, ?, 'new', ?, 'USD', ?, 'USD', ?, ?, ?, ?)`,
      [`p${nth}`, site.id, `t${nth++}`, visitor, t, amount, amount, session, session, session, t],
    );
  };
  const report = async (group: ProfitGroup, query: Record<string, string> = {}) =>
    profitReport(rt.db, await buildStatsQuery(rt.db, site, { from: "2026-06-01", to: "2026-06-30", ...query }, { revenue: true }), group, { now: NOW });
  const setSite = async (patch: object) => {
    await rt.db.run(`UPDATE sites SET ${Object.keys(patch).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...Object.values(patch), site.id]);
    site = { ...site, ...patch };
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----`;
    await owner("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    const id = (await owner("/api/sites", { domain: "example.com" })).json.site.id;
    await owner("/api/admin/settings", { signupEnabled: true }, "PATCH");
    await blind("/api/auth/signup", { email: "blind@example.com", password: "supersecret", name: "Blind" });
    const blindId = (await rt.db.first<{ id: string }>("SELECT id FROM users WHERE email = 'blind@example.com'"))!.id;
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, 'admin', 0, 1)", [id, blindId]);
    site = (await getSite(rt.db, id))!;
  });
  beforeEach(async () => {
    clearGoogleTokens();
    google = fakeAds();
    vi.stubGlobal("fetch", google.fetchFn);
    for (const t of ["costs", "payments", "sessions", "ad_accounts", "ad_costs", "ad_names", "ad_tags", "jobs"]) await rt.db.run(`DELETE FROM ${t}`);
    await setSite({ timezone: "UTC", currency: "USD", created_at: Date.parse("2026-05-01T00:00:00Z") });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("stores costs by ad group, and what a campaign spent outside of them", async () => {
    google.state.spend = [
      { at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_500_000, clicks: 3 },
      { at: "2026-06-18T11:00:00Z", campaign: "9001", group: "502", micros: 500_000 },
      // Performance Max has no ad groups
      { at: "2026-06-18T12:00:00Z", campaign: "9002", micros: 7_250_000, clicks: 9 },
    ];
    expect((await connect()).json.account).toMatchObject({ account_id: "111", account_name: "Shop", currency: "USD" });
    await sync();
    expect(await stored()).toEqual([
      ["2026-06-18", "9001", "501", 150, 150, 3],
      ["2026-06-18", "9001", "502", 50, 50, 1],
      ["2026-06-18", "9002", "", 725, 725, 9],
    ]);
    const { rows, totals } = await report("utm_campaign");
    expect(totals.cost).toBe(925);
    expect(rows.map((r) => [r.value, r.campaign_id, r.cost, r.clicks])).toEqual([["Everything Max", "9002", 725, 9], ["Brand", "9001", 200, 4]]);
    expect(google.state.queries.filter((q) => q.query && !/^SELECT /.test(q.query))).toEqual([]);
  });

  it("replaces whole days when Google corrects them, also to nothing", async () => {
    google.state.spend = [{ at: "2026-06-10T10:00:00Z", campaign: "9001", group: "501", micros: 5_000_000 }, { at: "2026-06-19T10:00:00Z", campaign: "9001", group: "501", micros: 3_000_000 }];
    await connect();
    await sync();
    google.state.spend = [{ at: "2026-06-19T10:00:00Z", campaign: "9001", group: "501", micros: 2_000_000 }];
    // Soon after, there's only history left to read; 6 hours later the last days; a day later all 30.
    await sync(NOW + 3_600_000);
    expect((await stored()).map((r) => [r[0], r[3]])).toEqual([["2026-06-10", 500], ["2026-06-19", 300]]);
    await sync(NOW + 7 * 3_600_000);
    expect((await stored()).map((r) => [r[0], r[3]])).toEqual([["2026-06-10", 500], ["2026-06-19", 200]]);
    await sync(NOW + 25 * 3_600_000);
    expect((await stored()).map((r) => [r[0], r[3]])).toEqual([["2026-06-19", 200]]);
  });

  it("puts hours on the website's days when the account keeps another time", async () => {
    google.state.accounts["111"].tz = "America/Los_Angeles";
    await setSite({ timezone: "Europe/Berlin" });
    // 23:30 in Berlin on the 17th, and 00:30 on the 18th: both the 17th in Los Angeles.
    google.state.spend = [{ at: "2026-06-17T21:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }, { at: "2026-06-17T22:00:00Z", campaign: "9001", group: "501", micros: 2_000_000 }];
    await connect();
    await sync();
    expect((await stored()).map((r) => [r[0], r[3]])).toEqual([["2026-06-17", 100], ["2026-06-18", 200]]);
    const again = google.state.queries.length;
    await setSite({ timezone: "America/Los_Angeles" });
    await rt.db.run("DELETE FROM ad_costs");
    await rt.db.run("UPDATE ad_accounts SET oldest = NULL, newest = NULL, settled_at = NULL, recent_synced_at = NULL");
    await sync();
    expect((await stored()).map((r) => [r[0], r[3]])).toEqual([["2026-06-17", 300]]);
    expect(google.state.queries.slice(again).some((q) => q.query?.includes("segments.hour"))).toBe(false);
  });

  it("adds an hour that comes twice when the clocks go back", () => {
    const row = (day: string, hour: number, amount: number) => ({ day, hour, campaign_id: "1", ad_group_id: null, ad_id: null, amount, clicks: 0, impressions: 0 });
    const cells = onSiteDays([row("2026-11-01", 1, 5), row("2026-11-01", 23, 7), row("2026-11-02", 0, 1)], "America/New_York", "UTC", "2026-11-01", "2026-11-02");
    expect(cells.map((c) => [c.day, c.amount])).toEqual([["2026-11-01", 5], ["2026-11-02", 8]]);
  });

  it("skips rows whose day or campaign isn't one, with and without an hour", () => {
    const row = (day: string, hour: number | null, campaign_id = "1") => ({ day, hour, campaign_id, ad_group_id: "2'", ad_id: null, amount: 1, clicks: 0, impressions: 0 });
    const bad = ["2026-12-01', '1', '', '', 1, 1, 1, 1), ('2026-12-01", "2026-12-01'", "2026-12-1", "2026-12-011", "2026-02-30", ""];
    const cells = onSiteDays([...bad.flatMap((d) => [row(d, null), row(d, 5)]), row("2026-12-02", null, "1'"), row("2026-12-02", null)], "UTC", "UTC", "2026-01-01", "2026-12-31");
    expect(cells.map((c) => [c.day, c.campaign_id, c.ad_group_id])).toEqual([["2026-12-02", "1", ""]]);
  });

  it("converts another currency at each day's rate", async () => {
    google.state.accounts["111"].currency = "EUR";
    google.state.spend = [{ at: "2026-06-11T10:00:00Z", campaign: "9001", group: "501", micros: 8_000_000 }, { at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 8_000_000 }];
    await connect();
    await sync();
    expect((await stored()).map((r) => [r[0], r[3], r[4]])).toEqual([["2026-06-11", 800, 1600], ["2026-06-18", 800, 1000]]);
  });

  it("reads back to the website's first day, and says when it's done", async () => {
    google.state.spend = [{ at: "2026-05-02T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }, { at: "2026-04-20T10:00:00Z", campaign: "9001", group: "501", micros: 9_000_000 }];
    await connect();
    expect((await sync()).done).toBe(false);
    expect((await sync()).done).toBe(true);
    expect(await adAccount(rt.db, site.id, "google_ads")).toMatchObject({ oldest: "2026-05-01", newest: "2026-06-20", last_error: null });
    expect((await stored()).map((r) => r[0])).toEqual(["2026-05-02"]);
    // Weeks without a sync leave no gap.
    const later = NOW + 60 * DAY;
    google.state.spend.push({ at: "2026-07-01T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 });
    await sync(later);
    await sync(later);
    await sync(later);
    expect((await adAccount(rt.db, site.id, "google_ads"))!.newest).toBe("2026-08-19");
    expect((await stored()).map((r) => r[0])).toEqual(["2026-05-02", "2026-07-01"]);
  });

  it("counts instead of hand-added costs for the same thing, which come back after a disconnect", async () => {
    const add = (c: object) => saveCosts(rt, site, [c], { origin: "manual", onConflict: "keep", now: NOW });
    await add({ amount: 30, from: "2026-06-01", to: "2026-06-30", source: "Google", channel: "Paid Search" });
    await add({ amount: 12, date: "2026-06-18", source: "Google", channel: "Paid Search", name: "Agency fee" });
    await add({ amount: 5, date: "2026-06-18", source: "Facebook" });
    await add({ amount: 4, date: "2026-06-18", source: "Google", campaign: "Another account's" });
    const total = async () => (await report("channel")).totals.cost;
    expect(await total()).toBe(2000 + 1200 + 500 + 400);
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 7_000_000 }];
    await connect();
    await sync();
    expect(await total()).toBe(700 + 1200 + 500 + 400);
    const q = await buildStatsQuery(rt.db, site, { from: "2026-06-01", to: "2026-06-30" }, { revenue: true });
    const list = await listCosts(rt.db, site, q.range, { now: NOW });
    expect(list.costs.map((c) => [c.name ?? c.campaign ?? c.source, c.replaced_by]).sort()).toEqual([["Agency fee", null], ["Another account's", null], ["Facebook", null], ["Google", "google_ads"]]);
    expect((await owner(`/api/sites/${site.id}/ads/google_ads`, undefined, "DELETE")).status).toBe(200);
    expect(await total()).toBe(4100);
    expect(await stored()).toEqual([]);
  });

  it("matches visits by campaign id, by tag, and by an id used as tag", async () => {
    google.state.spend = [
      { at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 },
      { at: "2026-06-18T10:00:00Z", campaign: "9002", micros: 2_000_000 },
    ];
    await connect();
    await sync();
    // YouTube is a Google ad too when it says so
    await pay("a", "2026-06-18", 100, await visit("a", "2026-06-18", { campaign: "9001", tag: "summer", group: "501", source: "YouTube" }));
    await pay("b", "2026-06-18", 200, await visit("b", "2026-06-18", { tag: "brand" }));
    await pay("c", "2026-06-18", 400, await visit("c", "2026-06-18", { tag: "9002" }));
    await pay("d", "2026-06-18", 800, await visit("d", "2026-06-18", { channel: "Email", source: "Newsletter" }));
    const by = async (g: ProfitGroup, query = {}) => (await report(g, query)).rows.map((r) => [r.value, r.cost, r.revenue, r.note]);
    expect(await by("utm_campaign")).toEqual([["Everything Max", 200, 400, null], ["Brand", 100, 300, null], ["", 0, 800, "revenue_without_costs"]]);
    expect(await by("source")).toEqual([["Google", 300, 700, null], ["Newsletter", 0, 800, "revenue_without_costs"]]);
    expect(await by("ad_group")).toEqual([["", 200, 400, null], ["Shoes", 100, 100, null]]);
    const totals = await Promise.all((["channel", "source", "utm_campaign", "ad_group"] as const).map(async (g) => (await report(g)).totals));
    for (const t of totals) expect(t).toEqual(totals[0]);
    for (const tag of ["summer", "Brand"]) {
      const r = await report("utm_campaign", { filters: JSON.stringify([{ dim: "utm_campaign", op: "is", values: [tag] }]) });
      expect(r.totals.cost, tag).toBe(100);
    }
  });

  it("counts part of a day for part of it, and all of today up to now", async () => {
    google.state.spend = [{ at: "2026-06-19T10:00:00Z", campaign: "9001", group: "501", micros: 24_000_000 }, { at: "2026-06-20T10:00:00Z", campaign: "9001", group: "501", micros: 6_000_000 }];
    await connect();
    await sync();
    const cost = async (from: string, to: string) => {
      const q = await buildStatsQuery(rt.db, site, { from: "2026-06-19", to: "2026-06-20" }, { revenue: true });
      return (await profitReport(rt.db, { ...q, range: { ...q.range, from: Date.parse(from), to: Date.parse(to) } }, "channel", { now: NOW })).totals.cost;
    };
    expect(await cost("2026-06-20T00:00:00Z", "2026-06-21T00:00:00Z")).toBe(600);
    expect(await cost("2026-06-20T00:00:00Z", "2026-06-20T15:00:00Z")).toBe(600);
    expect(await cost("2026-06-19T18:00:00Z", "2026-06-21T00:00:00Z")).toBe(600 + 600);
  });

  it("says which campaigns have clicks but no visits, and why", async () => {
    google.state.spend = ["9001", "9002"].map((campaign) => ({ at: new Date(Date.now() - 2 * DAY).toISOString().slice(0, 13) + ":00:00Z", campaign, micros: 1_000_000 }));
    const day = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
    await setSite({ created_at: Date.now() - 20 * DAY });
    await connect();
    await sync(Date.now());
    const status = async () => (await owner(`/api/sites/${site.id}/ads`)).json;
    // Without any visit yet, nothing can be said.
    expect((await status()).unmatched).toEqual([]);
    await visit("a", day(10), { channel: "Direct" });
    await visit("b", day(1), { campaign: "9001" });
    expect(await status()).toMatchObject({ unmatched: [{ campaign: "Everything Max", campaign_id: "9002", reason: "no_visits" }], ad_groups: { google_ads: false } });
    await rt.db.run("UPDATE ad_accounts SET auto_tagging = 0");
    expect((await status()).unmatched[0].reason).toBe("auto_tagging_off");
    // The script came after the clicks.
    await rt.db.run("DELETE FROM sessions");
    await visit("b", day(1), { campaign: "9001" });
    expect((await status()).unmatched).toEqual([]);
  });

  it("finds accounts under a manager account and signs in through it", async () => {
    google.state.accounts = {
      "700": { name: "Agency", currency: "USD", tz: "UTC", manager: true, tagging: true },
      "701": { name: "Client A", currency: "USD", tz: "UTC", manager: false, tagging: true },
      "702": { name: "Client B", currency: "EUR", tz: "UTC", manager: false, tagging: true },
    };
    google.state.clients = { "700": ["701", "702"] };
    expect((await connect()).json).toEqual({ account: null, accounts: [{ id: "701", name: "Client A", currency: "USD" }, { id: "702", name: "Client B", currency: "EUR" }] });
    expect((await connect({ account: "701" })).json.account.account_id).toBe("701");
    google.state.queries = [];
    await sync();
    expect(google.state.queries.every((q) => q.login === "700")).toBe(true);
    expect((await connect({ account: "999" })).json.account).toBeNull();
  });

  it("says what to do when Google refuses, and keeps what's stored", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    await connect();
    await sync();
    google.state.error = { status: 403, code: "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION" };
    await expect(sync(NOW + DAY)).rejects.toThrow(/apply for Explorer access/);
    expect((await adAccount(rt.db, site.id, "google_ads"))!.last_error).toMatch(/Explorer/);
    expect(await stored()).toHaveLength(1);
    expect((await connect()).status).toBe(400);
  });

  it("doesn't bring numbers back after a disconnect or a change of days", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    await connect();
    const row = (await adAccount(rt.db, site.id, "google_ads"))!;
    const during = (change: () => Promise<unknown>) => syncAds(rt, site, row, { now: NOW, fetchFn: async (u, i) => (u.includes(":search") && (await change()), google.fetchFn(u, i)) });
    await during(() => rt.db.run("UPDATE sites SET timezone = 'Asia/Tokyo' WHERE id = ?", [site.id]));
    expect(await stored()).toEqual([]);
    expect((await adAccount(rt.db, site.id, "google_ads"))!.newest).toBeNull();
    await rt.db.run("UPDATE sites SET timezone = 'UTC' WHERE id = ?", [site.id]);
    await during(() => rt.db.run("DELETE FROM ad_accounts"));
    expect(await stored()).toEqual([]);
  });

  it("loses no days when the website is reset, the account connected again, or another sync is faster", async () => {
    google.state.spend = [{ at: "2026-05-03T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }, { at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    const finish = async () => {
      for (let i = 0; i < 5 && !(await sync()).done; i++);
      expect((await stored()).map((r) => r[0])).toEqual(["2026-05-03", "2026-06-18"]);
      expect(await adAccount(rt.db, site.id, "google_ads")).toMatchObject({ oldest: "2026-05-01", newest: "2026-06-20" });
    };
    await connect();
    await finish();
    const changes: (() => Promise<unknown>)[] = [
      () => rt.db.batch(resyncAdStatements(site.id)),
      async () => { await owner(`/api/sites/${site.id}/ads/google_ads`, undefined, "DELETE"); await connect(); },
    ];
    for (const change of changes) {
      const row = (await adAccount(rt.db, site.id, "google_ads"))!;
      let changed = false;
      const result = await syncAds(rt, site, row, { now: NOW, recent: true, fetchFn: async (u, i) => { if (!changed) { changed = true; await change(); } return google.fetchFn(u, i); } });
      expect(result).toEqual({ days: 0, done: false, stopped: false });
      expect((await adAccount(rt.db, site.id, "google_ads"))!.oldest).toBeNull();
      await finish();
    }
    // Two at once from the same start: the slower one changes nothing.
    await rt.db.batch(resyncAdStatements(site.id));
    const row = (await adAccount(rt.db, site.id, "google_ads"))!;
    await Promise.all([syncAds(rt, site, row, { now: NOW }), syncAds(rt, site, row, { now: NOW })]);
    await finish();
  });

  it("knows a hand-added cost by the tag of the campaign's links, and keeps it for filters", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    await visit("a", "2026-06-18", { campaign: "9001", tag: "summer", source: "YouTube" });
    await saveCosts(rt, site, [{ amount: 1, date: "2026-06-18", source: "Google", campaign: "Summer" }], { origin: "manual", now: NOW });
    await connect();
    await sync();
    expect((await report("channel")).totals.cost).toBe(100);
    expect((await report("source")).rows.map((r) => [r.value, r.note])).toEqual([["Google", "costs_without_revenue"]]);
    expect((await report("utm_campaign", { filters: JSON.stringify([{ dim: "utm_campaign", op: "is", values: ["summer"] }]) })).totals.cost).toBe(100);
    const groups = async () => (await report("ad_group")).rows.map((r) => [r.value, r.cost, r.revenue, r.note]);
    expect(await groups()).toEqual([["Shoes", 100, 0, "ad_groups_not_tagged"]]);
    await pay("a", "2026-06-19", 700, await visit("a", "2026-06-19", { campaign: "9001" }));
    expect(await groups()).toEqual([["Shoes", 100, 0, "ad_groups_not_tagged"], ["", 0, 700, "revenue_without_costs"]]);
  });

  it("waits for the exchange rates of past days", async () => {
    google.state.accounts["111"].currency = "EUR";
    google.state.spend = [{ at: "2026-06-10T10:00:00Z", campaign: "9001", micros: 1_000_000 }];
    let down = true;
    const get = google.fetchFn;
    vi.stubGlobal("fetch", async (u: string, i?: RequestInit) => (down && String(u).includes("frankfurter") ? new Response("down", { status: 503 }) : get(u, i)));
    await connect();
    await expect(sync()).rejects.toThrow(/exchange rates/);
    expect(await adAccount(rt.db, site.id, "google_ads")).toMatchObject({ last_error: expect.stringMatching(/exchange rates/), newest: null, retry_at: NOW + 3_600_000 });
    down = false;
    for (let i = 0; i < 5 && !(await sync()).done; i++);
    expect(await rt.db.first("SELECT amount, cost FROM ad_costs")).toMatchObject({ amount: 100, cost: 200 });
  });

  it("still knows that a campaign had visits after old ones are deleted", async () => {
    google.state.spend = [{ at: "2026-05-10T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }, { at: "2026-05-10T10:00:00Z", campaign: "9002", micros: 500_000 }];
    await visit("a", "2026-05-10", { campaign: "9001", group: "501" });
    await connect();
    for (let i = 0; i < 5 && !(await sync()).done; i++);
    await rt.db.run("DELETE FROM sessions");
    for (const group of ["utm_campaign", "ad_group"] as const) {
      expect((await report(group, { from: "2026-05-01", to: "2026-05-31" })).rows.map((r) => [r.campaign_id, r.note]), group).toEqual([["9001", "costs_without_revenue"], ["9002", "costs_without_visits"]]);
    }
  });

  it("counts visitors per ad group from the day that still has all visits", async () => {
    google.state.spend = [{ at: "2026-05-10T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    // Of the days before raw_from, only people who paid are left.
    await visit("old", "2026-05-10", { campaign: "9001", group: "501" });
    await visit("new", "2026-05-20", { campaign: "9001", group: "501" });
    await connect();
    for (let i = 0; i < 5 && !(await sync()).done; i++);
    const read = async () => {
      const [row] = (await report("ad_group", { from: "2026-05-01", to: "2026-05-31" })).rows;
      return [row.visitors, row.cost];
    };
    expect(await read()).toEqual([2, 100]);
    await setSite({ raw_from: Date.parse("2026-05-15T00:00:00Z") });
    expect(await read()).toEqual([1, 100]);
    expect(rangeInfo(await buildStatsQuery(rt.db, site, { from: "2026-05-01", to: "2026-05-31" }, { revenue: true }), profitNotes("ad_group"))).toMatchObject({ limitedFrom: "2026-05-15" });
    await setSite({ raw_from: null });
  });

  it("counts visits tagged with the campaign's id", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    await visit("a", "2026-06-18", { tag: "9001" });
    await connect();
    await sync();
    expect((await report("utm_campaign")).rows.map((r) => [r.value, r.visitors, r.note])).toEqual([["Brand", 1, "costs_without_revenue"]]);
  });

  it("adds up what each ad group spent below a cent", async () => {
    google.state.spend = Array.from({ length: 30 }, (_, i) => ({ at: "2026-06-18T10:00:00Z", campaign: "9001", group: String(600 + i), micros: 4_000 }));
    await connect();
    await sync();
    expect((await stored()).reduce((sum, r) => sum + Number(r[3]), 0)).toBe(12);
  });

  it("reads the last days again when asked, and leaves a refusing Google alone for a while", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    await connect();
    for (let i = 0; i < 5 && !(await sync()).done; i++);
    google.state.spend[0].micros = 2_000_000;
    await sync(NOW + 3_600_000);
    expect((await stored())[0][3]).toBe(100);
    await syncAds(rt, site, (await adAccount(rt.db, site.id, "google_ads"))!, { now: NOW + 3_600_000, recent: true });
    expect((await stored())[0][3]).toBe(200);
    google.state.error = { status: 403, code: "USER_PERMISSION_DENIED" };
    google.state.queries = [];
    await syncAllAds(rt, NOW + DAY);
    const asked = google.state.queries.length;
    expect(asked).toBeGreaterThan(0);
    await syncAllAds(rt, NOW + DAY + 5 * 3_600_000);
    expect(google.state.queries.length).toBe(asked);
    google.state.error = null;
    await syncAllAds(rt, NOW + DAY + 6 * 3_600_000);
    expect(await adAccount(rt.db, site.id, "google_ads")).toMatchObject({ last_error: null, retry_at: null });
  });

  it("starts again after the website's timezone or currency changed", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    for (const patch of [{ timezone: "Asia/Tokyo" }, { currency: "EUR" }]) {
      await connect();
      await sync();
      expect(await stored()).toHaveLength(1);
      expect((await owner(`/api/sites/${site.id}`, patch, "PATCH")).status).toBe(200);
      expect(await stored()).toEqual([]);
      expect((await adAccount(rt.db, site.id, "google_ads"))!.newest).toBeNull();
      site = (await getSite(rt.db, site.id))!;
    }
  });

  it.runIf(_name === "postgres")("leaves nothing of a sync that was still writing when the currency changed or the website was reset", async () => {
    for (const change of [() => owner(`/api/sites/${site.id}`, { currency: "EUR" }, "PATCH"), () => owner(`/api/sites/${site.id}/reset`, {})]) {
      await connect();
      // A sync under way: it has taken the account and written a day, and isn't done.
      const writing = rt.db.batch([
        { sql: "UPDATE ad_accounts SET version = 'sync' WHERE site_id = ?", params: [site.id] },
        { sql: "INSERT INTO ad_costs (site_id, ad_platform, day, campaign_id, amount, currency, cost) VALUES (?, 'google_ads', '2026-05-10', '9001', 100, 'USD', 100)", params: [site.id] },
        { sql: "SELECT pg_sleep(0.6)" },
      ]);
      await new Promise((r) => setTimeout(r, 200));
      expect((await change()).status).toBe(200);
      await writing;
      expect(await stored()).toEqual([]);
    }
  });

  it("changes the currency only together with starting again", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    await connect();
    await sync();
    const run = rt.db.batch.bind(rt.db);
    const batch = vi.spyOn(rt.db, "batch").mockImplementation(async (all) => {
      if (all.some((s) => s.sql.startsWith("DELETE FROM ad_costs"))) throw new Error("lost");
      return run(all);
    });
    expect((await owner(`/api/sites/${site.id}`, { currency: "EUR" }, "PATCH")).status).toBe(500);
    batch.mockRestore();
    expect((await rt.db.first<{ currency: string }>("SELECT currency FROM sites WHERE id = ?", [site.id]))!.currency).toBe("USD");
    expect(await stored()).toHaveLength(1);
    // The same currency again reads nothing again
    expect((await owner(`/api/sites/${site.id}`, { currency: "USD", timezone: "UTC", settings: {} }, "PATCH")).status).toBe(200);
    expect(await stored()).toHaveLength(1);
    expect((await owner(`/api/sites/${site.id}`, { currency: "EUR", settings: {} }, "PATCH")).status).toBe(200);
    expect(await stored()).toEqual([]);
  });

  it("keeps the key sealed, and is only for admins who see revenue", async () => {
    await connect();
    const row = await rt.db.first<{ config: string }>("SELECT config FROM ad_accounts");
    expect(row!.config).not.toContain("PRIVATE KEY");
    expect(row!.config).not.toContain("gserviceaccount");
    expect(JSON.stringify((await owner(`/api/sites/${site.id}/ads`)).json)).not.toMatch(/PRIVATE|config|gserviceaccount/);
    for (const [path, body, method] of [["", undefined, "GET"], ["/google_ads", {}, "POST"], ["/google_ads/sync", {}, "POST"], ["/google_ads", undefined, "DELETE"]] as const) {
      expect((await blind(`/api/sites/${site.id}/ads${path}`, body, method)).status, path).toBe(403);
      expect((await client()(`/api/sites/${site.id}/ads${path}`, body, method)).status, path).toBe(401);
    }
    expect((await blind(`/api/sites/${site.id}/google/google-ads/authorize`, {})).status).toBe(403);
    // The operator turns the sign-in on once Google lets the instance's project read ad accounts.
    rt.config = { ...rt.config, googleClientId: "id", googleClientSecret: "secret" };
    expect((await owner(`/api/sites/${site.id}/google/google-ads/authorize`, {})).json.error).toMatch(/GOOGLE_ADS_CONNECT/);
    rt.config = { ...rt.config, googleAds: true };
    expect((await owner(`/api/sites/${site.id}/google/google-ads/authorize`, {})).json.url).toContain(encodeURIComponent("https://www.googleapis.com/auth/adwords"));
    expect((await owner("/api/instance")).json.googleAds).toBe(true);
    expect((await owner(`/api/sites/${site.id}/ads/tiktok_ads`, {})).status).toBe(404);
  });

  it("is read by the scheduled job", async () => {
    google.state.spend = [{ at: "2026-06-18T10:00:00Z", campaign: "9001", group: "501", micros: 1_000_000 }];
    await connect();
    await syncAllAds(rt, NOW);
    expect(await stored()).toHaveLength(1);
  });
});
