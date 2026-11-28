import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { classify } from "../src/server/lib/referrers";
import { getSite, type Site } from "../src/server/services/sites";
import { getSocialConfig, parseHandles, parseKeywords, searchHackerNews, searchX, sitePaths, syncAllSocial, syncSocial, termMatcher, xQuery } from "../src/server/services/social";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 20, 12);
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

describe("social helpers", () => {
  it("parses keywords and handles", () => {
    expect(parseKeywords("OpenRev, @openrev\n#buildinpublic, openrev, x")).toEqual(["OpenRev", "@openrev", "#buildinpublic"]);
    expect(parseHandles("@openrev https://x.com/Crowdlinker/status/1 twitter.com/jack")).toEqual(["openrev", "Crowdlinker", "jack"]);
    expect(() => parseHandles("not a handle!")).toThrow(/isn't an 𝕏 username/);
  });

  it("builds the search query and finds the website's pages in links", () => {
    const site = { domain: "example.com", settings: { allowedHostnames: ["app.example.io"] } } as unknown as Site;
    expect(xQuery(site, ["OpenRev", "@openrev"])).toBe('(url:"example.com" OR url:"app.example.io" OR "OpenRev" OR @openrev) -is:retweet');
    // A leading @ or # is optional when matching, so handles and hashtags are searched as bare words too.
    expect(xQuery(site, ["@openrev", "#buildinpublic"])).toBe(
      '(url:"example.com" OR url:"app.example.io" OR @openrev OR "openrev" OR #buildinpublic OR "buildinpublic") -is:retweet',
    );
    expect(sitePaths(["https://www.example.com/pricing/?ref=x", "https://blog.example.com/", "https://other.com/x", "example.com", null], ["example.com"])).toEqual([
      "/pricing",
      "/",
    ]);
  });

  it("matches keywords as whole words or phrases, ignoring case", () => {
    const spectr = termMatcher(["Spectr", "spectr.pm"]);
    expect(spectr("We use Spectr for specs")).toBe(true);
    expect(spectr("spectr's new release")).toBe(true);
    expect(spectr("see app.spectr.pm/login")).toBe(true);
    expect(spectr("Spectrum and IP, probably")).toBe(false);
    expect(spectr("acquiring spectrum rights")).toBe(false);
    expect(termMatcher(["@openrev"])("Has anyone tried OpenRev?")).toBe(true);
    expect(termMatcher(["#buildinpublic"])("day 3 #buildinpublic")).toBe(true);
    expect(termMatcher(["open rev"])("the Open  Rev team")).toBe(true);
    expect(termMatcher(["a+b (beta)"])("try a+b (beta) now")).toBe(true);
    expect(termMatcher([])("anything")).toBe(false);
    expect(() => parseKeywords(Array.from({ length: 11 }, (_, i) => `word${i}`), 10, "excluded words")).toThrow(/Up to 10 excluded words/);
  });

  it("keeps Hacker News and 𝕏 results that link to the website or name a keyword, minus exclusions", async () => {
    const site = { domain: "spectr.pm", settings: {} } as unknown as Site;
    const at = Math.floor((NOW - DAY) / 1000);
    const hn = async (input: string) => {
      const url = new URL(input);
      if (url.searchParams.get("query") !== "Spectr") return new Response(JSON.stringify({ hits: [] }));
      return new Response(
        JSON.stringify({
          hits: [
            { objectID: "1", created_at_i: at, comment_text: "Spectrum and IP, probably.", story_title: "Amazon buys Globalstar" },
            { objectID: "2", created_at_i: at, comment_text: "We moved our specs to Spectr", story_title: "Ask HN" },
            { objectID: "3", created_at_i: at, comment_text: "Spectr looks great, unlike the old spectral tool", story_title: "Ask HN" },
            { objectID: "4", created_at_i: at, comment_text: 'Spectr is spectral: <a href="https://spectr.pm/pricing">pricing</a>', story_title: "Ask HN" },
            { objectID: "5", created_at_i: at, title: "Spectr <i>launches</i> on Product Hunt", url: "https://producthunt.com/spectr" },
          ],
        }),
      );
    };
    const found = await searchHackerNews(site, ["Spectr"], NOW - 30 * DAY, hn, ["spectral"]);
    // 1 says "Spectrum"; 3 has an excluded word; 4 has one too, but links to the website.
    expect(found.map((p) => p.id).sort()).toEqual(["2", "4", "5"]);

    const x = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "11", author_id: "u", text: "Spectrum auction news" },
            { id: "12", author_id: "u", text: "Trying Spectr today" },
            { id: "13", author_id: "u", text: "Read this https://t.co/a", entities: { urls: [{ url: "https://t.co/a", expanded_url: "https://github.com/acme/spectr" }] } },
            { id: "14", author_id: "u", text: "Spectr, but spectral" },
          ],
          includes: { users: [{ id: "u", username: "u" }] },
          meta: { newest_id: "14" },
        }),
      );
    const res = await searchX(site, "token", ["Spectr"], { now: NOW, maxReads: 100, fetchFn: x, exclude: ["spectral"] });
    // The keyword can be in a link's address; every post read counts, kept or not.
    expect(res.posts.map((p) => p.id)).toEqual(["12", "13"]);
    expect(res.reads).toBe(4);
  });

  it("recognizes link-in-bio pages", () => {
    expect(classify({ referrer: "https://linktr.ee/someone", utm: {} })).toMatchObject({ source: "Linktree", channel: "Organic Social" });
  });
});

/** Fake 𝕏 and Hacker News APIs, recording what was asked. */
function fakeApis() {
  const calls: string[] = [];
  const fetchFn = async (input: string, init?: RequestInit) => {
    calls.push(input);
    const url = new URL(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.hostname === "api.x.com") {
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer AAAA-test-token%3Dabc1234567890");
      if (url.pathname === "/2/users/by") {
        return json({
          data: [
            {
              id: "u1",
              username: "openrev",
              name: "OpenRev",
              profile_image_url: "https://pbs.twimg.com/a.jpg",
              entities: { url: { urls: [{ url: "https://t.co/bio", expanded_url: "https://example.com" }] } },
            },
          ],
        });
      }
      if (url.searchParams.get("since_id")) return json({ meta: { result_count: 0 } });
      return json({
        data: [
          {
            id: "1001",
            author_id: "u2",
            text: "Switched to OpenRev https://t.co/abc",
            created_at: new Date(NOW - 2 * DAY).toISOString(),
            public_metrics: { like_count: 40, repost_count: 5, reply_count: 3, impression_count: 9000 },
            entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://example.com/pricing?utm_source=x", unwound_url: "https://example.com/pricing?utm_source=x" }] },
          },
          {
            id: "1002",
            author_id: "u3",
            text: "Has anyone tried OpenRev?",
            created_at: new Date(NOW - DAY).toISOString(),
            public_metrics: { like_count: 2, retweet_count: 0, reply_count: 1, impression_count: 300 },
          },
        ],
        includes: { users: [{ id: "u2", username: "ada", name: "Ada" }, { id: "u3", username: "bob", name: "Bob" }] },
        meta: { newest_id: "1002", result_count: 2 },
      });
    }
    if (url.hostname === "hn.algolia.com") {
      if (url.searchParams.get("tags") === "story" && url.searchParams.get("query") === "example.com") {
        return json({
          hits: [{ objectID: "500", created_at_i: Math.floor((NOW - 3 * DAY) / 1000), author: "pg", title: "Show HN: OpenRev", url: "https://example.com/blog/launch", points: 120, num_comments: 45 }],
        });
      }
      if (url.searchParams.get("tags") === "comment") {
        return json({
          hits: [
            {
              objectID: "501",
              created_at_i: Math.floor((NOW - 3 * DAY) / 1000),
              author: "dang",
              comment_text: 'Docs: <a href="https:&#x2F;&#x2F;example.com&#x2F;docs&#x2F;install" rel="nofollow">here</a> &amp; more',
              story_title: "Show HN: OpenRev",
            },
          ],
        });
      }
      if (url.searchParams.get("query") === "OpenRev") {
        return json({
          hits: [
            { objectID: "502", created_at_i: Math.floor((NOW - 2 * DAY) / 1000), author: "ann", comment_text: "We moved to OpenRev last month", story_title: "Ask HN: Analytics?" },
            // Matched loosely by the search (open… rev…), dropped.
            { objectID: "503", created_at_i: Math.floor((NOW - 2 * DAY) / 1000), author: "joe", comment_text: "Open source revenue is hard", story_title: "x" },
          ],
        });
      }
      return json({ hits: [] });
    }
    throw new Error(`unexpected fetch ${input}`);
  };
  return { calls, fetchFn };
}

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("social posts (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";

  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "User-Agent": CHROME };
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

  it("saves the settings without ever returning the token", async () => {
    expect((await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { x_token: "short" } })).status).toBe(400);
    const saved = await call(`/api/sites/${siteId}/social`, {
      method: "PATCH",
      body: { x_token: "Bearer AAAA-test-token%3Dabc1234567890", keywords: "OpenRev", handles: "@openrev, @gone", x_monthly_cap: 500 },
    });
    expect(saved.json.config).toMatchObject({ x_connected: true, keywords: ["OpenRev"], handles: ["openrev", "gone"], x_monthly_cap: 500, hn: true });
    expect(JSON.stringify(saved.json)).not.toContain("test-token");
    const row = await getSocialConfig(rt.db, siteId);
    expect(row?.config).not.toContain("test-token");
  });

  it("finds posts on 𝕏 and Hacker News, and the profiles' bio links", async () => {
    // Removing a handle drops its profile.
    await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { handles: "openrev" } });
    const site = (await getSite(rt.db, siteId))!;
    const { calls, fetchFn } = fakeApis();
    const result = await syncSocial(rt, site, (await getSocialConfig(rt.db, siteId))!, { now: NOW, fetchFn });
    expect(result).toEqual({ x: 2, hn: 3, error: null, stopped: false });
    const search = new URL(calls.find((c) => c.includes("/tweets/search/recent"))!);
    expect(search.searchParams.get("query")).toBe('(url:"example.com" OR "OpenRev") -is:retweet');
    expect(search.searchParams.get("post.fields")).toBe("created_at,public_metrics,entities");
    expect(Date.parse(search.searchParams.get("start_time")!)).toBeGreaterThan(NOW - 7 * DAY);

    const posts = await rt.db.all<{ platform: string; id: string; kind: string; links: string; likes: number; reposts: number; text: string }>(
      "SELECT platform, id, kind, links, likes, reposts, text FROM social_posts WHERE site_id = ? ORDER BY platform, id",
      [siteId],
    );
    expect(posts.map((p) => [p.platform, p.id, p.kind, JSON.parse(p.links)])).toEqual([
      ["hn", "500", "post", ["/blog/launch"]],
      ["hn", "501", "post", ["/docs/install"]],
      ["hn", "502", "post", []],
      ["x", "1001", "post", ["/pricing"]],
      ["x", "1002", "post", []],
      ["x", "bio:openrev", "bio", ["/"]],
    ]);
    expect(posts.find((p) => p.id === "1001")).toMatchObject({ likes: 40, reposts: 5 });
    expect(posts.find((p) => p.id === "501")?.text).toBe('On "Show HN: OpenRev": Docs: here & more');
    // The count is read from the database: the settings only show this month's reads, and NOW is in a fixed month.
    expect((await call(`/api/sites/${siteId}/social`)).json.config).toMatchObject({ last_error: null });
    expect(Number((await getSocialConfig(rt.db, siteId))!.x_reads)).toBe(2);

    // The next run continues from the newest post, and stops at the monthly limit.
    const second = fakeApis();
    await syncSocial(rt, site, (await getSocialConfig(rt.db, siteId))!, { now: NOW + 7 * 3_600_000, fetchFn: second.fetchFn });
    expect(new URL(second.calls.find((c) => c.includes("/tweets/search/recent"))!).searchParams.get("since_id")).toBe("1002");
    await rt.db.run("UPDATE social_config SET x_reads = x_monthly_cap WHERE site_id = ?", [siteId]);
    const third = fakeApis();
    const paused = await syncSocial(rt, site, (await getSocialConfig(rt.db, siteId))!, { now: NOW + 14 * 3_600_000, fetchFn: third.fetchFn });
    expect(third.calls.some((c) => new URL(c).hostname === "api.x.com")).toBe(false);
    expect(paused.error).toMatch(/Paused: 500 𝕏 posts read this month/);
    await rt.db.run("UPDATE social_config SET x_reads = 2 WHERE site_id = ?", [siteId]);

    // Two syncs at once ("Check now" during a scheduled run): only one pays for the search, and its reads are counted.
    await rt.db.run("UPDATE social_config SET x_since_id = NULL WHERE site_id = ?", [siteId]);
    const row = (await getSocialConfig(rt.db, siteId))!;
    const both = fakeApis();
    await Promise.all([1, 2].map(() => syncSocial(rt, site, row, { now: NOW + 21 * 3_600_000, fetchFn: both.fetchFn, force: true })));
    expect(both.calls.filter((c) => new URL(c).pathname === "/2/tweets/search/recent")).toHaveLength(1);
    expect(Number((await getSocialConfig(rt.db, siteId))!.x_reads)).toBe(4);
  });

  it("credits visits to the post or profile that links to their landing page", async () => {
    const visit = async (id: string, source: string, referrer: string, entry: string, startedAt: number, revenue = 0) => {
      await rt.db.run(
        `INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, entry_page, exit_page, hostname, referrer_domain, source, channel)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'example.com', ?, ?, 'Organic Social')`,
        [id, siteId, `v-${id}`, startedAt, startedAt, entry, entry, referrer, source],
      );
      if (revenue) {
        await rt.db.run(
          `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, first_session_id, last_session_id, touch_session_id, created_at)
           VALUES (?, ?, 'api', ?, 'new', ?, 'USD', ?, 'USD', ?, ?, ?, ?, ?, ?)`,
          [`p-${id}`, siteId, `t-${id}`, revenue, revenue, startedAt + 60_000, `v-${id}`, id, id, id, startedAt],
        );
      }
    };
    await visit("x-post", "X", "t.co", "/pricing", NOW - DAY, 4900);
    await visit("x-post-2", "X", "t.co", "/pricing", NOW - DAY + 1000);
    await visit("x-bio", "X", "t.co", "/", NOW - DAY);
    await visit("x-old", "X", "t.co", "/pricing", NOW + 8 * DAY); // more than 7 days after the post
    await visit("x-none", "X", "t.co", "/careers", NOW - DAY);
    await visit("hn-story", "Hacker News", "news.ycombinator.com", "/blog/launch", NOW - 2 * DAY, 9900);
    await visit("google", "Google", "google.com", "/pricing", NOW - DAY);

    const range = `from=${new Date(NOW - 10 * DAY).toISOString().slice(0, 10)}&to=${new Date(NOW + 10 * DAY).toISOString().slice(0, 10)}`;
    const report = (await call(`/api/sites/${siteId}/stats/social?${range}`)).json;
    expect(report.summary).toMatchObject({
      mentions: 5,
      x: { mentions: 2, visits: 5, credited_visits: 3, revenue: 4900, credited_revenue: 4900 },
      hn: { mentions: 3, visits: 1, credited_visits: 1, revenue: 9900, credited_revenue: 9900 },
    });
    const post = (id: string) => report.posts.find((p: { id: string }) => p.id === id);
    expect(post("1001")).toMatchObject({ author: "ada", sessions: 2, visitors: 2, revenue: 4900, customers: 1, url: "https://x.com/ada/status/1001", views: 9000 });
    expect(post("500")).toMatchObject({ sessions: 1, revenue: 9900, url: "https://news.ycombinator.com/item?id=500" });
    expect(post("1002")).toMatchObject({ sessions: 0, revenue: 0 });
    expect(report.posts[0].id).toBe("500"); // most revenue first
    expect(report.profiles).toEqual([expect.objectContaining({ id: "bio:openrev", author: "openrev", sessions: 1, links: ["/"] })]);

    // A shorter list still counts every mention.
    const short = (await call(`/api/sites/${siteId}/stats/social?${range}&limit=1`)).json;
    expect(short.posts).toHaveLength(1);
    expect(short.summary).toMatchObject({ mentions: 5, x: { mentions: 2 }, hn: { mentions: 3 } });

    const xOnly = (await call(`/api/sites/${siteId}/stats/social?${range}&platform=x`)).json;
    expect(xOnly.posts.every((p: { platform: string }) => p.platform === "x")).toBe(true);
    expect((await call(`/api/sites/${siteId}/stats/meta`)).json.social).toBe(true);

    // Disconnecting removes the posts too.
    await call(`/api/sites/${siteId}/social`, { method: "DELETE" });
    expect(await rt.db.first("SELECT 1 AS found FROM social_posts WHERE site_id = ?", [siteId])).toBeFalsy();
  });

  it("stores many posts in few statements, within one budget per scheduled run", async () => {
    const ids: string[] = [];
    for (const domain of ["a.example.com", "b.example.com", "c.example.com"]) {
      const id = (await call("/api/sites", { body: { domain, timezone: "UTC", currency: "USD" } })).json.site.id;
      await rt.db.run("INSERT INTO social_config (site_id, created_at) VALUES (?, ?)", [id, 0]);
      ids.push(id);
    }
    // Hacker News finds 100 stories linking to each website.
    const searched: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      const host = new URL(input).searchParams.get("query")!;
      searched.push(host);
      const hits = Array.from({ length: 100 }, (_, i) => ({ objectID: `${host}-${i}`, created_at_i: Math.floor((NOW - DAY) / 1000), title: `Post ${i}`, url: `https://${host}/p/${i}` }));
      return Response.json({ hits });
    });
    const batch = rt.db.batch;
    let written = 0;
    rt.db.batch = (async (statements) => {
      written += statements.length;
      return batch.call(rt.db, statements);
    }) as typeof batch;
    try {
      await syncAllSocial(rt, NOW, { left: 50, wrote: false });
      // A website's 100 posts and links take 27 statements, so the second website waits for the next run.
      expect(written).toBeLessThanOrEqual(50);
      const counts = await Promise.all(ids.map(async (id) => Number((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM social_posts WHERE site_id = ?", [id]))!.n)));
      expect(counts.sort()).toEqual([0, 0, 100]);
      const first = searched[0];
      searched.length = 0;
      await syncAllSocial(rt, NOW + 600_000, { left: 50, wrote: false });
      expect(searched[0]).not.toBe(first);
    } finally {
      rt.db.batch = batch;
      vi.unstubAllGlobals();
    }
  });
  it("drops posts that no longer match when the keywords or exclusions change", async () => {
    await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { x_token: "AAAA-test-token%3Dabc1234567890", keywords: "OpenRev", handles: "openrev" } });
    const site = (await getSite(rt.db, siteId))!;
    await syncSocial(rt, site, (await getSocialConfig(rt.db, siteId))!, { now: NOW, fetchFn: fakeApis().fetchFn });
    // HN 500 and 501 and 𝕏 1001 link to the website; HN 502 and 𝕏 1002 only name "OpenRev".
    const ids = async () => (await rt.db.all<{ id: string }>("SELECT id FROM social_posts WHERE site_id = ? AND kind = 'post' ORDER BY id", [siteId])).map((r) => r.id);
    const before = await ids();
    expect(before).toEqual(expect.arrayContaining(["1001", "1002", "500", "501", "502"]));
    // A visit credited to a post keeps it, even when it no longer matches.
    await rt.db.run("INSERT INTO social_links (site_id, platform, post_id, path, kind, created_at) VALUES (?, 'hn', '502', '/', 'post', ?)", [siteId, NOW]);

    const saved = await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { exclude: "tried\nlast month" } });
    expect(saved.status).toBe(200);
    expect(saved.json.config.exclude).toEqual(["tried", "last month"]);
    // 1002 ("Has anyone tried OpenRev?") has an excluded word and no link; 502 is kept by its credited visit.
    expect(await ids()).toEqual(before.filter((id) => id !== "1002"));
    const row = (await getSocialConfig(rt.db, siteId))!;
    expect(row.x_since_id).toBeNull();
    expect(row.hn_checked_at).toBeNull();

    // Saving the same terms again changes nothing.
    await rt.db.run("DELETE FROM social_links WHERE site_id = ? AND post_id = '502'", [siteId]);
    await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { exclude: ["tried", "last month"] } });
    expect(await ids()).toEqual(before.filter((id) => id !== "1002"));

    // Without the keyword, posts that only named it go; posts that link to the website stay.
    await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { keywords: "", exclude: "" } });
    expect(await ids()).toEqual(["1001", "500", "501"]);
    await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { keywords: "OpenRev" } });
  });

  it("removes the posts that only matched inside a longer word the first time settings saved before the update are saved", async () => {
    const ids = async () => (await rt.db.all<{ id: string }>("SELECT id FROM social_posts WHERE site_id = ? AND kind = 'post' ORDER BY id", [siteId])).map((r) => r.id);
    // What an earlier version left: no exclusions column yet, and a post found because "OpenRev" is inside "OpenRevolution".
    await rt.db.run(
      `INSERT INTO social_posts (site_id, platform, id, kind, url, text, created_at, links, updated_at) VALUES (?, 'hn', '503', 'post', 'https://news.ycombinator.com/item?id=503', ?, ?, NULL, ?)`,
      [siteId, "The OpenRevolution in sensor design", NOW, NOW],
    );
    await rt.db.run("UPDATE social_config SET exclude = NULL, x_since_id = 'since-1', hn_checked_at = ? WHERE site_id = ?", [NOW, siteId]);
    const before = await ids();
    expect(before).toContain("503");

    // Saving the same keywords removes it, keeps the rest, and doesn't start the searches over.
    expect((await call(`/api/sites/${siteId}/social`, { method: "PATCH", body: { keywords: "OpenRev" } })).status).toBe(200);
    expect(await ids()).toEqual(before.filter((id) => id !== "503"));
    const row = (await getSocialConfig(rt.db, siteId))!;
    expect(row.exclude).toBe("[]");
    expect(row.x_since_id).toBe("since-1");
    expect(Number(row.hn_checked_at)).toBe(NOW);
  });
});
