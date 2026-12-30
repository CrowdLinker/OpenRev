import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { migrate } from "../src/server/db/migrations";
import { CRAWLER_LISTS, CRAWLERS, crawlerByName, type CrawlerListId } from "../src/server/lib/crawlers";
import { checkCrawler, crawlerLists, listsWanted, parseList, refreshCrawlerLists, toList, type CrawlerLists } from "../src/server/services/crawler-lists";
import { runScheduled } from "../src/server/services/scheduler";
import { d1Db } from "./d1";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const ua = (token: string) => `Mozilla/5.0 (compatible; ${token}/1.0)`;
const file = (...prefixes: string[]) => JSON.stringify({ creationTime: "2026-12-01", prefixes: prefixes.map((p) => (p.includes(":") ? { ipv6Prefix: p } : { ipv4Prefix: p })) });

/** What each operator answers. Any other address fails the test. */
function operators(answers: Partial<Record<CrawlerListId, string | number | Response>> = {}) {
  const asked: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push({ url, init });
    const id = (Object.keys(CRAWLER_LISTS) as CrawlerListId[]).find((k) => CRAWLER_LISTS[k] === url);
    if (!id) throw new Error(`Nobody may be asked for ${url}`);
    const a = answers[id] ?? file("192.88.98.0/24");
    return a instanceof Response ? a.clone() : typeof a === "number" ? new Response("no", { status: a }) : new Response(a);
  });
  return asked;
}
afterEach(() => vi.unstubAllGlobals());

describe("comparing an address", () => {
  const now = Date.UTC(2026, 11, 30);
  const lists = (...prefixes: string[]): CrawlerLists => new Map((Object.keys(CRAWLER_LISTS) as CrawlerListId[]).map((id) => [id, () => toList(now, parseList(file(...prefixes)))]));
  const check = (ip: string, l: CrawlerLists, bot = "GPTBot", at = now) => checkCrawler(crawlerByName(bot)!, ip, at, l);

  it("finds IPv4 addresses in ranges of any length", () => {
    const l = lists("20.171.206.0/24", "20.125.66.80/28", "3.81.245.78", "100.128.0.0/9");
    for (const ip of ["20.171.206.0", "20.171.206.255", "20.125.66.80", "20.125.66.95", "3.81.245.78", "100.200.1.1", " 20.171.206.9 "]) expect(check(ip, l), ip).toBe(true);
    for (const ip of ["20.171.205.255", "20.171.207.0", "20.125.66.79", "20.125.66.96", "3.81.245.79", "255.1.1.1".replace("255", "99")]) expect(check(ip, l), ip).toBe(false);
  });

  it("finds IPv6 addresses in every spelling, and IPv4 written as IPv6", () => {
    const l = lists("2001:4860:4801:10::/64", "2600:1f28:365:8000::/56", "66.249.64.0/27");
    for (const ip of ["2001:4860:4801:10::1", "2001:4860:4801:0010:0:0:0:abcd", "2001:4860:4801:10:FFFF:ffff:ffff:ffff", "[2001:4860:4801:10::1]", "2600:1f28:365:80ff::9", "::ffff:66.249.64.5", "::ffff:42f9:4005"])
      expect(check(ip, l), ip).toBe(true);
    for (const ip of ["2001:4860:4801:11::1", "2600:1f28:365:8100::", "::ffff:66.249.64.32"]) expect(check(ip, l), ip).toBe(false);
  });

  it("doesn't know, rather than fake, whenever it can't be sure", () => {
    const l = lists("20.171.206.0/24");
    // Not an address of anyone on the internet: that's a proxy.
    for (const ip of ["10.0.0.1", "127.0.0.1", "::1", "192.168.1.1", "fd00::1", "::ffff:10.0.0.1", "", "unknown", "20.171.206.1, 9.9.9.9", "20.171.206.1:443", "20.171.206.999", "x".repeat(5000)]) expect(check(ip, l), ip.slice(0, 40)).toBeNull();
    // No list of the operator, or it isn't there yet.
    expect(check("9.9.9.9", l, "Bytespider")).toBeNull();
    expect(check("9.9.9.9", new Map())).toBeNull();
    // The list may not have every address of this one.
    expect(check("9.9.9.9", l, "Claude-User")).toBeNull();
    expect(check("20.171.206.1", l, "Claude-User")).toBe(true);
    // The operator may have had other addresses then.
    expect(check("9.9.9.9", l, "GPTBot", now - 7 * DAY)).toBe(false);
    expect(check("9.9.9.9", l, "GPTBot", now - 7 * DAY - 1)).toBeNull();
    expect(check("9.9.9.9", l, "GPTBot", now + 7 * DAY + 1)).toBeNull();
    expect(check("20.171.206.1", l, "GPTBot", now - 90 * DAY)).toBe(true);
  });

  it("refuses a file that isn't such a list, or that would make everyone real", () => {
    for (const bad of ["<html>", "{}", '{"prefixes":[]}', '{"prefixes":[null]}', '{"prefixes":[{"ipv4Prefix":"1.2.3.4/33"}]}', '{"prefixes":[{"ipv4Prefix":"x"}]}', file("0.0.0.0/0"), file("8.0.0.0/7"), file("::/0"), file("2001::/19"), file("1.2.3.0/24", "1.2.3.4/-1")])
      expect(() => parseList(bad), bad.slice(0, 60)).toThrow();
    expect(parseList(file("3.81.245.78", "2001:db8::1"))).toEqual(["3.81.245.78/32", "2001:db8::1/128"]);
  });

  it("asks only the operators, over https, and names a list for each crawler that has one", () => {
    const used = new Set(CRAWLERS.map((c) => c.list).filter(Boolean));
    expect([...used].sort()).toEqual(Object.keys(CRAWLER_LISTS).sort());
    for (const url of Object.values(CRAWLER_LISTS)) expect(url).toMatch(/^https:\/\/[a-z.]+\/[\w./-]+\.json$/);
  });
});

let signups = 0;
describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
] as [string, () => Promise<Database>][])("real and fake crawlers (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let siteId = "";
  let auth: Record<string, string> = {};
  beforeEach(async () => {
    rt = await testRuntime(await makeDb());
    // Each from its own address: 20 may sign up from the same one.
    const address = `203.0.113.${++signups}`;
    rt.remoteAddress = () => address;
    app = createApp(() => rt);
    let cookie = "";
    const post = async (path: string, body: unknown) => {
      const res = await app.request("http://openrev.test" + path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
      const set = res.headers.get("set-cookie");
      if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
      return res.json();
    };
    await post("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
    siteId = (await post("/api/sites", { domain: "example.com", timezone: "UTC", currency: "USD" })).site.id;
    auth = { Authorization: `Bearer ${(await post(`/api/sites/${siteId}/keys`, { name: "server" })).key}` };
  }, 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await (rt.db as Database & { close?: () => Promise<void> }).close?.();
  });

  const send = async (hits: unknown) => (await (await app.request("http://openrev.test/api/v1/crawls", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(hits) })).json()).data;
  const report = async (search = "") => (await (await app.request(`http://openrev.test/api/v1/analytics/crawlers?period=7d${search}`, { headers: auth })).json()).data;
  const keys = async () => (await rt.db.all<{ key: string }>("SELECT key FROM instance WHERE key LIKE 'crawler-list%' ORDER BY key")).map((r) => r.key);

  it("counts fake ones apart, unknown ones as before, and stores no address", async () => {
    const asked = operators({ gptbot: file("20.171.206.0/24"), google: file("66.249.64.0/27", "2001:4860:4801:10::/64") });
    // Without an address nothing changes, and nobody is asked for anything.
    expect(await send({ path: "/", user_agent: ua("GPTBot") })).toEqual({ recorded: 1, ignored: 0 });
    expect(asked).toHaveLength(0);
    expect(await keys()).toEqual([]);

    // The first address asks nobody either: the scheduled job does, and until then nothing is known.
    expect(await send({ path: "/", user_agent: ua("bingbot"), ip: "45.83.12.99" })).toEqual({ recorded: 1, ignored: 0, verified: 0, fake: 0 });
    expect(asked).toHaveLength(0);
    expect(await runScheduled(rt)).toContain("crawler-lists");

    const at = Date.now();
    expect(
      await send({
        hits: [
          { path: "/", user_agent: ua("GPTBot"), ip: "20.171.206.7", timestamp: at },
          { path: "/", user_agent: ua("GPTBot"), ip: "45.83.12.99" },
          { path: "/only-fake", user_agent: ua("GPTBot"), ip: "45.83.12.99" },
          { path: "/", user_agent: ua("Googlebot"), ip: "2001:4860:4801:10::5" },
          { path: "/", user_agent: ua("PerplexityBot"), ip: "45.83.12.99" },
          { path: "/", user_agent: ua("Bytespider"), ip: "45.83.12.99" },
          { path: "/", user_agent: ua("ClaudeBot"), ip: 7 },
          { path: "/", user_agent: "Mozilla/5.0 Chrome/130", ip: "45.83.12.99" },
        ],
      }),
    ).toEqual({ recorded: 7, ignored: 1, verified: 2, fake: 3 });
    // Exchange rates are another job.
    const lists = asked.filter((a) => !/frankfurter|er-api/.test(a.url));
    expect(lists.map((a) => a.url).sort()).toEqual(Object.values(CRAWLER_LISTS).sort());
    for (const a of lists) expect(a.init).toMatchObject({ redirect: "manual" });

    const d = await report();
    expect(d.summary).toMatchObject({ hits: 6, verified: 2, fake: 3, ai_training: 4, search: 2, ai_search: 0, crawlers: 5, pages: 1 });
    expect(d.timeseries.reduce((n: number, p: Record<string, number>) => n + p.ai_training + p.ai_search + p.search, 0)).toBe(6);
    const row = (name: string) => d.crawlers.find((c: { name: string }) => c.name === name);
    expect(row("GPTBot")).toMatchObject({ hits: 2, verified: 1, checkable: true, pages: 1 });
    expect(row("Bytespider")).toMatchObject({ hits: 1, verified: 0, checkable: false });
    expect(row("PerplexityBot")).toBeUndefined();
    expect(d.pages.map((p: { path: string }) => p.path)).toEqual(["/"]);
    expect(d.pages[0].crawlers).not.toContain("PerplexityBot");
    expect(d.fake).toMatchObject([{ name: "GPTBot", operator: "OpenAI", hits: 2 }, { name: "PerplexityBot", hits: 1 }]);
    expect(d.fake[0].last_seen).toBeGreaterThan(0);
    expect((await report("&category=ai_search")).fake.map((f: { name: string }) => f.name)).toEqual(["PerplexityBot"]);

    // The table of pages leaves them out too: a page that only fake ones asked for isn't in it.
    expect(d.ai_pages.rows).toMatchObject([{ path: "/", reads: 4, ai_training: 4, ai_search: 0 }]);
    expect((await report("&unvisited=1")).ai_pages.total).toBe(1);

    const stored = JSON.stringify([await rt.db.all("SELECT * FROM crawler_stats"), await rt.db.all("SELECT * FROM instance")]);
    expect(stored).not.toContain("45.83.12.99");
    expect(stored).not.toContain("20.171.206.7");
  });

  it("calls nothing fake on a website that sends the wrong address, until a real one shows that it's right", async () => {
    operators({ gptbot: file("20.171.206.0/24"), google: file("66.249.64.0/27") });
    await refreshCrawlerLists(rt);
    // The address of a CDN, for all of them.
    const wrong = (more = {}) => ({ path: "/", user_agent: ua("GPTBot"), ip: "104.16.1.1", ...more });
    expect(await send({ hits: [wrong(), wrong({ user_agent: ua("Googlebot") })] })).toEqual({ recorded: 2, ignored: 0, verified: 0, fake: 0 });
    let d = await report();
    expect(d.summary).toMatchObject({ hits: 2, verified: 0, fake: 0 });
    expect([d.fake, d.ai_pages.rows[0].reads]).toEqual([[], 1]);

    // A real one 8 days ago doesn't show anything about today, one 6 days ago does. It can be another crawler.
    const day = Math.floor(Date.now() / DAY) * DAY + 3_600_000;
    const real = (days: number) => ({ path: "/", user_agent: ua("Googlebot"), ip: "66.249.64.5", timestamp: day - days * DAY });
    const today = Date.now();
    expect(await send({ hits: [wrong({ timestamp: today }), real(8)] })).toMatchObject({ verified: 1, fake: 0 });
    expect(await send(wrong())).toMatchObject({ fake: 0 });
    expect(await send(real(6))).toMatchObject({ verified: 1 });
    expect(await send(wrong())).toMatchObject({ verified: 0, fake: 1 });
    // The order in a request doesn't matter.
    await rt.db.run("DELETE FROM crawler_stats");
    expect(await send({ hits: [wrong(), real(0)] })).toMatchObject({ verified: 1, fake: 1 });
    // Another website's real ones say nothing about this one.
    await rt.db.run("UPDATE crawler_stats SET site_id = 'other'");
    expect(await send(wrong())).toMatchObject({ fake: 0 });
    d = await report();
    expect(d.summary).toMatchObject({ hits: 1, fake: 0 });
  });

  it("doesn't call an older one fake because of a real one that came later", async () => {
    operators({ gptbot: file("20.171.206.0/24") });
    await refreshCrawlerLists(rt);
    const noon = Math.floor(Date.now() / DAY) * DAY - DAY / 2;
    const hit = (ip: string, days: number) => ({ path: "/", user_agent: ua("GPTBot"), ip, timestamp: noon - days * DAY });
    const [real, wrong] = ["20.171.206.7", "104.16.1.1"];
    // The address was put right two days ago. In one request or in two, what came before stays unknown.
    expect(await send({ hits: [hit(wrong, 3), hit(real, 2), hit(wrong, 2), hit(wrong, 0)] })).toMatchObject({ verified: 1, fake: 2 });
    expect(await send({ hits: [hit(wrong, 4), hit(wrong, 3), hit(wrong, 1)] })).toMatchObject({ recorded: 3, fake: 1 });
  });

  it("asks when the last real one came only before it calls one fake, and reads one row for it", async () => {
    operators({ gptbot: file("20.171.206.0/24") });
    await refreshCrawlerLists(rt);
    const asked: [string, unknown[]][] = [];
    const db = rt.db;
    rt.db = { ...db, first: async (sql, params) => (/verified_hits > 0/.test(sql) && asked.push([sql, params ?? []]), db.first(sql, params)) } as Database;
    const hits = [{ path: "/", user_agent: ua("GPTBot"), ip: "20.171.206.7" }, { path: "/", user_agent: ua("Bytespider"), ip: "9.9.9.9" }, { path: "/", user_agent: ua("GPTBot") }];
    expect(await send({ hits })).toEqual({ recorded: 3, ignored: 0, verified: 1, fake: 0 });
    expect(asked).toHaveLength(0);
    const now = Date.now();
    expect(await send({ hits: Array.from({ length: 50 }, (_, i) => ({ path: "/", user_agent: ua("GPTBot"), ip: "9.9.9.9", timestamp: now - (i % 5) * DAY })) })).toMatchObject({ recorded: 50, fake: 10 });
    expect(asked).toHaveLength(1);
    rt.db = db;
    if (db.dialect === "postgres") return;
    const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${asked[0][0]}`, asked[0][1] as never)).map((r) => r.detail).join("; ");
    expect(plan).toMatch(/crawler_stats_verified \(site_id=\? AND ts<\?\)/);
    expect(plan.replaceAll("SCAN CONSTANT ROW", "")).not.toMatch(/SCAN|TEMP B-TREE/);
  });

  it("adds its counters to a database that already has later migrations", async () => {
    await rt.db.run("DROP INDEX crawler_stats_verified");
    for (const column of ["verified_hits", "fake_hits"]) await rt.db.run(`ALTER TABLE crawler_stats DROP COLUMN ${column}`);
    await rt.db.run("DELETE FROM _migrations WHERE id = 42");
    await rt.db.run("INSERT INTO crawler_stats (site_id, ts, bot, path, hits) VALUES (?, ?, 'GPTBot', '/old', 3)", [siteId, Math.floor(Date.now() / DAY) * DAY]);
    const ids = async () => (await rt.db.all<{ id: number }>("SELECT id FROM _migrations ORDER BY id")).map((r) => Number(r.id));
    expect(Math.max(...(await ids()))).toBeGreaterThan(42);
    await migrate(rt.db);
    expect(await ids()).toContain(42);
    operators({ gptbot: file("20.171.206.0/24") });
    await refreshCrawlerLists(rt);
    await send({ hits: [{ path: "/", user_agent: ua("GPTBot"), ip: "20.171.206.7" }, { path: "/", user_agent: ua("GPTBot"), ip: "9.9.9.9" }] });
    expect((await report()).summary).toMatchObject({ hits: 4, verified: 1, fake: 1, pages: 2 });
  });

  it("writes many pages at once, and adds up what comes later", async () => {
    operators({ gptbot: file("20.171.206.0/24") });
    await refreshCrawlerLists(rt);
    const hits = Array.from({ length: 200 }, (_, i) => ({ path: `/p${i % 100}`, user_agent: ua("GPTBot"), ip: i < 100 ? "20.171.206.7" : "45.83.12.99" }));
    expect(await send({ hits })).toMatchObject({ recorded: 200, verified: 100, fake: 100 });
    expect(await send({ hits })).toMatchObject({ recorded: 200, verified: 100, fake: 100 });
    expect((await report()).summary).toMatchObject({ hits: 200, verified: 200, fake: 200, pages: 100 });
  });

  it("fetches each list again after a day, and keeps the old one when that fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = Date.now();
    const gpt = crawlerByName("GPTBot")!;
    const fresh = async (at: number) => checkCrawler(gpt, "20.171.206.7", at, await crawlerLists({ ...rt, dbKey: {} } as Runtime, at));
    operators({ gptbot: file("20.171.206.0/24") });
    expect(await fresh(now)).toBeNull();
    await refreshCrawlerLists(rt, now);
    expect(await fresh(now)).toBe(true);
    expect(await rt.db.first(listsWanted.sql, listsWanted.params)).toBeTruthy();

    // Too early to ask again.
    const early = operators();
    await refreshCrawlerLists(rt, now + DAY / 2);
    expect(early).toHaveLength(0);

    // A day later nobody answers with a list: an error, a redirect, a page, one that's too big.
    const huge = `{"prefixes":[${'{"ipv4Prefix":"1.2.3.4/32"},'.repeat(50_000)}{"ipv4Prefix":"1.2.3.4/32"}]}`;
    const bad = [500, new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } }), "<html>Sorry</html>", huge, file(), file("0.0.0.0/0")];
    for (const answer of bad) {
      const asked = operators({ gptbot: answer });
      await refreshCrawlerLists(rt, now + DAY);
      expect(asked.filter((a) => a.url === CRAWLER_LISTS.gptbot)).toHaveLength(1);
      expect(asked.some((a) => a.url.includes("169.254"))).toBe(false);
      expect(await fresh(now + DAY)).toBe(true);
    }
    expect(warn.mock.calls.flat().join()).toContain(CRAWLER_LISTS.gptbot);

    // Only the one that failed is asked again, and then the new list counts.
    const again = operators({ gptbot: file("9.9.9.0/24") });
    await refreshCrawlerLists(rt, now + DAY + 3_600_000);
    expect(again.map((a) => a.url)).toEqual([CRAWLER_LISTS.gptbot]);
    expect(await fresh(now + DAY + 3_600_000)).toBe(false);
  });

  it("counts everything as before while no operator can be reached", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => Promise.reject(new Error("offline")));
    for (let i = 0; i < 2; i++) {
      expect(await send({ path: "/", user_agent: ua("GPTBot"), ip: "45.83.12.99" })).toEqual({ recorded: 1, ignored: 0, verified: 0, fake: 0 });
      await refreshCrawlerLists(rt);
    }
    expect((await report()).summary).toMatchObject({ hits: 2, fake: 0 });
  });
});
