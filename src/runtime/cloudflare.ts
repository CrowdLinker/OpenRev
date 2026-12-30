/**
 * Cloudflare Workers entry point (Workers + D1 + Static Assets + Cron Triggers).
 * Deploy with `npm run deploy` or the "Deploy to Cloudflare" button.
 */
import { connect } from "cloudflare:sockets";
import type { MiddlewareHandler } from "hono";
import { createApp } from "../server/app";
import { publicUrl, type AppEnv, type Runtime } from "../server/context";
import { d1Database, type D1DatabaseBinding } from "../server/db/d1";
import { ensureMigrated } from "../server/db/migrations";
import { limitQueries, paidPlanFromEnv, queriesPerRunFromEnv } from "../server/db/query-budget";
import { basePathConfigFromEnv, serveAsset } from "../server/lib/base-path";
import { r2Store, type R2BucketBinding } from "../server/lib/object-store";
import type { ResponseCache } from "../server/lib/share-cache";
import { demoPageFromEnv, withDemoPage } from "../server/lib/demo-page";
import { adsConfigFromEnv } from "../server/lib/ad-ids";
import { googleOAuthConfigFromEnv } from "../server/lib/google";
import { safeEqual } from "../server/lib/crypto";
import { proxyAuthConfigFromEnv } from "../server/lib/proxy-auth";
import type { ArchiveStore } from "../server/services/archive";
import { smtpConfigFromEnv } from "../server/services/email";
import { replayStorage } from "../server/services/replay";
import { rawMaxGbFromEnv } from "../server/services/rollups";
import { runScheduled } from "../server/services/scheduler";

export interface Env {
  DB: D1DatabaseBinding;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  OPENREV_SECRET?: string;
  PUBLIC_URL?: string;
  DISABLE_SIGNUP?: string;
  RESEND_API_KEY?: string;
  OPENREV_EMAIL_FROM?: string;
  /** SMTP instead of Resend. Workers can't connect to port 25: use 587 (STARTTLS) or 465 (implicit TLS). */
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
  SMTP_SECURE?: string;
  RETENTION_DAYS?: string;
  /** Optional R2 bucket for session recordings, or REPLAY_S3_* variables: see docs/features/session-replay.md. */
  REPLAY?: R2BucketBinding;
  RAW_MAX_GB?: string | number;
  /** How many D1 queries one run of the scheduled jobs may use: 50 (the Free plan), or 1,000 with RAW_MAX_GB. */
  D1_QUERIES_PER_RUN?: string | number;
  /** Optional R2 bucket for raw rows before RAW_MAX_GB deletes them. */
  ARCHIVE?: ArchiveBucket;
  SITE_CHECKS?: string;
  DEMO_MODE?: string;
  DEMO_LINK?: string;
  DEMO_LINK_2?: string;
  DEMO_TITLE?: string;
  DEMO_DESCRIPTION?: string;
  DEMO_IMAGE?: string;
  /**
   * Seconds public share-link stats stay in the Cache API (default 60, 0 = off). See docs/self-hosting/cloudflare.md.
   * A number when set as a JSON value in wrangler's `vars`, a string from the dashboard.
   */
  SHARE_CACHE_SECONDS?: string | number;
  ALERT_EMAILS_MEMBERS_ONLY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_ADS_CONNECT?: string;
  META_ADS?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_PROXY_URL?: string;
  GOOGLE_OAUTH_PROXY_CLIENT_ID?: string;
  GOOGLE_OAUTH_PROXY_CLIENT_SECRET?: string;
  /**
   * Turns on POST /api/cron, which runs the scheduled jobs for a caller that sends `Authorization: Bearer <secret>`.
   * For Workers that can't have Cron Triggers, such as user Workers in a Workers for Platforms namespace: the
   * dispatch Worker's own cron calls each of them. Without it the route doesn't exist and Cron Triggers run the jobs.
   */
  CRON_SECRET?: string;
  /** Optional. Turns on POST /api/setup/owner, which creates the first account for a caller holding it, and lets that
   * caller read instance usage (GET /api/usage) with `Authorization: Bearer <secret>`. See AppConfig. */
  PROVISIONING_SECRET?: string;
  /** Optional, for serving OpenRev under a path: see docs/self-hosting/sub-path.md. */
  TRUST_FORWARDED_PREFIX?: string;
  BASE_PATH?: string;
  TRACKER_URL?: string;
  /** Optional, for signing in through a trusted proxy: see docs/self-hosting/proxy-sign-in.md. */
  PROXY_AUTH_SECRET?: string;
  PROXY_AUTH_HEADER?: string;
  PROXY_AUTH_ISSUER?: string;
  PROXY_AUTH_AUDIENCE?: string;
  PROXY_LOGIN_URL?: string;
  PROXY_LOGOUT_URL?: string;
  PROXY_ACCOUNT_URL?: string;
}

/** The archive also has to find its files. */
export interface ArchiveBucket extends R2BucketBinding {
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
}

export function r2Archive(bucket: ArchiveBucket): ArchiveStore {
  return {
    ...r2Store(bucket),
    async list(prefix) {
      const keys: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await bucket.list({ prefix, cursor });
        keys.push(...page.objects.map((o) => o.key));
        if (!page.truncated) return keys;
        cursor = page.cursor;
      }
    },
  };
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

type CfRequest = Request & { cf?: Record<string, unknown> };

/**
 * The Workers Cache API (`caches.default`), for public share links. It caches per data center, and does nothing on
 * *.workers.dev hostnames: give the Worker a custom domain to use it.
 */
function workersCache(): ResponseCache | undefined {
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  if (!cache) return undefined;
  return {
    match: (key) => cache.match(key),
    put: (key, response) => cache.put(key, response),
  };
}

function buildRuntime(env: Env, ctx: ExecutionContextLike): Runtime {
  return {
    platform: "cloudflare",
    db: d1Database(env.DB),
    dbKey: env.DB as object,
    paidPlan: paidPlanFromEnv(env.D1_QUERIES_PER_RUN, rawMaxGbFromEnv(env.RAW_MAX_GB)),
    config: {
      secret: env.OPENREV_SECRET || undefined,
      publicUrl: env.PUBLIC_URL || undefined,
      disableSignup: env.DISABLE_SIGNUP === "true",
      resendApiKey: env.RESEND_API_KEY || undefined,
      smtp: smtpConfigFromEnv(env),
      emailFrom: env.OPENREV_EMAIL_FROM || undefined,
      alertEmailsMembersOnly: env.ALERT_EMAILS_MEMBERS_ONLY?.trim() === "true",
      retentionDays: env.RETENTION_DAYS ? Number(env.RETENTION_DAYS) : undefined,
      rawMaxGb: rawMaxGbFromEnv(env.RAW_MAX_GB),
      siteChecksOff: env.SITE_CHECKS?.trim().toLowerCase() === "off",
      demoMode: env.DEMO_MODE === "true",
      demoPage: demoPageFromEnv(env as unknown as Record<string, string | undefined>),
      // Only a missing or empty value means the default: 0 (number or string) turns the cache off.
      shareCacheSeconds: env.SHARE_CACHE_SECONDS === undefined || env.SHARE_CACHE_SECONDS === "" ? undefined : Number(env.SHARE_CACHE_SECONDS),
      trustProxy: true,
      ...googleOAuthConfigFromEnv(env as unknown as Record<string, unknown>),
      ...adsConfigFromEnv(env as unknown as Record<string, unknown>),
      provisioningSecret: env.PROVISIONING_SECRET || undefined,
      ...basePathConfigFromEnv(env as unknown as Record<string, string | undefined>),
      proxyAuth: proxyAuthConfigFromEnv(env as unknown as Record<string, string | undefined>),
    },
    geo: (_ip, request, proxied) => {
      const cf = (request as CfRequest).cf;
      // For proxied events request.cf locates the proxy, not the visitor.
      if (!cf || proxied) return null;
      return {
        country: (cf.country as string) ?? null,
        region: (cf.region as string) ?? null,
        city: (cf.city as string) ?? null,
        latitude: cf.latitude ? Number(cf.latitude) : null,
        longitude: cf.longitude ? Number(cf.longitude) : null,
      };
    },
    waitUntil: (p) => ctx.waitUntil(p),
    archive: env.ARCHIVE ? r2Archive(env.ARCHIVE) : undefined,
    responseCache: workersCache(),
    replay: replayStorage(env as unknown as Record<string, unknown>, env.REPLAY ? { store: r2Store(env.REPLAY), kind: "r2" } : null),
    // TCP sockets for SMTP. "starttls" lets the client upgrade a plain connection; "on" is implicit TLS (port 465).
    smtpConnect: ({ host, port, tls }) => connect({ hostname: host, port }, { secureTransport: tls ? "on" : "starttls", allowHalfOpen: false }),
  };
}

/**
 * The dashboard and the tracking scripts, from Workers Static Assets. wrangler.jsonc sends the dashboard's routes here
 * (not /assets/* or /js/*), so its HTML gets the <base href> of the request's prefix.
 */
const staticAssets: MiddlewareHandler<AppEnv> = async (c, next) => {
  const assets = (c.env as Env).ASSETS;
  if (!assets || (c.req.method !== "GET" && c.req.method !== "HEAD")) return next();
  const demo = c.get("rt").config.demoPage;
  return serveAsset(assets, c.req.raw, c.get("basePath"), demo && ((html) => withDemoPage(html, demo, publicUrl(c))));
};

const app = createApp((c) => buildRuntime(c.env as Env, c.executionCtx), { staticHandler: staticAssets });

/** For one run of the scheduled jobs, which stop before D1's limit of queries. */
function scheduledRuntime(env: Env, ctx: ExecutionContextLike): Runtime {
  const rt = buildRuntime(env, ctx);
  return limitQueries(rt, queriesPerRunFromEnv(env.D1_QUERIES_PER_RUN, rt.config.rawMaxGb));
}

/** The scheduled jobs, run for a caller holding CRON_SECRET. Each job records its last run, so extra calls repeat nothing. */
async function cron(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "Use POST" }, { status: 405, headers: { Allow: "POST" } });
  if (!safeEqual(request.headers.get("authorization") ?? "", `Bearer ${env.CRON_SECRET}`)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rt = scheduledRuntime(env, ctx);
  await ensureMigrated(rt.db, env.DB as object);
  return Response.json({ ok: true, ran: await runScheduled(rt) });
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContextLike) {
    if (env.CRON_SECRET && new URL(request.url).pathname === "/api/cron") return cron(request, env, ctx);
    return app.fetch(request, env, ctx as never);
  },
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContextLike) {
    const rt = scheduledRuntime(env, ctx);
    ctx.waitUntil(
      ensureMigrated(rt.db, env.DB as object).then(() => runScheduled(rt)),
    );
  },
};
