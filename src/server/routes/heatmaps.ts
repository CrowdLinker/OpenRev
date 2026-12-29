import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "../context";
import { RateLimiter } from "../lib/rate-limit";
import { addPicture, deletePicture, readPicture, type Device } from "../services/heat-pictures";
import { addView, heatmap, heatPages, heatRules, type ViewInput } from "../services/heatmap";
import { MAX_PART_BYTES, replaySettings } from "../services/replay";
import type { Site } from "../services/sites";
import { buildStatsQuery, fail, siteForUser } from "./helpers";
import { optedOut, requestMeta } from "./public";
import { cors, demoViewer, watcher } from "./replay";

/** Page views and pictures per address. An office behind one address stays well under it. */
const SENDS = 600;
const sends = new RateLimiter(10 * 60_000);

/** Where script.heatmap.js sends what a page view did, and the recorder a picture of the page. Public, like /api/events. */
export function heatmapUploadRoutes() {
  const app = new Hono<AppEnv>();
  const limit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ ok: false, reason: "too_large" }, 413, cors) });
  const busy = (ip: string | null | undefined) => {
    const key = ip ?? "";
    if (sends.limited(key, SENDS)) return true;
    sends.record(key);
    return false;
  };

  app.options("/api/heat", (c) => c.body(null, 204, cors));
  app.options("/api/heat/:id", (c) => c.body(null, 204, cors));

  app.post("/api/heat", limit(64 * 1024), async (c) => {
    let body: ViewInput | null = null;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      /* refused below */
    }
    if (!body || typeof body !== "object") return c.json({ ok: false, reason: "invalid" }, 400, cors);
    const meta = await requestMeta(c);
    if (busy(meta.ip)) return c.json({ ok: false, reason: "busy" }, 429, cors);
    const who = { ...meta, optedOut: optedOut(c) };
    // First the file asks what to leave out, then it sends what a page view did.
    return c.json(body.view === undefined ? await heatRules(c.get("rt"), body, who) : await addView(c.get("rt"), body, who), 202, cors);
  });

  app.post("/api/heat/:id", limit(MAX_PART_BYTES), async (c) => {
    if (optedOut(c)) return c.json({ ok: false }, 202, cors);
    if (busy((await requestMeta(c)).ip)) return c.json({ ok: false }, 429, cors);
    const ok = await addPicture(c.get("rt"), c.req.param("id"), new Uint8Array(await c.req.arrayBuffer())).catch((err) => {
      console.error("[openrev] storing a page's picture:", err);
      return null;
    });
    return c.json({ ok: !!ok }, ok === null ? 503 : 202, cors);
  });

  return app;
}

const DEVICES = ["desktop", "mobile", "tablet"];

/** Reading heatmaps, for whoever `access` lets in (`file`: it's about a picture's file). */
function readRoutes(app: Hono<AppEnv>, access: (c: Context<AppEnv>, file?: boolean) => Promise<{ site: Site; canSeeRevenue: boolean }>) {
  app.get("/", async (c) => {
    const { site, canSeeRevenue } = await access(c);
    const { db, config } = c.get("rt");
    const query = c.req.query();
    const { range } = await buildStatsQuery(db, site, query, { revenue: canSeeRevenue });
    const on = replaySettings(site.settings).heatmaps;
    if (!query.path) return c.json({ on, pages: await heatPages(db, site, range) });
    const map = await heatmap(db, site, query.path.slice(0, 2048), (DEVICES.includes(query.device) ? query.device : "desktop") as Device, range, config.retentionDays);
    // Who bought is revenue data.
    const sum = <T extends { buyers: number; others: number }>({ buyers, others, ...rest }: T) => ({ ...rest, all: buyers + others, ...(canSeeRevenue ? { buyers } : {}) });
    return c.json({ on, ...map, views: sum(map.views), depth: map.depth.map(sum), places: map.places.map(sum) });
  });

  app.get("/pictures/:id", async (c) => {
    const { site } = await access(c, true);
    const data = await readPicture(c.get("rt"), site, c.req.param("id"));
    if (!data) fail(404, "This picture was deleted");
    // Hostile input: never shown as a page, only read by the dashboard's own code.
    return c.body(data as Uint8Array<ArrayBuffer>, 200, { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment", "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff" });
  });
}

/** Heatmaps, under /api/sites/:siteId/heatmaps. The pictures come from visits: who may watch recordings sees them. */
export function heatmapRoutes() {
  const app = new Hono<AppEnv>();
  readRoutes(app, (c) => watcher(c, "see heatmaps"));

  app.delete("/pictures/:id", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId") ?? "", "admin");
    if (!(await deletePicture(c.get("rt").db, site.id, c.req.param("id")))) fail(404, "This picture was deleted");
    return c.json({ ok: true });
  });

  return app;
}

/** Heatmaps on a demo instance's share link, under /api/share/:token/heatmaps. Reads only. */
export function sharedHeatmapRoutes() {
  const app = new Hono<AppEnv>();
  readRoutes(app, async (c, file) => demoViewer(c, "heatmaps", file));
  return app;
}
