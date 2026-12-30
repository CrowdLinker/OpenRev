/**
 * Vercel entry point: one Node.js Vercel Function answers /api/*, /mcp and the dashboard's HTML, and Vercel serves the
 * dashboard's assets and the tracking script as static files. `npm run build:vercel` bundles this file into
 * .vercel/output with them, and the dashboard's HTML into this file (scripts/build-vercel.mjs).
 *
 *   DATABASE_URL=postgres://...   set by the Neon integration (POSTGRES_URL works too)
 *   CRON_SECRET=...               optional: Vercel Cron sends it, and /api/cron then requires it
 *
 * See docs/self-hosting/vercel.md.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "../server/app";
import type { Runtime } from "../server/context";
import { ensureMigrated } from "../server/db/migrations";
import { postgresDatabase, statementTimeoutFromEnv } from "../server/db/postgres";
import { basePathConfigFromEnv, configuredPublicUrl, isDashboardRoute, requestBasePath, withBaseHref } from "../server/lib/base-path";
import { pagePolicy } from "../server/lib/page-policy";
import { isReportPath, REPORT_HEADERS } from "../server/lib/seller-report";
import type { Database } from "../server/db/types";
import { demoPageFromEnv, withDemoPage } from "../server/lib/demo-page";
import { adsConfigFromEnv } from "../server/lib/ad-ids";
import { googleOAuthConfigFromEnv } from "../server/lib/google";
import { safeEqual } from "../server/lib/crypto";
import { isProxyOffPage, proxyAuthConfigFromEnv, proxyAuthEnabled } from "../server/lib/proxy-auth";
import { smtpConfigFromEnv } from "../server/services/email";
import { replayStorage } from "../server/services/replay";
import { rawMaxGbFromEnv } from "../server/services/rollups";
import { runScheduled } from "../server/services/scheduler";
import { connectNodeSocket } from "./node-socket";
import { openPage } from "./public-get";
import { getPublic, postPublic } from "./public-post";

type Env = Record<string, string | undefined>;

/** The dashboard's index.html, put here by scripts/build-vercel.mjs. */
declare const __OPENREV_INDEX_HTML__: string | undefined;
const BUILT_INDEX_HTML = typeof __OPENREV_INDEX_HTML__ === "string" ? __OPENREV_INDEX_HTML__ : null;

/** Each function instance starts the scheduler from requests at most once a minute. */
const SCHEDULE_EVERY_MS = 60_000;

type RequestContext = { waitUntil?: (p: Promise<unknown>) => void };

/**
 * Keeps work running after the response is sent: the request context Vercel's Node.js runtime provides, which
 * `waitUntil` from @vercel/functions reads the same way. Outside Vercel the promise simply runs.
 */
function vercelWaitUntil(p: Promise<unknown>) {
  const store = (globalThis as Record<symbol, { get?: () => RequestContext | undefined } | undefined>)[Symbol.for("@vercel/request-context")];
  store?.get?.()?.waitUntil?.(p);
}

/** The PostgreSQL URL: DATABASE_URL from the Neon integration, or POSTGRES_URL from other Postgres integrations. */
export function databaseUrl(env: Env): string | null {
  for (const url of [env.DATABASE_URL, env.POSTGRES_URL]) {
    if (url && /^postgres(ql)?:\/\//.test(url)) return url;
  }
  return null;
}

export interface VercelHandlerOptions {
  env?: Env;
  /** Opens the database (tests pass their own). */
  openDatabase?: (url: string) => Promise<Database>;
  waitUntil?: (p: Promise<unknown>) => void;
  now?: () => number;
  /** The dashboard's index.html (tests pass their own; the build embeds the real one). */
  indexHtml?: string | null;
}

export function createVercelHandler(opts: VercelHandlerOptions = {}) {
  const env = opts.env ?? process.env;
  const keepAlive = opts.waitUntil ?? vercelWaitUntil;
  const now = opts.now ?? Date.now;
  const indexHtml = opts.indexHtml !== undefined ? opts.indexHtml : BUILT_INDEX_HTML;
  const prefixConfig = basePathConfigFromEnv(env);
  const proxyAuth = proxyAuthConfigFromEnv(env);
  const demoPage = demoPageFromEnv(env);
  // A small pool per instance; idle connections close so Neon's compute can scale to zero.
  const open = opts.openDatabase ?? ((url: string) =>
      postgresDatabase(url, { max: Number(env.DATABASE_POOL_SIZE || 5), idleTimeout: 30, statementTimeout: statementTimeoutFromEnv(env) }));

  let runtime: Promise<Runtime> | null = null;
  const getRuntime = (url: string) =>
    (runtime ??= open(url).then(
      (db): Runtime => ({
        platform: "vercel",
        db,
        config: {
          secret: env.OPENREV_SECRET || undefined,
          publicUrl: env.PUBLIC_URL || undefined,
          disableSignup: env.DISABLE_SIGNUP === "true",
          resendApiKey: env.RESEND_API_KEY || undefined,
          emailFrom: env.OPENREV_EMAIL_FROM || undefined,
          ...googleOAuthConfigFromEnv(env),
          ...adsConfigFromEnv(env),
          provisioningSecret: env.PROVISIONING_SECRET || undefined,
          smtp: smtpConfigFromEnv(env),
          alertEmailsMembersOnly: env.ALERT_EMAILS_MEMBERS_ONLY?.trim() === "true",
          retentionDays: env.RETENTION_DAYS ? Number(env.RETENTION_DAYS) : undefined,
          rawMaxGb: rawMaxGbFromEnv(env.RAW_MAX_GB),
          jobsWait: !runsOften(env.CRON_SCHEDULE),
          siteChecksOff: env.SITE_CHECKS?.trim().toLowerCase() === "off",
          demoMode: env.DEMO_MODE === "true",
          demoPage,
          // Vercel sets X-Forwarded-For to the visitor's address, replacing whatever the browser sent.
          trustProxy: true,
          ...prefixConfig,
          proxyAuth,
        },
        waitUntil: (p) => keepAlive(p.catch((err) => console.error("[openrev] background task failed:", err))),
        postPublic: (url, body, headers) => postPublic(url, body, headers),
        getPublic,
        openPage,
        smtpConnect: connectNodeSocket,
        replay: replayStorage(env),
      }),
      (err) => {
        runtime = null;
        throw err;
      },
    ));

  // Scheduled jobs (alerts, digests, syncs, cleanup): Vercel Cron calls /api/cron, once a day on the Hobby plan, and
  // requests start a run too. Every job records its last run, so extra runs don't repeat work.
  let lastRun = 0;
  const startRun = (rt: Runtime) => ensureMigrated(rt.db).then(() => runScheduled(rt, now()));
  const maybeRun = (rt: Runtime) => {
    const t = now();
    if (t - lastRun < SCHEDULE_EVERY_MS) return null;
    lastRun = t;
    return startRun(rt);
  };

  async function cron(request: Request, rt: Runtime): Promise<Response> {
    // Vercel Cron sends `Authorization: Bearer <CRON_SECRET>` when the project has a CRON_SECRET.
    const secret = env.CRON_SECRET;
    if (secret && !safeEqual(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    // Without a secret anyone can call it, so it's limited like the runs requests start.
    if (secret) lastRun = now();
    const run = secret ? startRun(rt) : maybeRun(rt);
    return Response.json({ ok: true, ran: run ? await run : [] });
  }

  const app = createApp(() => getRuntime(databaseUrl(env)!));

  /** The dashboard's HTML, with the <base href> of the request's prefix. It needs no database. */
  async function dashboard(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (!indexHtml || (request.method !== "GET" && request.method !== "HEAD")) return null;
    if (/^\/((api|mcp)(\/|$)|\.well-known\/(oauth|openid)-)/.test(path) || !(isDashboardRoute(path) || path === "/index.html")) return null;
    // With proxy sign-in, OpenRev's own sign-in pages go to the proxy's login page: the app answers them.
    if (proxyAuthEnabled({ proxyAuth }) && isProxyOffPage(path)) return null;
    const basePath = requestBasePath(request.headers.get("x-forwarded-prefix"), prefixConfig);
    const headers: Record<string, string> = {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Content-Security-Policy": await pagePolicy(indexHtml, path),
    };
    // Public share pages may be embedded in other sites.
    if (!path.startsWith("/share/")) headers["X-Frame-Options"] = "DENY";
    if (isReportPath(path)) Object.assign(headers, REPORT_HEADERS);
    return new Response(request.method === "HEAD" ? null : withBaseHref(withDemoPage(indexHtml, demoPage, configuredPublicUrl(env.PUBLIC_URL, basePath) ?? new URL(request.url).origin + basePath), basePath), { headers });
  }

  async function fetch(request: Request): Promise<Response> {
    const page = await dashboard(request);
    if (page) return page;
    const url = databaseUrl(env);
    if (!url) {
      return Response.json(
        {
          error:
            "OpenRev needs a PostgreSQL database: add Neon to this Vercel project (Storage tab) so DATABASE_URL is set, then redeploy. " +
            "If the database's variables have a prefix, copy its connection string into DATABASE_URL.",
        },
        { status: 503 },
      );
    }
    const rt = await getRuntime(url);
    if (new URL(request.url).pathname === "/api/cron") return cron(request, rt);
    const res = await app.fetch(request);
    const run = maybeRun(rt);
    if (run) rt.waitUntil(run);
    return res;
  }

  return { fetch };
}

let listener: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;

/** The function's handler, called by Vercel's Node.js runtime for every request routed to it. */
export default function handler(req: IncomingMessage, res: ServerResponse) {
  // Vercel terminates TLS before the function: give the request the address the visitor used, https included.
  if (req.headers["x-forwarded-proto"] === "https" && req.headers.host && req.url?.startsWith("/")) {
    req.url = `https://${req.headers.host}${req.url}`;
  }
  listener ??= getRequestListener(createVercelHandler().fetch);
  return listener(req, res);
}

/** Whether a cron schedule starts the jobs every 10 minutes or more often. */
export function runsOften(schedule: string | undefined): boolean {
  const [minute, ...rest] = (schedule ?? "").trim().split(/\s+/);
  const every = minute === "*" ? 1 : Number(/^\*\/(\d+)$/.exec(minute)?.[1] ?? NaN);
  return rest.length === 4 && rest.every((r) => r === "*") && every <= 10;
}
