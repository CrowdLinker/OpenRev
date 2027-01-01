import type { PhoneRight } from "../shared/phone-rights";
import type { TestLimits } from "./lib/test-limits";
import type { Context } from "hono";
import type { Database } from "./db/types";
import { configuredPublicUrl, type BasePathConfig } from "./lib/base-path";
import type { DemoPage } from "./lib/demo-page";
import type { GeoResolver } from "./lib/geo";
import type { reportPace } from "./lib/report-pace";
import type { ResponseCache } from "./lib/share-cache";
import { isPublicIp } from "./lib/net";
import type { ProxyAuthConfig } from "./lib/proxy-auth";
import type { SmtpConnect } from "./lib/smtp";
import { ipMatches } from "./lib/validate";
import type { SmtpSettings } from "./services/email";
import type { ArchiveStore } from "./services/archive";
import type { ReplayStorage } from "./services/replay";
import type { Role, Site } from "./services/sites";

export const VERSION = "0.5.0";

export interface AppConfig extends BasePathConfig {
  /** Secret used to encrypt provider credentials. Falls back to a generated value stored in the database. */
  secret?: string;
  /**
   * Public base URL of this OpenRev instance, path included (e.g. https://analytics.example.com or
   * https://example.com/analytics). Derived from requests when unset.
   */
  publicUrl?: string;
  /** Disable public sign-ups after the first (admin) account is created. Invites still work. */
  disableSignup?: boolean;
  /**
   * OAuth client for "Connect with Google" (Google Analytics import, Search Console), from Google Cloud → APIs &
   * Services → Credentials. Without both, those features use service account keys only.
   */
  googleClientId?: string;
  googleClientSecret?: string;
  /** Offers Connect with Google for Google Ads too: its project needs access to the Google Ads API first. */
  googleAds?: boolean;
  /** Offers to connect Meta Ads. Accounts that are connected already keep working without it. */
  metaAds?: boolean;
  /**
   * Or an OAuth proxy for "Connect with Google": a service with Google's authorize, token and revoke endpoints that
   * holds the Google client, and the ID and secret this instance has there. Used only without a Google client.
   */
  googleOAuthProxyUrl?: string;
  googleOAuthProxyClientId?: string;
  googleOAuthProxyClientSecret?: string;
  /** Resend API key used for emails (invites, alerts, digests). Takes precedence over `smtp` when both are set. */
  resendApiKey?: string;
  /** The operator's SMTP server, for emails without Resend (needs `emailFrom` and the runtime's `smtpConnect`). */
  smtp?: SmtpSettings;
  /** Sender of every email, e.g. `OpenRev <analytics@example.com>`. Required with SMTP. */
  emailFrom?: string;
  /**
   * ALERT_EMAILS_MEMBERS_ONLY: email alerts only go to people who can see the website in this instance, whatever
   * addresses are saved. For instances where the people who manage websites aren't the ones who own the email account.
   */
  alertEmailsMembersOnly?: boolean;
  /** Delete raw events older than this many days (0 / unset = keep forever). */
  retentionDays?: number;
  /**
   * RAW_MAX_GB: how big the database may get before old visits are kept as daily totals only (services/rollups.ts and
   * services/raw-rows.ts).
   * 0 / unset = every visit is kept for ever.
   */
  rawMaxGb?: number;
  /** SITE_CHECKS=off: this server never opens the websites themselves (services/health-check.ts), whatever their settings say. */
  siteChecksOff?: boolean;
  /** The scheduled jobs don't run every 10 minutes by themselves (Vercel without a frequent cron job). */
  jobsWait?: boolean;
  /**
   * For instances with made-up data only, like the live demo: public share links also show visitors,
   * recordings, heatmaps, speed and Site Health, which they otherwise never do, and browsers can't send in recordings or
   * pictures of pages. Never set it where real people are tracked.
   */
  demoMode?: boolean;
  /** The bar, title and picture of a demo instance (DEMO_LINK, DEMO_TITLE, …). Only set with demoMode. */
  demoPage?: DemoPage;
  /**
   * Whether to trust X-Forwarded-For style headers. For rate limits, `true` (the default) trusts them from
   * private or loopback peers, and a list trusts them only from those proxy addresses (IPs or IPv4 CIDRs).
   */
  trustProxy?: boolean | string[];
  /**
   * Optional shared secret (PROVISIONING_SECRET) for an external service, such as a hosting control plane. A caller
   * sending `Authorization: Bearer <secret>` can create the first (admin) account with POST /api/setup/owner and read
   * instance usage (`GET /api/usage`). While it's set and the instance has no users, sign-up can't create the first
   * account, so nobody else can claim a fresh instance. Unset, sign-up works as usual and only admins can read usage.
   */
  provisioningSecret?: string;
  /**
   * Seconds a public share link's stats stay cached, on runtimes with a response cache (Cloudflare). Default 60; the
   * visitors-online counter and realtime feed at most 10. 0 turns the cache off.
   */
  shareCacheSeconds?: number;
  /**
   * Trusted proxy sign-in (PROXY_AUTH_* settings, lib/proxy-auth.ts). With a secret of at least 32 characters, a
   * signed token from the proxy in front of OpenRev is the only way into the dashboard, and OpenRev's own sign-in is
   * off. Unset, nothing changes.
   */
  proxyAuth?: ProxyAuthConfig;
}

/** The answer to a GET request to a website's own page (Site Health). Header names are lowercase. */
export interface PublicResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** The body was longer than was read. */
  truncated: boolean;
  /** When the website's certificate ends (Node and Vercel). */
  certificateEnds: number | null;
  certificateStarts?: number | null;
}

export interface Runtime {
  platform: "cloudflare" | "node" | "vercel";
  db: Database;
  config: AppConfig;
  /** Resolves geolocation for an IP (Cloudflare `request.cf`, MaxMind/DB-IP database on Node...). */
  geo?: GeoResolver;
  /** Keeps background work alive after the response is sent. */
  waitUntil: (p: Promise<unknown>) => void;
  /** Socket-level remote address when available (Node). */
  remoteAddress?: (c: Context) => string | null;
  /** Object identifying the underlying connection, used to run migrations once per isolate. */
  dbKey?: object;
  /**
   * POSTs to a user-configured https URL, connecting only to public addresses (Node). Without it, alerts use
   * plain fetch: Workers can't reach private networks.
   */
  postPublic?: (url: URL, body: string, headers: Record<string, string>) => Promise<{ status: number; body: string }>;
  /**
   * GETs an https URL that someone else chose, connecting only to public addresses and following no redirects (Node).
   * Rejects when the answer is longer than `maxBytes` or slow. Without it, plain fetch is used on Cloudflare only.
   */
  getPublic?: (url: URL, headers: Record<string, string>, maxBytes: number) => Promise<{ status: number; body: string }>;
  /**
   * GETs a page without following redirects, connecting only to public addresses (Node). Without it, Site Health
   * uses plain fetch on Cloudflare, where private networks can't be reached, and opens nothing elsewhere.
   */
  openPage?: (url: URL, headers: Record<string, string>, opts: { timeoutMs: number; maxBytes: number }) => Promise<PublicResponse>;
  /**
   * Opens TCP/TLS sockets for SMTP (`cloudflare:sockets` on Workers, node:net/node:tls on Node). Without it, SMTP
   * settings are ignored.
   */
  smtpConnect?: SmtpConnect;
  /** Short-lived cache of whole responses (the Workers Cache API on Cloudflare), used for public share links. */
  responseCache?: ResponseCache;
  /** How many queries this run may still send, where the database limits them (db/query-budget.ts). */
  queriesLeft?: () => number;
  /** On Cloudflare's Free plan, which also lets a run compute for 10 ms only. */
  freePlan?: boolean;
  /** Cloudflare's Workers Paid plan, as far as the settings say so. Without it, a request there may compute for 10 ms only. */
  paidPlan?: boolean;
  /** Object storage for raw rows before RAW_MAX_GB deletes them. Without it they're deleted without a copy. */
  archive?: ArchiveStore;
  /** Where session recordings are kept (services/replay.ts). Without a store, replay can't be turned on. */
  replay?: ReplayStorage;
}

export type AppEnv = {
  Variables: {
    rt: Runtime;
    user: AuthUser | null;
    apiKey: ApiKeyAuth | null;
    /** Reports of a busy website take turns with other requests' reports. Set on /api/v1 once the key is known. */
    reportPace?: ReturnType<typeof reportPace>;
    /** Website resolved for stats routes (dashboard, public share links, API). */
    site: Site;
    /** True on public share links: personal data (names, emails) is hidden. */
    isPublic: boolean;
    /** On a share link: which one (services/share-links.ts). "" for the website's own. */
    shareLinkId: string;
    /** False on share links that hide revenue and for members without "Can see revenue" (lib/revenue.ts). */
    canSeeRevenue: boolean;
    /** What the signed-in member, or the API key's creator, is on `site`. Not set on share links. */
    role?: Role;
    /** The path this request was served under ("" at the root, "/analytics" under a prefix): lib/base-path.ts. */
    basePath: string;
    /** When an event came in. It may wait for a busy database after that (app.ts). */
    arrivedAt?: number;
  };
};

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  is_admin: number;
}

export interface ApiKeyAuth {
  id: string;
  userId: string;
  siteId: string | null;
  /** What a phone may do beyond reading reports: whoever connected it ticked the boxes for that. */
  rights?: PhoneRight[];
  /** Set when the caller is an assistant someone connected by signing in, not an API key: what they allowed it. */
  connection?: {
    scopes: string[];
    /** Website id → whether they allowed revenue there. */
    sites: Map<string, boolean>;
    /** Website id → what it may do with tests there, for the websites where it may. */
    tests: Map<string, TestLimits>;
    /** The app, which stays the same when the person connects it again. */
    app: { client: string; name: string };
  };
}

export interface ClientIp {
  ip: string | null;
  /**
   * True when the request reached OpenRev through another proxy (e.g. the tracked website proxies
   * /api/events to avoid ad blockers): the edge's own geolocation then describes the proxy, not the visitor.
   */
  proxied: boolean;
}

export function getClientIpInfo(c: Context<AppEnv>): ClientIp {
  const h = (k: string) => c.req.header(k)?.trim() || null;
  const rt = c.get("rt");
  const trust = rt.platform === "cloudflare" || rt.config.trustProxy !== false;
  if (!trust) return { ip: rt.remoteAddress?.(c) ?? null, proxied: false };
  // The first X-Forwarded-For entry is the original client, even when a proxy (or Cloudflare) appended itself.
  const forwarded = h("x-forwarded-for")?.split(",")[0].trim() || null;
  const edge = h("cf-connecting-ip") || h("true-client-ip") || h("fly-client-ip") || h("x-real-ip");
  const ip = forwarded || edge || rt.remoteAddress?.(c) || null;
  return { ip, proxied: !!(forwarded && edge && forwarded !== edge) };
}

export function getClientIp(c: Context<AppEnv>): string | null {
  return getClientIpInfo(c).ip;
}

/**
 * The address of the nearest peer, for rate limits and other security decisions. Unlike getClientIp
 * (which honours the visitor address a website's proxy forwards, for analytics), it never uses the
 * client-supplied start of X-Forwarded-For.
 */
export function getPeerIp(c: Context<AppEnv>): string | null {
  const rt = c.get("rt");
  if (rt.platform === "cloudflare") return c.req.header("cf-connecting-ip")?.trim() || null;
  const socket = rt.remoteAddress?.(c)?.replace(/^::ffff:/, "") ?? null;
  // Forwarded headers only count when the connection comes from a trusted proxy: one of the configured
  // addresses, or by default any private-network peer (same host, Docker network, Fly/Render/Railway edge).
  // A directly exposed server uses the socket.
  const proxies = rt.config.trustProxy;
  const trusted = Array.isArray(proxies)
    ? !!socket && proxies.some((rule) => ipMatches(rule, socket))
    : proxies !== false && !(socket && isPublicIp(socket));
  if (!trusted) return socket;
  // A reverse proxy appends the address it received the request from; earlier entries come from the client.
  const chain = (c.req.header("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return chain[chain.length - 1] ?? socket;
}

/** http or https, as the visitor used it: what the first proxy says, if it's one of the two, or the request itself. */
export function requestProto(c: Context<AppEnv>): string {
  const sent = c.req.header("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  return sent === "http" || sent === "https" ? sent : new URL(c.req.url).protocol.replace(":", "");
}

/** The public base URL for links: PUBLIC_URL (path included), or the address of the request with its prefix. */
export function publicUrl(c: Context<AppEnv>): string {
  const basePath = c.get("basePath") ?? "";
  const configured = configuredPublicUrl(c.get("rt").config.publicUrl, basePath);
  if (configured) return configured;
  const host = c.req.header("x-forwarded-host") || new URL(c.req.url).host;
  return `${requestProto(c)}://${host}${basePath}`;
}
