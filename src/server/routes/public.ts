import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getClientIpInfo, getPeerIp, publicUrl, type AppEnv } from "../context";
import { DatabaseBusyError } from "../db/types";
import { whileBusy } from "../db/while-busy";
import { geoFromHeaders } from "../lib/geo";
import { uuid } from "../lib/ids";
import { cachedShareStats } from "../lib/share-cache";
import { BADGE_TTL_MS, badgeData, badgeSvg, isShareToken } from "../services/badge";
import { handleWebhook } from "../services/integrations";
import { ingestEvent, type IncomingEvent, type IngestResult, type RequestMeta } from "../services/ingest";
import { optionalFiles } from "../services/optional-files";
import { noteRefusal } from "../services/setup";
import { parseSite } from "../services/sites";
import { fail } from "./helpers";
import { postbackRoutes } from "./installs";
import { sharedHeatmapRoutes } from "./heatmaps";
import { sharedReplayRoutes } from "./replay";
import { numbersBadge, openNumbers } from "./public-numbers";
import { openReport } from "./seller-reports";
import { statsRoutes } from "./stats";

const MAX_EVENT_BYTES = 32 * 1024;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const RASTER_TYPES = new Set(["image/x-icon", "image/vnd.microsoft.icon", "image/png", "image/gif", "image/jpeg", "image/webp"]);

/** Do Not Track or Global Privacy Control. */
export const optedOut = (c: Context) => c.req.header("sec-gpc") === "1" || c.req.header("dnt") === "1";

/** The visitor's address, browser and place, as exclusion rules and visit counting use them. */
export async function requestMeta(c: Context<AppEnv>): Promise<RequestMeta> {
  const rt = c.get("rt");
  const { ip, proxied } = getClientIpInfo(c);
  const resolved = rt.geo ? await rt.geo(ip, c.req.raw, proxied) : null;
  const geo = resolved?.country ? resolved : geoFromHeaders(c.req.raw.headers, { proxied });
  return { ip, peer: getPeerIp(c), userAgent: c.req.header("user-agent") ?? "", geo };
}

/** The visit is counted by then: what else could be measured must not make that look like a failure. */
const noFiles = (err: unknown) => {
  console.error("[openrev] choosing the tracker's optional files:", err);
  return {};
};

export function publicRoutes() {
  const app = new Hono<AppEnv>();

  // ---- event collection (tracking script) -----------------------------------------

  const collect = async (c: Context<AppEnv>) => {
    const rt = c.get("rt");
    const text = await c.req.text();
    if (text.length > MAX_EVENT_BYTES) return c.json({ ok: false, reason: "payload_too_large" }, 413, corsHeaders);
    let body: IncomingEvent;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ ok: false, reason: "invalid_json" }, 400, corsHeaders);
    }
    const meta = await requestMeta(c);
    const arrival = { id: uuid(), at: c.get("arrivedAt") ?? Date.now() };
    // The page doesn't send it again, so a database that's busy for a moment must not lose the visit.
    const storing = whileBusy(() => ingestEvent(rt, body, meta, arrival));
    // On Workers this goes on when the visitor leaves meanwhile.
    rt.waitUntil(storing.catch(() => {}));
    let result: IngestResult;
    try {
      result = await storing;
    } catch (err) {
      if (!(err instanceof DatabaseBusyError)) throw err;
      console.warn("[openrev] An event was lost:", err.message);
      return c.json({ ok: false, reason: "busy" }, 503, { ...corsHeaders, "Retry-After": String(err.retryAfter) });
    }
    if (!result.ok) rt.waitUntil(noteRefusal(rt.db, body.websiteId, result.reason, body.href).catch(() => {}));
    return c.json(result.ok ? { ok: true, ...(await optionalFiles(rt, body, optedOut(c), c.req.header("user-agent")).catch(noFiles)) } : result, 202, corsHeaders);
  };

  const eventLimit = bodyLimit({ maxSize: MAX_EVENT_BYTES, onError: (c) => c.json({ ok: false, reason: "payload_too_large" }, 413, corsHeaders) });
  app.use("/api/events", eventLimit);
  app.use("/api/event", eventLimit);
  app.options("/api/events", (c) => c.body(null, 204, corsHeaders));
  app.post("/api/events", collect);
  // aliases (proxies, DataFast-style paths)
  app.options("/api/event", (c) => c.body(null, 204, corsHeaders));
  app.post("/api/event", collect);

  // ---- ad postbacks from iPhones ------------------------------------------------------

  app.route("/api/postbacks", postbackRoutes());

  // ---- payment provider webhooks ------------------------------------------------------

  app.post("/api/webhooks/:integrationId", async (c) => {
    const rt = c.get("rt");
    const rawBody = await c.req.text();
    const outcome = await handleWebhook(rt, c.req.param("integrationId"), {
      rawBody,
      headers: c.req.raw.headers,
      url: new URL(c.req.url),
      method: c.req.method,
    });
    return c.json(outcome.body, outcome.status as 200);
  });

  // ---- public share links -----------------------------------------------------------------

  app.use("/api/share/:token/*", async (c, next) => {
    const token = c.req.param("token") ?? "";
    if (!/^[a-z0-9]{10,40}$/.test(token)) fail(404, "Dashboard not found");
    const row = await c.get("rt").db.first("SELECT * FROM sites WHERE share_token = ?", [token]);
    if (!row) fail(404, "Dashboard not found");
    const site = parseSite(row as never);
    c.set("site", site);
    c.set("isPublic", true);
    // "Hide revenue on share links" only applies here: members follow their own "Can see revenue".
    c.set("canSeeRevenue", !site.settings.hideRevenue);
    // Share links are public and read-only: viewers of the same link share a briefly cached response (lib/share-cache.ts).
    return cachedShareStats(c, next, row);
  });
  app.route("/api/share/:token/stats", statsRoutes());
  // Only on a demo instance (DEMO_MODE): see demoViewer.
  app.route("/api/share/:token/replay", sharedReplayRoutes());
  app.route("/api/share/:token/heatmaps", sharedHeatmapRoutes());

  // ---- seller's report ------------------------------------------------------------------------------------

  app.post("/api/report/:token", openReport);

  // ---- public numbers (docs/features/public-numbers.md) ---------------------------------------------------

  app.get("/api/numbers/:token", openNumbers);
  app.get("/api/numbers/:token/badge.svg", numbersBadge);

  // ---- live badge, embedded on other sites (docs/features/live-badge.md) --------------------------------

  const badgeHeaders = { "Access-Control-Allow-Origin": "*", "Cache-Control": `public, max-age=${BADGE_TTL_MS / 1000}` };

  app.get("/api/badge/:token", async (c) => {
    const token = c.req.param("token");
    const data = isShareToken(token) ? await badgeData(c.get("rt").db, token) : null;
    if (!data) return c.json({ error: "Badge not found" }, 404, badgeHeaders);
    // The public dashboard the badge links to. The badge's script can be served from another base (TRACKER_URL).
    return c.json({ ...data, url: `${publicUrl(c)}/share/${token}` }, 200, badgeHeaders);
  });

  app.get("/api/badge/:token/badge.svg", async (c) => {
    const token = c.req.param("token");
    const data = isShareToken(token) ? await badgeData(c.get("rt").db, token) : null;
    if (!data) return c.text("Badge not found", 404, badgeHeaders);
    return c.body(badgeSvg(data, c.req.query("theme") === "dark" ? "dark" : "light"), 200, {
      ...badgeHeaders,
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    });
  });

  // ---- favicons for referrers (proxied so visitors' browsers don't call third parties) ----------

  // No icon is a normal answer, not an error: 204 keeps the dashboard's network tab and console clean (a 404 shows in
  // red on every load, e.g. for the made-up domains of a demo instance), and an empty body still fires the <img>'s
  // error event, so the dashboard shows its globe instead. A definitive miss is cached a day so it isn't asked for
  // again. A temporary failure of the icon service is cached for 5 minutes only: the icon shows soon after the service
  // recovers, and a rate-limited service isn't asked again for every referrer on every dashboard load.
  const noIcon = (c: Context<AppEnv>, temporary = false) =>
    c.body(null, 204, { "Cache-Control": temporary ? "public, max-age=300" : "public, max-age=86400" });

  app.get("/api/favicon/:domain", async (c) => {
    const domain = c.req.param("domain").toLowerCase();
    if (!/^[a-z0-9.-]{3,253}$/.test(domain)) return noIcon(c);
    try {
      const res = await fetch(`https://icons.duckduckgo.com/ip3/${domain}.ico`, { headers: { "User-Agent": "OpenRev" } });
      if (!res.ok || !res.body) {
        // Releases the connection now instead of when the unread body is collected.
        await res.body?.cancel().catch(() => {});
        return noIcon(c, res.status >= 500 || res.status === 408 || res.status === 429);
      }
      // Served from our origin, so never trust the upstream type: raster images only, no sniffing, no scripts.
      const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
      return new Response(res.body, {
        headers: {
          "Content-Type": RASTER_TYPES.has(type) ? type : "image/x-icon",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Cache-Control": "public, max-age=604800, immutable",
        },
      });
    } catch {
      // The icon service couldn't be reached: tried again after 5 minutes.
      return noIcon(c, true);
    }
  });

  return app;
}
