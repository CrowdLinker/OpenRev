import type { Runtime } from "../context";
import type { Database, SqlValue, Statement } from "../db/types";
import { isValidClientId } from "../lib/ids";
import { RateLimiter } from "../lib/rate-limit";
import { SPEED_METRICS, speedColumn, speedValue } from "../lib/speed";
import { startOfLocalDay } from "../lib/time";
import { normalizePath, type IngestResult } from "./ingest";
import { invalidateSite, type Site } from "./sites";

/** What one page of a visit measured, as script.speed.js sends it. Times in ms; anything the browser can't measure is missing. */
export interface SpeedPage {
  href?: unknown;
  /** How long ago it was viewed, in ms. */
  age?: unknown;
  /** The back/forward cache brought it back: a new load without a pageview of its own. */
  restored?: unknown;
  lcp?: unknown;
  inp?: unknown;
  cls?: unknown;
  fcp?: unknown;
  ttfb?: unknown;
}

/** Pages per request: a visit to a single-page app can view many before its tab is hidden. */
const MAX_PAGES = 10;
/** In half an hour, one visit may send this many requests, and count this many loads of a page. Any script on the page can send them, so this keeps one visit from outweighing the others. */
const MAX_REQUESTS = 60;
const requests = new RateLimiter(30 * 60_000, 10_000);
const MAX_LOADS = 5;
const loads = new RateLimiter(30 * 60_000, 20_000);
/** How far a measurement's age may be from its pageview: clocks can stop while a computer sleeps. */
const MAX_OFF_MS = 30 * 60_000;
/** A busy website measures about this many pageviews a day: enough for its percentiles, and it bounds what's written. */
export const SPEED_DAILY_TARGET = 2000;
/** How long the counters are kept: a year, and the month to compare it with. */
const KEEP_MS = 400 * 86_400_000;

/**
 * Whether a visit's pages are measured. The visit's id decides, so all of its pages are or none is, and a visit with
 * many pages isn't more likely to be picked.
 */
export function speedSampled(site: Site, sessionId: unknown): boolean {
  const rate = site.speed_rate ?? 1;
  if (!site.settings.speed || rate <= 0) return false;
  if (rate >= 1) return true;
  if (typeof sessionId !== "string") return false;
  // FNV-1a, with a final mix so that similar ids spread out.
  let h = 0x811c9dc5;
  for (const ch of sessionId) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return ((h ^ (h >>> 13)) >>> 0) / 2 ** 32 < rate;
}

/**
 * A visit's pageviews, the latest first. The website is checked on the session, and COALESCE hides the event type, to
 * keep SQLite on the events_session index: on (site_id, type, ts) it would read every pageview of the website.
 */
export const SPEED_VIEWS = `SELECT e.id, e.ts, e.path, e.lcp, s.device, s.country, s.browser FROM events e JOIN sessions s ON s.id = e.session_id
  WHERE e.session_id = ? AND s.site_id = ? AND COALESCE(e.type, '') = 'pageview' ORDER BY e.ts DESC LIMIT 200`;

/**
 * Counts what a visit's pages measured. Only for pages OpenRev has a pageview of in this visit, so nothing else can add
 * rows. The device, country and browser are the visit's own.
 */
export async function recordSpeed(rt: Runtime, site: Site, body: { sessionId?: string | null; pages?: unknown; hash?: boolean }, now = Date.now()): Promise<IngestResult> {
  if (!site.settings.speed) return { ok: false, reason: "speed_off" };
  const { sessionId } = body;
  const pages = (Array.isArray(body.pages) ? body.pages : []).filter((p): p is SpeedPage => !!p && typeof p === "object").slice(0, MAX_PAGES);
  if (!isValidClientId(sessionId) || !pages.length) return { ok: false, reason: "invalid_speed" };
  // The tracker only measures the visits it was told to; anything else that sends measurements isn't the tracker.
  if (!speedSampled(site, sessionId)) return { ok: false, reason: "not_measured" };
  const visit = `${site.id} ${sessionId}`;
  if (requests.limited(visit, MAX_REQUESTS)) return { ok: false, reason: "too_many" };
  requests.record(visit);

  const views = await rt.db.all<{ id: string; ts: number; path: string; lcp: number | null; device: string | null; country: string | null; browser: string | null }>(SPEED_VIEWS, [sessionId, site.id]);
  const statements: Statement[] = [];
  const rows = new Map<string, { key: SqlValue[]; add: Map<string, number> }>();
  const lcps = new Map<string, number>();
  let full = false;
  for (const page of pages) {
    let path: string;
    try {
      path = normalizePath(new URL(String(page.href)), !!body.hash);
    } catch {
      continue;
    }
    // The visit can have viewed the page more than once, also in two tabs: this is about the view that long ago.
    const viewed = now - (typeof page.age === "number" && page.age > 0 ? page.age : 0);
    const off = (v: { ts: number }) => Math.abs(Number(v.ts) - viewed);
    const view = views.filter((v) => v.path === path).sort((a, b) => off(a) - off(b))[0];
    // Far from any view of the visit: it was measured in another one.
    if (!view || (!page.restored && off(view) > MAX_OFF_MS)) continue;
    const columns = SPEED_METRICS.map((m) => speedColumn(m, page[m])).filter((c) => c !== null);
    if (!columns.length) continue;
    const load = `${visit} ${path}`;
    if (loads.limited(load, MAX_LOADS)) {
      full = true;
      continue;
    }
    loads.record(load);
    const ts = startOfLocalDay(site.timezone, now);
    for (const [dim, value] of [["page", path], ["country", view.country ?? ""], ["browser", view.browser ?? ""]]) {
      const key = [site.id, dim, ts, value, view.device ?? ""];
      const id = JSON.stringify(key);
      const row = rows.get(id) ?? { key, add: new Map<string, number>() };
      for (const c of columns) row.add.set(c, (row.add.get(c) ?? 0) + 1);
      rows.set(id, row);
    }
    // Coming back with the back button is a new load, but not the one the visitor waited for.
    const lcp = speedValue("lcp", page.lcp);
    if (lcp !== null && !page.restored && view.lcp === null && !lcps.has(view.id)) lcps.set(view.id, lcp);
  }
  if (!rows.size) return { ok: false, reason: full ? "too_many" : "unknown_page" };
  // Always in the same order, so two requests can't each hold a row the other one waits for.
  for (const [id, lcp] of [...lcps].sort(([a], [b]) => (a < b ? -1 : 1))) {
    statements.push({ sql: "UPDATE events SET lcp = ? WHERE id = ? AND site_id = ?", params: [lcp, id, site.id] });
  }
  for (const [, { key, add }] of [...rows].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const columns = [...add.keys()];
    statements.push({
      sql: `INSERT INTO speed_stats (site_id, dim, ts, value, device, ${columns.join(", ")}) VALUES (?, ?, ?, ?, ?${", ?".repeat(columns.length)})
            ON CONFLICT (site_id, dim, ts, value, device) DO UPDATE SET ${columns.map((c) => `${c} = speed_stats.${c} + excluded.${c}`).join(", ")}`,
      params: [...key, ...add.values()],
    });
  }
  await rt.db.batch(statements);
  return { ok: true, visitorId: "", sessionId };
}

/** The share of visits to measure for a day with this many pageviews. */
export function speedRate(pageviews: number): number {
  return pageviews <= SPEED_DAILY_TARGET ? 1 : Math.round((SPEED_DAILY_TARGET / pageviews) * 10_000) / 10_000;
}

const SITES_PER_READ = 50;

/**
 * Sets the share of visits measured on each website that measures speed, or on just one, from its pageviews: those of
 * the last day, or of the last 3 hours at that pace when that's more, so a sudden rush of visitors is noticed too.
 */
export async function updateSpeedRates(db: Database, now = Date.now(), only?: string): Promise<void> {
  const sites = await db.all<{ id: string; speed_rate: number | null }>(
    `SELECT id, speed_rate FROM sites WHERE settings LIKE '%"speed":true%'${only ? " AND id = ?" : ""} ORDER BY id`,
    only ? [only] : [],
  );
  for (let i = 0; i < sites.length; i += SITES_PER_READ) {
    const part = sites.slice(i, i + SITES_PER_READ);
    const counts = await db.all<{ site_id: string; day: number; recent: number }>(
      `SELECT site_id, COUNT(*) AS day, SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS recent FROM events
       WHERE site_id IN (${part.map(() => "?").join(", ")}) AND type = 'pageview' AND ts >= ? GROUP BY site_id`,
      [now - 3 * 3_600_000, ...part.map((s) => s.id), now - 86_400_000],
    );
    const pace = new Map(counts.map((c) => [c.site_id, Math.max(Number(c.day), Number(c.recent) * 8)]));
    const updates: Statement[] = [];
    for (const s of part) {
      const rate = speedRate(pace.get(s.id) ?? 0);
      const old = s.speed_rate ?? 1;
      // Small changes aren't worth a write.
      if (rate === old || (rate < 1 && Math.abs(rate / old - 1) < 0.1)) continue;
      updates.push({ sql: "UPDATE sites SET speed_rate = ? WHERE id = ?", params: [rate, s.id] });
      invalidateSite(s.id);
    }
    if (updates.length) await db.batch(updates);
  }
}

/** Deletes counters older than 13 months. */
export function deleteOldSpeed(db: Database, now = Date.now()) {
  // Every part of the key before `ts` is given, so this reads only the rows it deletes.
  return db.run("DELETE FROM speed_stats WHERE site_id IN (SELECT id FROM sites) AND dim IN ('page', 'country', 'browser') AND ts < ?", [now - KEEP_MS]);
}
