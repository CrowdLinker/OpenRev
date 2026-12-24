import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import type { Runtime } from "../src/server/context";
import { d1Database, type D1DatabaseBinding } from "../src/server/db/d1";
import { migrate } from "../src/server/db/migrations";
import type { Database, Statement } from "../src/server/db/types";
import { buildStatsQuery } from "../src/server/routes/helpers";
import type { AdName, AdNumbers } from "../src/server/services/ad-types";
import { adAccount, syncAds } from "../src/server/services/ads";
import { saveCosts } from "../src/server/services/costs";
import { profitReport } from "../src/server/services/profit";
import { getSite, type Site } from "../src/server/services/sites";
import { testRuntime } from "./helpers";

/**
 * Reading an ad account on Cloudflare's own D1, run by workerd on this machine. D1 has lower limits than SQLite: 100
 * parameters, 100 KB of SQL, few terms in a compound SELECT. The sync writes many rows per statement, so it's tried here.
 */
const NOW = Date.parse("2026-06-20T15:00:00Z");
const CAMPAIGNS = 10;
const GROUPS = 8;

describe("ad costs on local D1", () => {
  let dir: string;
  let proxy: { env: { DB: D1DatabaseBinding }; dispose: () => Promise<void> };
  let db: Database;
  let rt: Runtime;
  let site: Site;
  const batches: Statement[][] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "openrev-d1-"));
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ name: "d1-test", compatibility_date: "2025-09-01", d1_databases: [{ binding: "DB", database_name: "test", database_id: "test" }] }));
    proxy = await getPlatformProxy<{ DB: D1DatabaseBinding }>({ configPath: join(dir, "wrangler.json"), persist: false });
    const d1 = d1Database(proxy.env.DB);
    db = { ...d1, batch: (list) => (batches.push(list), d1.batch(list)) };
    await migrate(db);
    rt = await testRuntime(db);
    await db.run("INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('u', 'owner@example.com', 'x', 'Owner', 1)");
    await db.run("INSERT INTO sites (id, domain, name, created_by, created_at) VALUES ('s', 'example.com', 'Example', 'u', ?)", [Date.parse("2026-05-01T00:00:00Z")]);
    site = (await getSite(db, "s"))!;
    await db.run("INSERT INTO ad_accounts (site_id, ad_platform, account_id, currency, timezone, config, created_at) VALUES ('s', 'google_ads', '1', 'USD', 'America/Los_Angeles', 'x', 1)");
  }, 60_000);
  afterAll(async () => {
    await proxy?.dispose();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("has D1's limits, not SQLite's", async () => {
    const terms = (n: number) => Array.from({ length: n }, () => "SELECT 1").join(" UNION ALL ");
    await expect(db.all(terms(1000))).rejects.toThrow(/too many terms/);
    const many = Array.from({ length: 101 }, () => "?").join(", ");
    await expect(db.all(`SELECT ${many}`, Array.from({ length: 101 }, () => 1))).rejects.toThrow(/too many SQL variables/);
  });

  it("undoes a save of costs that someone else's came before", async () => {
    let first = true;
    const during: Runtime = { ...rt, db: { ...db, batch: async (list) => (first && ((first = false), await saveCosts(rt, site, [{ amount: 9, from: "2026-05-01", to: "2026-05-31", source: "Bing" }], { origin: "api", now: NOW })), db.batch(list)) } };
    expect(await saveCosts(during, site, [{ amount: 1, date: "2026-05-02", source: "Bing" }], { origin: "api", now: NOW })).toMatchObject([{ status: "conflict", conflict_total: 900 }]);
    expect(await db.first("SELECT COUNT(*) AS n FROM costs")).toEqual({ n: 1 });
    await db.run("DELETE FROM costs");
  });

  it("stores 30 days read by the hour, and reports them", async () => {
    // Ids as long as they get
    const id = (n: number) => String(23_000_000_000_000 + n);
    const reader = async (_rt: Runtime, _row: unknown, { from, to, hourly }: { from: string; to: string; hourly: boolean }) => {
      expect(hourly).toBe(true);
      const rows: AdNumbers[] = [];
      const names: AdName[] = [];
      for (let t = Date.parse(from); t <= Date.parse(to); t += 86_400_000) {
        for (let hour = 0; hour < 24; hour++) {
          for (let c = 0; c < CAMPAIGNS; c++) {
            for (let g = 0; g < GROUPS; g++) {
              rows.push({ day: new Date(t).toISOString().slice(0, 10), hour, campaign_id: id(c), ad_group_id: id(100 + c * GROUPS + g), ad_id: null, amount: 0.5, clicks: 1, impressions: 1000 });
            }
          }
        }
      }
      for (let c = 0; c < CAMPAIGNS; c++) {
        names.push({ level: "campaign", id: id(c), name: `Campaign ${c} ${"ä".repeat(280)}` });
        for (let g = 0; g < GROUPS; g++) names.push({ level: "ad_group", id: id(100 + c * GROUPS + g), name: `It's group ${g}` });
      }
      return { rows, names, auto_tagging: true };
    };
    await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, utm_campaign, ad_platform, campaign_id) VALUES ('v', 's', 'v', ?, 0, 'Paid Search', 'Google', 'spring', 'google_ads', ?)", [NOW - 86_400_000, id(0)]);
    for (let round = 0; round < 2; round++) {
      batches.length = 0;
      await syncAds(rt, site, (await adAccount(db, "s", "google_ads"))!, { now: NOW, recent: true, reader });
      const [batch] = batches;
      const inserts = batch.filter((s) => s.sql.includes("INSERT INTO ad_costs"));
      expect(inserts[0].sql.match(/\('2026-/g)).toHaveLength(200);
      const names = batch.filter((s) => s.sql.includes("INSERT INTO ad_names"));
      expect(names[0].sql.match(/CAST\(\? AS TEXT\)\)/g)).toHaveLength(45);
      for (const s of batch) {
        expect(new TextEncoder().encode(s.sql).length).toBeLessThan(100_000);
        expect(s.params?.length ?? 0).toBeLessThanOrEqual(100);
      }
    }
    const stored = await db.first<{ n: number; days: number; cost: number }>("SELECT COUNT(*) AS n, COUNT(DISTINCT day) AS days, SUM(cost) AS cost FROM ad_costs");
    expect(stored).toMatchObject({ n: 30 * CAMPAIGNS * GROUPS, days: 30 });
    expect(await db.all("SELECT tag FROM ad_tags")).toEqual([{ tag: "spring" }]);
    expect((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM ad_names"))!.n).toBe(CAMPAIGNS + CAMPAIGNS * GROUPS);
    const q = await buildStatsQuery(db, site, { from: "2026-05-01", to: "2026-06-30" }, { revenue: true });
    for (const group of ["channel", "source", "utm_campaign", "ad_group"] as const) expect((await profitReport(db, q, group, { now: NOW })).totals.cost, group).toBe(stored!.cost);
  }, 60_000);
});
