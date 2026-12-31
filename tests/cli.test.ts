import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { configPath, main, parseLogLine, AD_CHANNELS, TRACE_REASONS, VERSION } from "../packages/openrev/index.mjs";
import cliPackage from "../packages/openrev/package.json";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { refreshCrawlerLists } from "../src/server/services/crawler-lists";
import { ingestEvent } from "../src/server/services/ingest";
import { MATCH_REASONS } from "../src/server/services/match";
import { recordPayment } from "../src/server/services/payments";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { AD_CHANNELS as DASHBOARD_AD_CHANNELS } from "../src/shared/ads";
import { traceReason } from "../src/shared/trace-reasons";
import { testRuntime } from "./helpers";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot";

describe("openrev CLI", () => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let home = "";
  let key = "";
  let accountKey = "";
  let viewerKey = "";
  let siteId = "";

  /** Runs the CLI against the app in this process, as if OpenRev were at https://openrev.test. */
  const cli = async (argv: string[], env: Record<string, string> = {}, stdin: Readable = Readable.from([])) => {
    let stdout = "";
    let stderr = "";
    const code = await main(argv, {
      fetch: ((input: string, init?: RequestInit) => app.request(input, init)) as typeof fetch,
      stdout: { write: (s: string) => (stdout += s), isTTY: false, columns: 120 },
      stderr: { write: (s: string) => (stderr += s) },
      env: { XDG_CONFIG_HOME: join(home, "config"), ...env },
      home,
      stdin,
    });
    return { code, stdout, stderr };
  };

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "openrev-cli-"));
    rt = await testRuntime();
    app = createApp(() => rt);
    let cookie = "";
    const call = async (path: string, body?: unknown) => {
      const res = await app.request("http://openrev.test" + path, {
        method: body ? "POST" : "GET",
        headers: { "User-Agent": CHROME, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const sc = res.headers.get("set-cookie");
      if (sc?.startsWith("openrev_auth=")) cookie = sc.split(";")[0];
      return res.json();
    };
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret" });
    siteId = (await call("/api/sites", { domain: "example.com", timezone: "UTC", currency: "USD" })).site.id;
    await call("/api/sites", { domain: "other.example", timezone: "UTC", currency: "EUR" });
    key = (await call(`/api/sites/${siteId}/keys`, { name: "cli" })).key;
    accountKey = (await call("/api/account/tokens", { name: "cli" })).key;

    const meta = { ip: "1.2.3.4", userAgent: CHROME, geo: { country: "CA", city: "Toronto" } };
    await ingestEvent(rt, { type: "pageview", websiteId: siteId, href: "https://example.com/pricing", referrer: "https://news.ycombinator.com/", visitorId: "visitor-cli-0001", sessionId: "session-cli-0001" }, meta);
    await ingestEvent(rt, { type: "pageview", websiteId: siteId, href: "https://example.com/", referrer: "https://www.google.com/", visitorId: "visitor-cli-0002", sessionId: "session-cli-0002" }, { ...meta, ip: "5.6.7.8" });
    await ingestEvent(rt, { type: "goal", websiteId: siteId, href: "https://example.com/pricing", name: "signup", visitorId: "visitor-cli-0001", sessionId: "session-cli-0001" }, meta);
    const site = (await getSite(rt.db, siteId))!;
    await recordPayment(rt, site, { provider: "stripe", transactionId: "pi_cli_1", type: "new", amount: 4900, currency: "USD", visitorId: "visitor-cli-0001", email: "ada@example.com", name: "Ada" });
  });

  afterAll(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("parses access log lines", () => {
    expect(parseLogLine(`1.2.3.4 - - [26/Oct/2026:09:12:00 +0000] "GET /pricing?x=1 HTTP/1.1" 200 5120 "-" "${GPTBOT}"`)).toEqual({
      ip: "1.2.3.4",
      path: "/pricing?x=1",
      user_agent: GPTBOT,
      timestamp: Date.UTC(2026, 9, 26, 9, 12),
    });
    expect(parseLogLine("garbage")).toBeNull();
    // Request paths come from anyone: a long crafted line is rejected at once, not after quadratic backtracking.
    const started = performance.now();
    expect(parseLogLine(`! ! ! [\\] "GET ${"!".repeat(100_000)}`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(100);
    expect(configPath({ XDG_CONFIG_HOME: "/x" })).toBe(join("/x", "openrev", "config.json"));
  });

  it("asks to log in, then saves the address and key privately", async () => {
    const before = await cli(["stats"]);
    expect(before.code).toBe(1);
    expect(before.stderr).toContain('Run "openrev login" first');

    const bad = await cli(["login", "--url", "https://openrev.test", "--key", "or_wrong"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/Invalid|invalid/);

    // Without input to answer the questions (stdin closed, or a piped address only), login says what's missing.
    expect(await cli(["login"])).toMatchObject({ code: 1, stderr: expect.stringContaining("No OpenRev address") });
    expect(await cli(["login"], {}, Readable.from(["openrev.test\n"]))).toMatchObject({ code: 1, stderr: expect.stringContaining("No API key") });

    // A config file left readable by others is made private before the key is written to it.
    const file = join(home, "config", "openrev", "config.json");
    await mkdir(join(home, "config", "openrev"), { recursive: true });
    await writeFile(file, "{}", { mode: 0o644 });
    const ok = await cli(["login", "--url", "https://openrev.test/", "--key", key]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("example.com");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ url: "https://openrev.test", key });
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
  });

  it("reports its package version and refuses a bad --limit", async () => {
    expect(VERSION).toBe(cliPackage.version);
    expect((await cli(["--version"])).stdout.trim()).toBe(cliPackage.version);
    for (const bad of ["abc", "0", "201", "1.5"]) {
      expect(await cli(["top", "pages", "--limit", bad], { OPENREV_URL: "https://openrev.test", OPENREV_API_KEY: key })).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("--limit is a whole number from 1 to 200"),
      });
    }
  });

  it("shows the overview, top reports, live visitors and payments", async () => {
    const stats = await cli(["stats", "--period", "today"]);
    expect(stats.code).toBe(0);
    expect(stats.stdout).toContain("example.com");
    expect(stats.stdout).toMatch(/Visitors\s+2/);
    expect(stats.stdout).toMatch(/Revenue\s+\$49\.00/);
    expect(stats.stdout).toMatch(/Customers\s+1/);

    const top = await cli(["top", "referrers", "-p", "today", "--by", "revenue"]);
    expect(top.code).toBe(0);
    const lines = top.stdout.split("\n").filter((l) => l.includes("Hacker News") || l.includes("Google"));
    expect(lines[0]).toContain("Hacker News");
    expect(lines[0]).toContain("$49");

    expect((await cli(["top", "nonsense"])).stderr).toContain("Pick a report");
    const goals = await cli(["top", "goals", "-p", "today"]);
    expect(goals.stdout).toMatch(/signup\s.*1/);

    const live = await cli(["live"]);
    expect(live.stdout).toMatch(/2 visitors online/);
    expect(live.stdout).toContain("/pricing");
    expect(live.stdout).toContain("Ada");

    const pays = await cli(["payments", "-p", "today"]);
    expect(pays.stdout).toContain("$49.00");
    expect(pays.stdout).toContain("Hacker News");

    const json = await cli(["stats", "--json", "-p", "today"]);
    expect(JSON.parse(json.stdout).overview.data.visitors).toBe(2);

    for (const cmd of ["mrr", "keywords", "social", "crawlers", "sites"]) {
      const r = await cli([cmd]);
      expect(r.code, `${cmd}: ${r.stderr}`).toBe(0);
    }
  });

  it("sends the crawler requests in an access log", async () => {
    const log = join(home, "access.log");
    const now = new Date();
    const stamp = `${String(now.getUTCDate()).padStart(2, "0")}/${now.toLocaleString("en", { month: "short", timeZone: "UTC" })}/${now.getUTCFullYear()}:${now.toISOString().slice(11, 19)} +0000`;
    await writeFile(
      log,
      [
        `1.2.3.4 - - [${stamp}] "GET /pricing HTTP/1.1" 200 512 "-" "${GPTBOT}"`,
        `1.2.3.4 - - [${stamp}] "GET /docs HTTP/1.1" 200 512 "-" "${GPTBOT}"`,
        `5.6.7.8 - - [${stamp}] "GET / HTTP/1.1" 200 512 "-" "${CHROME}"`,
        `5.6.7.8 - - [${stamp}] "POST /api HTTP/1.1" 200 512 "-" "${GPTBOT}"`,
        "not a log line",
      ].join("\n"),
    );
    const dry = await cli(["crawls", "send", log, "--dry-run"]);
    expect(dry.stdout).toContain("5 lines, 2 from crawlers");
    expect(dry.stdout).toContain("Dry run");
    const sent = await cli(["crawls", "send", log]);
    expect(sent.code).toBe(0);
    expect(sent.stdout).toContain("2 recorded");
    const report = await cli(["crawlers", "-p", "today"]);
    expect(report.stdout).toMatch(/GPTBot\s+OpenAI\s+AI training\s+2\s+2/);
    expect((await cli(["crawls", "send", join(home, "missing.log")])).stderr).toContain("Can't read");

    // The addresses only go along when asked: behind a proxy, a log may have the wrong ones.
    const request = vi.spyOn(app, "request");
    const sentIps = () => request.mock.calls.flatMap(([, init]) => (typeof init?.body === "string" ? (JSON.parse(init.body).hits ?? []) : [])).map((h: { ip?: string }) => h.ip);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ prefixes: [{ ipv4Prefix: "20.171.206.0/24" }] })));
    try {
      await cli(["crawls", "send", log]);
      expect(sentIps()).toEqual([undefined, undefined]);
      request.mockClear();
      await refreshCrawlerLists(rt);
      await cli(["crawls", "send", log, "--ip"]);
      expect(sentIps()).toEqual(["1.2.3.4", "1.2.3.4"]);
      // Now with a real one in it: that shows that the log has the right addresses.
      await appendFile(log, `\n20.171.206.7 - - [${stamp}] "GET /docs HTTP/1.1" 200 512 "-" "${GPTBOT}"`);
      await cli(["crawls", "send", log, "--ip"]);
    } finally {
      request.mockRestore();
      vi.unstubAllGlobals();
    }
    const checked = await cli(["crawlers", "-p", "today"]);
    expect(checked.stdout).toMatch(/Not real, and not counted\s+2\s+GPTBot 2/);
    expect(checked.stdout).toMatch(/GPTBot\s+OpenAI\s+AI training\s+7\s+1\s+2/);
  });

  it("leaves revenue out for a member who can't see it", async () => {
    // The owner invites a viewer without "Can see revenue", who makes an account token.
    const as = () => {
      let cookie = "";
      return async (path: string, body?: unknown) => {
        const res = await app.request("http://openrev.test" + path, {
          method: body ? "POST" : "GET",
          headers: { "User-Agent": CHROME, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        const sc = res.headers.get("set-cookie");
        if (sc?.startsWith("openrev_auth=")) cookie = sc.split(";")[0];
        return res.json();
      };
    };
    const owner = as();
    await owner("/api/auth/login", { email: "owner@example.com", password: "supersecret" });
    const invite = new URL((await owner(`/api/sites/${siteId}/invites`, { email: "viewer@example.com", role: "viewer" })).url).pathname.split("/").pop();
    const viewer = as();
    await viewer("/api/auth/signup", { email: "viewer@example.com", password: "supersecret", invite });
    const token = (await viewer("/api/account/tokens", { name: "cli" })).key;
    // Keywords and a Hacker News post, so those reports have rows.
    const now = Date.now();
    await rt.db.run("INSERT INTO search_console (site_id, property, config, created_at) VALUES (?, ?, ?, ?)", [siteId, "sc-domain:example.com", "{}", now]);
    await rt.db.run("INSERT INTO search_stats (site_id, ts, query, page, clicks, impressions, position) VALUES (?, ?, ?, ?, ?, ?, ?)", [siteId, now, "openrev", "/pricing", 5, 50, 100]);
    await rt.db.run(
      "INSERT INTO social_posts (site_id, platform, id, kind, url, author, text, created_at, likes, reposts, replies, links, updated_at) VALUES (?, 'hn', 'hn1', 'post', ?, 'pg', 'Show HN: OpenRev', ?, 1, 0, 0, '[]', ?)",
      [siteId, "https://news.ycombinator.com/item?id=1", now - 60_000, now],
    );
    await rt.db.run("INSERT INTO social_links (site_id, platform, post_id, path, kind, created_at) VALUES (?, 'hn', 'hn1', '/pricing', 'post', ?)", [siteId, now - 3_600_000]);

    viewerKey = token;
    const env = { OPENREV_URL: "https://openrev.test", OPENREV_API_KEY: token };
    const run = async (argv: string[]) => {
      const r = await cli([...argv, "-p", "today"], env);
      expect(r.stdout + r.stderr, argv.join(" ")).not.toMatch(/NaN|undefined|\$\d/);
      return r;
    };
    const stats = await run(["stats"]);
    expect(stats.code).toBe(0);
    expect(stats.stdout).toMatch(/Visitors\s+2/);
    expect(stats.stdout).not.toMatch(/Revenue|Customers|Conversion/);
    const top = await run(["top", "referrers", "--by", "revenue"]);
    expect(top.code).toBe(0);
    expect(top.stdout).toContain("Hacker News");
    expect(top.stdout).not.toMatch(/Revenue|Conv\./);
    // Goals keep their own conversion rate.
    expect((await run(["top", "goals"])).stdout).toContain("Conv.");
    for (const cmd of ["payments", "mrr", "profit", "traced"]) {
      const r = await run([cmd]);
      expect(r.code, cmd).toBe(1);
      expect(r.stderr, cmd).toContain("This key can't see revenue on example.com");
    }
    const keywords = await run(["keywords"]);
    expect(keywords.stdout).toContain("openrev");
    expect(keywords.stdout).not.toContain("Revenue");
    const social = await run(["social"]);
    expect(social.stdout).toContain("Show HN: OpenRev");
    expect(social.stdout).not.toContain("Revenue");
    const crawlers = await run(["crawlers"]);
    expect(crawlers.stdout).toContain("Visitors from AI");
    expect(crawlers.stdout).not.toContain("Revenue");
    // These have no money in them for this key.
    await rt.db.run("INSERT INTO installs (site_id, id, visitor_id, ts, app_id, kind, basis, source) VALUES (?, 'i1', 'visitor-cli-0001', ?, 'app', 'install', 'website', 'newsletter')", [siteId, now - 60_000]);
    const installs = await run(["installs"]);
    expect(installs.stdout).toMatch(/newsletter\s+1/);
    expect(installs.stdout).not.toMatch(/Paid since|Customers/);
    for (const cmd of ["speed", "health"]) expect((await run([cmd])).code, cmd).toBe(0);
    const live = await run(["live"]);
    expect(live.stdout).toMatch(/2 visitors online/);
    expect(live.stdout).not.toContain("Payments");
  });

  it("shows profit, traced revenue, app installs, page speed and Site Health", async () => {
    const env = { OPENREV_URL: "https://openrev.test", OPENREV_API_KEY: accountKey, OPENREV_SITE: "other.example" };
    const run = async (...argv: string[]) => {
      const r = await cli([...argv, "-p", "today"], env);
      if (!argv.includes("--json")) expect(r.stdout + r.stderr, argv.join(" ")).not.toMatch(/NaN|undefined|null|\[object/);
      expect(r.code, r.stderr).toBe(0);
      return r.stdout;
    };
    const site = (await rt.db.first<{ id: string }>("SELECT id FROM sites WHERE domain = 'other.example'"))!.id;

    // Nothing there yet: each says so, and where it would come from.
    expect(await run("profit")).toContain("No costs in this period");
    expect(await run("traced")).toContain("No sales in this period");
    expect(await run("installs")).toContain("Apps report them with an OpenRev SDK");
    expect(await run("speed")).toContain("Page speed is off");
    expect(await run("health")).toContain("Not checked yet");

    // A campaign with a sale and costs, costs nothing matches, a cost that names no campaign, and a sale without a visit.
    const meta = { ip: "9.9.9.9", userAgent: CHROME, geo: { country: "FR" } };
    await ingestEvent(rt, { type: "pageview", websiteId: site, href: "https://other.example/?utm_source=google&utm_medium=cpc&utm_campaign=brand", visitorId: "visitor-cli-0003", sessionId: "session-cli-0003" }, meta);
    const s = (await getSite(rt.db, site))!;
    await recordPayment(rt, s, { provider: "stripe", transactionId: "pi_cli_2", type: "new", amount: 9000, currency: "EUR", visitorId: "visitor-cli-0003" });
    await recordPayment(rt, s, { provider: "lemonsqueezy", transactionId: "pi_cli_3", type: "new", amount: 1000, currency: "EUR", email: "nobody@example.com" });
    const date = new Date().toISOString().slice(0, 10);
    const saved = await app.request(`https://openrev.test/api/v1/costs?websiteId=${site}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accountKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ costs: [{ amount: 30, date, source: "Google", campaign: "brand" }, { amount: 20, date, source: "Facebook", campaign: "lost" }, { amount: 5, date, channel: "Email", name: "Tool" }] }),
    });
    expect(saved.status).toBeLessThan(300);

    const profit = await run("profit", "campaigns");
    expect(profit).toMatch(/Costs\s+€55\.00/);
    expect(profit).toMatch(/Profit\s+€45\.00/);
    expect(profit).toMatch(/Return\s+1\.82×/);
    expect(profit).toMatch(/brand\s+€30\.00\s+€90\.00\s+€60\.00\s+3\.00×\s+€30\.00\s+First day/);
    expect(profit).toMatch(/lost\s+€20\.00\s+€0\.00\s+-€20\.00\s+0\.00×/);
    expect(profit).toContain("check that the links are tagged like them: lost");
    expect(await run("profit", "campaigns", "-n", "1")).toContain("The first 1 of");
    expect(await run("profit")).toMatch(/Paid Search\s+€30\.00/);
    expect(await run("profit", "ads")).toContain("connected ad account");
    expect((await cli(["profit", "browsers"], env)).stderr).toContain("Group by channels, sources, campaigns, ad-groups, ads");

    const traced = await run("traced");
    expect(traced).toMatch(/Traced\s+90%.*€90\.00 of €100\.00/);
    expect(traced).toMatch(/Checkout didn't say who bought\s+Lemon Squeezy\s+1\s+€10\.00/);

    // Installs: a paying visitor's from Google Play, one nobody said anything about, and a reinstall.
    const install = (id: string, visitor: string, kind: string, basis: string, source: string | null, campaign: string | null) =>
      rt.db.run("INSERT INTO installs (site_id, id, visitor_id, ts, app_id, kind, basis, source, ad_platform, campaign_id, campaign) VALUES (?, ?, ?, ?, 'app', ?, ?, ?, ?, ?, ?)", [site, id, visitor, Date.now() - 60_000, kind, basis, source, source && "google_ads", source && "22", campaign]);
    await install("i1", "visitor-cli-0003", "install", "play", "Google Ads", null);
    await install("i2", "app-visitor-2", "install", "none", null, null);
    await install("i3", "app-visitor-3", "reinstall", "none", null, null);
    const installs = await run("installs");
    expect(installs).toMatch(/Installs\s+2\s+1 from an unknown source/);
    expect(installs).toMatch(/Reinstalls\s+1/);
    expect(installs).toMatch(/Paid since\s+€90\.00\s+by 1 customer,/);
    expect(installs).toMatch(/Google Ads\s+Campaign 22\s+1/);

    // Speed: 100 loads of the home page with slow main content, and too few clicks to tell.
    await rt.db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ ...s.settings, speed: true }), site]);
    invalidateSite(site);
    expect(await run("speed")).toContain("Nothing measured in this period");
    for (const [dim, value] of [["browser", "Chrome"], ["page", "/"]]) {
      await rt.db.run("INSERT INTO speed_stats (site_id, dim, ts, value, device, l11, i0) VALUES (?, ?, ?, ?, 'desktop', 100, 20)", [site, dim, Date.parse(`${date}T00:00:00Z`), value]);
    }
    const speed = await run("speed");
    expect(speed).toMatch(/Main content\s+LCP\s+[\d.]+ s\s+Poor\s+0% of 100 loads good/);
    expect(speed).toMatch(/Reacts to a click\s+INP\s+\d+ ms\s+Too few to tell/);
    expect(speed).toMatch(/Fix first[\s\S]*\n {2}\/\s+Main content/);

    // Site Health: one problem, one that's ignored, one that ended.
    await rt.db.run("INSERT INTO health_runs (site_id, kind, ran_at, result) VALUES (?, 'data', ?, ?)", [site, Date.now(), JSON.stringify({ at: Date.now(), views: 5000, known: 5000, last_pageview: Date.now() })]);
    expect(await run("health")).toContain("No problems found");
    const problem = (target: string, ended: number | null, ignored: number) =>
      rt.db.run("INSERT INTO health_problems (site_id, kind, target, started_at, ended_at, level, visits, revenue, detail, ignored) VALUES (?, 'not_found', ?, ?, ?, 'high', 12, 4900, ?, ?)", [site, target, Date.now() - 3_600_000, ended, JSON.stringify({ status: 404 }), ignored]);
    await problem("/gone", null, 0);
    await problem("/ignored", null, 1);
    await problem("/back", Date.now(), 0);
    const health = await run("health");
    expect(health).toMatch(/Fix now\s+since \w+ \d+ · 12 visits · €49\.00 from visitors who saw it/);
    expect(health).toContain("/gone doesn't exist (404)");
    expect(health).toContain("→ ");
    expect(health).not.toContain("/ignored");
    expect(health).toContain("1 problem ended in the last 30 days. 1 ignored.");

    for (const cmd of ["profit", "traced", "installs", "speed", "health"]) expect(JSON.parse(await run(cmd, "--json")).status, cmd).toBe("success");

    // The same website without "Can see revenue": what these reports say has no money in it.
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) SELECT ?, id, 'viewer', 0, 0 FROM users WHERE email = 'viewer@example.com'", [site]);
    for (const cmd of ["installs", "speed", "health"]) {
      const r = await cli([cmd, "-p", "today"], { ...env, OPENREV_API_KEY: viewerKey });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout, cmd).not.toMatch(/€|NaN|undefined|Paid since|Revenue|Customers/);
    }
  });

  it("says which OpenRev version a report needs", async () => {
    // An older server takes the report's name for a breakdown.
    const old = (async (input: string) => {
      const path = new URL(input).pathname;
      if (path === "/api/v1/websites") return Response.json({ status: "success", data: [{ id: "s1", domain: "old.example", currency: "USD" }] });
      return Response.json({ status: "error", error: { code: 404, message: `Unknown breakdown "${path.split("/").pop()}"` } }, { status: 404 });
    }) as typeof fetch;
    for (const cmd of ["profit", "traced", "installs", "speed", "health"]) {
      let stderr = "";
      const code = await main([cmd], { fetch: old, stdout: { write: () => true }, stderr: { write: (x: string) => (stderr += x) }, env: { OPENREV_URL: "https://old.test", OPENREV_API_KEY: "or_x" }, home });
      expect(code, cmd).toBe(1);
      expect(stderr, cmd).toContain("needs OpenRev 0.3.0 or later");
    }
  });

  it("has the dashboard's words for why a sale has no source", () => {
    expect(TRACE_REASONS).toEqual(Object.fromEntries(MATCH_REASONS.map((reason) => [reason, traceReason(reason, "stripe").label])));
  });

  it("asks which website when a key reads several", async () => {
    expect(accountKey).toMatch(/^ort_/);
    const env = { OPENREV_URL: "https://openrev.test", OPENREV_API_KEY: accountKey };
    expect((await cli(["stats"], env)).stderr).toContain("pick one with --site");
    const r = await cli(["stats", "--site", "other.example", "-p", "today"], env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("other.example");
  });

  it("tells ads from free visits of the same source", async () => {
    expect(AD_CHANNELS).toEqual([...DASHBOARD_AD_CHANNELS]);
    const siteId = (await rt.db.first<{ id: string }>("SELECT id FROM sites WHERE domain = 'other.example'"))!.id;
    const site = (await getSite(rt.db, siteId))!;
    for (const [n, name, url] of [["1", "Paula", "https://other.example/?gclid=abc"], ["2", "Fred", "https://other.example/"]]) {
      const visit = { visitorId: `visitor-ads-000${n}`, sessionId: `session-ads-000${n}` };
      await ingestEvent(rt, { type: "pageview", websiteId: siteId, href: url, referrer: "https://www.google.com/", ...visit }, { ip: `7.7.7.${n}`, userAgent: CHROME, geo: { country: "CA" } });
      await recordPayment(rt, site, { provider: "stripe", transactionId: `pi_ads_${n}`, type: "new", amount: 1000, currency: "EUR", visitorId: visit.visitorId, name });
    }
    const env = { OPENREV_URL: "https://openrev.test", OPENREV_API_KEY: accountKey };
    const [live, payments] = [await cli(["live", "--site", "other.example"], env), await cli(["payments", "--site", "other.example", "-p", "today"], env)];
    const lines = (text: string, of: string) => text.split("\n").filter((l) => l.includes(of));
    // The live view has each of them twice: online, and as a buyer.
    for (const [{ stdout }, times] of [[live, 2], [payments, 1]] as const) {
      const [ad, free] = [lines(stdout, "Paula"), lines(stdout, "Fred")];
      expect([ad.length, free.length]).toEqual([times, times]);
      expect(ad.every((l) => l.includes("Google · ad"))).toBe(true);
      expect(free.every((l) => l.includes("Google") && !l.includes("· ad"))).toBe(true);
    }
  });
});
