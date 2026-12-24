import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { uuid } from "../lib/ids";
import type { Site } from "./sites";

/**
 * The pictures heatmaps are drawn on: a page's HTML and styles as the recorder sees them, with the same things hidden
 * (src/tracker/mask.ts), one per page and kind of device. A visit is asked for one when a page has none, or an old one.
 * Like recordings they're files in object storage, and hostile input. The database has a row for each.
 */

const DAY = 86_400_000;
/** A page's picture is renewed after two weeks. */
const PICTURE_MS = 14 * DAY;
const PICTURES_PER_DAY = 100;
const PICTURES_PER_VISIT = 5;
export const MAX_PICTURES = 500;
const ASKED_MS = 10 * 60_000;
/** Files deleted per run (see deleteBudget in replay.ts). */
const DELETE_AT_ONCE = 40;

export type Device = "desktop" | "mobile" | "tablet";
export const deviceOf = (device: string | null | undefined): Device => (device === "mobile" || device === "tablet" ? device : "desktop");

/** Pages that need no picture for now, and websites that get none, so that not every view asks the database. */
const pictured = new Map<string, number>();
const full = new Map<string, number>();
const pictureKey = (siteId: string, path: string, device: string) => `${siteId} ${device} ${path}`;
export const forgetPictures = () => {
  pictured.clear();
  full.clear();
};
const remember = (map: Map<string, number>, key: string, until: number) => {
  if (map.size > 5000) map.clear();
  map.set(key, until);
};

/** A page whose picture doesn't come (it's too big, or its rules don't allow it) is asked again after these. */
const AGAIN_MS = [ASKED_MS, 3_600_000, DAY];

/** Whether a page has no picture, or an old one, and it's time to ask for one. */
export async function pictureWanted(db: Database, siteId: string, path: string, device: Device, now = Date.now()): Promise<boolean> {
  const key = pictureKey(siteId, path, device);
  if (Number(pictured.get(key)) > now || Number(full.get(siteId)) > now) return false;
  const rows = await db.all<{ asked_at: number; taken_at: number; deleted_at: number | null }>("SELECT asked_at, taken_at, deleted_at FROM heat_pictures WHERE site_id = ? AND path = ? AND device = ? ORDER BY asked_at DESC LIMIT 5", [
    siteId,
    path,
    device,
  ]);
  const last = rows.findIndex((r) => Number(r.taken_at) > 0);
  const missed = rows.slice(0, last < 0 ? undefined : last).filter((r) => r.deleted_at === null).length;
  const fresh = rows.some((r) => r.deleted_at === null && Number(r.taken_at) > now - PICTURE_MS);
  if (!fresh && (!missed || Number(rows[0].asked_at) <= now - AGAIN_MS[Math.min(missed, AGAIN_MS.length) - 1])) return true;
  remember(pictured, key, now + 5 * 60_000);
  return false;
}

/**
 * The page a visit says it's on, as OpenRev counted it: a path in the hash counts only with script.hash.js. Null when the
 * visit never viewed it, so nobody can fill a website's list with pages it doesn't have.
 */
export async function countedPath(db: Database, site: Site, sessionId: string, path: string): Promise<string | null> {
  const row = await db.first<{ path: string }>("SELECT path FROM events WHERE session_id = ? AND site_id = ? AND type = 'pageview' AND path IN (?, ?) ORDER BY LENGTH(path) DESC LIMIT 1", [
    sessionId,
    site.id,
    path,
    path.split("#")[0],
  ]);
  return row?.path ?? null;
}

/** Asks this visit for a picture of its page. Null when there's one, or enough for today. */
export async function askForPicture(db: Database, site: Site, visit: { id: string; visitor_id: string; device?: string | null }, at: string, now = Date.now()): Promise<string | null> {
  const path = await countedPath(db, site, visit.id, at);
  if (path === null) return null;
  const device = deviceOf(visit.device);
  if (!(await pictureWanted(db, site.id, path, device, now))) return null;
  const count = await db.first<{ today: number; pages: number; had: number; mine: number }>(
    `SELECT COALESCE(SUM(CASE WHEN asked_at > ? THEN 1 ELSE 0 END), 0) AS today,
            COALESCE(SUM(CASE WHEN taken_at > 0 AND deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS pages,
            COALESCE(SUM(CASE WHEN taken_at > 0 AND deleted_at IS NULL AND path = ? AND device = ? THEN 1 ELSE 0 END), 0) AS had,
            COALESCE(SUM(CASE WHEN session_id = ? THEN 1 ELSE 0 END), 0) AS mine
     FROM heat_pictures WHERE site_id = ?`,
    [now - DAY, path, device, visit.id, site.id],
  );
  // One visitor can't use up the day.
  if (Number(count?.mine) >= PICTURES_PER_VISIT) return null;
  // Until then no visit loads the recorder for nothing.
  if (Number(count?.today) >= PICTURES_PER_DAY) {
    remember(full, site.id, now + 10 * 60_000);
    return null;
  }
  if (Number(count?.pages) >= MAX_PICTURES && !Number(count?.had)) {
    remember(pictured, pictureKey(site.id, path, device), now + 3_600_000);
    return null;
  }
  const id = uuid();
  // Only while the visit is still there, and only one of several visits at the same moment.
  const added = await db.run(
    `INSERT INTO heat_pictures (id, site_id, path, device, session_id, visitor_id, asked_at)
     SELECT ?, s.site_id, ?, ?, s.id, s.visitor_id, CAST(? AS BIGINT) FROM sessions s WHERE s.id = ? AND s.site_id = ?
        AND NOT EXISTS (SELECT 1 FROM heat_pictures h WHERE h.site_id = ? AND h.path = ? AND h.device = ? AND h.deleted_at IS NULL AND (h.taken_at > ? OR (h.taken_at = 0 AND h.asked_at > ?)))`,
    [id, path, device, now, visit.id, site.id, site.id, path, device, now - PICTURE_MS, now - ASKED_MS],
  );
  return added.changes ? id : null;
}

const pictureFile = (rt: Runtime, siteId: string, id: string) => `${rt.replay?.prefix ? `${rt.replay.prefix}/` : ""}heat/${siteId}/${id}.gz`;

/** Stores a picture that was asked for. `data` is gzipped, and hostile like every part of a recording. */
export async function addPicture(rt: Runtime, id: string, data: Uint8Array, now = Date.now()): Promise<boolean> {
  const store = rt.replay?.store;
  if (!store || data[0] !== 0x1f || data[1] !== 0x8b) return false;
  const row = await rt.db.first<{ site_id: string; path: string; device: string }>(
    `UPDATE heat_pictures SET taken_at = ?, bytes = ? WHERE id = ? AND taken_at = 0 AND asked_at > ? AND deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM heat_pictures o WHERE o.site_id = heat_pictures.site_id AND o.path = heat_pictures.path AND o.device = heat_pictures.device AND o.deleted_at IS NULL AND o.taken_at >= heat_pictures.asked_at)
      RETURNING site_id, path, device`,
    [now, data.length, id, now - ASKED_MS],
  );
  if (!row) return false;
  try {
    await store.put(pictureFile(rt, row.site_id, id), data);
  } catch (err) {
    // The storage is full or gone: no visit makes a picture for nothing for an hour.
    remember(full, row.site_id, now + 3_600_000);
    await rt.db.run("UPDATE heat_pictures SET deleted_at = ? WHERE id = ?", [now, id]);
    throw err;
  }
  // The one it replaces.
  await deletePictures(rt.db, "site_id = ? AND path = ? AND device = ? AND id <> ? AND taken_at > 0 AND taken_at <= ?", [row.site_id, row.path, row.device, id, now], now);
  return true;
}

export async function readPicture(rt: Runtime, siteId: string, id: string): Promise<Uint8Array | null> {
  const row = await rt.db.first("SELECT 1 AS yes FROM heat_pictures WHERE id = ? AND site_id = ? AND taken_at > 0 AND deleted_at IS NULL", [id, siteId]);
  return row ? ((await rt.replay?.store?.get(pictureFile(rt, siteId, id))) ?? null) : null;
}

// ---- deleting -----------------------------------------------------------------------

/** Hides pictures and forgets whose page they show. One that was asked for isn't taken any more. The scheduled job deletes the files, then the rows. */
export const deletePictures = (db: Database, where: string, params: (string | number)[], now = Date.now()) =>
  db.run(`UPDATE heat_pictures SET deleted_at = ?, session_id = '', visitor_id = '' WHERE deleted_at IS NULL AND ${where}`, [now, ...params]);

export async function deleteAllPictures(db: Database, siteId: string): Promise<void> {
  await deletePictures(db, "site_id = ?", [siteId]);
  forgetPictures();
}

/** The owner's own click: the next visit to the page makes a new one. */
export async function deletePicture(db: Database, siteId: string, id: string): Promise<boolean> {
  const { changes } = await deletePictures(db, "site_id = ? AND id = ?", [siteId, id]);
  forgetPictures();
  return changes > 0;
}

/** Deletes files of hidden pictures. An upload that began before one was hidden has ended after two minutes. */
export async function purgePictures(rt: Runtime, now = Date.now()): Promise<void> {
  const store = rt.replay?.store;
  if (!store) return;
  const rows = await rt.db.all<{ id: string; site_id: string }>("SELECT id, site_id FROM heat_pictures WHERE deleted_at IS NOT NULL AND deleted_at < ? ORDER BY deleted_at LIMIT ?", [now - 2 * 60_000, DELETE_AT_ONCE]);
  if (!rows.length) return;
  await store.delete(rows.map((r) => pictureFile(rt, r.site_id, r.id)));
  await rt.db.run(`DELETE FROM heat_pictures WHERE id IN (${rows.map(() => "?").join(", ")})`, rows.map((r) => r.id));
}
