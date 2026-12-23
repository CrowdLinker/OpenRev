import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { decryptString, encryptString, sha256Hex } from "../src/server/lib/crypto";
import { isSignInAddress } from "../src/dashboard/components/Google";
import { accessToken, clearGoogleTokens, GoogleError, googleOAuthConfigFromEnv, oauthClient, pkceChallenge, RECONNECT_MESSAGE } from "../src/server/lib/google";
import { createSession, createUser } from "../src/server/services/auth";
import { getSecret } from "../src/server/services/instance";
import { getSearchConsole, syncAllSearchConsole, syncSearchConsole } from "../src/server/services/search-console";
import { getSite } from "../src/server/services/sites";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const CLIENT = { googleClientId: "openrev-test.apps.googleusercontent.com", googleClientSecret: "test-client-secret" };
const GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const SCOPES = { ga4: GA4_SCOPE, "search-console": GSC_SCOPE } as const;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

type Purpose = keyof typeof SCOPES;
interface Request_ {
  url: string;
  form?: Record<string, string>;
  json?: Record<string, unknown>;
  auth?: string | null;
}

/**
 * A fake Google: the consent page (`approve` issues a code bound to the PKCE challenge and redirect URI, as Google
 * does), the token endpoint (code exchange and refresh), revocation, and the APIs the features call.
 */
function fakeGoogle(opts: { domain: string }) {
  const codes = new Map<string, { challenge: string; redirectUri: string; scope: string; used: boolean }>();
  const refreshTokens = new Map<string, { scope: string; revoked: boolean }>();
  const accessTokens = new Map<string, { scope: string; refreshToken: string }>();
  const requests: Request_[] = [];
  let n = 0;
  const state: {
    revokeFails: boolean;
    /** The token endpoint can't be reached. */
    tokenDown?: boolean;
    /** The account lost its role on the GA4 property. */
    denyProperty?: boolean;
    /** Runs while Google exchanges a code, before it answers. */
    onExchange?: () => unknown;
  } = { revokeFails: false };

  const approve = (authorize: URL, scope = authorize.searchParams.get("scope")!) => {
    const code = `code-${++n}`;
    codes.set(code, { challenge: authorize.searchParams.get("code_challenge")!, redirectUri: authorize.searchParams.get("redirect_uri")!, scope, used: false });
    return code;
  };
  /** The user removes OpenRev's access in their Google account. */
  const revokeAll = () => {
    for (const t of refreshTokens.values()) t.revoked = true;
  };

  const apiError = (status: number, message: string, reason?: string) =>
    Response.json({ error: { code: status, message, status: status === 401 ? "UNAUTHENTICATED" : "PERMISSION_DENIED", details: reason ? [{ reason }] : [] } }, { status });

  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === TOKEN_URL && state.tokenDown) throw new TypeError("fetch failed");
    if (url === TOKEN_URL || url === REVOKE_URL) {
      const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
      requests.push({ url, form });
      if (url === REVOKE_URL) {
        if (state.revokeFails) return new Response("unavailable", { status: 503 });
        const t = refreshTokens.get(form.token);
        if (!t) return Response.json({ error: "invalid_token" }, { status: 400 });
        t.revoked = true;
        return new Response(null, { status: 200 });
      }
      if (form.client_id !== CLIENT.googleClientId || form.client_secret !== CLIENT.googleClientSecret) return Response.json({ error: "invalid_client" }, { status: 401 });
      if (form.grant_type === "authorization_code") {
        const c = codes.get(form.code);
        if (!c || c.used) return Response.json({ error: "invalid_grant", error_description: "Malformed auth code." }, { status: 400 });
        c.used = true;
        if (form.redirect_uri !== c.redirectUri) return Response.json({ error: "redirect_uri_mismatch" }, { status: 400 });
        if ((await pkceChallenge(form.code_verifier ?? "")) !== c.challenge) return Response.json({ error: "invalid_grant", error_description: "Invalid code verifier." }, { status: 400 });
        await state.onExchange?.();
        const refreshToken = `rt-secret-${++n}`;
        const access = `at-${++n}`;
        refreshTokens.set(refreshToken, { scope: c.scope, revoked: false });
        accessTokens.set(access, { scope: c.scope, refreshToken });
        return Response.json({ access_token: access, expires_in: 3599, refresh_token: refreshToken, scope: c.scope, token_type: "Bearer" });
      }
      if (form.grant_type === "refresh_token") {
        const t = refreshTokens.get(form.refresh_token);
        if (!t || t.revoked) return Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 });
        const access = `at-${++n}`;
        accessTokens.set(access, { scope: t.scope, refreshToken: form.refresh_token });
        return Response.json({ access_token: access, expires_in: 3599, scope: t.scope, token_type: "Bearer" });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }

    const auth = new Headers(init?.headers).get("authorization");
    requests.push({ url, auth, json: init?.body ? JSON.parse(String(init.body)) : undefined });
    const token = auth?.startsWith("Bearer ") ? accessTokens.get(auth.slice(7)) : undefined;
    if (!token || refreshTokens.get(token.refreshToken)?.revoked) return apiError(401, "Request had invalid authentication credentials.");
    if (!token.scope.split(" ").includes(url.includes("analytics") ? GA4_SCOPE : GSC_SCOPE)) {
      return apiError(403, "Request had insufficient authentication scopes.", "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    }
    if (url.startsWith("https://analyticsadmin.googleapis.com/v1beta/accountSummaries?")) {
      const q = new URL(url).searchParams;
      expect(q.get("pageSize")).toBe("200");
      return q.get("pageToken") === "page-2"
        ? Response.json({ accountSummaries: [{ displayName: "Example Inc", propertySummaries: [{ property: "properties/222222", displayName: `${opts.domain} (GA4)` }] }] })
        : Response.json({ accountSummaries: [{ displayName: "Acme", propertySummaries: [{ property: "properties/111111", displayName: "Other app" }] }], nextPageToken: "page-2" });
    }
    if (url === "https://searchconsole.googleapis.com/webmasters/v3/sites") {
      return Response.json({ siteEntry: ["https://other.com/", `sc-domain:${opts.domain}`].map((siteUrl) => ({ siteUrl, permissionLevel: "siteFullUser" })) });
    }
    if (url === "https://analyticsdata.googleapis.com/v1beta/properties/222222:runReport") {
      if (state.denyProperty) return apiError(403, "User does not have sufficient permissions for this property.");
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      // The visitors report (only the date dimension) has a day; the other reports are empty.
      const rows = body.dimensions.length === 1 ? [{ dimensionValues: [{ value: "20240601" }], metricValues: [20, 25, 60, 15, 30].map((v) => ({ value: String(v) })) }] : [];
      return Response.json({ rows: rows.slice(0, body.limit), rowCount: rows.length });
    }
    if (url === `https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3A${opts.domain}/searchAnalytics/query`) {
      return Response.json({ rows: [{ keys: ["openrev", `https://${opts.domain}/pricing`], clicks: 3, impressions: 10, position: 2 }] });
    }
    return apiError(404, `Unexpected request: ${url}`);
  };

  return {
    fetchFn,
    approve,
    revokeAll,
    requests,
    state,
    refreshTokens,
    exchanges: () => requests.filter((r) => r.form?.grant_type === "authorization_code"),
    revocations: () => requests.filter((r) => r.url === REVOKE_URL).map((r) => r.form!.token),
  };
}

const PROXY = { googleOAuthProxyUrl: "https://auth.example.com/google/", googleOAuthProxyClientId: "instance-1", googleOAuthProxyClientSecret: "instance-secret" };
const NO_PROXY = { googleOAuthProxyUrl: undefined, googleOAuthProxyClientId: undefined, googleOAuthProxyClientSecret: undefined };

/** An OAuth proxy in front of the fake Google: it checks the instance's secret and uses the Google client itself. */
function fakeProxy(google: ReturnType<typeof fakeGoogle>) {
  const requests: Request_[] = [];
  const state: { answer?: () => Response } = {};
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (!url.startsWith("https://auth.example.com/")) return google.fetchFn(input, init);
    const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
    requests.push({ url, form });
    if (state.answer) return state.answer();
    if (form.client_id !== PROXY.googleOAuthProxyClientId || form.client_secret !== PROXY.googleOAuthProxyClientSecret) return Response.json({ error: "invalid_client" }, { status: 401 });
    const target = { "https://auth.example.com/google/token": TOKEN_URL, "https://auth.example.com/google/revoke": REVOKE_URL }[url];
    if (!target) return new Response("Not found", { status: 404 });
    const body = new URLSearchParams({ ...form, client_id: CLIENT.googleClientId, client_secret: CLIENT.googleClientSecret });
    return google.fetchFn(target, { method: "POST", body: body.toString() });
  };
  return { fetchFn, requests, state };
}

describe("the instance's OAuth client", () => {
  const proxy = (googleOAuthProxyUrl: string) => oauthClient({ ...PROXY, googleOAuthProxyUrl });

  it("reads both kinds from the environment, and a Google client comes first", () => {
    const env = { GOOGLE_OAUTH_PROXY_URL: PROXY.googleOAuthProxyUrl, GOOGLE_OAUTH_PROXY_CLIENT_ID: "instance-1", GOOGLE_OAUTH_PROXY_CLIENT_SECRET: "instance-secret" };
    const viaProxy = { clientId: "instance-1", clientSecret: "instance-secret", proxyUrl: "https://auth.example.com/google" };
    expect(oauthClient(googleOAuthConfigFromEnv(env))).toEqual(viaProxy);
    const own = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" };
    expect(oauthClient(googleOAuthConfigFromEnv({ ...env, ...own }))).toEqual({ clientId: "id", clientSecret: "secret" });
    expect(oauthClient(googleOAuthConfigFromEnv({ ...env, GOOGLE_CLIENT_ID: "id" }))).toEqual(viaProxy);
    for (const missing of Object.keys(env)) expect(oauthClient(googleOAuthConfigFromEnv({ ...env, [missing]: "" })), missing).toBeNull();
    expect(oauthClient(googleOAuthConfigFromEnv({}))).toBeNull();
  });

  it("takes only a proxy address that keeps the secret safe", () => {
    expect(proxy("http://localhost:8788/google")).toMatchObject({ proxyUrl: "http://localhost:8788/google" });
    expect(proxy("https://auth.example.com")).toMatchObject({ proxyUrl: "https://auth.example.com" });
    for (const bad of ["http://auth.example.com", "javascript:alert(1)", "auth.example.com", "https://user:pw@auth.example.com", "https://auth.example.com/?a=1", "https://auth.example.com/#a"]) {
      expect(proxy(bad), bad).toBeNull();
    }
  });

  it("opens only web addresses from the dashboard", () => {
    for (const ok of ["https://accounts.google.com/o/oauth2/v2/auth?a=1", "https://auth.example.com/google/authorize?a=1", "http://localhost:8788/authorize"]) expect(isSignInAddress(ok), ok).toBe(true);
    for (const bad of ["http://auth.example.com/authorize", "javascript:alert(1)", "data:text/html,x", "/api/google", ""]) expect(isSignInAddress(bad), bad).toBe(false);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("connect with Google (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let owner = "";
  let admin2 = "";
  let viewer = "";
  let admin2Id = "";
  let viewerId = "";

  const raw = (path: string, init: { body?: unknown; method?: string; cookie?: string } = {}) => {
    const headers: Record<string, string> = { "User-Agent": UA };
    const cookie = init.cookie ?? owner;
    if (cookie) headers.Cookie = cookie;
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    if (body) headers["Content-Type"] = "application/json";
    return app.request("http://openrev.test" + path, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
  };
  const call = async (path: string, init: { body?: unknown; method?: string; cookie?: string } = {}) => {
    const res = await raw(path, init);
    return { status: res.status, json: await res.json() };
  };

  const newSite = async (domain: string) => {
    const id = (await call("/api/sites", { body: { domain, timezone: "UTC", currency: "USD" } })).json.site.id as string;
    const now = Date.now();
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'admin', ?)", [id, admin2Id, now]);
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'viewer', ?)", [id, viewerId, now]);
    return id;
  };

  /** Starts a sign-in as `cookie` and returns Google's consent page. */
  const authorize = async (siteId: string, purpose: Purpose, cookie = owner) => {
    const res = await call(`/api/sites/${siteId}/google/${purpose}/authorize`, { body: {}, cookie });
    expect(res.status).toBe(200);
    return new URL(res.json.url);
  };
  /** Google's redirect back to OpenRev; returns where OpenRev sends the browser. */
  const callback = async (query: Record<string, string>, cookie = owner) => {
    const res = await raw(`/api/google/callback?${new URLSearchParams(query)}`, { cookie });
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).not.toMatch(/rt-secret|at-\d/);
    return res.headers.get("location")!;
  };
  /** The whole sign-in: consent approved with `scope`. */
  const connect = async (google: ReturnType<typeof fakeGoogle>, siteId: string, purpose: Purpose, scope: string = SCOPES[purpose]) => {
    const url = await authorize(siteId, purpose);
    return callback({ state: url.searchParams.get("state")!, code: google.approve(url, scope), scope });
  };
  const storedConnection = async (siteId: string, purpose: Purpose) => {
    const row = await rt.db.first<{ config: string; created_by: string }>("SELECT config, created_by FROM google_connections WHERE site_id = ? AND purpose = ?", [siteId, purpose]);
    return row ? { ...row, plain: JSON.parse(await decryptString(await getSecret(rt), row.config)) as { refresh_token: string; scopes: string[] } } : null;
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    rt.config = { ...rt.config, ...CLIENT };
    app = createApp(() => rt);
    const res = await raw("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" }, cookie: "" });
    owner = res.headers.get("set-cookie")!.split(";")[0];
    const a = await createUser(rt.db, { email: "admin2@example.com", password: "supersecret" });
    const v = await createUser(rt.db, { email: "viewer@example.com", password: "supersecret" });
    admin2Id = a.id;
    viewerId = v.id;
    admin2 = `openrev_auth=${await createSession(rt.db, a.id)}`;
    viewer = `openrev_auth=${await createSession(rt.db, v.id)}`;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearGoogleTokens();
    rt.config = { ...rt.config, ...CLIENT, ...NO_PROXY, publicUrl: undefined };
  });

  it("builds Google's consent URL with the purpose's one scope, offline access and PKCE", async () => {
    const siteId = await newSite("authorize.example.com");
    expect((await call("/api/instance")).json.googleOAuth).toBe(true);
    expect((await call(`/api/sites/${siteId}/google`)).json).toEqual({ available: true, connections: { ga4: null, "search-console": null, "google-ads": null } });

    for (const purpose of ["ga4", "search-console"] as const) {
      const url = await authorize(siteId, purpose);
      expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
      const q = Object.fromEntries(url.searchParams);
      expect(q).toMatchObject({
        client_id: CLIENT.googleClientId,
        redirect_uri: "http://openrev.test/api/google/callback",
        response_type: "code",
        scope: SCOPES[purpose],
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
        code_challenge_method: "S256",
      });
      expect(q.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(q.state).toMatch(/^[0-9a-f]{64}$/);
      // Only the state's hash and an encrypted verifier are stored.
      const row = await rt.db.first<{ id: string; site_id: string; purpose: string; verifier: string }>("SELECT * FROM google_oauth_states WHERE id = ?", [await sha256Hex(q.state)]);
      expect(row).toMatchObject({ site_id: siteId, purpose });
      expect(row!.verifier).toMatch(/^enc:v1:/);
      expect(await pkceChallenge(await decryptString(await getSecret(rt), row!.verifier))).toBe(q.code_challenge);
    }

    // PUBLIC_URL decides the redirect URI when it's set.
    rt.config.publicUrl = "https://analytics.example.com/";
    expect((await authorize(siteId, "ga4")).searchParams.get("redirect_uri")).toBe("https://analytics.example.com/api/google/callback");
    expect((await call(`/api/sites/${siteId}/google/analytics/authorize`, { body: {} })).status).toBe(404);
  });

  it("lets only the website's admins connect, list and disconnect, and only when the instance has an OAuth client", async () => {
    const siteId = await newSite("roles.example.com");
    expect((await call(`/api/sites/${siteId}/google/ga4/authorize`, { body: {}, cookie: viewer })).status).toBe(403);
    expect((await call(`/api/sites/${siteId}/google/ga4/properties`, { cookie: viewer })).status).toBe(403);
    expect((await call(`/api/sites/${siteId}/google/ga4`, { method: "DELETE", cookie: viewer })).status).toBe(403);
    expect((await call(`/api/sites/${siteId}/google`, { cookie: viewer })).status).toBe(403);
    expect((await call(`/api/sites/${siteId}/google/ga4/authorize`, { body: {}, cookie: "" })).status).toBe(401);
    expect((await call(`/api/sites/${siteId}/google/ga4/authorize`, { body: {}, cookie: admin2 })).status).toBe(200);

    rt.config = { ...rt.config, googleClientId: undefined, googleClientSecret: undefined };
    expect((await call("/api/instance")).json.googleOAuth).toBe(false);
    const res = await call(`/api/sites/${siteId}/google/ga4/authorize`, { body: {} });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/GOOGLE_CLIENT_ID/);
  });

  it("exchanges the code with the PKCE verifier and keeps the refresh token encrypted, out of the browser's reach", async () => {
    const siteId = await newSite("exchange.example.com");
    const google = fakeGoogle({ domain: "exchange.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    const url = await authorize(siteId, "ga4");
    const location = await callback({ state: url.searchParams.get("state")!, code: google.approve(url), scope: GA4_SCOPE });
    expect(location).toBe(`/sites/${siteId}/settings/data?google=ga4`);

    const [exchange] = google.exchanges();
    expect(exchange.form).toMatchObject({
      grant_type: "authorization_code",
      redirect_uri: "http://openrev.test/api/google/callback",
      client_id: CLIENT.googleClientId,
      client_secret: CLIENT.googleClientSecret,
    });
    expect(await pkceChallenge(exchange.form!.code_verifier)).toBe(url.searchParams.get("code_challenge"));

    const stored = await storedConnection(siteId, "ga4");
    expect(stored!.config).toMatch(/^enc:v1:/);
    expect(stored!.config).not.toContain("rt-secret");
    expect(stored!.plain).toEqual({ refresh_token: expect.stringMatching(/^rt-secret-/), scopes: [GA4_SCOPE] });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM google_oauth_states WHERE site_id = ?", [siteId])).toEqual({ n: 0 });

    const status = await call(`/api/sites/${siteId}/google`);
    expect(status.json.connections).toEqual({ ga4: { connected_by: "owner@example.com", created_at: expect.any(Number) }, "search-console": null, "google-ads": null });
    expect(JSON.stringify(status.json)).not.toContain("rt-secret");
  });

  it("refuses a state that's reused, expired, forged or another user's, and a verifier that doesn't match", async () => {
    const siteId = await newSite("state.example.com");
    const google = fakeGoogle({ domain: "state.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    const back = (error: string) => `/sites/${siteId}/settings/general?google=search-console&google_error=${error}`;

    // Reused: the same redirect a second time (the back button, a reload) does nothing.
    const url = await authorize(siteId, "search-console");
    const query = { state: url.searchParams.get("state")!, code: google.approve(url), scope: GSC_SCOPE };
    expect(await callback(query)).toBe(`/sites/${siteId}/settings/general?google=search-console`);
    expect(await callback(query)).toBe("/?google_error=state");
    expect(google.exchanges().length).toBe(1);
    await rt.db.run("DELETE FROM google_connections WHERE site_id = ?", [siteId]);

    // Another user (an admin of the same website) can't complete someone else's sign-in, and it's spent afterwards.
    const mine = await authorize(siteId, "search-console");
    const stolen = { state: mine.searchParams.get("state")!, code: google.approve(mine) };
    expect(await callback(stolen, admin2)).toBe("/?google_error=state");
    expect(await callback(stolen)).toBe("/?google_error=state");
    // Without a session nothing happens.
    expect(await callback(stolen, "")).toBe("/?google_error=state");
    expect(google.exchanges().length).toBe(1); // the code was never sent to Google

    // Expired after 10 minutes.
    const late = await authorize(siteId, "search-console");
    await rt.db.run("UPDATE google_oauth_states SET expires_at = ? WHERE id = ?", [Date.now() - 1, await sha256Hex(late.searchParams.get("state")!)]);
    expect(await callback({ state: late.searchParams.get("state")!, code: google.approve(late) })).toBe(back("expired"));

    // Forged states.
    expect(await callback({ state: "a".repeat(64), code: "code-x" })).toBe("/?google_error=state");
    expect(await callback({ state: "' OR 1=1 --", code: "code-x" })).toBe("/?google_error=state");
    expect(await callback({ code: "code-x" })).toBe("/?google_error=state");

    // PKCE: a verifier that isn't the one the challenge was made from is refused by Google, and nothing is kept.
    const swapped = await authorize(siteId, "search-console");
    await rt.db.run("UPDATE google_oauth_states SET verifier = ? WHERE id = ?", [
      await encryptString(await getSecret(rt), "x".repeat(43)),
      await sha256Hex(swapped.searchParams.get("state")!),
    ]);
    expect(await callback({ state: swapped.searchParams.get("state")!, code: google.approve(swapped) })).toBe(back("exchange"));

    // The user cancels on Google's page, or unticks the scope.
    const cancelled = await authorize(siteId, "search-console");
    expect(await callback({ state: cancelled.searchParams.get("state")!, error: "access_denied" })).toBe(back("denied"));
    const unticked = await authorize(siteId, "search-console");
    expect(await callback({ state: unticked.searchParams.get("state")!, code: google.approve(unticked, "") })).toBe(back("scope"));

    // An admin who lost the role meanwhile.
    const demoted = await authorize(siteId, "search-console", admin2);
    await rt.db.run("UPDATE site_members SET role = 'viewer' WHERE site_id = ? AND user_id = ?", [siteId, admin2Id]);
    expect(await callback({ state: demoted.searchParams.get("state")!, code: google.approve(demoted) }, admin2)).toBe("/?google_error=forbidden");

    expect(await rt.db.first("SELECT COUNT(*) AS n FROM google_connections WHERE site_id = ?", [siteId])).toEqual({ n: 0 });
  });

  it("refreshes access tokens with the refresh token, caches them, and asks to reconnect on invalid_grant", async () => {
    const siteId = await newSite("refresh.example.com");
    const google = fakeGoogle({ domain: "refresh.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    await connect(google, siteId, "ga4");
    const creds = { type: "oauth" as const, client: { clientId: CLIENT.googleClientId, clientSecret: CLIENT.googleClientSecret }, refreshToken: (await storedConnection(siteId, "ga4"))!.plain.refresh_token };
    clearGoogleTokens();

    const first = await accessToken(creds, GA4_SCOPE, google.fetchFn);
    expect(await accessToken(creds, GA4_SCOPE, google.fetchFn)).toBe(first);
    const refreshes = google.requests.filter((r) => r.form?.grant_type === "refresh_token");
    expect(refreshes.length).toBe(1);
    expect(refreshes[0].form).toEqual({ grant_type: "refresh_token", refresh_token: creds.refreshToken, client_id: CLIENT.googleClientId, client_secret: CLIENT.googleClientSecret });

    // The token doesn't carry another feature's scope.
    await expect(accessToken(creds, GSC_SCOPE, google.fetchFn)).rejects.toMatchObject({ code: "insufficient_scope" });

    // Revoked in the Google account (or expired): reconnect.
    google.revokeAll();
    clearGoogleTokens();
    const err = await accessToken(creds, GA4_SCOPE, google.fetchFn).catch((e) => e);
    expect(err).toBeInstanceOf(GoogleError);
    expect(err).toMatchObject({ code: "invalid_grant", message: RECONNECT_MESSAGE });

    // A wrong client secret is the operator's to fix.
    const wrongClient = { ...creds, client: { ...creds.client, clientSecret: "nope" } };
    await expect(accessToken(wrongClient, GA4_SCOPE, google.fetchFn)).rejects.toMatchObject({ code: "invalid_client", message: /GOOGLE_CLIENT_SECRET/ });
  });

  it("lists GA4 properties and imports history with the Google connection, waiting for a reconnect when access is lost", async () => {
    const siteId = await newSite("ga.example.com");
    const google = fakeGoogle({ domain: "ga.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    expect((await call(`/api/sites/${siteId}/google/ga4/properties`)).status).toBe(404); // not connected yet
    await connect(google, siteId, "ga4");

    const props = await call(`/api/sites/${siteId}/google/ga4/properties`);
    expect(props.status).toBe(200);
    // Both pages, the website's property first.
    expect(props.json).toEqual({
      properties: [
        { id: "222222", name: "ga.example.com (GA4)", account: "Example Inc" },
        { id: "111111", name: "Other app", account: "Acme" },
      ],
      match: "222222",
    });

    // Google's quota is used up: the message says what to do, and nothing is created.
    const busy = async () => Response.json({ error: { code: 429, message: "Exhausted property tokens per day.", status: "RESOURCE_EXHAUSTED" } }, { status: 429 });
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (/analyticsdata|webmasters|searchconsole/.test(String(url)) ? busy() : google.fetchFn(url, init)));
    const full = await call(`/api/sites/${siteId}/imports`, { body: { source: "ga4", oauth: true, property_id: "222222", date_from: "2024-06-01", date_to: "2024-06-30" } });
    expect(full).toMatchObject({ status: 429, json: { error: "Google Analytics is busy (Exhausted property tokens per day.). Try again later." } });
    await connect(google, siteId, "search-console");
    const search = await call(`/api/sites/${siteId}/search-console`, { body: { oauth: true } });
    expect(search).toMatchObject({ status: 429, json: { error: "Search Console is busy (Exhausted property tokens per day.). Try again later." } });
    vi.stubGlobal("fetch", google.fetchFn);
    expect((await call(`/api/sites/${siteId}/imports`)).json.imports).toEqual([]);

    const created = await call(`/api/sites/${siteId}/imports`, { body: { source: "ga4", oauth: true, property_id: "222222", date_from: "2024-06-01", date_to: "2024-06-30" } });
    expect(created.status).toBe(200);
    const id = created.json.import.id;
    // The import stores that it uses the connection, not the token.
    const config = (await rt.db.first<{ config: string }>("SELECT config FROM imports WHERE id = ?", [id]))!.config;
    expect(JSON.parse(await decryptString(await getSecret(rt), config))).toEqual({ propertyId: "222222", oauth: true });

    // Access lost mid-import: the import waits instead of failing.
    expect((await call(`/api/sites/${siteId}/imports/${id}/step`, { body: {} })).status).toBe(200);
    google.revokeAll();
    const lost = await call(`/api/sites/${siteId}/imports/${id}/step`, { body: {} });
    expect(lost.status).toBe(409);
    expect(lost.json.error).toBe(`${RECONNECT_MESSAGE} Then select Continue the import.`);
    expect((await call(`/api/sites/${siteId}/imports`)).json.imports[0]).toMatchObject({ status: "running", imported_rows: 1 });

    await connect(google, siteId, "ga4");
    let res;
    let steps = 0;
    do {
      res = await call(`/api/sites/${siteId}/imports/${id}/step`, { body: {} });
      expect(res.status).toBe(200);
    } while (!res.json.done && ++steps < 20);
    expect(res.json.import).toMatchObject({ status: "done", source: "ga4", imported_rows: 1 });
    const reports = google.requests.filter((r) => r.url.endsWith(":runReport"));
    expect(reports.every((r) => /^Bearer at-\d+$/.test(r.auth ?? ""))).toBe(true);
    const overview = await call(`/api/sites/${siteId}/stats/overview?period=custom&from=2024-06-01&to=2024-06-30`);
    expect(overview.json.current).toMatchObject({ visitors: 20, sessions: 25, pageviews: 60 });

    // Without a connection, an OAuth import can't start.
    await call(`/api/sites/${siteId}/google/ga4`, { method: "DELETE" });
    const without = await call(`/api/sites/${siteId}/imports`, { body: { source: "ga4", oauth: true, property_id: "222222", date_from: "2023-06-01", date_to: "2023-06-30" } });
    expect(without).toMatchObject({ status: 400, json: { error: "Connect with Google first." } });
  });

  it("keeps an OAuth import when the account loses its role on the property, until it has it back", async () => {
    const siteId = await newSite("role.example.com");
    const google = fakeGoogle({ domain: "role.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    await connect(google, siteId, "ga4");
    const id = (await call(`/api/sites/${siteId}/imports`, { body: { source: "ga4", oauth: true, property_id: "222222", date_from: "2024-06-01", date_to: "2024-06-30" } })).json
      .import.id;
    expect((await call(`/api/sites/${siteId}/imports/${id}/step`, { body: {} })).status).toBe(200);

    google.state.denyProperty = true;
    const denied = await call(`/api/sites/${siteId}/imports/${id}/step`, { body: {} });
    expect(denied.status).toBe(409);
    expect(denied.json.error).toMatch(/^The Google account you connected can't read property 222222\. .* Then select Continue the import\.$/);
    expect((await call(`/api/sites/${siteId}/imports`)).json.imports[0]).toMatchObject({ status: "running", imported_rows: 1 });

    google.state.denyProperty = false;
    let res;
    let steps = 0;
    do {
      res = await call(`/api/sites/${siteId}/imports/${id}/step`, { body: {} });
      expect(res.status).toBe(200);
    } while (!res.json.done && ++steps < 20);
    expect(res.json.import).toMatchObject({ status: "done", imported_rows: 1 });
  });

  it("redirects when Google can't be reached, and saves nothing once the user isn't allowed or the website is gone", async () => {
    const siteId = await newSite("race.example.com");
    const google = fakeGoogle({ domain: "race.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    try {
      // Google unreachable during the exchange: back to the dashboard with an error, and the state is used up.
      let url = await authorize(siteId, "ga4");
      const code = google.approve(url);
      google.state.tokenDown = true;
      expect(await callback({ state: url.searchParams.get("state")!, code })).toBe(`/sites/${siteId}/settings/data?google=ga4&google_error=exchange`);
      google.state.tokenDown = false;
      expect(await callback({ state: url.searchParams.get("state")!, code })).toBe("/?google_error=state");

      // An admin who is made a viewer while Google answers: nothing is saved.
      url = await authorize(siteId, "ga4", admin2);
      google.state.onExchange = () => rt.db.run("UPDATE site_members SET role = 'viewer' WHERE site_id = ? AND user_id = ?", [siteId, admin2Id]);
      expect(await callback({ state: url.searchParams.get("state")!, code: google.approve(url) }, admin2)).toBe("/?google_error=forbidden");
      expect(await storedConnection(siteId, "ga4")).toBeNull();

      // The website deleted while Google answers: no connection is left for it.
      url = await authorize(siteId, "ga4");
      google.state.onExchange = () => rt.db.run("DELETE FROM sites WHERE id = ?", [siteId]);
      expect(await callback({ state: url.searchParams.get("state")!, code: google.approve(url) })).toBe("/?google_error=forbidden");
      expect(await rt.db.first("SELECT COUNT(*) AS n FROM google_connections WHERE site_id = ?", [siteId])).toEqual({ n: 0 });
    } finally {
      google.state.onExchange = undefined;
    }
  });

  it("connects Google Ads only for who still sees revenue when Google answers", async () => {
    const siteId = await newSite("revenue.example.com");
    const google = fakeGoogle({ domain: "revenue.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    rt.config = { ...rt.config, googleAds: true };
    const see = (yes: number) => rt.db.run("UPDATE site_members SET role = 'admin', can_see_revenue = ? WHERE site_id = ? AND user_id = ?", [yes, siteId, admin2Id]);
    const start = async (purpose: string) => new URL((await call(`/api/sites/${siteId}/google/${purpose}/authorize`, { body: {}, cookie: admin2 })).json.url);
    const finish = (url: URL) => callback({ state: url.searchParams.get("state")!, code: google.approve(url) }, admin2);
    try {
      await see(1);
      let url = await start("google-ads");
      await see(0);
      expect(await finish(url)).toBe("/?google_error=forbidden");
      expect(google.requests).toHaveLength(0);
      // Taken away while Google answers
      await see(1);
      url = await start("google-ads");
      google.state.onExchange = () => see(0);
      expect(await finish(url)).toBe("/?google_error=forbidden");
      expect(await rt.db.first("SELECT COUNT(*) AS n FROM google_connections WHERE site_id = ?", [siteId])).toEqual({ n: 0 });
      // The other connections aren't about money.
      expect(await finish(await start("ga4"))).toBe(`/sites/${siteId}/settings/data?google=ga4`);
      google.state.onExchange = undefined;
      await see(1);
      expect(await finish(await start("google-ads"))).toBe(`/sites/${siteId}/settings/data?google=google-ads`);
    } finally {
      google.state.onExchange = undefined;
      rt.config = { ...rt.config, googleAds: false };
    }
  });

  it("connects Search Console with the Google connection and syncs with it, also on schedule", async () => {
    const siteId = await newSite("gsc.example.com");
    const google = fakeGoogle({ domain: "gsc.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);
    await connect(google, siteId, "search-console");

    const props = await call(`/api/sites/${siteId}/google/search-console/properties`);
    expect(props.json).toEqual({
      properties: [
        { id: "sc-domain:gsc.example.com", name: "sc-domain:gsc.example.com", account: "" },
        { id: "https://other.com/", name: "https://other.com/", account: "" },
      ],
      match: "sc-domain:gsc.example.com",
    });

    const connected = await call(`/api/sites/${siteId}/search-console`, { body: { oauth: true, property: "sc-domain:gsc.example.com" } });
    expect(connected.status).toBe(200);
    expect(connected.json.connection).toMatchObject({ property: "sc-domain:gsc.example.com", auth: "google" });
    const row = (await getSearchConsole(rt.db, siteId))!;
    expect(row.config).toBe("google-oauth");

    const site = (await getSite(rt.db, siteId))!;
    const now = Date.UTC(2026, 5, 15, 12);
    const sync = await syncSearchConsole(rt, site, row, { now, maxDays: 2 });
    expect(sync.days).toBe(2);
    expect(await rt.db.first("SELECT SUM(clicks) AS clicks FROM search_stats WHERE site_id = ?", [siteId])).toEqual({ clicks: 6 });

    // The scheduler refreshes the access token on its own.
    clearGoogleTokens();
    const before = google.requests.length;
    await syncAllSearchConsole(rt, now + 7 * 3_600_000);
    const scheduled = google.requests.slice(before);
    expect(scheduled.some((r) => r.form?.grant_type === "refresh_token")).toBe(true);
    expect(scheduled.filter((r) => r.url.includes(encodeURIComponent("sc-domain:gsc.example.com"))).length).toBeGreaterThan(0);

    // Access revoked in the Google account: the sync says to reconnect.
    google.revokeAll();
    clearGoogleTokens();
    await expect(syncSearchConsole(rt, site, (await getSearchConsole(rt.db, siteId))!, { now: now + 14 * 3_600_000 })).rejects.toThrow(RECONNECT_MESSAGE);
    expect((await call(`/api/sites/${siteId}/search-console`)).json.connection.last_error).toBe(RECONNECT_MESSAGE);
  });

  it("signs in, refreshes and disconnects through an OAuth proxy, and never shows it the reports", async () => {
    rt.config = { ...rt.config, googleClientId: undefined, googleClientSecret: undefined, ...PROXY };
    const siteId = await newSite("proxy.example.com");
    const google = fakeGoogle({ domain: "proxy.example.com" });
    const proxy = fakeProxy(google);
    vi.stubGlobal("fetch", proxy.fetchFn);
    expect((await call("/api/instance")).json.googleOAuth).toBe(true);

    const url = await authorize(siteId, "ga4");
    expect(`${url.origin}${url.pathname}`).toBe("https://auth.example.com/google/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "instance-1",
      redirect_uri: "http://openrev.test/api/google/callback",
      scope: GA4_SCOPE,
      code_challenge_method: "S256",
    });
    expect(await callback({ state: url.searchParams.get("state")!, code: google.approve(url), scope: GA4_SCOPE })).toBe(`/sites/${siteId}/settings/data?google=ga4`);
    expect(proxy.requests.map((r) => r.url)).toEqual(["https://auth.example.com/google/token"]);
    expect(proxy.requests[0].form).toMatchObject({ grant_type: "authorization_code", client_id: "instance-1", client_secret: "instance-secret" });

    clearGoogleTokens();
    expect((await call(`/api/sites/${siteId}/google/ga4/properties`)).json.match).toBe("222222");
    expect(proxy.requests[1]).toMatchObject({ url: "https://auth.example.com/google/token", form: { grant_type: "refresh_token", client_id: "instance-1" } });
    expect(proxy.requests).toHaveLength(2);

    // The proxy asks to slow down: not a reason to connect again.
    const creds = { type: "oauth" as const, client: oauthClient(rt.config)!, refreshToken: (await storedConnection(siteId, "ga4"))!.plain.refresh_token };
    clearGoogleTokens();
    proxy.state.answer = () => Response.json({ error: "temporarily_unavailable", error_description: "Too many requests" }, { status: 429 });
    await expect(accessToken(creds, GA4_SCOPE, proxy.fetchFn)).rejects.toMatchObject({ status: 429, code: undefined, message: "Google sign-in failed: Too many requests" });
    proxy.state.answer = undefined;
    await expect(accessToken({ ...creds, client: { ...creds.client, clientSecret: "wrong" } }, GA4_SCOPE, proxy.fetchFn)).rejects.toMatchObject({
      code: "invalid_client",
      message: /GOOGLE_OAUTH_PROXY_CLIENT_SECRET/,
    });

    expect((await call(`/api/sites/${siteId}/google/ga4`, { method: "DELETE" })).status).toBe(200);
    expect(proxy.requests.at(-1)).toEqual({ url: "https://auth.example.com/google/revoke", form: { token: creds.refreshToken, client_id: "instance-1", client_secret: "instance-secret" } });
    expect(google.refreshTokens.get(creds.refreshToken)!.revoked).toBe(true);
    // Google itself never gets the instance's secret.
    expect(JSON.stringify(google.requests)).not.toContain("instance-secret");
  });

  it("disconnects: revokes the token at Google, then deletes it, also when Google can't be reached", async () => {
    const siteId = await newSite("disconnect.example.com");
    const google = fakeGoogle({ domain: "disconnect.example.com" });
    vi.stubGlobal("fetch", google.fetchFn);

    await connect(google, siteId, "ga4");
    const token = (await storedConnection(siteId, "ga4"))!.plain.refresh_token;
    expect((await call(`/api/sites/${siteId}/google/ga4`, { method: "DELETE" })).status).toBe(200);
    expect(google.revocations()).toEqual([token]);
    expect(google.refreshTokens.get(token)!.revoked).toBe(true);
    expect(await storedConnection(siteId, "ga4")).toBeNull();

    await connect(google, siteId, "ga4");
    google.state.revokeFails = true;
    expect((await call(`/api/sites/${siteId}/google/ga4`, { method: "DELETE" })).status).toBe(200);
    expect(await storedConnection(siteId, "ga4")).toBeNull();
    google.state.revokeFails = false;

    // Disconnecting Search Console revokes its Google connection too, and deletes its data.
    await connect(google, siteId, "search-console");
    const gsc = (await storedConnection(siteId, "search-console"))!.plain.refresh_token;
    await call(`/api/sites/${siteId}/search-console`, { body: { oauth: true } });
    expect((await call(`/api/sites/${siteId}/search-console`, { method: "DELETE" })).status).toBe(200);
    expect(google.revocations()).toContain(gsc);
    expect(await storedConnection(siteId, "search-console")).toBeNull();
    expect(await getSearchConsole(rt.db, siteId)).toBeNull();

    // Cancelling the property choice right after signing in deletes the connection without revoking it.
    await connect(google, siteId, "search-console");
    const pending = (await storedConnection(siteId, "search-console"))!.plain.refresh_token;
    expect((await call(`/api/sites/${siteId}/google/search-console?revoke=false`, { method: "DELETE" })).status).toBe(200);
    expect(google.revocations()).not.toContain(pending);
    expect(await storedConnection(siteId, "search-console")).toBeNull();

    // Deleting the website deletes its connections and sign-ins under way.
    await connect(google, siteId, "ga4");
    await authorize(siteId, "ga4");
    expect((await call(`/api/sites/${siteId}`, { method: "DELETE" })).status).toBe(200);
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM google_connections WHERE site_id = ?", [siteId])).toEqual({ n: 0 });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM google_oauth_states WHERE site_id = ?", [siteId])).toEqual({ n: 0 });
  });
});
