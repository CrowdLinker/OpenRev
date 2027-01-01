import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { publicUrl, VERSION, type AppEnv, type Runtime } from "./context";
import { ensureMigrated } from "./db/migrations";
import { DatabaseBusyError } from "./db/types";
import { whileBusy } from "./db/while-busy";
import { prefixLocation, requestBasePath } from "./lib/base-path";
import {
  isProxyOffRoute,
  logInvalidProxyIdentity,
  proxyAuthEnabled,
  proxyHeaderName,
  proxyOffPageTarget,
  reportProxyAuthProblems,
  verifyProxyToken,
} from "./lib/proxy-auth";
import { assistantRoutes, discoveryRoutes, oauthRoutes } from "./routes/assistants";
import { authRoutes } from "./routes/auth";
import { byHandRoutes } from "./routes/by-hand";
import { setupStepRoutes } from "./routes/setup-steps";
import { googleRoutes } from "./routes/google";
import { isReportPath, REPORT_HEADERS } from "./lib/seller-report";
import { mcpRoutes } from "./routes/mcp";
import { formAnswerRoutes } from "./routes/forms";
import { liveTestRoutes } from "./routes/tests";
import { publicRoutes } from "./routes/public";
import { heatmapUploadRoutes } from "./routes/heatmaps";
import { replayUploadRoutes } from "./routes/replay";
import { setupRoutes } from "./routes/setup";
import { siteRoutes } from "./routes/sites";
import { stopEmailRoutes } from "./routes/stop-emails";
import { usageRoutes } from "./routes/usage";
import { isV1Path, v1BusyResponse, v1Routes } from "./routes/v1";
import { weeklyEmailRoutes } from "./routes/weekly-email";
import { STOP_PATH } from "./services/stop-emails";
import { SESSION_COOKIE, userFromSession } from "./services/auth";
import { userFromProxyIdentity } from "./services/proxy-users";

/** Host of an Origin header, or null for opaque origins ("null", sandboxed frames) and junk. */
function originHost(origin: string): string | null {
  try {
    return new URL(origin).host || null;
  } catch {
    return null;
  }
}

/**
 * Whether `origin` is the instance's own address, as set in PUBLIC_URL. A reverse proxy may forward a `Host` without
 * the port (nginx's `$host`), so on a port other than 80 or 443 the request's host never equals the browser's origin.
 */
function isPublicOrigin(origin: string, publicUrl: string | undefined): boolean {
  if (!publicUrl) return false;
  try {
    const own = new URL(publicUrl);
    return /^https?:$/.test(own.protocol) && new URL(origin).origin === own.origin;
  } catch {
    return false;
  }
}

export interface CreateAppOptions {
  /** Serves the dashboard and tracking script (Node). On Cloudflare, Workers Static Assets do this. */
  staticHandler?: MiddlewareHandler<AppEnv>;
}

const UNAUTHENTICATED_PREFIXES = ["/api/events", "/api/event", "/api/webhooks/", "/api/share/", "/api/favicon/", "/api/v1", "/api/health", "/api/setup/", "/api/oauth/", STOP_PATH];

/** Largest request body accepted anywhere (webhooks, API, dashboard). */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function createApp(resolveRuntime: (c: Context) => Runtime | Promise<Runtime>, options: CreateAppOptions = {}) {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    if (err instanceof DatabaseBusyError) {
      // Temporary: the dashboard waits Retry-After and asks again.
      console.warn("[openrev]", c.req.method, c.req.path, err.message);
      // The migration check runs here, before /api/v1's own routes: answer in that API's error format.
      if (isV1Path(c.req.path)) return v1BusyResponse(c, err);
      return c.json({ error: "The database is busy. Try again in a few seconds." }, 503, { "Retry-After": String(err.retryAfter) });
    }
    console.error("[openrev]", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  // Basic hardening for every response (dashboard assets on Cloudflare get the same from _headers). Public share
  // pages may be embedded in other sites, so only they can be framed.
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("X-Frame-Options", c.req.path.startsWith("/share/") ? undefined : "DENY");
    if (isReportPath(c.req.path)) for (const [name, value] of Object.entries(REPORT_HEADERS)) c.header(name, value);
    // Redirects to a path on this server keep the prefix the request came in under (lib/base-path.ts).
    const location = c.res.headers.get("location");
    const basePath = c.get("basePath");
    if (location && basePath) c.header("Location", prefixLocation(location, basePath));
  });

  app.use("*", async (c, next) => {
    const rt = await resolveRuntime(c);
    c.set("rt", rt);
    c.set("basePath", requestBasePath(c.req.header("x-forwarded-prefix"), rt.config));
    c.set("user", null);
    c.set("apiKey", null);
    c.set("isPublic", false);
    c.set("canSeeRevenue", false);
    if (rt.config.proxyAuth) reportProxyAuthProblems(rt.config);
    const path = c.req.path;
    if (path.startsWith("/api") || path.startsWith("/mcp")) {
      const check = () => ensureMigrated(rt.db, rt.dbKey ?? rt.db);
      if (path === "/api/events" || path === "/api/event") {
        // Nobody sends an event again (routes/public.ts), so it waits for a busy database here too.
        c.set("arrivedAt", Date.now());
        const ready = whileBusy(check);
        rt.waitUntil(ready.catch(() => {}));
        await ready;
      } else await check();
    }
    await next();
  });

  // With proxy sign-in, loading one of OpenRev's own sign-in pages (/login, /signup...) goes to the proxy's login page.
  app.use("*", async (c, next) => {
    const config = c.get("rt").config;
    if (proxyAuthEnabled(config) && (c.req.method === "GET" || c.req.method === "HEAD")) {
      const target = proxyOffPageTarget(c.req.path, config, publicUrl(c));
      if (target === "not-found") return c.text("Not found", 404);
      if (target) return c.redirect(target, 302);
    }
    await next();
  });

  // Cap request bodies before they're buffered (events have a tighter limit in publicRoutes).
  app.use("*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "Request body too large" }, 413) }));

  app.get("/api/health", (c) => c.json({ ok: true, version: VERSION, platform: c.get("rt").platform }));

  app.route("/", publicRoutes());
  app.route("/", replayUploadRoutes());
  app.route("/", formAnswerRoutes());
  app.route("/", liveTestRoutes());
  app.route("/", heatmapUploadRoutes());
  app.route("/api/v1", v1Routes());
  app.route("/mcp", mcpRoutes());
  app.route("/api/oauth", oauthRoutes());
  app.route("/.well-known", discoveryRoutes());
  app.route(STOP_PATH, stopEmailRoutes());

  // Dashboard session auth + CSRF protection for cookie-authenticated requests.
  app.use("/api/*", async (c, next) => {
    const path = c.req.path;
    const rt = c.get("rt");
    const proxyAuth = proxyAuthEnabled(rt.config);
    // With proxy sign-in, OpenRev's own sign-in, password and invitation routes don't exist.
    if (proxyAuth && isProxyOffRoute(path)) return c.json({ error: "Not found" }, 404);
    if (UNAUTHENTICATED_PREFIXES.some((p) => path.startsWith(p))) return next();
    // Only the dashboard's own code and people opening a link need these. A picture, style or font is never one: a
    // recording (anyone can send one) could ask for it with the sign-in of whoever watches. Browsers say so over HTTPS.
    const dest = c.req.header("sec-fetch-dest");
    if (dest && dest !== "empty" && dest !== "document") return c.json({ error: "This address can't be loaded as part of a page" }, 403);
    if (proxyAuth) {
      // The signed identity from the proxy is the only sign-in: the session cookie is ignored. A token that fails any
      // check counts as no token, and nothing from it is logged or sent back.
      const cfg = rt.config.proxyAuth!;
      const token = c.req.header(proxyHeaderName(cfg));
      if (token) {
        const identity = await verifyProxyToken(token, cfg);
        if (identity) c.set("user", await userFromProxyIdentity(rt.db, identity));
        else logInvalidProxyIdentity();
      }
    } else {
      const token = getCookie(c, SESSION_COOKIE);
      if (token) c.set("user", await userFromSession(rt.db, token));
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin) {
        const host = c.req.header("x-forwarded-host") ?? new URL(c.req.url).host;
        if (originHost(origin) !== host && !isPublicOrigin(origin, rt.config.publicUrl)) return c.json({ error: "Cross-origin request blocked" }, 403);
      }
    }
    await next();
  });

  app.route("/api", setupRoutes());
  app.route("/api", authRoutes());
  app.route("/api", siteRoutes());
  app.route("/api/assistants", assistantRoutes());
  app.route("/api", googleRoutes());
  app.route("/api", byHandRoutes());
  app.route("/api", setupStepRoutes());
  app.route("/api", weeklyEmailRoutes());
  app.route("/api", usageRoutes());
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  if (options.staticHandler) app.use("*", options.staticHandler);
  return app;
}
