import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import type { Filter } from "../src/server/services/stats";
import { buildStatsQuery } from "../src/server/routes/helpers";
import { PAID_SINCE, PAID_SINCE_FROM } from "../src/server/services/installs";
import { profitReport, type ProfitGroup } from "../src/server/services/profit";
import { getSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const NOW = Date.parse("2026-06-20T15:00:00Z");
const at = (day: string) => Date.parse(`${day}T12:00:00Z`);

describe.each(DATABASES)("app installs next to ad costs (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let site: Site;
  let cookie = "";
  let nth = 0;

  const insert = (table: string, row: Record<string, string | number | null>) =>
    rt.db.run(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
  const call = async (path: string, body?: unknown, method?: string, headers: Record<string, string> = {}) => {
    const res = await app.request("http://openrev.test" + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    return { status: res.status, json: (await res.json().catch(() => null)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const cost = (platform: string, campaign: string, set: string, ad: string, amount: number, day = "2026-06-10") =>
    insert("ad_costs", { site_id: site.id, ad_platform: platform, currency: "USD", day, campaign_id: campaign, ad_group_id: set, ad_id: ad, amount, cost: amount, clicks: 5, impressions: 50 });
  /** An install, and optionally what the person paid a day later. */
  const install = async (v: { platform?: string | null; campaign?: string; set?: string; ad?: string; basis?: string; day?: string; kind?: string; paid?: number; visitor?: string } = {}) => {
    const id = `install-${nth++}`;
    const visitor = v.visitor ?? id;
    const ts = at(v.day ?? "2026-06-12");
    await insert("installs", {
      site_id: site.id, id, visitor_id: visitor, ts, app_id: "com.lumen.app", kind: v.kind ?? "install", basis: v.basis ?? "meta", ad_platform: v.platform === undefined ? "meta_ads" : v.platform,
      campaign_id: v.campaign ?? null, ad_group_id: v.set ?? null, ad_id: v.ad ?? null,
    });
    if (v.paid) await pay(visitor, ts + 86_400_000, v.paid);
  };
  const pay = (visitor: string, ts: number, amount: number, session: string | null = null) =>
    insert("payments", {
      id: `pay-${nth}`, site_id: site.id, provider: "api", transaction_id: `t-${nth++}`, visitor_id: visitor, ts, type: "new", amount, currency: "USD", revenue: amount, revenue_currency: "USD",
      first_session_id: session, last_session_id: session, touch_session_id: session, created_at: ts,
    });
  const report = async (group: ProfitGroup, filters: Filter[] = [], opts: { installs?: boolean } = { installs: true }) =>
    profitReport(rt.db, await buildStatsQuery(rt.db, site, { from: "2026-06-01", to: "2026-06-30", filters: JSON.stringify(filters) }, { revenue: true }), group, { now: NOW, ...opts });
  const short = (r: Awaited<ReturnType<typeof report>>) =>
    // Payments without a visit have a row of their own, which no ad has a part in.
    r.rows.filter((x) => x.value !== "__unattributed__").map((x) => [x.value, x.cost, x.app_installs && [x.app_installs.installs, x.app_installs.cost_per_install, x.app_installs.revenue, x.app_installs.customers, x.app_installs.complete]]);

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    site = (await getSite(rt.db, (await call("/api/sites", { domain: "example.com" })).json.site.id))!;
  });
  beforeEach(async () => {
    for (const t of ["payments", "sessions", "installs", "ad_postbacks", "ad_accounts", "ad_costs", "ad_names", "ad_tags"]) await rt.db.run(`DELETE FROM ${t}`);
    site = { ...site, timezone: "UTC", currency: "USD", created_at: at("2026-05-01") };
    await rt.db.run("UPDATE sites SET timezone = 'UTC', currency = 'USD', created_at = ? WHERE id = ?", [site.created_at, site.id]);
    for (const p of ["meta_ads", "google_ads"]) await insert("ad_accounts", { site_id: site.id, ad_platform: p, account_id: "1", account_name: "Shop", currency: "USD", timezone: "UTC", config: "x", created_at: site.created_at });
    const names: [string, string, string, string][] = [
      ["meta_ads", "campaign", "1", "Launch"], ["meta_ads", "campaign", "2", "Retargeting"], ["google_ads", "campaign", "7", "Search"],
      ["meta_ads", "ad_group", "11", "Set 11"], ["meta_ads", "ad_group", "12", "Set 12"], ["meta_ads", "ad", "111", "Ad 111"], ["meta_ads", "ad", "112", "Ad 112"],
    ];
    for (const [ad_platform, level, id, name] of names) await insert("ad_names", { site_id: site.id, ad_platform, level, id, name });
    await cost("meta_ads", "1", "11", "111", 1000);
    await cost("meta_ads", "1", "11", "112", 500);
    await cost("meta_ads", "2", "12", "121", 300);
  });

  it("shows installs, what each cost and what the people paid, by campaign, ad set and ad", async () => {
    await install({ campaign: "1", set: "11", ad: "111", paid: 900 });
    await install({ campaign: "1", set: "11", ad: "111" });
    await install({ campaign: "1", set: "11", ad: "112", paid: 100 });
    expect(short(await report("utm_campaign"))).toEqual([["Launch", 1500, [3, 500, 1000, 2, true]], ["Retargeting", 300, [0, null, 0, 0, true]]]);
    expect(short(await report("ad_group"))).toEqual([["Set 11", 1500, [3, 500, 1000, 2, true]], ["Set 12", 300, [0, null, 0, 0, true]]]);
    expect(short(await report("ad"))).toEqual([["Ad 111", 1000, [2, 500, 900, 1, true]], ["Ad 112", 500, [1, 500, 100, 1, true]], ["121", 300, [0, null, 0, 0, true]]]);
    // What they paid belongs to no visit of the campaign, so it isn't its revenue. And its ads led to the store, not to the website.
    expect((await report("utm_campaign")).rows.map((r) => [r.value, r.revenue, r.note])).toEqual([["Launch", 0, null], ["Retargeting", 0, "costs_without_visits"], ["__unattributed__", 1000, "revenue_without_costs"]]);
  });

  it("counts only new installs of the period that an ad platform names", async () => {
    await install({ campaign: "1", set: "11", ad: "111" });
    await install({ campaign: "1", set: "11", ad: "111", kind: "reinstall" });
    await install({ campaign: "1", set: "11", ad: "111", day: "2026-05-20" });
    await install({ platform: null, basis: "none" });
    await install({ platform: null, basis: "website", campaign: "1" });
    await install({ platform: "apple_ads", basis: "apple_ads", campaign: "1" });
    await insert("ad_postbacks", { site_id: site.id, id: "pb", sequence: 0, ts: at("2026-06-12"), kind: "skadnetwork", app_store_id: "123456", network: "v9wttpbfk9.skadnetwork", source_identifier: "1", conversion: "download", interaction: "click" });
    const r = await report("utm_campaign");
    expect(short(r)[0]).toEqual(["Launch", 1500, [1, 1500, 0, 0, false]]);
    // Apple's totals aren't counted, but they tell that there were more.
    expect(short(r)[1]).toEqual(["Retargeting", 300, [null, null, 0, 0, false]]);
    expect(r.unmatched_installs).toEqual([{ ad_platform: "meta_ads", reason: "iphone", installs: null }]);
  });

  it("says when an install doesn't tell its campaign, instead of showing none", async () => {
    await install({ campaign: "1", set: "11", ad: "111" });
    await install({ basis: "meta_sealed" });
    await install({ basis: "meta_sealed" });
    await cost("google_ads", "7", "71", "", 200);
    await install({ campaign: "99" });
    const r = await report("utm_campaign");
    expect(short(r)).toEqual([["Launch", 1500, [1, 1500, 0, 0, false]], ["Retargeting", 300, [null, null, 0, 0, false]], ["Search", 200, [0, null, 0, 0, true]]]);
    expect(r.unmatched_installs).toEqual([{ ad_platform: "meta_ads", reason: "meta_sealed", installs: 2 }, { ad_platform: "meta_ads", reason: "unknown_campaign", installs: 1 }]);
    await install({ platform: "google_ads", basis: "play" });
    expect((await report("utm_campaign")).rows[2].app_installs).toMatchObject({ installs: null, complete: false });
    expect((await report("ad_group")).unmatched_installs).toContainEqual({ ad_platform: "google_ads", reason: "no_campaign", installs: 1 });
  });

  it("marks ad sets and ads whose campaign had installs that go no further down", async () => {
    await install({ campaign: "1", set: "11", ad: "111" });
    await install({ campaign: "1", set: "11" });
    expect(short(await report("ad_group"))).toEqual([["Set 11", 1500, [2, 750, 0, 0, true]], ["Set 12", 300, [0, null, 0, 0, true]]]);
    expect(short(await report("ad"))).toEqual([["Ad 111", 1000, [1, 1000, 0, 0, false]], ["Ad 112", 500, [null, null, 0, 0, false]], ["121", 300, [0, null, 0, 0, true]], ["Set 11", 0, [1, null, 0, 0, true]]]);
    // An ad without its ad set is no second row of that ad.
    await install({ campaign: "1", ad: "111" });
    expect((await report("ad")).rows.filter((r) => r.value === "Ad 111")).toHaveLength(1);
    expect(short(await report("ad_group"))).toEqual([["Set 11", 1500, [2, 750, 0, 0, false]], ["Set 12", 300, [0, null, 0, 0, true]], ["", 0, [1, null, 0, 0, true]]]);
  });

  it("counts a payment once for someone with two installs, and not what they paid before", async () => {
    await install({ campaign: "1", set: "11", ad: "111", visitor: "same", paid: 400 });
    await install({ campaign: "2", set: "12", ad: "121", visitor: "same", day: "2026-06-12" });
    await pay("same", at("2026-06-01"), 5000);
    expect(short(await report("utm_campaign"))).toEqual([["Launch", 1500, [1, 1500, 400, 1, true]], ["Retargeting", 300, [1, 300, 0, 0, true]]]);
  });

  it("shows a campaign with installs but no costs in the period, and adds up campaigns of one name", async () => {
    await rt.db.run("DELETE FROM ad_costs WHERE campaign_id = '2'");
    await install({ campaign: "2", set: "12", ad: "121" });
    expect(short(await report("utm_campaign"))).toEqual([["Launch", 1500, [0, null, 0, 0, true]], ["Retargeting", 0, [1, null, 0, 0, true]]]);
    await rt.db.run("UPDATE ad_names SET name = 'Launch' WHERE id = '2'");
    await install({ campaign: "1", set: "11", ad: "111" });
    expect(short(await report("utm_campaign"))).toEqual([["Launch", 1500, [2, 750, 0, 0, true]]]);
  });

  it("follows filters by campaign and source, and has no installs with others or by channel", async () => {
    await install({ campaign: "1", set: "11", ad: "111" });
    await install({ campaign: "2", set: "12", ad: "121" });
    await install({ basis: "meta_sealed" });
    const one = await report("utm_campaign", [{ dim: "utm_campaign", op: "is", values: ["retargeting"] }]);
    expect(short(one)).toEqual([["Retargeting", 300, [1, 300, 0, 0, false]]]);
    const google = await report("utm_campaign", [{ dim: "source", op: "is", values: ["Google"] }]);
    expect([google.rows, google.unmatched_installs]).toEqual([[], []]);
    for (const r of [await report("utm_campaign", [{ dim: "country", op: "is", values: ["DE"] }]), await report("channel"), await report("source")]) {
      expect(r.unmatched_installs).toBeNull();
      expect(r.rows.some((x) => x.app_installs)).toBe(false);
    }
  });

  it("lists installs of ads Meta doesn't name in no row, and none of other campaigns under a campaign filter", async () => {
    await insert("ad_names", { site_id: site.id, ad_platform: "meta_ads", level: "campaign", id: "0", name: "Unlisted" });
    await install({ campaign: "0" });
    expect((await report("utm_campaign")).unmatched_installs).toEqual([{ ad_platform: "meta_ads", reason: "unknown_campaign", installs: 1 }]);
    expect((await report("utm_campaign", [{ dim: "utm_campaign", op: "is", values: ["Launch"] }])).unmatched_installs).toEqual([]);
  });

  // Without help, SQLite (and D1) read every payment and every install by time, for each install.
  it.runIf(_name === "sqlite")("looks up payments and earlier installs by visitor", async () => {
    const plan = (await rt.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT ${PAID_SINCE} ${PAID_SINCE_FROM}`, [site.id, 0, NOW])).map((r) => r.detail);
    const lookup = (table: string) => plan.filter((d) => d.includes(` ${table} USING`)).join();
    expect(lookup("p")).toMatch(/payments_visitor/);
    expect(lookup("e")).toMatch(/installs_visitor/);
    expect(plan.join()).not.toMatch(/payments_site_ts/);
  });

  it("leaves everything as it was for websites without installs from ads", async () => {
    await install({ platform: null, basis: "none" });
    const r = await report("utm_campaign");
    expect(r.unmatched_installs).toEqual([]);
    expect(r.rows.some((x) => "app_installs" in x)).toBe(false);
  });

  it("gives members and API keys the installs, and share links none", async () => {
    await install({ campaign: "1", set: "11", ad: "111" });
    const query = "from=2026-06-01&to=2026-06-30&group=utm_campaign";
    const mine = await call(`/api/sites/${site.id}/stats/profit?${query}`);
    expect(mine.json.rows[0].app_installs).toMatchObject({ installs: 1 });
    const key = (await call(`/api/sites/${site.id}/keys`, { name: "app" })).json.key;
    const auth = { Authorization: `Bearer ${key}` };
    expect((await call(`/api/v1/analytics/profit?${query}`, undefined, "GET", auth)).json).toMatchObject({ data: [{ value: "Launch", app_installs: { installs: 1, cost_per_install: 1500 } }, {}], unmatched_installs: [] });
    const token = (await call(`/api/sites/${site.id}/share`, { enabled: true })).json.share_token ?? (await getSite(rt.db, site.id))!.share_token;
    expect((await call(`/api/sites/${site.id}`, { settings: { shareCosts: true } }, "PATCH")).status).toBe(200);
    const shared = await app.request(`http://openrev.test/api/share/${token}/stats/profit?${query}`);
    const text = await shared.text();
    expect(shared.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ rows: [{ value: "Launch", cost: 1500 }, { value: "Retargeting" }], unmatched_installs: null });
    expect(text).not.toContain("app_installs");
  });
});
