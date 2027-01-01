import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv, Runtime } from "../context";
import { withoutPeople } from "../lib/link-privacy";
import { RateLimiter } from "../lib/rate-limit";
import { addPicture, deletePicture, readPicture, type Device } from "../services/heat-pictures";
import { addView, heatAnswer, heatPagesAnswer, heatRules, heatTotals, pageId, type ViewInput } from "../services/heatmap";
import { MAX_PART_BYTES, mayWatch } from "../services/replay";
import type { Role, Site } from "../services/sites";
import { buildStatsQuery, fail, rangeInfo, siteForUser } from "./helpers";
import { optedOut, requestMeta } from "./public";
import { cors, demoViewer, hostileFile, watcher } from "./replay";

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

export const DEVICES = ["desktop", "mobile", "tablet"];

/** Reading heatmaps, for whoever `access` lets in (`file`: it's about a picture's file). */
function readRoutes(app: Hono<AppEnv>, access: (c: Context<AppEnv>, file?: boolean) => Promise<{ site: Site; canSeeRevenue: boolean }>) {
  app.get("/", async (c) => {
    const { site, canSeeRevenue } = await access(c);
    const rt = c.get("rt");
    const query = c.req.query();
    const { range } = await buildStatsQuery(rt.db, site, query, { revenue: canSeeRevenue });
    if (!query.path) return c.json(await heatPagesAnswer(rt, site, range));
    const device = (DEVICES.includes(query.device) ? query.device : "desktop") as Device;
    return c.json(await heatAnswer(rt, site, { range, path: query.path, device, revenue: canSeeRevenue }));
  });

  app.get("/pictures/:id", async (c) => {
    const { site } = await access(c, true);
    const data = await readPicture(c.get("rt"), site, c.req.param("id"));
    if (!data) fail(404, "This picture was deleted");
    return hostileFile(c, data);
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

/** Why a key gets no heatmap totals: its user is a viewer, and viewers aren't let in. */
const TOTALS_CLOSED = "Only owners and admins can see heatmaps of this website. They can let viewers in under Settings → Session replay.";

/**
 * The totals of heatmaps for an API key or an assistant: the same people as in the dashboard. Not through `watcher`, which
 * refuses every key: recordings and pictures stay closed to them, but for a phone that may (watch-api.ts).
 */
export async function totalsFor(rt: Runtime, who: { site: Site; role: Role; canSeeRevenue: boolean }, ask: Record<"period" | "from" | "to" | "path" | "device", string | undefined>) {
  const { site, role, canSeeRevenue } = who;
  if (!mayWatch(role, site)) fail(403, TOTALS_CLOSED);
  if (ask.device && !DEVICES.includes(ask.device)) fail(400, `Unknown device. Use ${DEVICES.join(", ")}.`);
  const { period, from, to } = ask;
  const q = await buildStatsQuery(rt.db, site, { period, from, to }, { revenue: canSeeRevenue });
  // The totals are kept apart from the visits, so nothing limits the range as for other reports.
  return { range: rangeInfo(q, "payments"), totals: await heatTotals(rt, site, { range: q.range, path: ask.path, device: (ask.device || "desktop") as Device, revenue: canSeeRevenue }) };
}

/** Addresses without email addresses in them, so each page in the list has an `id` to ask for it by. */
async function forPhone(rt: Runtime, site: Site, totals: Awaited<ReturnType<typeof heatTotals>>) {
  if (!("pages" in totals)) return { ...totals, path: withoutPeople(totals.path) };
  return { ...totals, pages: await Promise.all(totals.pages.map(async (page) => ({ id: await pageId(rt, site, page.path), ...page, path: withoutPeople(page.path) }))) };
}

/** Heatmap totals in the public API. */
export function addV1HeatRoutes(
  app: Hono<AppEnv>,
  { member, ok }: { member: (c: Context<AppEnv>) => Promise<{ site: Site; role: Role; canSeeRevenue: boolean }>; ok: (c: Context<AppEnv>, data: unknown, extra?: Record<string, unknown>) => Response },
) {
  app.get("/heatmaps", async (c) => {
    const who = await member(c);
    const get = (name: string) => c.req.query(name);
    const { range, totals } = await totalsFor(c.get("rt"), who, { period: get("period"), from: get("from"), to: get("to"), path: get("path"), device: get("device") });
    // A phone that may show recordings never says who somebody is, also not in a page's address (watch-api.ts).
    return ok(c, c.get("apiKey")?.rights?.includes("recordings") ? await forPhone(c.get("rt"), who.site, totals) : totals, { range });
  });
}
