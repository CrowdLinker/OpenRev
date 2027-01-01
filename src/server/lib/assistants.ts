/**
 * The rules for connecting an assistant (ChatGPT, Claude...) to the MCP server by signing in: OAuth 2.1 with PKCE, as
 * the MCP authorization spec asks (2026-07-28). Everything here is pure; services/assistants.ts stores things.
 * docs/guides/assistants.md says what each product needs.
 */
import { safeEqual, toBase64 } from "./crypto";
import { publicHttpsUrl } from "./net";

/** Read a website's numbers. Every connection has it. */
export const READ = "analytics:read";
/** Who the numbers are about: names, emails, and what one visitor or buyer did. */
export const PEOPLE = "people:read";
/** What visitors wrote in forms. */
export const ANSWERS = "answers:read";
/** What a person can add to READ on the consent page: a box each, off until they tick it. */
export const EXTRAS = [PEOPLE, ANSWERS] as const;
/** What the boxes are called, there and in the answer an assistant gets without them. */
export const EXTRA_NAMES: Record<(typeof EXTRAS)[number], string> = { [PEOPLE]: "Names, emails and single visitors", [ANSWERS]: "Written answers" };
/** Start and stop A/B tests, within limits for each website that the person sets on the consent page (lib/test-limits.ts). */
export const TESTS = "tests:write";
/** What its box is called. */
export const TESTS_NAME = "Make and run A/B tests";
/**
 * Change anything else. Reserved: no connection can get it yet, and tools that write are hidden from connections without
 * it. Before a connection can have it, the consent page needs a box for it that is off until the person ticks it.
 */
export const WRITE = "analytics:write";

/** An OAuth error with its registered code. The message is for people: apps show it, or OpenRev's own page does. */
export class OAuthError extends Error {
  constructor(
    readonly code: "invalid_request" | "invalid_client" | "invalid_grant" | "invalid_target" | "unsupported_grant_type" | "unsupported_response_type" | "invalid_redirect_uri" | "invalid_client_metadata" | "temporarily_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_ADDRESS = 2000;

/**
 * A full http(s) URL in visible ASCII characters, without a user, password or fragment. Null for anything else, also
 * for odd spellings that a browser reads as a path on the page's own site, such as "https:example.com".
 */
function plainUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > MAX_ADDRESS || !/^https?:\/\/[\x21-\x2e\x30-\x7e][\x21-\x7e]*$/.test(value) || /[#\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

/** Whether `url` points at the person's own computer over plain http: apps that run there get their answer that way. */
export const isLoopback = (url: URL) => url.protocol === "http:" && LOOPBACK.has(url.hostname);

/** An address an app may be sent back to: https, or http on the person's own computer. Never `javascript:` and such. */
export function redirectUrl(value: unknown): URL | null {
  const url = plainUrl(value);
  return url && (url.protocol === "https:" || isLoopback(url)) ? url : null;
}

/**
 * Whether `requested` is one of the app's registered return addresses: the very same text. The only exception is the
 * port on the person's own computer, which apps pick when they start (RFC 8252, section 7.3).
 */
export function redirectAllowed(requested: string, registered: readonly string[]): boolean {
  const url = redirectUrl(requested);
  if (!url) return false;
  if (registered.includes(requested)) return true;
  if (!isLoopback(url)) return false;
  return registered.some((value) => {
    const known = redirectUrl(value);
    return !!known && isLoopback(known) && known.hostname === url.hostname && known.pathname === url.pathname && known.search === url.search;
  });
}

/** `redirectUri` with the answer added. The registered part stays as it is, letter for letter. */
export function redirectWith(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== null && value !== undefined) query.set(key, value);
  return `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}${query}`;
}

/** Whether an instance at `base` may sign assistants in: tokens only travel over https, or within one computer. */
export function secureBase(base: string): boolean {
  const url = plainUrl(base);
  return !!url && (url.protocol === "https:" || isLoopback(url));
}

/** Whether two addresses name the same MCP server. Only the case of the host and a trailing slash may differ. */
export function sameResource(a: string, b: string): boolean {
  const [x, y] = [plainUrl(a), plainUrl(b)];
  return !!x && !!y && x.href.replace(/\/$/, "") === y.href.replace(/\/$/, "");
}

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

/** An S256 code challenge: the only method accepted. */
export const isChallenge = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

/** Whether `verifier` is the secret behind `challenge`. */
export async function verifierMatches(verifier: unknown, challenge: string): Promise<boolean> {
  if (typeof verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return safeEqual(toBase64(digest).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), challenge);
}

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

export interface AppDetails {
  name: string;
  redirectUris: string[];
}

const MAX_REDIRECTS = 10;
/** All of them together, in characters. */
const MAX_REDIRECTS_LENGTH = 4000;

/**
 * The name an app gives itself, for the consent page: one short line, without quotes, piles of accents, or characters
 * that are invisible or reorder text.
 */
function appName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value
    .replace(/["\u201c-\u201f\u00ab\u00bb]/g, "")
    .replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\s\u2800]+/gu, " ")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .trim();
  return name ? [...name].slice(0, 60).join("") : null;
}

function redirectList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_REDIRECTS || value.some((uri) => typeof uri !== "string")) return null;
  if (value.join("").length > MAX_REDIRECTS_LENGTH) return null;
  return value.every((uri) => redirectUrl(uri)) ? (value as string[]) : null;
}

/** What an app sends to register itself (RFC 7591). The rest of its metadata isn't used, stored or shown. */
export function appFromRegistration(body: Record<string, unknown>): AppDetails {
  const redirectUris = redirectList(body.redirect_uris);
  if (!redirectUris) {
    throw new OAuthError("invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECTS} addresses that use https, or http on localhost, and at most ${MAX_REDIRECTS_LENGTH} characters in all`);
  }
  for (const [field, needed] of [["grant_types", "authorization_code"], ["response_types", "code"]] as const) {
    const value = body[field];
    if (value !== undefined && !(Array.isArray(value) && value.includes(needed))) throw new OAuthError("invalid_client_metadata", `${field} must include ${needed}`);
  }
  return { name: appName(body.client_name) ?? new URL(redirectUris[0]).host, redirectUris };
}

/**
 * A client ID that is the https address of a document about the app (a client ID metadata document). Null when it isn't
 * one. The address must have a path, and be written the way it's fetched, so one document has one client ID.
 */
export function documentUrl(clientId: string): URL | null {
  const url = plainUrl(clientId) && publicHttpsUrl(clientId);
  return url && url.href === clientId && url.pathname !== "/" && !url.port ? url : null;
}

/**
 * What the document at `clientId` says about the app. Return addresses must be on the document's own site, or on the
 * person's computer: then the site the consent page names is really the one that gets the answer.
 */
export function appFromDocument(clientId: string, text: string): AppDetails {
  const bad = (why: string) => new OAuthError("invalid_client", `The app's description at ${clientId} can't be used: ${why}`);
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text);
  } catch {
    throw bad("it isn't JSON");
  }
  if (typeof doc !== "object" || doc === null || doc.client_id !== clientId) throw bad("its client_id is another address");
  if ("client_secret" in doc) throw bad("it contains a secret");
  // `..._supported` lists every method the app can use; the older singular field is its only one, or its favourite.
  const methods = Array.isArray(doc.token_endpoint_auth_methods_supported) ? doc.token_endpoint_auth_methods_supported : [doc.token_endpoint_auth_method ?? "none"];
  if (!methods.includes("none")) throw bad("the app needs a sign-in method that OpenRev doesn't have");
  const redirectUris = redirectList(doc.redirect_uris);
  if (!redirectUris) throw bad("its return addresses are missing or not allowed");
  const { origin, host } = new URL(clientId);
  if (!redirectUris.every((uri) => isLoopback(new URL(uri)) || new URL(uri).origin === origin)) throw bad("it returns to another site");
  return { name: appName(doc.client_name) ?? host, redirectUris };
}
