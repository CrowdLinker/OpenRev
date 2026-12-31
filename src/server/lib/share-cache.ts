import type { Context, Next } from "hono";
import { VERSION, type AppEnv } from "../context";

/**
 * A short-lived cache of whole responses, shared by the requests a location serves: the Workers Cache API on
 * Cloudflare. Public share links use it, so everyone opening the same dashboard within a minute costs one set of
 * queries. Runtimes without one simply don't cache.
 */
export interface ResponseCache {
  match(key: string): Promise<Response | undefined>;
  /** Stores a response for as long as its `Cache-Control: max-age` says. */
  put(key: string, response: Response): Promise<void>;
}

/** How long share-link stats stay cached when the instance doesn't set SHARE_CACHE_SECONDS. */
export const DEFAULT_SHARE_CACHE_SECONDS = 60;
/** The visitors-online counter and the realtime feed are polled every few seconds: they stay fresher. */
const LIVE_CACHE_SECONDS = 10;

/** What's cached: reports, and on a demo instance recordings and heatmaps. */
const CACHED = /\/api\/share\/[^/]+\/(stats\/|replay\/|heatmaps(\/|$))/;

export const CACHE_STATUS_HEADER = "X-OpenRev-Cache";

/**
 * The cache key: the request's URL (share token, report, period, filters, in a stable order) under a fingerprint of
 * the website's row, the link's own row and what else shapes the response. Changing the website's settings or the link
 * (hidden revenue, shared tabs, timezone, the share token itself...) changes the fingerprint, so its old responses are never served again.
 */
async function cacheKey(url: URL, stored: unknown, demoMode: boolean): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([VERSION, demoMode, stored]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const fingerprint = Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
  const params = new URLSearchParams(url.search);
  params.sort();
  const query = params.toString();
  return `${url.origin}/__openrev/share-cache/${fingerprint}${url.pathname}${query ? `?${query}` : ""}`;
}

function ttlFor(path: string, seconds: number): number {
  return /\/stats\/(live|realtime)$/.test(path) ? Math.min(seconds, LIVE_CACHE_SECONDS) : seconds;
}

/**
 * Serves a public share link's GET request from the runtime's response cache, or runs it and caches a successful
 * answer. Share links are public and read-only, so every viewer of a link gets the same response for the same URL.
 * `stored` is the website's row as stored, with the link's when it has one, read for this request, so a disabled or changed link is never served from
 * the cache.
 */
export async function cachedShareStats(c: Context<AppEnv>, next: Next, stored: unknown): Promise<Response | void> {
  const rt = c.get("rt");
  const cache = rt.responseCache;
  const seconds = rt.config.shareCacheSeconds ?? DEFAULT_SHARE_CACHE_SECONDS;
  if (!cache || !(seconds > 0) || c.req.method !== "GET" || !CACHED.test(c.req.path)) return next();

  const ttl = ttlFor(c.req.path, seconds);
  let key: string | null = null;
  try {
    key = await cacheKey(new URL(c.req.url), stored, !!rt.config.demoMode);
    const hit = await cache.match(key);
    if (hit) {
      // A copy with headers that can be changed (the app's middleware adds its own), without the stored max-age.
      const res = new Response(hit.body, hit);
      res.headers.delete("Cache-Control");
      res.headers.set(CACHE_STATUS_HEADER, "HIT");
      // How long the database took (routes/stats.ts): this time, nothing.
      const timing = res.headers.get("Server-Timing");
      if (timing) res.headers.set("Server-Timing", timing.replace(/db;dur=\d+/, "db;dur=0"));
      return res;
    }
  } catch (err) {
    // The cache is an optimisation: without it, the request runs as usual.
    console.warn("[openrev] share cache unavailable:", err);
  }

  await next();
  if (!key || c.res.status !== 200) return;
  const copy = new Response(c.res.clone().body, c.res);
  copy.headers.set("Cache-Control", `public, max-age=${ttl}`);
  copy.headers.delete("Set-Cookie");
  c.header(CACHE_STATUS_HEADER, "MISS");
  rt.waitUntil(cache.put(key, copy).catch((err) => console.warn("[openrev] share cache write failed:", err)));
}
