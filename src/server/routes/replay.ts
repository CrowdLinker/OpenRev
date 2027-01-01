import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getClientIpInfo, type AppEnv } from "../context";
import { RateLimiter } from "../lib/rate-limit";
import {
  addPart,
  changeReplaySettings,
  deleteAllRecordings,
  deleteRecording,
  MAX_PART_BYTES,
  mayWatch,
  readPart,
  REPLAY_DEFAULTS,
  REPLAY_MAX,
  replaySettings,
  replayUsage,
  startRecording,
  type StartInput,
} from "../services/replay";
import { listRecordings, PAGE, recordingDetails, SHOWS, type RecordingFilter } from "../services/recordings";
import { getSite, invalidateSite, parseSettings, sharedSections, type Site } from "../services/sites";
import type { FunnelStep } from "../services/stats";
import { buildStatsQuery, fail, readJson, siteForUser } from "./helpers";
import { deleteOutdatedPictures } from "../services/heat-pictures";
import { optedOut, requestMeta } from "./public";

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

/** Page loads that ask to be recorded, per address. An office behind one address stays well under it. */
const STARTS = 600;
const starts = new RateLimiter(10 * 60_000);

/** Where the recorder in a visitor's browser sends recordings. Public, like /api/events. */
export function replayUploadRoutes() {
  const app = new Hono<AppEnv>();
  const limit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ ok: false, reason: "too_large" }, 413, cors) });

  app.options("/api/replay", (c) => c.body(null, 204, cors));
  app.options("/api/replay/:id", (c) => c.body(null, 204, cors));

  app.post("/api/replay", limit(8 * 1024), async (c) => {
    let body: StartInput | null = null;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      /* refused below */
    }
    if (!body || typeof body !== "object") return c.json({ ok: false, reason: "invalid" }, 400, cors);
    const meta = await requestMeta(c);
    const key = meta.ip ?? "";
    if (starts.limited(key, STARTS)) return c.json({ ok: false, reason: "busy" }, 429, cors);
    starts.record(key);
    const result = await startRecording(c.get("rt"), body, { ...meta, optedOut: optedOut(c) });
    return c.json(result, 200, cors);
  });

  app.post("/api/replay/:id", limit(MAX_PART_BYTES), async (c) => {
    if (optedOut(c)) return c.json({ ok: false, stop: true }, 202, cors);
    const count = (name: string) => Math.max(0, Math.min(1000, Math.floor(Number(c.req.query(name))) || 0));
    const result = await addPart(c.get("rt"), c.req.param("id"), new Uint8Array(await c.req.arrayBuffer()), {
      pages: count("p"),
      clicks: count("c"),
      errors: count("e"),
      rage: count("r"),
      dead: count("d"),
    }).catch((err) => {
      console.error("[openrev] storing a recording:", err);
      return "failed" as const;
    });
    // The part is lost, the visit isn't: the recorder goes on with the next one.
    if (result === "failed") return c.json({ ok: false }, 503, cors);
    if (result === "invalid") return c.json({ ok: false, stop: true }, 400, cors);
    return c.json(result === "ok" ? { ok: true } : { ok: false, stop: true }, 202, cors);
  });

  return app;
}

const siteId = (c: Context<AppEnv>) => c.req.param("siteId")!;

/**
 * Owners and admins can watch, viewers only when the owner lets them. Share links and API keys never can. A phone that may
 * has its own addresses (watch-api.ts).
 */
export async function watcher(c: Context<AppEnv>, what = "watch recordings") {
  if (c.get("apiKey")) fail(403, `You can't ${what} with an API key`);
  const access = await siteForUser(c, siteId(c));
  if (!mayWatch(access.role, access.site)) fail(403, `Only owners and admins can ${what} of this website`);
  // Recordings show people: nothing between the server and the browser keeps them.
  c.header("Cache-Control", "no-store");
  return access;
}

interface Watcher {
  site: Site;
  canSeeRevenue: boolean;
  canDelete: boolean;
  /** Sees who the visitors are. */
  people: boolean;
  /** Opening the list may bring the marks of the latest visits up to date. */
  mark: boolean;
}

const nameless = (row: Record<string, unknown>) => ({ ...row, visitor_name: null, visitor_email: null });

/** A part as the visitor's browser sent it. Hostile: only a file to download, never a page. */
export async function partFile(c: Context<AppEnv>, site: Site, id: string, part: number) {
  const { db } = c.get("rt");
  const row = await db.first<{ parts: number }>("SELECT parts FROM replay_recordings WHERE id = ? AND site_id = ? AND deleted_at IS NULL", [id, site.id]);
  if (!row || !Number.isInteger(part) || part < 1 || part > Number(row.parts)) fail(404, "Part not found");
  const data = await readPart(c.get("rt"), site.id, id, part);
  if (!data) fail(404, "Part not found");
  return hostileFile(c, data);
}

/** What a visitor's browser sent, for the code that makes it safe to show. */
export const hostileFile = (c: Context<AppEnv>, data: Uint8Array) =>
  c.body(data as Uint8Array<ArrayBuffer>, 200, {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  });

/** Finding and playing recordings, for whoever `access` lets in (`file`: it's about one of their files). */
function readRoutes(app: Hono<AppEnv>, access: (c: Context<AppEnv>, file?: boolean) => Promise<Watcher>) {
  app.get("/recordings", async (c) => {
    const { site, canSeeRevenue, people, mark } = await access(c);
    const { db } = c.get("rt");
    const query = c.req.query();
    const show = SHOWS.find((s) => s === query.show) ?? "all";
    if (!canSeeRevenue && (show === "paid" || show === "left" || query.payment)) fail(403, "Revenue is hidden for you, and who paid with it");
    const filter: RecordingFilter = { show, goal: query.goal, page: query.page, visitor: query.visitor, session: query.session, payment: query.payment, device: query.on };
    if (query.funnel) {
      const row = await db.first<{ steps: string }>("SELECT steps FROM funnels WHERE id = ? AND site_id = ?", [query.funnel, site.id]);
      if (!row) fail(404, "Funnel not found");
      filter.funnel = { steps: JSON.parse(row.steps) as FunnelStep[], step: Math.max(0, Math.floor(Number(query.step)) || 0), left: query.left === "1" };
    }
    const q = await buildStatsQuery(db, site, query, { revenue: canSeeRevenue, hideEmails: !people });
    const whole = (value: string | undefined) => Math.max(0, Math.floor(Number(value)) || 0);
    const result = await listRecordings(db, q, filter, { revenue: canSeeRevenue, offset: whole(query.offset), limit: Math.min(whole(query.limit) || PAGE, 200), mark });
    if (!result) fail(400, "This funnel has no such step");
    if (result === "too_many") fail(400, "Too many filters for a funnel this long. Remove some.");
    return c.json({ currency: site.currency, ...result, recordings: result.recordings.map((r) => (people ? r : nameless(r))) });
  });

  app.get("/recordings/:id", async (c) => {
    const { site, canSeeRevenue, canDelete, people } = await access(c);
    const recording = await recordingDetails(c.get("rt").db, site, c.req.param("id"), canSeeRevenue);
    if (!recording) fail(404, "Recording not found. It may have been deleted since.");
    return c.json({ currency: site.currency, canDelete, ...recording, recording: people ? recording.recording : nameless(recording.recording) });
  });

  app.get("/recordings/:id/parts/:part", async (c) => {
    const { site } = await access(c, true);
    return partFile(c, site, c.req.param("id"), Number(c.req.param("part")));
  });
}

/** Replay settings and deleting recordings, under /api/sites/:siteId/replay. */
export function replayRoutes() {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    const { replay, db, platform } = c.get("rt");
    return c.json({
      // What a deployment without storage needs depends on where it runs.
      storage: { ready: !!replay?.store, kind: replay?.kind ?? null, problem: replay?.problem ?? null, platform },
      settings: replaySettings(site.settings),
      defaults: REPLAY_DEFAULTS,
      max: REPLAY_MAX,
      usage: await replayUsage(db, site, undefined, replay?.monthlyMax),
    });
  });

  app.patch("/", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    const { db, replay } = c.get("rt");
    const body = await readJson(c);
    // Written only over the settings that were read, so that a change saved meanwhile isn't lost.
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = ?", [site.id]);
      if (!stored) fail(404, "Website not found");
      const current = parseSettings(stored.settings);
      const before = replaySettings(current);
      const next = changeReplaySettings(before, body);
      if ("error" in next) fail(400, next.error);
      if ((body.enabled === true || body.heatmaps === true) && !replay?.store) {
        fail(409, replay?.problem ? `Session replay needs storage for recordings: ${replay.problem}` : "Session replay needs storage for recordings. The session replay guide says how to set it up.");
      }
      const update = await db.run("UPDATE sites SET settings = ? WHERE id = ? AND settings = ?", [JSON.stringify({ ...current, replay: next }), site.id, stored.settings]);
      if (!update.changes) continue;
      invalidateSite(site.id);
      const saved = (await getSite(db, site.id))!;
      await deleteOutdatedPictures(db, saved);
      return c.json({ settings: next, usage: await replayUsage(db, saved, undefined, replay?.monthlyMax) });
    }
    fail(409, "The settings changed while saving. Reload and try again.");
  });

  readRoutes(app, async (c) => {
    const { site, role, canSeeRevenue } = await watcher(c);
    return { site, canSeeRevenue, canDelete: role !== "viewer", people: true, mark: true };
  });

  app.delete("/recordings", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    return c.json({ deleted: await deleteAllRecordings(c.get("rt"), site.id) });
  });

  app.delete("/recordings/:id", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    if (!(await deleteRecording(c.get("rt"), site.id, c.req.param("id")))) fail(404, "Recording not found");
    return c.json({ ok: true });
  });

  return app;
}

/** Files per address in ten minutes that a share link gives. Someone who watches one recording after another stays under it. */
const FILES = 1200;
const files = new RateLimiter(10 * 60_000);

/**
 * Lets the viewer of a share link read recordings or heatmaps: on a demo instance (`DEMO_MODE`, made-up data) that shares
 * the tab, and nowhere else. On every other instance these addresses don't exist, whatever the website's settings say.
 */
export function demoViewer(c: Context<AppEnv>, tab: "recordings" | "heatmaps", file = false): { site: Site; canSeeRevenue: boolean; people: boolean } {
  const site = c.get("site");
  if (!c.get("isPublic") || !c.get("rt").config.demoMode) fail(404, "Not found");
  const tabs = sharedSections(site.settings, true);
  if (!tabs.includes(tab)) fail(403, "This public dashboard doesn't share this.");
  if (file) {
    const key = getClientIpInfo(c).ip ?? "";
    if (files.limited(key, FILES)) fail(429, "Too many requests. Try again in a few minutes.");
    files.record(key);
  }
  return { site, canSeeRevenue: c.get("canSeeRevenue"), people: tabs.includes("visitors") };
}

/** Watching recordings on a demo instance's share link, under /api/share/:token/replay. Reads only. */
export function sharedReplayRoutes() {
  const app = new Hono<AppEnv>();
  readRoutes(app, async (c, file) => ({ ...demoViewer(c, "recordings", file), canDelete: false, mark: false }));
  return app;
}
