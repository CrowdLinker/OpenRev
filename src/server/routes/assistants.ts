import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { getPeerIp, requestProto, type AppEnv, type AuthUser } from "../context";
import { ANSWERS, appFromRegistration, EXTRA_NAMES, EXTRAS, isChallenge, isLoopback, OAuthError, PEOPLE, READ, redirectAllowed, redirectWith, sameResource, secureBase, TESTS, TESTS_NAME } from "../lib/assistants";
import { configuredPublicUrl } from "../lib/base-path";
import { proxyAuthEnabled } from "../lib/proxy-auth";
import { networkOf } from "../lib/net";
import { RateLimiter } from "../lib/rate-limit";
import { cleanLimits, type TestLimits } from "../lib/test-limits";
import { TestError } from "../../shared/test-rules";
import {
  ACCESS_TTL,
  allowApp,
  appBehind,
  disconnectAssistant,
  exchangeCode,
  findApp,
  grantableSites,
  listAssistants,
  refreshTokens,
  registerApp,
  revokeToken,
  stopTestsOf,
  type App,
  type GrantableSite,
  type Tokens,
} from "../services/assistants";
import { SESSION_COOKIE } from "../services/auth";
import { fail, readJson, requireUser } from "./helpers";

/**
 * Connecting an assistant to the MCP server by signing in. Apps find out how from discoveryRoutes (/.well-known). Then
 * there are two sets of routes: the ones apps call, without a session (oauthRoutes, under /api/oauth), and the ones
 * behind the consent page and Settings (assistantRoutes, under /api/assistants). Rules are in lib/assistants.ts, storage
 * in services/assistants.ts.
 */

const attempts = new RateLimiter(15 * 60_000);
/**
 * Per address and 15 minutes. Assistants call from a few addresses that everyone's connections share, so other people's
 * calls count too: enough registrations for all of them, and too few to push out every app that hasn't been used yet
 * (MAX_UNUSED_APPS).
 */
const MAX_REGISTRATIONS = 300;
/** Per person and 15 minutes: each can make OpenRev read an address that an app chose. */
const MAX_REQUESTS = 60;

const TOO_MANY = "Too many attempts. Try again in a few minutes.";
const NEEDS_HTTPS = "Connecting by signing in needs https. If OpenRev is on https already, set PUBLIC_URL to its address.";

/**
 * This OpenRev's own address, for everything about signing in to it. Unlike elsewhere, X-Forwarded-Host doesn't count:
 * anyone can send it, and a cache on the way could then give others an answer that names another site.
 */
export function assistantBase(c: Context<AppEnv>): string {
  const basePath = c.get("basePath") ?? "";
  return configuredPublicUrl(c.get("rt").config.publicUrl, basePath) ?? `${requestProto(c)}://${new URL(c.req.url).host}${basePath}`;
}

/** The address of the MCP server: what people paste into the assistant, and what tokens are made for. */
export const mcpAddress = (c: Context<AppEnv>) => `${assistantBase(c)}/mcp`;

/** Reads parameters that may each appear once (OAuth 2.1, section 3.1). Control characters are never part of one. */
function readParams(text: string): Map<string, string> {
  if (text.length > 16_000) throw new OAuthError("invalid_request", "The request is too long");
  const params = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(text)) {
    if (params.has(key)) throw new OAuthError("invalid_request", "A parameter is there more than once");
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new OAuthError("invalid_request", "A parameter has characters that aren't allowed");
    params.set(key, value);
  }
  return params;
}

// ---------------------------------------------------------------------------
// How apps find out where to sign in
// ---------------------------------------------------------------------------

/**
 * The two documents an app reads first: what the MCP server needs (RFC 9728), and where to sign in (RFC 8414). Apps
 * look for them at the root of the host, with OpenRev's path at the end: /.well-known/oauth-authorization-server/stats
 * for https://example.com/stats. A proxy may pass that on as it is, or without the path (docs/self-hosting/sub-path.md).
 */
export function discoveryRoutes() {
  const app = new Hono<AppEnv>();
  app.get("/:document{(oauth|openid)-[a-z-]+}/:path{.*}?", (c) => {
    const base = assistantBase(c);
    const notFound = () => c.json({ error: "Not found" }, 404, { "Cache-Control": "no-store" });
    // Without https there's no signing in, so apps aren't sent there: they ask for a key instead.
    if (!secureBase(base)) return notFound();
    const own = new URL(base).pathname.replace(/^\/|\/$/g, "");
    const path = (c.req.param("path") ?? "").replace(/\/$/, "");
    // Never cached: without PUBLIC_URL, the addresses come from the request.
    const found = (body: Record<string, unknown>) => c.json(body, 200, { "Cache-Control": "no-store" });
    const document = c.req.param("document");
    if (document === "oauth-protected-resource" && ["", "mcp", own, `${own}/mcp`].includes(path)) {
      return found({ resource: `${base}/mcp`, resource_name: "OpenRev", authorization_servers: [base], scopes_supported: [READ, ...EXTRAS, TESTS], bearer_methods_supported: ["header"] });
    }
    if (document === "oauth-authorization-server" && ["", own].includes(path)) {
      return found({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/api/oauth/token`,
        registration_endpoint: `${base}/api/oauth/register`,
        revocation_endpoint: `${base}/api/oauth/revoke`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [READ, ...EXTRAS, TESTS],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
    }
    return notFound();
  });
  return app;
}

/** The WWW-Authenticate header of a refused call to /mcp: it tells apps that they can sign in, and where to start. */
export function signInHint(c: Context<AppEnv>, sentToken: boolean): string | undefined {
  const base = assistantBase(c);
  if (!secureBase(base) || base.includes('"')) return undefined;
  // This address is inside OpenRev's own path, so it works behind a proxy that only passes that path on.
  return `Bearer ${sentToken ? 'error="invalid_token", ' : ""}resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="${READ}"`;
}

// ---------------------------------------------------------------------------
// For apps
// ---------------------------------------------------------------------------

/** Answers an app in the form OAuth asks for. Tokens and errors are never cached. */
function answer(c: Context<AppEnv>, status: 200 | 201 | 400 | 401 | 429, body: Record<string, unknown>) {
  return c.json(body, status, { "Cache-Control": "no-store", Pragma: "no-cache" });
}

/**
 * Runs a route that apps call, without logging what was sent. Failed calls aren't limited: codes and tokens are too long
 * to guess, and assistants share their addresses, so a limit would only let others there keep an app from learning that
 * its connection has ended.
 */
async function forApps(c: Context<AppEnv>, run: () => Promise<Response>): Promise<Response> {
  try {
    if (!secureBase(assistantBase(c))) throw new OAuthError("invalid_request", NEEDS_HTTPS);
    return await run();
  } catch (err) {
    if (!(err instanceof OAuthError)) throw err;
    return answer(c, err.code === "invalid_client" ? 401 : err.code === "temporarily_unavailable" ? 429 : 400, { error: err.code, error_description: err.message });
  }
}

/** The body of a token or revocation request. Only the body counts: a code or token in the URL would end up in logs. */
async function readForm(c: Context<AppEnv>): Promise<(name: string) => string> {
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(c.req.header("content-type") ?? "")) {
    throw new OAuthError("invalid_request", "Send the parameters as application/x-www-form-urlencoded");
  }
  const params = readParams(await c.req.text());
  return (name) => {
    const value = params.get(name);
    if (!value) throw new OAuthError("invalid_request", `${name} is missing`);
    return value;
  };
}

export function oauthRoutes() {
  const app = new Hono<AppEnv>();

  // Dynamic client registration (RFC 7591), for apps that don't describe themselves at an address of their own.
  app.post("/register", (c) =>
    forApps(c, async () => {
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch {
        body = null;
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new OAuthError("invalid_client_metadata", "Send a JSON object");
      const details = appFromRegistration(body as Record<string, unknown>);
      const peer = `register:${networkOf(getPeerIp(c))}`;
      if (attempts.limited(peer, MAX_REGISTRATIONS)) return answer(c, 429, { error: "temporarily_unavailable", error_description: TOO_MANY });
      attempts.record(peer);
      const id = await registerApp(c.get("rt").db, details);
      return answer(c, 201, {
        client_id: id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: details.name,
        redirect_uris: details.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        // Every app is a public one: PKCE and the return address protect it, and there's no secret to keep.
        token_endpoint_auth_method: "none",
        scope: READ,
      });
    }),
  );

  app.post("/token", (c) =>
    forApps(c, async () => {
      const db = c.get("rt").db;
      const get = await readForm(c);
      const optional = (name: string) => {
        try {
          return get(name);
        } catch {
          return null;
        }
      };
      const own = mcpAddress(c);
      const grant = get("grant_type");
      const resource = optional("resource");
      if (resource !== null && !sameResource(resource, own)) throw new OAuthError("invalid_target", `This server gives tokens for ${own} only`);
      let tokens: Tokens;
      if (grant === "authorization_code") {
        tokens = await exchangeCode(db, { code: get("code"), clientId: get("client_id"), verifier: get("code_verifier"), redirectUri: optional("redirect_uri"), resource: own });
      } else if (grant === "refresh_token") {
        tokens = await refreshTokens(db, { refreshToken: get("refresh_token"), clientId: get("client_id"), resource: own });
      } else {
        throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
      }
      return answer(c, 200, {
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TTL / 1000,
        refresh_token: tokens.refreshToken,
        scope: tokens.scope,
      });
    }),
  );

  // Revocation (RFC 7009). The answer is the same whether the token existed or not.
  app.post("/revoke", (c) =>
    forApps(c, async () => {
      const get = await readForm(c);
      await revokeToken(c.get("rt").db, get("token"), get("client_id"));
      return answer(c, 200, {});
    }),
  );

  return app;
}

// ---------------------------------------------------------------------------
// For the consent page and Settings
// ---------------------------------------------------------------------------

interface ConsentRequest {
  app: App;
  redirectUri: string;
  challenge: string;
  /** The address that takes the person back to the app with `answer`. */
  back: (answer: Record<string, string>) => string;
}

/** A request that can't go on, from an app whose return address is right: the page offers the way back to it. */
class RefusedRequest extends Error {
  constructor(
    message: string,
    readonly back: { url: string; host: string },
  ) {
    super(message);
  }
}

/**
 * Checks what an app sent the person here with: the query string of the consent page. Until the app and its return
 * address are known to belong together, an error is only shown: sending the person to that address would let any link
 * to OpenRev lead anywhere.
 */
async function readConsent(c: Context<AppEnv>, user: AuthUser, query: unknown): Promise<ConsentRequest> {
  const base = assistantBase(c);
  if (!secureBase(base)) throw new OAuthError("invalid_request", NEEDS_HTTPS);
  if (typeof query !== "string") throw new OAuthError("invalid_request", "The app's request is missing");
  const params = readParams(query);
  const [clientId, redirectUri] = [params.get("client_id"), params.get("redirect_uri")];
  if (!clientId || !redirectUri) throw new OAuthError("invalid_request", "This page is for connecting an app. Start from the app you want to connect.");
  if (attempts.limited(`consent:${user.id}`, MAX_REQUESTS)) fail(429, TOO_MANY);
  attempts.record(`consent:${user.id}`);
  const app = await findApp(c.get("rt"), clientId, user.id);
  if (!redirectAllowed(redirectUri, app.redirectUris)) throw new OAuthError("invalid_request", "The app asked to return to an address it hasn't registered. Nothing was connected.");

  // Who answers (`iss`) goes with every answer, so an app that talks to several servers can't mix them up (RFC 9207).
  const back = (answer: Record<string, string>) => redirectWith(redirectUri, { ...answer, state: params.get("state"), iss: base });
  const refuse = (code: OAuthError["code"], message: string) => {
    throw new RefusedRequest(message, { url: back({ error: code, error_description: message }), host: new URL(redirectUri).host });
  };
  if (params.get("response_type") !== "code") refuse("unsupported_response_type", "The app asked for a kind of sign-in that OpenRev doesn't have");
  const challenge = params.get("code_challenge");
  if (!isChallenge(challenge) || params.get("code_challenge_method") !== "S256") refuse("invalid_request", "The app didn't protect its request with PKCE (S256), so OpenRev can't connect it");
  const resource = params.get("resource");
  if (resource !== undefined && !sameResource(resource, `${base}/mcp`)) refuse("invalid_target", `The app asked for another address than ${base}/mcp`);
  // Scopes aren't checked: every connection gets READ and what the person ticks, whatever the app asked for. It's told so
  // with its tokens.
  return { app, redirectUri, challenge: challenge!, back };
}

/** What the person ticked about tests: on which of the websites, and the limits. Nothing unless they ticked it. */
function testsAllowed(input: unknown, sites: GrantableSite[]): { sites: string[]; limits: TestLimits } | undefined {
  if (input === undefined || input === null || input === false) return undefined;
  const picked = (input as { sites?: unknown }).sites;
  if (!Array.isArray(picked) || !picked.length) fail(400, "Choose a website where it may start tests");
  const own = new Set(sites.filter((site) => site.admin).map((site) => site.id));
  if (picked.some((id) => !own.has(id as string))) fail(400, "It can only start tests on websites you picked for it, and where you're an owner or admin. Reload the page.");
  try {
    return { sites: [...new Set(picked as string[])], limits: cleanLimits(input) };
  } catch (err) {
    if (err instanceof TestError) fail(400, err.message);
    throw err;
  }
}

export function assistantRoutes() {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof RefusedRequest) return c.json({ error: err.message, back: err.back }, 400);
    if (err instanceof OAuthError) return c.json({ error: err.message }, 400);
    throw err;
  });

  app.get("/", async (c) => {
    const user = requireUser(c);
    const rt = c.get("rt");
    // Keys too: after changing their password, people see that these still work.
    const keys = await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?", [user.id]);
    return c.json({ address: mcpAddress(c), secure: secureBase(assistantBase(c)), assistants: await listAssistants(rt, user.id), keys: Number(keys?.n) });
  });

  app.delete("/:id", async (c) => {
    const user = requireUser(c);
    const rt = c.get("rt");
    const client = await appBehind(rt.db, c.req.param("id"), user.id);
    if (!client || !(await disconnectAssistant(rt.db, c.req.param("id"), user.id))) fail(404, "Assistant not found");
    // Its tests go on until their planned end, unless the person wants them to stop. After it's gone: then it can't start another one.
    if (c.req.query("tests") !== "stop") return c.json({ ok: true, stopped: 0 });
    try {
      return c.json({ ok: true, stopped: await stopTestsOf(rt, { client, user: user.id }) });
    } catch (err) {
      console.error("[openrev] stopping an assistant's tests failed:", err);
      return c.json({ ok: true, stopped: 0, still: "The assistant is disconnected, but its tests may still run. Look under Tests on each website, and stop them there." });
    }
  });

  /** What the consent page shows. */
  app.post("/request", async (c) => {
    const user = requireUser(c);
    const { query } = await readJson<{ query?: unknown }>(c);
    const request = await readConsent(c, user, query);
    const returnsTo = new URL(request.redirectUri);
    return c.json({
      app: {
        name: request.app.name,
        /** Where the app describes itself, if it does. That doesn't prove its name either. */
        source: request.app.site && request.app.id,
        host: returnsTo.host,
        address: returnsTo.origin + returnsTo.pathname,
        local: isLoopback(returnsTo),
      },
      user: { id: user.id, email: user.email },
      sites: await grantableSites(c.get("rt"), user.id),
      names: { people: EXTRA_NAMES[PEOPLE], answers: EXTRA_NAMES[ANSWERS], tests: TESTS_NAME },
      cancel: request.back({ error: "access_denied", error_description: "The person didn't allow it" }),
    });
  });

  /** The person pressed Allow. Everything is checked again: the page only sends back what it was opened with. */
  app.post("/allow", async (c) => {
    const user = requireUser(c);
    const body = await readJson<{ query?: unknown; user?: unknown; sites?: unknown; people?: unknown; answers?: unknown; tests?: unknown }>(c);
    // The page names an account. If someone else signed in meanwhile in another tab, that isn't who agreed.
    if (body.user !== user.id) fail(409, "You're signed in with another account now. Reload the page.");
    const request = await readConsent(c, user, body.query);
    if (!Array.isArray(body.sites) || !body.sites.length) fail(400, "Choose at least one website");
    const picked = new Set(body.sites);
    const sites = (await grantableSites(c.get("rt"), user.id)).filter((site) => picked.delete(site.id));
    if (picked.size) fail(400, "You no longer have access to one of these websites. Reload the page.");
    const tests = testsAllowed(body.tests, sites);
    const rt = c.get("rt");
    const code = await allowApp(rt.db, {
      userId: user.id,
      by: proxyAuthEnabled(rt.config) ? "proxy" : { session: getCookie(c, SESSION_COOKIE) ?? "" },
      app: request.app,
      redirectUri: request.redirectUri,
      challenge: request.challenge,
      resource: mcpAddress(c),
      sites,
      extras: [...(body.people === true ? [PEOPLE] : []), ...(body.answers === true ? [ANSWERS] : [])],
      tests,
    });
    if (!code) fail(401, "You were signed out. Sign in and try again.");
    return c.json({ url: request.back({ code }) });
  });

  return app;
}
