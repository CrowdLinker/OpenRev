/**
 * Serving OpenRev under a path, such as https://example.com/analytics, behind a proxy that strips the path before
 * the request reaches OpenRev. The prefix comes from BASE_PATH, or per request from X-Forwarded-Prefix when
 * TRUST_FORWARDED_PREFIX is "true". Routes keep seeing paths without it; this module adds it to what OpenRev sends
 * back: the dashboard's <base href>, cookie paths, Location headers and absolute links.
 */

import { pagePolicy } from "./page-policy";

/** One or more path segments of unreserved characters, e.g. "/analytics" or "/t/or_k7x2m9qp4d". */
const PREFIX = /^(\/[A-Za-z0-9._~-]+)+$/;
const MAX_PREFIX_LENGTH = 200;

export interface BasePathConfig {
  /** TRUST_FORWARDED_PREFIX: honor X-Forwarded-Prefix. Only for a proxy that sets it and drops the client's. */
  trustForwardedPrefix?: boolean;
  /** BASE_PATH: a fixed prefix, e.g. "/analytics". A valid X-Forwarded-Prefix wins when both are set. */
  basePath?: string;
  /** TRACKER_URL: the public base of the tracking script shown in the dashboard's snippet. */
  trackerUrl?: string;
}

/**
 * A prefix without its trailing slashes ("/analytics"), or null when the value isn't one. "." and ".." segments, empty
 * segments, encoded characters and anything that isn't a plain path are refused, so a prefix can never point to
 * another host or climb out of its own path.
 */
export function cleanPrefix(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > MAX_PREFIX_LENGTH || !PREFIX.test(trimmed)) return null;
  if (trimmed.split("/").some((segment) => segment === "." || segment === "..")) return null;
  return trimmed;
}

/** The prefix of a request: a valid X-Forwarded-Prefix when trusted, else a valid BASE_PATH, else "". */
export function requestBasePath(forwardedPrefix: string | null | undefined, config: BasePathConfig): string {
  if (config.trustForwardedPrefix) {
    const forwarded = cleanPrefix(forwardedPrefix);
    if (forwarded) return forwarded;
  }
  return cleanPrefix(config.basePath) ?? "";
}

/** The prefix for work without a request (alerts, digests): BASE_PATH, or "". */
export function configBasePath(config: BasePathConfig): string {
  return cleanPrefix(config.basePath) ?? "";
}

/**
 * An http(s) base URL without a query, fragment or trailing slashes, e.g. "https://example.com/analytics", or null
 * when `value` isn't one.
 */
export function cleanBaseUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (path && !cleanPrefix(path)) return null;
  return url.origin + path;
}

/**
 * PUBLIC_URL as a base for links, path included. A PUBLIC_URL without a path gets `basePath`, so PUBLIC_URL=
 * https://example.com with BASE_PATH=/analytics links to https://example.com/analytics. Undefined when it isn't set.
 */
export function configuredPublicUrl(publicUrl: string | undefined, basePath: string): string | undefined {
  if (!publicUrl) return undefined;
  const base = publicUrl.replace(/\/+$/, "");
  if (!basePath) return base;
  const clean = cleanBaseUrl(base);
  return clean && new URL(clean).pathname === "/" ? base + basePath : base;
}

/**
 * A Location header with the prefix: a path on this server ("/login") gets it, anything else (an absolute URL, a
 * protocol-relative "//host", a relative "next") is returned unchanged.
 */
export function prefixLocation(location: string, basePath: string): string {
  if (!basePath || !location.startsWith("/") || location.startsWith("//") || location.startsWith("/\\")) return location;
  return basePath + location;
}

/** The path cookies are scoped to: "/" at the root, "/analytics/" under a prefix. */
export function cookiePath(basePath: string): string {
  return `${basePath}/`;
}

const BASE_TAG = /<base\s[^>]*>/i;

/**
 * The dashboard's HTML with <base href> pointing at the prefix. The dashboard's asset URLs are relative, and its
 * router and API calls read the prefix from this element, so this one tag is all that changes per prefix.
 */
export function withBaseHref(html: string, basePath: string): string {
  // `basePath` only holds unreserved path characters (cleanPrefix), so it can't break out of the attribute.
  const tag = `<base href="${cookiePath(cleanPrefix(basePath) ?? "")}" />`;
  if (BASE_TAG.test(html)) return html.replace(BASE_TAG, tag);
  return html.replace(/<head(\s[^>]*)?>/i, (head) => `${head}\n    ${tag}`);
}

/** The prefix settings of a runtime's environment variables. */
export function basePathConfigFromEnv(env: Record<string, string | undefined>): BasePathConfig {
  return {
    trustForwardedPrefix: env.TRUST_FORWARDED_PREFIX?.trim() === "true",
    basePath: env.BASE_PATH?.trim() || undefined,
    trackerUrl: env.TRACKER_URL?.trim() || undefined,
  };
}

/** A problem with the prefix settings, for a startup warning, or null. */
export function basePathProblem(config: BasePathConfig): string | null {
  if (config.basePath && !cleanPrefix(config.basePath)) return `BASE_PATH must be a path such as /analytics, not "${config.basePath}": it is ignored`;
  if (config.trackerUrl && !cleanBaseUrl(config.trackerUrl)) return `TRACKER_URL must be an http(s) URL such as https://example.com/analytics, not "${config.trackerUrl}": it is ignored`;
  return null;
}

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

/** Paths with a file extension are files; everything else is a dashboard route, answered with the dashboard's HTML. */
export const isDashboardRoute = (path: string) => !/\.[a-z0-9]{2,5}$/i.test(path);

/**
 * Serves a static file from an assets binding (Cloudflare Workers Static Assets), with the dashboard's HTML rewritten
 * for the prefix, after `page` has. Dashboard routes get the HTML of "/" directly, so this works whatever the binding does for paths it
 * doesn't have.
 */
export async function serveAsset(assets: AssetsBinding, request: Request, basePath: string, page: (html: string) => string = (html) => html): Promise<Response> {
  const url = new URL(request.url);
  let target = request;
  if (isDashboardRoute(url.pathname)) {
    // The HTML differs per prefix, so never answer it with a 304 for the unprefixed file.
    const headers = new Headers(request.headers);
    headers.delete("if-none-match");
    headers.delete("if-modified-since");
    target = new Request(new URL("/", url), { method: request.method, headers });
  }
  const res = await assets.fetch(target);
  if (!res.ok || !(res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("etag");
  const html = request.method === "HEAD" ? null : await res.text();
  if (html !== null) headers.set("Content-Security-Policy", await pagePolicy(html, url.pathname));
  const body = html === null ? null : withBaseHref(page(html), basePath);
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}
