/**
 * Google APIs, signed in one of two ways:
 *
 * - **A service account.** The user creates one in Google Cloud, gives it read access (a Viewer on a GA4 property, a
 *   user in Search Console) and pastes its JSON key into OpenRev. OpenRev signs a JWT with the key and trades it for an
 *   access token, so no OAuth app or Google review is needed.
 * - **OAuth ("Connect with Google").** When the instance has an OAuth client (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET),
 *   a site admin signs in with Google and OpenRev keeps a refresh token for one read-only scope
 *   (services/google-oauth.ts runs the sign-in). The client can also belong to an OAuth proxy
 *   (GOOGLE_OAUTH_PROXY_URL), which holds the Google client itself and speaks the same protocol.
 *
 * Works on Workers and Node (Web Crypto only).
 */

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri: string;
  project_id?: string;
}

/** The instance's OAuth client, from Google Cloud → APIs & Services → Credentials, or its client at an OAuth proxy. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  /** The proxy's base URL, without a trailing slash. Unset: OpenRev talks to Google itself. */
  proxyUrl?: string;
}

/** What OpenRev signs in to Google with. */
export type GoogleCredentials = { type: "service_account"; key: ServiceAccountKey } | { type: "oauth"; client: OAuthClient; refreshToken: string };

/**
 * Why a Google call failed, when it's something the user can fix: `invalid_grant` (OAuth access revoked or expired, or a
 * deleted service account key), `invalid_client` (the instance's OAuth client is wrong), `insufficient_scope` (the
 * token doesn't carry the scope), `permission_denied` (the account can't read that property), `api_disabled`.
 */
export type GoogleErrorCode = "invalid_grant" | "invalid_client" | "insufficient_scope" | "permission_denied" | "api_disabled";

export class GoogleError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code?: GoogleErrorCode,
    /** Google's own codes for what went wrong. */
    readonly reasons: string[] = [],
  ) {
    super(message);
  }
}

/** The one scope each Google feature needs. */
export const GOOGLE_SCOPES = {
  ga4: "https://www.googleapis.com/auth/analytics.readonly",
  "search-console": "https://www.googleapis.com/auth/webmasters.readonly",
  // Google has no read-only one for Ads. OpenRev only reads (services/google-ads.ts).
  "google-ads": "https://www.googleapis.com/auth/adwords",
} as const;

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

/** Shown when a refresh token stops working: the user revoked it, it expired, or the OAuth client changed. */
export const RECONNECT_MESSAGE = "Google access was revoked or has expired. Connect with Google again.";

/** Parses a pasted JSON key file, or throws a message the user can act on. */
export function parseServiceAccountKey(input: unknown): ServiceAccountKey {
  let key: Record<string, unknown>;
  try {
    key = typeof input === "string" ? JSON.parse(input) : (input as Record<string, unknown>);
  } catch {
    throw new GoogleError("That isn't a JSON key file. In Google Cloud, open the service account → Keys → Add key → JSON, and paste the whole file.");
  }
  if (!key || key.type !== "service_account" || typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new GoogleError("That JSON isn't a service account key: it needs \"type\": \"service_account\", a client_email and a private_key.");
  }
  if (!key.private_key.includes("BEGIN PRIVATE KEY")) throw new GoogleError("The key's private_key isn't a PEM private key.");
  const tokenUri = typeof key.token_uri === "string" && /^https:\/\/oauth2\.googleapis\.com\/token$/.test(key.token_uri) ? key.token_uri : GOOGLE_TOKEN_URL;
  return {
    client_email: key.client_email,
    private_key: key.private_key,
    token_uri: tokenUri,
    project_id: typeof key.project_id === "string" ? key.project_id : undefined,
  };
}

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
const sha256 = async (s: string) => b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

async function importKey(pem: string): Promise<CryptoKey> {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  let der: Uint8Array<ArrayBuffer>;
  try {
    der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    throw new GoogleError("The key's private_key isn't valid base64.");
  }
  try {
    return await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch {
    throw new GoogleError("The key's private_key can't be read as an RSA key.");
  }
}

/** A signed JWT asking for `scope`, valid for an hour. */
export async function signAssertion(key: ServiceAccountKey, scope: string, now = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000);
  const unsigned = `${b64urlJson({ alg: "RS256", typ: "JWT" })}.${b64urlJson({ iss: key.client_email, scope, aud: key.token_uri, iat, exp: iat + 3600 })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await importKey(key.private_key), new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(signature)}`;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
/** Access tokens by credentials and scope, kept until a minute before they expire. Never refresh tokens. */
const tokens = new Map<string, { token: string; expires: number }>();

function remember(cacheKey: string, token: string, expiresIn: number | undefined, now: number) {
  tokens.set(cacheKey, { token, expires: now + (expiresIn ?? 3600) * 1000 });
  if (tokens.size > 100) tokens.delete(tokens.keys().next().value!);
}

/** Cache keys of an OAuth refresh token's access tokens start with this. The refresh token itself is only hashed. */
const oauthCachePrefix = async (refreshToken: string) => `oauth\u0000${await sha256(refreshToken)}\u0000`;

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function postToken(url: string, params: Record<string, string>, fetchFn: FetchFn): Promise<{ status: number; ok: boolean; body: TokenResponse }> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  return { status: res.status, ok: res.ok, body: (await res.json().catch(() => ({}))) as TokenResponse };
}

/** An access token for the service account, cached until a minute before it expires. */
async function serviceAccountToken(key: ServiceAccountKey, scope: string, fetchFn: FetchFn, now: number): Promise<string> {
  // The private key is part of the cache key: a token is reused only for the key that signed for it, never for another
  // key that merely names the same service account.
  const cacheKey = `${key.client_email}\u0000${await sha256(key.private_key)}\u0000${scope}`;
  const cached = tokens.get(cacheKey);
  if (cached && cached.expires > now + 60_000) return cached.token;
  const res = await postToken(key.token_uri, { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await signAssertion(key, scope, now) }, fetchFn);
  if (!res.ok || !res.body.access_token) {
    throw new GoogleError(
      res.body.error === "invalid_grant"
        ? "Google rejected the key: it may have been deleted or disabled. Create a new JSON key for the service account."
        : `Google sign-in failed: ${res.body.error_description || res.body.error || res.status}`,
      res.status,
      res.body.error === "invalid_grant" ? "invalid_grant" : undefined,
    );
  }
  remember(cacheKey, res.body.access_token, res.body.expires_in, now);
  return res.body.access_token;
}

const scopesOf = (scope: string | undefined) => (scope ?? "").split(/\s+/).filter(Boolean);

/** The error for a failed refresh or code exchange. Google's own description never holds a token. */
function oauthError(res: { status: number; body: TokenResponse }, refreshing: boolean, client: OAuthClient): GoogleError {
  const { error, error_description } = res.body;
  if (error === "invalid_grant") {
    return new GoogleError(refreshing ? RECONNECT_MESSAGE : "Google refused the sign-in: it took too long or was already used. Try again.", res.status, "invalid_grant");
  }
  if (error === "invalid_client" || error === "unauthorized_client") {
    return new GoogleError(
      client.proxyUrl
        ? "The OAuth proxy rejected this OpenRev instance. Its operator should check GOOGLE_OAUTH_PROXY_CLIENT_ID and GOOGLE_OAUTH_PROXY_CLIENT_SECRET."
        : "Google rejected this OpenRev instance's OAuth client. Its operator should check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.",
      res.status,
      "invalid_client",
    );
  }
  return new GoogleError(`Google sign-in failed: ${error_description || error || res.status}`, res.status);
}

/** An access token from an OAuth refresh token, cached like the service account's. */
async function oauthToken(creds: Extract<GoogleCredentials, { type: "oauth" }>, scope: string, fetchFn: FetchFn, now: number): Promise<string> {
  const cacheKey = (await oauthCachePrefix(creds.refreshToken)) + scope;
  const cached = tokens.get(cacheKey);
  if (cached && cached.expires > now + 60_000) return cached.token;
  const res = await postToken(
    endpoints(creds.client).token,
    { grant_type: "refresh_token", refresh_token: creds.refreshToken, client_id: creds.client.clientId, client_secret: creds.client.clientSecret },
    fetchFn,
  );
  if (!res.ok || !res.body.access_token) throw oauthError(res, true, creds.client);
  // Google lists the scopes the token carries. Without the one asked for, every call would fail with a 403.
  if (res.body.scope && !scopesOf(res.body.scope).includes(scope)) {
    throw new GoogleError("The Google account didn't give OpenRev read access to this data. Connect with Google again and allow it.", 403, "insufficient_scope");
  }
  remember(cacheKey, res.body.access_token, res.body.expires_in, now);
  return res.body.access_token;
}

/** An access token for `scope`, from a service account key or an OAuth refresh token. */
export async function accessToken(creds: GoogleCredentials | ServiceAccountKey, scope: string, fetchFn: FetchFn = fetch, now = Date.now()): Promise<string> {
  if ("client_email" in creds) return serviceAccountToken(creds, scope, fetchFn, now);
  return creds.type === "oauth" ? oauthToken(creds, scope, fetchFn, now) : serviceAccountToken(creds.key, scope, fetchFn, now);
}

// ---------------------------------------------------------------------------
// OAuth: the authorization code flow with PKCE
// ---------------------------------------------------------------------------

/** The settings that decide the instance's OAuth client (AppConfig). */
export interface GoogleOAuthConfig {
  googleClientId?: string;
  googleClientSecret?: string;
  googleAds?: boolean;
  googleOAuthProxyUrl?: string;
  googleOAuthProxyClientId?: string;
  googleOAuthProxyClientSecret?: string;
}

/** The "Connect with Google" settings from the environment, for every runtime. */
export function googleOAuthConfigFromEnv(env: Record<string, unknown>): GoogleOAuthConfig {
  const read = (name: string) => (typeof env[name] === "string" && env[name] ? (env[name] as string) : undefined);
  return {
    googleClientId: read("GOOGLE_CLIENT_ID"),
    googleClientSecret: read("GOOGLE_CLIENT_SECRET"),
    googleAds: /^(1|true|yes|on)$/i.test(read("GOOGLE_ADS_CONNECT") ?? ""),
    googleOAuthProxyUrl: read("GOOGLE_OAUTH_PROXY_URL"),
    googleOAuthProxyClientId: read("GOOGLE_OAUTH_PROXY_CLIENT_ID"),
    googleOAuthProxyClientSecret: read("GOOGLE_OAUTH_PROXY_CLIENT_SECRET"),
  };
}

/** The proxy's base URL, or null when it isn't one: https (http only on this machine), without credentials or a query. */
function proxyBase(value: string | undefined): string | null {
  let url: URL;
  try {
    url = new URL(value?.trim() ?? "");
  } catch {
    return null;
  }
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * The instance's OAuth client: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, else its client at the OAuth proxy
 * (GOOGLE_OAUTH_PROXY_URL, _CLIENT_ID and _CLIENT_SECRET). Null when neither set is complete.
 */
export function oauthClient(config: GoogleOAuthConfig): OAuthClient | null {
  const clientId = config.googleClientId?.trim();
  const clientSecret = config.googleClientSecret?.trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  const proxyUrl = proxyBase(config.googleOAuthProxyUrl);
  const proxyId = config.googleOAuthProxyClientId?.trim();
  const proxySecret = config.googleOAuthProxyClientSecret?.trim();
  return proxyUrl && proxyId && proxySecret ? { clientId: proxyId, clientSecret: proxySecret, proxyUrl } : null;
}

/** Google's OAuth addresses, or the proxy's. */
function endpoints(client: OAuthClient | null): { authorize: string; token: string; revoke: string } {
  const base = client?.proxyUrl;
  return base
    ? { authorize: `${base}/authorize`, token: `${base}/token`, revoke: `${base}/revoke` }
    : { authorize: GOOGLE_AUTH_URL, token: GOOGLE_TOKEN_URL, revoke: GOOGLE_REVOKE_URL };
}

/** The S256 PKCE challenge of a code verifier. */
export async function pkceChallenge(verifier: string): Promise<string> {
  return sha256(verifier);
}

/** A new PKCE code verifier (43 characters, from 32 random bytes) and its S256 challenge. */
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: await pkceChallenge(verifier) };
}

/**
 * Google's consent page for one scope, or the proxy's address that leads to it. `access_type=offline` and `prompt=consent` make Google return a refresh token
 * every time, and `include_granted_scopes=false` keeps the token to that scope even if the account granted others.
 */
export function authorizeUrl(client: OAuthClient, opts: { redirectUri: string; scope: string; state: string; codeChallenge: string }): string {
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: opts.scope,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${endpoints(client).authorize}?${params}`;
}

/**
 * Trades an authorization code for tokens. Returns the refresh token and the scopes Google granted (the user can untick
 * a scope on the consent page). The access token is cached, so the calls right after don't refresh.
 */
export async function exchangeCode(
  client: OAuthClient,
  opts: { code: string; redirectUri: string; codeVerifier: string },
  fetchFn: FetchFn = fetch,
  now = Date.now(),
): Promise<{ refreshToken: string; scopes: string[] }> {
  const res = await postToken(
    endpoints(client).token,
    {
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: opts.redirectUri,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code_verifier: opts.codeVerifier,
    },
    fetchFn,
  );
  if (!res.ok || !res.body.access_token) throw oauthError(res, false, client);
  if (!res.body.refresh_token) throw new GoogleError("Google didn't return a refresh token. Try connecting again.", res.status);
  const scopes = scopesOf(res.body.scope);
  const prefix = await oauthCachePrefix(res.body.refresh_token);
  for (const scope of scopes) remember(prefix + scope, res.body.access_token, res.body.expires_in, now);
  return { refreshToken: res.body.refresh_token, scopes };
}

/**
 * Revokes a refresh token at Google, best effort: returns false when Google can't be reached or refuses (the token may
 * already be revoked). Its cached access tokens are dropped either way. A proxy also gets the client's ID and secret:
 * Google doesn't ask for them, but only this instance may revoke its tokens there.
 */
export async function revokeToken(refreshToken: string, client: OAuthClient | null, fetchFn: FetchFn = fetch): Promise<boolean> {
  const prefix = await oauthCachePrefix(refreshToken);
  for (const k of [...tokens.keys()]) if (k.startsWith(prefix)) tokens.delete(k);
  try {
    const res = await fetchFn(endpoints(client).revoke, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken, ...(client?.proxyUrl ? { client_id: client.clientId, client_secret: client.clientSecret } : {}) }).toString(),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

/**
 * Calls a Google JSON API and turns its errors into messages that say what to fix. `oauth` says how OpenRev signed in,
 * which decides whose Google Cloud project an API must be enabled in.
 */
export async function googleJson<T>(url: string, token: string, body: unknown, fetchFn: FetchFn = fetch, opts: { oauth?: boolean; headers?: Record<string, string> } = {}): Promise<T> {
  const res = await fetchFn(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...opts.headers, Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; status?: string; details?: { reason?: string; metadata?: Record<string, string>; errors?: { errorCode?: Record<string, string>; message?: string }[] }[] } };
  if (!res.ok) {
    const err = data.error ?? {};
    const reason = err.details?.find((d) => d.reason)?.reason;
    const activation = err.details?.find((d) => d.metadata?.activationUrl)?.metadata?.activationUrl;
    let message = err.message || `Google returned HTTP ${res.status}`;
    let code: GoogleErrorCode | undefined;
    if (reason === "SERVICE_DISABLED" || /has not been used in project|is disabled/i.test(message)) {
      const where = activation ? ` at ${activation}` : " in Google Cloud → APIs & Services";
      message = opts.oauth
        ? `The API isn't enabled in the Google Cloud project of this OpenRev instance's OAuth client. Its operator can enable it${where}; then wait a minute and try again.`
        : `The API isn't enabled for the service account's Google Cloud project. Enable it${where}, wait a minute, then try again.`;
      code = "api_disabled";
    } else if (reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(message)) {
      message = "OpenRev wasn't given read access to this Google data. Connect with Google again and allow it.";
      code = "insufficient_scope";
    } else if (res.status === 401 && opts.oauth) {
      message = RECONNECT_MESSAGE;
      code = "invalid_grant";
    } else if (res.status === 403) {
      code = "permission_denied";
    }
    // Google Ads says what's wrong in a list of its own.
    const ads = (err.details ?? []).flatMap((d) => d.errors ?? []);
    if (!code || code === "permission_denied") message = ads.find((e) => e.message)?.message ?? message;
    throw new GoogleError(message, res.status, code, [...(err.status ? [err.status] : []), ...(reason ? [reason] : []), ...ads.flatMap((e) => Object.values(e.errorCode ?? {}))]);
  }
  return data;
}

export function clearGoogleTokens() {
  tokens.clear();
}
