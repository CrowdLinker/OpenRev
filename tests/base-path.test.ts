// Serving OpenRev under a path (docs/self-hosting/sub-path.md): a proxy strips the prefix, and OpenRev adds it back
// to everything it sends: the dashboard's <base href>, cookie paths, Location headers and absolute links.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { staticFiles } from "../src/runtime/node-static";
import { createVercelHandler } from "../src/runtime/vercel";
import { createApp } from "../src/server/app";
import type { AppConfig, Runtime } from "../src/server/context";
import {
  basePathConfigFromEnv,
  basePathProblem,
  cleanBaseUrl,
  cleanPrefix,
  configuredPublicUrl,
  cookiePath,
  prefixLocation,
  requestBasePath,
  withBaseHref,
} from "../src/server/lib/base-path";
import { paymentMessage } from "../src/server/services/alerts";
import type { PaymentRow } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { testRuntime } from "./helpers";

// The Worker entry imports cloudflare:sockets for SMTP, which only exists on Workers.
vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));
const { default: worker } = await import("../src/runtime/cloudflare");

const BASE = "http://openrev.test";
const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <base href="/" />
    <script type="module" crossorigin src="./assets/index-abc.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>`;
/** Values a client could send as X-Forwarded-Prefix that must never become the prefix, nor appear in a response. */
const BAD_PREFIXES = [
  "//evil.example",
  "https://evil.example",
  "/a/../b",
  "/..",
  "/./x",
  "/<script>",
  '/x"onload="alert(1)',
  "/acme?x=1",
  "/acme#x",
  "/ac me",
  "/acme%2F..",
  "/acme\\evil",
  "acme",
  "/",
  "",
  "/" + "a".repeat(250),
];

const baseHref = (html: string) => html.match(/<base href="([^"]*)" \/>/)?.[1];

describe("prefix rules", () => {
  it("accepts plain paths and strips trailing slashes", () => {
    expect(cleanPrefix("/acme")).toBe("/acme");
    expect(cleanPrefix("/acme/")).toBe("/acme");
    expect(cleanPrefix("/acme///")).toBe("/acme");
    expect(cleanPrefix("/t/or_k7x2m9qp4d")).toBe("/t/or_k7x2m9qp4d");
    expect(cleanPrefix(" /analytics ")).toBe("/analytics");
    expect(cleanPrefix("/a.b~c-d_e")).toBe("/a.b~c-d_e");
  });

  it("refuses anything else", () => {
    for (const bad of BAD_PREFIXES) expect(cleanPrefix(bad), bad).toBeNull();
    expect(cleanPrefix(null)).toBeNull();
    expect(cleanPrefix(undefined)).toBeNull();
  });

  it("takes a trusted, valid X-Forwarded-Prefix first, then BASE_PATH", () => {
    expect(requestBasePath("/acme", {})).toBe("");
    expect(requestBasePath("/acme", { basePath: "/analytics" })).toBe("/analytics");
    expect(requestBasePath("/acme", { trustForwardedPrefix: true })).toBe("/acme");
    expect(requestBasePath("/acme/", { trustForwardedPrefix: true, basePath: "/analytics" })).toBe("/acme");
    expect(requestBasePath(null, { trustForwardedPrefix: true, basePath: "/analytics" })).toBe("/analytics");
    for (const bad of BAD_PREFIXES) {
      expect(requestBasePath(bad, { trustForwardedPrefix: true }), bad).toBe("");
      expect(requestBasePath(bad, { trustForwardedPrefix: true, basePath: "/analytics/" }), bad).toBe("/analytics");
    }
    // An invalid BASE_PATH is ignored too.
    expect(requestBasePath(null, { basePath: "analytics" })).toBe("");
    expect(requestBasePath(null, { basePath: "//evil.example" })).toBe("");
  });

  it("reads the settings from the environment", () => {
    expect(basePathConfigFromEnv({})).toEqual({ trustForwardedPrefix: false, basePath: undefined, trackerUrl: undefined });
    expect(basePathConfigFromEnv({ TRUST_FORWARDED_PREFIX: "1" }).trustForwardedPrefix).toBe(false);
    expect(basePathConfigFromEnv({ TRUST_FORWARDED_PREFIX: "true", BASE_PATH: "/analytics", TRACKER_URL: "https://t.example/x" })).toEqual({
      trustForwardedPrefix: true,
      basePath: "/analytics",
      trackerUrl: "https://t.example/x",
    });
    expect(basePathProblem({ basePath: "/analytics", trackerUrl: "https://t.example/x" })).toBeNull();
    expect(basePathProblem({ basePath: "analytics" })).toMatch(/BASE_PATH/);
    expect(basePathProblem({ trackerUrl: "javascript:alert(1)" })).toMatch(/TRACKER_URL/);
  });

  it("only prefixes redirects to a path on this server", () => {
    expect(prefixLocation("/login", "/acme")).toBe("/acme/login");
    expect(prefixLocation("/?google_error=state", "/acme")).toBe("/acme/?google_error=state");
    expect(prefixLocation("/login", "")).toBe("/login");
    expect(prefixLocation("//evil.example/x", "/acme")).toBe("//evil.example/x");
    expect(prefixLocation("/\\evil.example", "/acme")).toBe("/\\evil.example");
    expect(prefixLocation("https://accounts.google.com/o/oauth2", "/acme")).toBe("https://accounts.google.com/o/oauth2");
    expect(prefixLocation("next", "/acme")).toBe("next");
  });

  it("scopes cookies to the prefix", () => {
    expect(cookiePath("")).toBe("/");
    expect(cookiePath("/acme")).toBe("/acme/");
  });

  it("writes the prefix into the dashboard's <base href>", () => {
    expect(baseHref(withBaseHref(INDEX_HTML, ""))).toBe("/");
    expect(baseHref(withBaseHref(INDEX_HTML, "/acme"))).toBe("/acme/");
    expect(withBaseHref(INDEX_HTML, "/acme").match(/<base /g)).toHaveLength(1);
    // A page without the tag gets one at the top of <head>.
    expect(withBaseHref("<html><head><title>x</title></head></html>", "/acme")).toContain('<head>\n    <base href="/acme/" />');
    // Never anything but a clean prefix, even when called with something else.
    expect(baseHref(withBaseHref(INDEX_HTML, '/x"><script>'))).toBe("/");
  });

  it("puts the prefix on a PUBLIC_URL without a path, and keeps one that has a path", () => {
    expect(configuredPublicUrl(undefined, "/acme")).toBeUndefined();
    expect(configuredPublicUrl("https://example.com", "")).toBe("https://example.com");
    expect(configuredPublicUrl("https://example.com/", "/analytics")).toBe("https://example.com/analytics");
    expect(configuredPublicUrl("https://example.com/analytics/", "")).toBe("https://example.com/analytics");
    expect(configuredPublicUrl("https://example.com/analytics", "/acme")).toBe("https://example.com/analytics");
  });

  it("accepts only plain http(s) base URLs for TRACKER_URL", () => {
    expect(cleanBaseUrl("https://t.example.com/t/or_x/")).toBe("https://t.example.com/t/or_x");
    expect(cleanBaseUrl("https://t.example.com")).toBe("https://t.example.com");
    for (const bad of ["", "javascript:alert(1)", "ftp://t.example.com", "https://u:p@t.example.com", "https://t.example.com/?x=1", "https://t.example.com/a b", "/t/or_x"]) {
      expect(cleanBaseUrl(bad), bad).toBeNull();
    }
  });
});

/** A Node app (API and static files) on an in-memory database, with each request's prefix settings set by the test. */
describe("Node app under a prefix", () => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";
  const original: Partial<AppConfig> = {};

  async function call(path: string, init: { method?: string; body?: unknown; prefix?: string; headers?: Record<string, string> } = {}) {
    // The owner's session, unless the test sends its own Cookie header.
    const headers: Record<string, string> = { ...(cookie ? { Cookie: cookie } : {}), ...init.headers };
    if (init.prefix !== undefined) headers["X-Forwarded-Prefix"] = init.prefix;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    return app.request(BASE + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  }
  const html = async (path: string, init: Parameters<typeof call>[1] = {}) => {
    const res = await call(path, init);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    return res.text();
  };
  const setConfig = (config: Partial<AppConfig>) => Object.assign(rt.config, config);

  beforeAll(async () => {
    const root = mkdtempSync(join(tmpdir(), "openrev-prefix-"));
    writeFileSync(join(root, "index.html"), INDEX_HTML);
    mkdirSync(join(root, "js"));
    writeFileSync(join(root, "js", "script.js"), "/* tracker */");
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "assets", "index-abc.js"), "/* dashboard */");
    rt = await testRuntime();
    Object.assign(original, rt.config);
    app = createApp(() => rt, { staticHandler: staticFiles(root) });

    const signup = await call("/api/auth/signup", { body: { email: "owner@example.com", password: "a-long-password" } });
    expect(signup.status).toBe(200);
    cookie = signup.headers.get("set-cookie")!.split(";")[0];
    const site = await call("/api/sites", { body: { domain: "shop.example" } });
    siteId = ((await site.json()) as { site: { id: string } }).site.id;
  });

  beforeEach(() => {
    for (const key of ["trustForwardedPrefix", "basePath", "trackerUrl", "publicUrl"] as const) delete rt.config[key];
    Object.assign(rt.config, original);
  });

  describe("with no prefix settings (unchanged behavior)", () => {
    it("serves the dashboard at the root", async () => {
      expect(baseHref(await html("/"))).toBe("/");
      expect(baseHref(await html("/sites/abc/settings"))).toBe("/");
      expect(baseHref(await html("/index.html"))).toBe("/");
      const head = await call("/", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    });

    it("ignores X-Forwarded-Prefix", async () => {
      expect(baseHref(await html("/", { prefix: "/acme" }))).toBe("/");
      const login = await call("/api/auth/login", { body: { email: "owner@example.com", password: "a-long-password" }, prefix: "/acme" });
      expect(login.headers.get("set-cookie")).toMatch(/; Path=\/;/);
      const redirect = await call("/api/google/callback", { prefix: "/acme", headers: { Cookie: "" } });
      expect(redirect.headers.get("location")).toBe("/?google_error=state");
    });

    it("serves tracker and asset files as they are", async () => {
      const script = await call("/js/script.js", { prefix: "/acme" });
      expect(script.status).toBe(200);
      expect(await script.text()).toBe("/* tracker */");
      expect((await call("/assets/index-abc.js")).status).toBe(200);
      expect((await call("/js/missing.js")).status).toBe(404);
    });

    it("links to the request's own address", async () => {
      const share = (await (await call(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json()) as { url: string };
      expect(share.url).toMatch(/^http:\/\/openrev\.test\/share\/[a-z0-9]+$/);
      const instance = (await (await call("/api/instance")).json()) as { trackerUrl: string | null };
      expect(instance.trackerUrl).toBeNull();
    });
  });

  describe("with TRUST_FORWARDED_PREFIX", () => {
    beforeEach(() => setConfig({ trustForwardedPrefix: true }));

    it("writes the header's prefix into the dashboard's <base href>", async () => {
      expect(baseHref(await html("/", { prefix: "/acme" }))).toBe("/acme/");
      expect(baseHref(await html("/sites/abc", { prefix: "/acme/" }))).toBe("/acme/");
      expect(baseHref(await html("/", { prefix: "/t/or_x" }))).toBe("/t/or_x/");
      // A request without the header is at the root.
      expect(baseHref(await html("/"))).toBe("/");
    });

    it("scopes the session cookie to the prefix, on sign-in and sign-out", async () => {
      const login = await call("/api/auth/login", { body: { email: "owner@example.com", password: "a-long-password" }, prefix: "/acme" });
      expect(login.status).toBe(200);
      expect(login.headers.get("set-cookie")).toMatch(/^openrev_auth=[^;]+; .*Path=\/acme\/;/);
      const fresh = login.headers.get("set-cookie")!.split(";")[0];
      const logout = await call("/api/auth/logout", { method: "POST", prefix: "/acme", headers: { Cookie: fresh } });
      expect(logout.headers.get("set-cookie")).toMatch(/^openrev_auth=; .*Path=\/acme\/(;|$)/);
    });

    it("keeps the prefix on redirects", async () => {
      const res = await call("/api/google/callback", { prefix: "/acme", headers: { Cookie: "" } });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/acme/?google_error=state");
    });

    it("puts the prefix in links built from the request", async () => {
      const share = (await (await call(`/api/sites/${siteId}/share`, { body: { enabled: true }, prefix: "/acme" })).json()) as { url: string };
      expect(share.url).toMatch(/^http:\/\/openrev\.test\/acme\/share\/[a-z0-9]+$/);
      const token = share.url.split("/").pop()!;
      const badge = (await (await call(`/api/badge/${token}`, { prefix: "/acme" })).json()) as { url: string };
      expect(badge.url).toBe(`http://openrev.test/acme/share/${token}`);
      const invite = (await (await call(`/api/sites/${siteId}/invites`, { body: { email: "new@example.com" }, prefix: "/acme" })).json()) as { url: string };
      expect(invite.url).toMatch(/^http:\/\/openrev\.test\/acme\/invite\/[A-Za-z0-9_-]+$/);
      const spec = (await (await call("/api/v1/openapi.json", { prefix: "/acme" })).json()) as { servers: { url: string }[] };
      expect(spec.servers[0].url).toBe("http://openrev.test/acme/api/v1");
    });

    it("ignores an invalid header and never reflects it", async () => {
      for (const bad of BAD_PREFIXES) {
        const page = await html("/", { prefix: bad });
        expect(baseHref(page), bad).toBe("/");
        expect(page).not.toContain("evil");
        expect(page).not.toContain("<script>");
        const redirect = await call("/api/google/callback", { prefix: bad, headers: { Cookie: "" } });
        expect(redirect.headers.get("location"), bad).toBe("/?google_error=state");
        const login = await call("/api/auth/login", { body: { email: "owner@example.com", password: "a-long-password" }, prefix: bad });
        expect(login.headers.get("set-cookie"), bad).toMatch(/; Path=\/;/);
      }
    });

    it("prefers a valid header over BASE_PATH, and falls back to BASE_PATH for an invalid one", async () => {
      setConfig({ basePath: "/analytics" });
      expect(baseHref(await html("/", { prefix: "/acme" }))).toBe("/acme/");
      expect(baseHref(await html("/", { prefix: "//evil.example" }))).toBe("/analytics/");
      expect(baseHref(await html("/"))).toBe("/analytics/");
      const res = await call("/api/google/callback", { prefix: "/acme", headers: { Cookie: "" } });
      expect(res.headers.get("location")).toBe("/acme/?google_error=state");
    });
  });

  describe("with BASE_PATH", () => {
    beforeEach(() => setConfig({ basePath: "/analytics/" }));

    it("serves the dashboard, cookies and redirects under it", async () => {
      expect(baseHref(await html("/"))).toBe("/analytics/");
      expect(baseHref(await html("/login"))).toBe("/analytics/");
      // X-Forwarded-Prefix isn't trusted unless TRUST_FORWARDED_PREFIX is set.
      expect(baseHref(await html("/", { prefix: "/acme" }))).toBe("/analytics/");
      const login = await call("/api/auth/login", { body: { email: "owner@example.com", password: "a-long-password" } });
      expect(login.headers.get("set-cookie")).toMatch(/; Path=\/analytics\/;/);
      const res = await call("/api/google/callback", { headers: { Cookie: "" } });
      expect(res.headers.get("location")).toBe("/analytics/?google_error=state");
    });

    it("adds it to a PUBLIC_URL without a path", async () => {
      setConfig({ publicUrl: "https://example.com" });
      const share = (await (await call(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json()) as { url: string };
      expect(share.url).toMatch(/^https:\/\/example\.com\/analytics\/share\//);
    });
  });

  describe("with a PUBLIC_URL that has a path", () => {
    beforeEach(() => setConfig({ publicUrl: "https://example.com/analytics/" }));
    afterEach(() => vi.unstubAllGlobals());

    it("puts it in the OpenAPI spec's server URL", async () => {
      const spec = (await (await call("/api/v1/openapi.json")).json()) as { servers: { url: string }[] };
      expect(spec.servers[0].url).toBe("https://example.com/analytics/api/v1");
    });

    it("uses it, path included, for links, emails and OAuth", async () => {
      const share = (await (await call(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json()) as { url: string };
      expect(share.url).toMatch(/^https:\/\/example\.com\/analytics\/share\/[a-z0-9]+$/);

      // Invitation and password reset emails.
      const sent: { text: string; html: string }[] = [];
      vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
        if (String(url) !== "https://api.resend.com/emails") throw new Error(`unexpected fetch: ${url}`);
        sent.push(JSON.parse(String(init?.body)));
        return new Response("{}");
      });
      setConfig({ resendApiKey: "re_test" });
      const pending: Promise<unknown>[] = [];
      const waitUntil = rt.waitUntil;
      rt.waitUntil = (p) => void pending.push(p);
      try {
        const invite = (await (await call(`/api/sites/${siteId}/invites`, { body: { email: "guest@example.com" } })).json()) as { url: string; emailed: boolean };
        expect(invite.emailed).toBe(true);
        expect(invite.url).toMatch(/^https:\/\/example\.com\/analytics\/invite\//);
        expect(sent[0].text).toContain(invite.url);
        const reset = await call("/api/auth/password-reset", { body: { email: "owner@example.com" }, headers: { Cookie: "" } });
        expect(reset.status).toBe(200);
        await Promise.all(pending);
        expect(sent[1].text).toMatch(/https:\/\/example\.com\/analytics\/reset-password#[a-f0-9]{64}/);
      } finally {
        rt.waitUntil = waitUntil;
      }

      // Google sign-in: the redirect URI registered with Google includes the path.
      setConfig({ googleClientId: "openrev-test.apps.googleusercontent.com", googleClientSecret: "test-client-secret" });
      const authorize = await call(`/api/sites/${siteId}/google/search-console/authorize`, { method: "POST" });
      expect(authorize.status).toBe(200);
      const consent = new URL(((await authorize.json()) as { url: string }).url);
      expect(consent.searchParams.get("redirect_uri")).toBe("https://example.com/analytics/api/google/callback");
    });

    it("uses it in alerts, which have no request", async () => {
      const site = (await getSite(rt.db, siteId))!;
      const payment = { id: "p1", site_id: siteId, provider: "stripe", transaction_id: "t1", type: "sale", amount: 10, currency: "USD", revenue: 10, revenue_currency: "USD", ts: Date.now(), visitor_id: null, first_session_id: null, last_session_id: null, touch_session_id: null, customer_id: null, email: null } as unknown as PaymentRow;
      expect((await paymentMessage(rt, site, payment)).url).toBe(`https://example.com/analytics/sites/${siteId}/revenue`);
      // A PUBLIC_URL without a path gets BASE_PATH.
      setConfig({ publicUrl: "https://example.com", basePath: "/stats" });
      expect((await paymentMessage(rt, site, payment)).url).toBe(`https://example.com/stats/sites/${siteId}/revenue`);
    });

    it("doesn't change the page's own prefix", async () => {
      expect(baseHref(await html("/"))).toBe("/");
    });
  });

  describe("TRACKER_URL", () => {
    it("is shown to the dashboard when it's a valid base URL", async () => {
      setConfig({ trackerUrl: "https://t.example.com/t/or_x/" });
      expect(((await (await call("/api/instance")).json()) as { trackerUrl: string }).trackerUrl).toBe("https://t.example.com/t/or_x");
      setConfig({ trackerUrl: "javascript:alert(1)" });
      expect(((await (await call("/api/instance")).json()) as { trackerUrl: string | null }).trackerUrl).toBeNull();
    });
  });
});

describe("Cloudflare Worker under a prefix", () => {
  /** Workers Static Assets, as configured in wrangler.jsonc: index.html is answered with a redirect to "/". */
  const ASSETS = {
    async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      if (path === "/") return new Response(INDEX_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"v1"', "Content-Length": "999" } });
      if (path === "/index.html") return new Response(null, { status: 307, headers: { Location: "/" } });
      if (path === "/js/script.js") return new Response("/* tracker */", { headers: { "Content-Type": "text/javascript" } });
      return new Response("Not found", { status: 404 });
    },
  };
  const env = (extra: Record<string, string> = {}) => ({ DB: {} as never, ASSETS, OPENREV_SECRET: "test-secret", ...extra });
  const ctx = { waitUntil: () => {} };
  const get = (path: string, prefix?: string, method = "GET") =>
    new Request(`https://openrev.example${path}`, { method, headers: prefix ? { "X-Forwarded-Prefix": prefix } : {} });

  it("serves the dashboard at the root with no prefix settings", async () => {
    const res = await worker.fetch(get("/sites/abc", "/acme"), env(), ctx);
    expect(res.status).toBe(200);
    expect(baseHref(await res.text())).toBe("/");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("writes the trusted prefix into the HTML of every dashboard route", async () => {
    const e = env({ TRUST_FORWARDED_PREFIX: "true" });
    for (const path of ["/", "/sites/abc/settings", "/share/abcdefghij"]) {
      const res = await worker.fetch(get(path, "/acme"), e, ctx);
      expect(res.status).toBe(200);
      expect(baseHref(await res.text())).toBe("/acme/");
      // The HTML differs per prefix, so it carries no validator of the unprefixed file.
      expect(res.headers.get("etag")).toBeNull();
      expect(res.headers.get("content-length")).toBeNull();
    }
    expect((await worker.fetch(get("/share/abcdefghij", "/acme"), e, ctx)).headers.get("x-frame-options")).toBeNull();
    const head = await worker.fetch(get("/", "/acme", "HEAD"), e, ctx);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const bad = await worker.fetch(get("/", "//evil.example"), e, ctx);
    expect(baseHref(await bad.text())).toBe("/");
  });

  it("uses BASE_PATH, and keeps the prefix on the assets' redirects", async () => {
    const e = env({ BASE_PATH: "/analytics" });
    expect(baseHref(await (await worker.fetch(get("/"), e, ctx)).text())).toBe("/analytics/");
    const index = await worker.fetch(get("/index.html"), e, ctx);
    expect(index.status).toBe(307);
    expect(index.headers.get("location")).toBe("/analytics/");
    const script = await worker.fetch(get("/js/script.js"), e, ctx);
    expect(await script.text()).toBe("/* tracker */");
  });
});

describe("Vercel function under a prefix", () => {
  const request = (path: string, prefix?: string) => new Request(`https://openrev.vercel.app${path}`, { headers: prefix ? { "X-Forwarded-Prefix": prefix } : {} });

  it("serves the dashboard's HTML with the request's prefix, without a database", async () => {
    const plain = createVercelHandler({ env: {}, indexHtml: INDEX_HTML });
    expect(baseHref(await (await plain.fetch(request("/sites/abc", "/acme"))).text())).toBe("/");

    const trusted = createVercelHandler({ env: { TRUST_FORWARDED_PREFIX: "true", BASE_PATH: "/analytics" }, indexHtml: INDEX_HTML });
    const res = await trusted.fetch(request("/sites/abc", "/acme"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(baseHref(await res.text())).toBe("/acme/");
    expect(baseHref(await (await trusted.fetch(request("/index.html"))).text())).toBe("/analytics/");
    expect(baseHref(await (await trusted.fetch(request("/", "/a/../b"))).text())).toBe("/analytics/");
    expect((await trusted.fetch(request("/share/abcdefghij"))).headers.get("x-frame-options")).toBeNull();
    // The API still needs the database.
    expect((await trusted.fetch(request("/api/health"))).status).toBe(503);
  });
});
