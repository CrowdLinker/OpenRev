import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openPage } from "../src/runtime/public-get";
import type { PublicResponse, Runtime } from "../src/server/context";
import { headerNoindex, parseRobots, parseSitemap, readPage, robotsAllow } from "../src/server/lib/page-check";
import { checker, isOwnHost } from "../src/server/services/health-check";
import type { Site } from "../src/server/services/sites";

const site = (settings: object = {}, domain = "shop.test") => ({ id: "site-1", domain, name: "Shop", timezone: "UTC", currency: "USD", settings, share_token: null, created_by: null, created_at: 0 }) as Site;

describe("reading a page", () => {
  const read = (html: string, truncated = false) => readPage(html, "site-1", truncated);
  it("finds what the head says", () => {
    const f = read(`<!doctype html><html><head><title> Shop </title><META NAME='Description' content="Big > small"><link rel="canonical" href="https://shop.test/a?b=1&amp;c=2">
      <meta name=robots content="noindex, follow"><script defer data-website-id="site-1" src="https://x.test/js/script.js"></script></head><body></body>`);
    expect(f).toEqual({ headRead: true, title: true, description: true, canonical: "https://shop.test/a?b=1&c=2", noindex: true, script: true, insecure: 0 });
  });
  it("isn't misled by comments, scripts, empty values or another website's code", () => {
    const f = read(`<head><!-- <title>x</title><meta name="robots" content="noindex"> --><title></title><meta name="description" content="">
      <script>var a = '<meta name="robots" content="noindex"><title>y</title>'</script><script data-website-id="site-2" src="/js/script.js"></script></head>`);
    expect(f).toMatchObject({ title: false, description: false, noindex: false, script: false });
  });
  it("sees the code when a tag manager or framework adds it", () => {
    expect(read(`<script>load({"data-website-id":"site-1"})</script>`).script).toBe(true);
  });
  it("counts what's loaded over http, but not links", () => {
    expect(read(`<a href="http://x.test">x</a><img src="http://x.test/a.png"><script src='http://x.test/a.js'></script><link rel=stylesheet href=http://x.test/a.css><img src="/b.png">`).insecure).toBe(3);
  });
  it("doesn't judge a head it didn't get to read", () => {
    expect(read("<head><style>…", true).headRead).toBe(false);
    expect(read("<head><title>x</title></head><body>…", true).headRead).toBe(true);
  });
  it("stays fast on pages made to be slow", () => {
    const start = performance.now();
    for (const piece of ["<!--", "<meta ", "<", '<img a="', "<script>", "<title>", "<meta name='a' content=\"", "a=", '<img src="x" ', "</"]) read(piece.repeat(Math.ceil(520_000 / piece.length)), true);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe("X-Robots-Tag", () => {
  it("counts for everyone and for Google", () => {
    for (const h of ["noindex", "nofollow, NOINDEX", "none", "googlebot: noindex", "googlebot: nofollow, noindex", "max-snippet: 5, noindex"]) expect(headerNoindex(h), h).toBe(true);
    for (const h of [undefined, "", "nofollow", "otherbot: noindex", "otherbot: nofollow, noindex", "unavailable_after: 25 Jun 2030"]) expect(headerNoindex(h), String(h)).toBe(false);
  });
});

describe("robots.txt", () => {
  const robots = parseRobots(`# hi
User-agent: *
Disallow: /private
Allow: /private/ok
Disallow: /*.pdf$
Disallow:

User-agent: BadBot
User-agent: OtherBot
Disallow: /
Sitemap: https://shop.test/map.xml`);
  it("follows the longest rule of the crawler's own group", () => {
    const ok = (path: string, agent = "OpenRevBot") => robotsAllow(robots, agent, path);
    expect([ok("/"), ok("/private/x"), ok("/private/ok/x"), ok("/a.pdf"), ok("/a.pdf?x"), ok("/", "badbot"), ok("/", "OtherBot")]).toEqual([true, false, true, false, true, false, false]);
    expect(robots.sitemaps).toEqual(["https://shop.test/map.xml"]);
    expect(robotsAllow(parseRobots(""), "OpenRevBot", "/")).toBe(true);
  });
  it("stays fast on rules made to be slow", () => {
    const start = performance.now();
    robotsAllow(parseRobots(`User-agent: *\n${`Disallow: /${"*a".repeat(400)}b\n`.repeat(2000)}`), "x", `/${"a".repeat(2000)}`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it("doesn't follow a robots.txt with more wildcards than any website needs", () => {
    const slow = (n: number) => `User-agent: *\n${Array.from({ length: n }, (_, i) => `Disallow: /*a*a*a*a*a*a*a*a*a${i}`).join("\n")}`;
    expect(parseRobots(slow(1999)).tooMany).toBe(true);
    // The most that's followed, for as many addresses as a look can ask about.
    const robots = parseRobots(slow(100));
    expect(robots.tooMany).toBeUndefined();
    const start = performance.now();
    for (let i = 0; i < 1000; i++) robotsAllow(robots, "x", `/${"a".repeat(900)}${i}`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

it("reads sitemaps and sitemap indexes", () => {
  expect(parseSitemap("<urlset><url><loc> https://shop.test/a?x=1&amp;y=2 </loc></url><url><loc><![CDATA[https://shop.test/b]]></loc></url></urlset>")).toEqual({ index: false, urls: ["https://shop.test/a?x=1&y=2", "https://shop.test/b"] });
  expect(parseSitemap("<sitemapindex><sitemap><loc>https://shop.test/1.xml</loc></sitemap></sitemapindex>")).toMatchObject({ index: true });
  expect(parseSitemap("<html>not found</html>")).toBeNull();
});

describe("where the check may go", () => {
  const answer = (o: Partial<PublicResponse>): PublicResponse => ({ status: 200, headers: {}, body: "", truncated: false, certificateEnds: null, ...o });
  function client(answers: Record<string, Partial<PublicResponse> | Error>, s = site()) {
    const asked: string[] = [];
    const headers: Record<string, string>[] = [];
    const openPage: Runtime["openPage"] = async (url, h) => {
      asked.push(url.href);
      headers.push(h);
      const a = answers[url.href] ?? { status: 404 };
      if (a instanceof Error) throw a;
      return answer(a);
    };
    return { asked, headers, http: checker({ openPage, platform: "node" }, s, { deadline: Date.now() + 60_000, pauseMs: 0 }) };
  }

  it("is the website's own domain, whatever hosts it accepts visits from", () => {
    const s = site({ allowedHostnames: ["shop.example"], strictHostnames: false });
    for (const h of ["shop.test", "www.shop.test", "WWW.Shop.test"]) expect(isOwnHost(s, h), h).toBe(true);
    for (const h of ["a.b.shop.test", "shop.example", "evilshop.test", "shop.test.evil.example", "localhost", "169.254.169.254", ""]) expect(isOwnHost(s, h), h).toBe(false);
    expect(isOwnHost(site({ allowLocalhost: true }, "localhost"), "localhost")).toBe(false);
  });

  it("never asks another host, a private address or another port, also after a redirect", async () => {
    for (const location of ["https://evil.example/", "http://169.254.169.254/latest/meta-data/", "https://shop.test:8443/", "https://user:pw@shop.test/", "//evil.example/x", "ftp://shop.test/", "http://[::1]/", "http://2130706433/", "file:///etc/passwd", "https://shop.test@evil.example/"]) {
      const { asked, http } = client({ "https://shop.test/": { status: 302, headers: { location } } });
      const res = await http.open(new URL("https://shop.test/"));
      expect("failed" in res && res.failed === "elsewhere", location).toBe(true);
      expect(asked, location).toEqual(["https://shop.test/"]);
    }
    // Nor when the website's own domain is such a place.
    for (const domain of ["127.0.0.1", "10.0.0.1", "printer.local", "db.internal"]) {
      const { asked, http } = client({}, site({}, domain));
      expect(await http.open(new URL(`https://${domain}/`))).toHaveProperty("failed", "elsewhere");
      expect(asked, domain).toEqual([]);
    }
  });

  it("follows a few redirects within the website, tries a failure twice, and says who it is", async () => {
    const chain = client({ "https://shop.test/": { status: 301, headers: { location: "https://www.shop.test/" } }, "https://www.shop.test/": { status: 302, headers: { location: "/home" } }, "https://www.shop.test/home": { body: "hi" } });
    expect(await chain.http.open(new URL("https://shop.test/"))).toMatchObject({ response: { body: "hi" }, url: new URL("https://www.shop.test/home") });
    expect(chain.headers[0]["User-Agent"]).toContain("OpenRevBot/1.0; +https://github.com/");
    const loop = client({ "https://shop.test/": { status: 302, headers: { location: "/" } } });
    expect(await loop.http.open(new URL("https://shop.test/"))).toMatchObject({ failed: "circles" });
    expect(loop.asked).toHaveLength(1);
    const long = client(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`https://shop.test/${i}`, { status: 302, headers: { location: `/${i + 1}` } }])));
    expect(await long.http.open(new URL("https://shop.test/0"))).toMatchObject({ failed: "unsure" });
    expect(long.asked).toHaveLength(6);
    const down = client({ "https://shop.test/": new Error("connect ECONNREFUSED") });
    expect(await down.http.open(new URL("https://shop.test/"))).toMatchObject({ failed: "unreachable" });
    expect(down.asked).toHaveLength(2);
    const expired = client({ "https://shop.test/": Object.assign(new Error("x"), { code: "CERT_HAS_EXPIRED" }) });
    expect(await expired.http.open(new URL("https://shop.test/"))).toMatchObject({ failed: "certificate" });
  });

  it("goes on when an answer never comes, whatever the fetcher does", async () => {
    const http = checker({ openPage: () => new Promise(() => {}), platform: "node" }, site(), { deadline: Date.now() + 1200, pauseMs: 0 });
    expect(await http.get(new URL("https://shop.test/"))).toMatchObject({ failed: "unreachable" });
  });

  it("stops after a number of requests, and when its time is up", async () => {
    const many = client({});
    for (let i = 0; i < 40; i++) await many.http.get(new URL(`https://shop.test/${i}`));
    expect(many.asked).toHaveLength(18);
    // And 24 a day, with what earlier looks asked.
    const more: string[] = [];
    const again = checker({ openPage: async (u) => (more.push(u.href), answer({})), platform: "node" }, site(), { deadline: Date.now() + 60_000, pauseMs: 0, spent: { n: 18 } });
    for (let i = 0; i < 40; i++) await again.get(new URL(`https://shop.test/${i}`));
    expect(more).toHaveLength(6);
    const asked: string[] = [];
    const late = checker({ openPage: async (u) => (asked.push(u.href), answer({})), platform: "node" }, site(), { deadline: Date.now(), pauseMs: 0 });
    expect(await late.get(new URL("https://shop.test/"))).toMatchObject({ failed: "limit" });
    expect(asked).toEqual([]);
  });
});

describe("requests on Node", () => {
  let server: Server | undefined;
  afterEach(() => void server?.close());
  const listen = async (handler: RequestListener) => {
    let hits = 0;
    server = createServer((q, s) => (hits++, handler(q, s)));
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return { port: (server.address() as AddressInfo).port, hits: () => hits };
  };
  it("refuse private addresses, by number and by name, before connecting", async () => {
    const s = await listen((_q, r) => r.end("secret"));
    const opts = { timeoutMs: 2000, maxBytes: 1000 };
    await expect(openPage(new URL(`http://127.0.0.1:${s.port}/`), {}, opts)).rejects.toMatchObject({ code: "EPRIVATEADDR" });
    await expect(openPage(new URL(`http://localhost:${s.port}/`), {}, opts)).rejects.toMatchObject({ code: "EPRIVATEADDR" });
    await expect(openPage(new URL(`http://[::1]:${s.port}/`), {}, opts)).rejects.toMatchObject({ code: "EPRIVATEADDR" });
    expect(s.hits()).toBe(0);
  });
});
