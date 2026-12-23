import type { Database } from "../db/types";
import { formatLocalDate } from "../lib/time";
import type { Site } from "./sites";

/**
 * Copies of raw rows in object storage, written before makeRoom deletes them (raw-rows.ts). One folder per website and
 * day, with its visits and events as gzipped lines of JSON, and a manifest that lists the files. The manifest is
 * written last, so a folder with one is complete.
 *
 * The rows have visitor ids, but no names or emails: those are only in `visitors` and `payments`, which stay out.
 */

/** Object storage: an R2 bucket on Cloudflare (runtime/cloudflare.ts), a folder on Node (runtime/archive-node.ts). */
export interface ArchiveStore {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /** Every key that starts with `prefix`. */
  list(prefix: string): Promise<string[]>;
  delete(keys: string[]): Promise<void>;
}

const PAGE = 5000;
const ROOT = "openrev";

export interface ArchiveManifest {
  site: string;
  domain: string;
  from: number;
  to: number;
  sessions: number;
  events: number;
  /** Some of the day's rows were gone before it was archived, such as those of a deleted person. */
  incomplete?: true;
  files: { name: string; rows: number; sha256: string }[];
}

const siteFolder = (siteId: string) => `${ROOT}/${siteId}/`;
/** The date is for people. The time keeps two days apart that got the same date because the timezone changed. */
const dayFolder = (site: Site, start: number) => `${siteFolder(site.id)}${formatLocalDate(site.timezone, start)}_${start}/`;

async function through(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(stream as never)).arrayBuffer());
}

async function sha256(data: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Writes one object, reads it back, and throws unless it holds the same rows. */
async function writeChecked(store: ArchiveStore, key: string, lines: string[]): Promise<string> {
  const text = new TextEncoder().encode(lines.map((line) => line + "\n").join(""));
  await store.put(key, await through(text, new CompressionStream("gzip")));
  const stored = await store.get(key);
  if (!stored) throw new Error(`The archive didn't keep ${key}`);
  const back = await through(stored, new DecompressionStream("gzip"));
  const hash = await sha256(text);
  if (back.length !== text.length || (await sha256(back)) !== hash) throw new Error(`The archive gave back other data for ${key}`);
  return hash;
}

/** The manifest of a day that's in the archive, or null. */
export async function archivedDay(store: ArchiveStore, site: Site, start: number): Promise<ArchiveManifest | null> {
  const stored = await store.get(`${dayFolder(site, start)}manifest.json`);
  return stored && (JSON.parse(new TextDecoder().decode(stored)) as ArchiveManifest);
}

/** Writes a day's visits and events, and checks what was stored. Doing it again replaces the day's files. */
export async function archiveDay(db: Database, store: ArchiveStore, site: Site, start: number, end: number, incomplete = false): Promise<ArchiveManifest> {
  const folder = dayFolder(site, start);
  const manifest: ArchiveManifest = { site: site.id, domain: site.domain, from: start, to: end, sessions: 0, events: 0, ...(incomplete && { incomplete }), files: [] };
  for (const [table, time] of [["sessions", "started_at"], ["events", "ts"]] as const) {
    for (let after = { t: start - 1, id: "" }, part = 1; ; part++) {
      const rows = await db.all<Record<string, unknown> & { id: string }>(
        `SELECT * FROM ${table} WHERE site_id = ? AND ${time} >= ? AND ${time} < ? AND (${time} > ? OR id > ?) ORDER BY ${time}, id LIMIT ${PAGE}`,
        [site.id, Math.max(after.t, start), end, after.t, after.id],
      );
      if (!rows.length) break;
      const name = `${table}-${String(part).padStart(3, "0")}.ndjson.gz`;
      manifest.files.push({ name, rows: rows.length, sha256: await writeChecked(store, folder + name, rows.map((row) => JSON.stringify(row))) });
      manifest[table] += rows.length;
      if (rows.length < PAGE) break;
      const last = rows[rows.length - 1];
      after = { t: Number(last[time]), id: last.id };
    }
  }
  const text = JSON.stringify(manifest, null, 2);
  await store.put(`${folder}manifest.json`, new TextEncoder().encode(text));
  const stored = await store.get(`${folder}manifest.json`);
  if (!stored || new TextDecoder().decode(stored) !== text) throw new Error(`The archive gave back other data for ${folder}manifest.json`);
  return manifest;
}

/** Deletes a website's archive, or only its days before `before`. */
export async function deleteArchive(store: ArchiveStore, siteId: string, before = Infinity): Promise<number> {
  const keys = (await store.list(siteFolder(siteId))).filter((key) => {
    const start = Number(/_(\d+)\/[^/]*$/.exec(key)?.[1] ?? NaN);
    return before === Infinity || start < before;
  });
  for (let i = 0; i < keys.length; i += 1000) await store.delete(keys.slice(i, i + 1000));
  return keys.length;
}

const DELETE_JOB = "archive-delete:";

/** Has the next scheduled run delete a website's archive: run it together with deleting the website's rows. */
export const archiveDeleteStatement = (siteId: string, now = Date.now()) => ({
  sql: "INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at",
  params: [DELETE_JOB + siteId, now],
});

/** Deletes the archives of websites that were deleted or reset. A failure is tried again on the next run. */
export async function deleteOldArchives(db: Database, store: ArchiveStore): Promise<void> {
  for (const { name } of await db.all<{ name: string }>(`SELECT name FROM jobs WHERE name LIKE '${DELETE_JOB}%' LIMIT 20`)) {
    await deleteArchive(store, name.slice(DELETE_JOB.length));
    await db.run("DELETE FROM jobs WHERE name = ?", [name]);
  }
}

/** Deletes archived days older than `cutoff` (RETENTION_DAYS) of every website. */
export async function deleteArchivedDays(db: Database, store: ArchiveStore, cutoff: number): Promise<void> {
  for (const { id } of await db.all<{ id: string }>("SELECT id FROM sites WHERE raw_from IS NOT NULL")) await deleteArchive(store, id, cutoff);
}
