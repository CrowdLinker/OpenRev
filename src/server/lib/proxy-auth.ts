/**
 * Trusted proxy sign-in. OpenRev runs behind a proxy that signs people in and adds a short-lived signed identity to
 * each request: a JWT signed with HS256 and a secret that only the proxy and OpenRev know. With PROXY_AUTH_SECRET set,
 * that identity is the only way to sign in to the dashboard. OpenRev's own session cookie, login, sign-up, password
 * reset, owner set-up and invitations are off. API keys, share links, the tracker and webhooks work as before.
 * See docs/self-hosting/proxy-sign-in.md.
 */
import { safeEqual, toBase64 } from "./crypto";
import { isEmail } from "./validate";

export const DEFAULT_PROXY_HEADER = "X-Proxy-Identity";
/** Shorter secrets are ignored, with a startup warning: proxy sign-in stays off. */
export const MIN_PROXY_SECRET_LENGTH = 32;
/** The longest a token may live (`exp - iat`), in seconds. */
export const MAX_TOKEN_LIFETIME = 300;
/** Clock difference allowed between the proxy and OpenRev, in seconds. */
export const CLOCK_SKEW = 30;
/** Longer header values are refused before any work is done. */
const MAX_TOKEN_LENGTH = 8192;

export interface ProxyAuthConfig {
  /** PROXY_AUTH_SECRET: the HS256 key. Proxy sign-in is on when it has at least 32 characters. */
  secret?: string;
  /** PROXY_AUTH_HEADER: the request header that carries the token. Default X-Proxy-Identity. */
  header?: string;
  /** PROXY_AUTH_ISSUER: when set, the token's `iss` must equal it. */
  issuer?: string;
  /** PROXY_AUTH_AUDIENCE: when set, the token's `aud` must equal it (or, as a list, contain it). */
  audience?: string;
  /** PROXY_LOGIN_URL: where the dashboard sends people who aren't signed in, with `next` set to the page they wanted. */
  loginUrl?: string;
  /** PROXY_LOGOUT_URL: the dashboard's sign-out link. */
  logoutUrl?: string;
  /** PROXY_ACCOUNT_URL: an optional link in the user menu, and where Team settings send people to invite or remove someone. */
  accountUrl?: string;
}

/** A person's role in the proxy, from the token's `role` claim. */
export type ProxyRole = "owner" | "admin" | "member";
export const PROXY_ROLES: readonly ProxyRole[] = ["owner", "admin", "member"];

/** Who the proxy says is signed in, from a verified token. */
export interface ProxyIdentity {
  sub: string;
  email: string;
  name: string | null;
  role: ProxyRole;
  revenue: boolean;
  /** The person's version in the proxy, from the token's optional `version` claim (see isProxyVersion). */
  version?: number;
}

/**
 * Whether `value` is a valid person version: a whole number from 1 to 2^53 - 1 (the largest that JSON parsers keep
 * exactly). The proxy raises it every time it changes the person. A counter on the person works. A timestamp of the
 * change, in milliseconds or microseconds, works only if it strictly increases for each person.
 */
export function isProxyVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** The proxy settings of a runtime's environment variables, or undefined without PROXY_AUTH_SECRET. */
export function proxyAuthConfigFromEnv(env: Record<string, string | undefined>): ProxyAuthConfig | undefined {
  // The secret is used exactly as given: it's an HMAC key the proxy holds too.
  const secret = env.PROXY_AUTH_SECRET;
  if (!secret) return undefined;
  const value = (key: string) => env[key]?.trim() || undefined;
  return {
    secret,
    header: value("PROXY_AUTH_HEADER"),
    issuer: value("PROXY_AUTH_ISSUER"),
    audience: value("PROXY_AUTH_AUDIENCE"),
    loginUrl: value("PROXY_LOGIN_URL"),
    logoutUrl: value("PROXY_LOGOUT_URL"),
    accountUrl: value("PROXY_ACCOUNT_URL"),
  };
}

/** Whether proxy sign-in is on: PROXY_AUTH_SECRET is set and long enough. */
export function proxyAuthEnabled(config: { proxyAuth?: ProxyAuthConfig }): boolean {
  const secret = config.proxyAuth?.secret;
  return typeof secret === "string" && secret.length >= MIN_PROXY_SECRET_LENGTH;
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/** The header that carries the token: PROXY_AUTH_HEADER when it's a valid header name, else X-Proxy-Identity. */
export function proxyHeaderName(cfg: ProxyAuthConfig | undefined): string {
  return cfg?.header && HEADER_NAME.test(cfg.header) ? cfg.header : DEFAULT_PROXY_HEADER;
}

/** An absolute http(s) URL without credentials, or null. Query strings are kept: `next` is added to them. */
export function proxyUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** The login URL with `next` set to the page to come back to. */
export function proxyLoginUrl(loginUrl: string, next: string): string {
  const url = new URL(loginUrl);
  url.searchParams.set("next", next);
  return url.toString();
}

/** What the dashboard needs: the three links. Undefined when proxy sign-in is off. */
export function publicProxyAuth(config: { proxyAuth?: ProxyAuthConfig }) {
  if (!proxyAuthEnabled(config)) return undefined;
  const cfg = config.proxyAuth!;
  return { loginUrl: proxyUrl(cfg.loginUrl), logoutUrl: proxyUrl(cfg.logoutUrl), accountUrl: proxyUrl(cfg.accountUrl) };
}

/** Problems with the proxy settings, for startup warnings. */
export function proxyAuthProblems(config: { proxyAuth?: ProxyAuthConfig }): string[] {
  const cfg = config.proxyAuth;
  if (!cfg?.secret) return [];
  if (cfg.secret.length < MIN_PROXY_SECRET_LENGTH) {
    return [`PROXY_AUTH_SECRET must be at least ${MIN_PROXY_SECRET_LENGTH} characters: it is ignored, and proxy sign-in is off`];
  }
  const problems: string[] = [];
  if (cfg.header && !HEADER_NAME.test(cfg.header)) problems.push(`PROXY_AUTH_HEADER must be a header name such as ${DEFAULT_PROXY_HEADER}: ${DEFAULT_PROXY_HEADER} is used`);
  for (const [name, value] of [
    ["PROXY_LOGIN_URL", cfg.loginUrl],
    ["PROXY_LOGOUT_URL", cfg.logoutUrl],
    ["PROXY_ACCOUNT_URL", cfg.accountUrl],
  ] as const) {
    if (value && !proxyUrl(value)) problems.push(`${name} must be a full http(s) URL such as https://example.com/login: it is ignored`);
  }
  if (!cfg.loginUrl) problems.push("PROXY_LOGIN_URL isn't set: people who aren't signed in see a page that asks them to sign in through the proxy");
  return problems;
}

const reported = new Set<string>();

/** Logs each problem once per process (per isolate on Workers, where there's no startup). */
export function reportProxyAuthProblems(config: { proxyAuth?: ProxyAuthConfig }, log: (message: string) => void = (m) => console.warn(`[openrev] ${m}`)) {
  for (const problem of proxyAuthProblems(config)) {
    if (reported.has(problem)) continue;
    reported.add(problem);
    log(problem);
  }
}

let lastInvalidLog = 0;

/** Logs that a request had an invalid token, at most once a minute. Nothing from the token is logged. */
export function logInvalidProxyIdentity(now = Date.now()) {
  if (now - lastInvalidLog < 60_000) return;
  lastInvalidLog = now;
  console.warn("[openrev] invalid proxy identity");
}

// ---------------------------------------------------------------------------
// Routes and pages that are off with proxy sign-in
// ---------------------------------------------------------------------------

/**
 * API routes that don't exist with proxy sign-in: OpenRev's own sign-in (everything under /api/auth except /me),
 * password changes and links, owner set-up, and invitations. They answer 404.
 */
const OFF_ROUTES = [
  /^\/api\/auth\/(?!me$)/,
  /^\/api\/setup\/owner$/,
  /^\/api\/account$/,
  /^\/api\/account\/password$/,
  /^\/api\/admin\/users\/[^/]+\/password-link$/,
  /^\/api\/sites\/[^/]+\/invites(\/|$)/,
  /^\/api\/invites(\/|$)/,
];

export function isProxyOffRoute(path: string): boolean {
  return OFF_ROUTES.some((re) => re.test(path));
}

/** Dashboard pages for OpenRev's own sign-in. With proxy sign-in, loading one goes to the login URL. */
export function isProxyOffPage(path: string): boolean {
  return /^\/(login|signup|forgot-password|reset-password)\/?$/.test(path) || /^\/invite(\/|$)/.test(path);
}

/**
 * Where a page load of `path` goes with proxy sign-in: the login URL (coming back to the dashboard's home at `base`),
 * "not-found" without a login URL, or null for pages that stay.
 */
export function proxyOffPageTarget(path: string, config: { proxyAuth?: ProxyAuthConfig }, base: string): string | "not-found" | null {
  if (!proxyAuthEnabled(config) || !isProxyOffPage(path)) return null;
  const login = proxyUrl(config.proxyAuth!.loginUrl);
  return login ? proxyLoginUrl(login, `${base.replace(/\/+$/, "")}/`) : "not-found";
}

// ---------------------------------------------------------------------------
// Token verification (HS256, WebCrypto: runs on Workers, Node and Vercel)
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    if (keys.size > 10) keys.clear();
    keys.set(secret, key);
  }
  return key;
}

const B64URL = /^[A-Za-z0-9_-]+$/;

function base64url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A base64url part decoded as a JSON object, or null. */
function jsonPart(part: string): Record<string, unknown> | null {
  try {
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Checks a token and returns who it signs in, or null when any check fails: the format, `alg` (HS256 only), the
 * signature (compared in constant time), `iat`, `exp` and `nbf` (30 seconds of clock skew, at most 300 seconds of
 * lifetime), `iss` and `aud` when configured, and the claims (`sub`, `email` and `role` are required). Unknown claims
 * are ignored. `version` is optional, but a token with one that isn't a whole number from 1 to 2^53 - 1 is refused. A
 * null answer means "no token": the caller treats the request as signed out.
 */
export async function verifyProxyToken(
  token: string | null | undefined,
  cfg: Pick<ProxyAuthConfig, "secret" | "issuer" | "audience">,
  nowMs = Date.now(),
): Promise<ProxyIdentity | null> {
  const secret = cfg.secret;
  if (!secret || secret.length < MIN_PROXY_SECRET_LENGTH) return null;
  if (typeof token !== "string") return null;
  const value = token.trim();
  if (!value || value.length > MAX_TOKEN_LENGTH) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return null;

  const header = jsonPart(parts[0]);
  // HS256 only: "none", other HMACs and every public-key algorithm are refused. A header that asks for extensions
  // OpenRev doesn't know ("crit") is refused too, as the JWS spec requires.
  if (!header || header.alg !== "HS256" || "crit" in header) return null;

  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`${parts[0]}.${parts[1]}`));
  // Comparing the canonical encodings also refuses other spellings of the same bytes.
  if (!safeEqual(base64url(new Uint8Array(signature)), parts[2])) return null;

  const claims = jsonPart(parts[1]);
  if (!claims) return null;

  const now = nowMs / 1000;
  const { iat, exp, nbf } = claims;
  if (!isTime(iat) || !isTime(exp)) return null;
  if (exp <= iat || exp - iat > MAX_TOKEN_LIFETIME) return null;
  if (iat > now + CLOCK_SKEW) return null;
  if (now >= exp + CLOCK_SKEW) return null;
  if (nbf !== undefined && (!isTime(nbf) || nbf > now + CLOCK_SKEW)) return null;

  if (cfg.issuer && claims.iss !== cfg.issuer) return null;
  if (cfg.audience) {
    const aud = claims.aud;
    if (!(aud === cfg.audience || (Array.isArray(aud) && aud.includes(cfg.audience)))) return null;
  }

  const sub = claims.sub;
  if (typeof sub !== "string" || !sub || sub.length > 255 || /[\u0000-\u001f\u007f]/.test(sub)) return null;
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!isEmail(email)) return null;
  const role = claims.role;
  if (typeof role !== "string" || !(PROXY_ROLES as readonly string[]).includes(role)) return null;
  const name = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim().slice(0, 200) : null;
  const version = claims.version ?? undefined;
  if (version !== undefined && !isProxyVersion(version)) return null;

  return { sub, email, name, role: role as ProxyRole, revenue: claims.revenue === true, ...(version !== undefined ? { version } : {}) };
}
