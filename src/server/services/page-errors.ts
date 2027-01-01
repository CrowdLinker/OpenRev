import { cleanFile, cleanMessage, isBlocked, isNoise } from "../../shared/error-text";
import type { Runtime } from "../context";
import { queriesLeft, UNFINISHED } from "../db/query-budget";
import type { Database, Statement } from "../db/types";
import { sha256Hex } from "../lib/crypto";
import { isValidClientId } from "../lib/ids";
import { RateLimiter } from "../lib/rate-limit";
import { formatLocalDate } from "../lib/time";
import type { IngestResult } from "./ingest";
import type { Site } from "./sites";

/**
 * Errors on the website's pages, as script.errors.js sends them: uncaught errors, promises nobody caught, and scripts
 * and styles that didn't load. For Site Health, to tell which ones cost sales. Not an error tracker: no stacks, no
 * source maps, no releases.
 *
 * Anyone can send errors, so everything here is hostile: only for a visit that exists, cleaned again, and so many a day
 * for the whole website. What's beyond a limit is counted as left out.
 *
 * error_days has the texts and counts, and names no visitor. error_visits says which visits had an error and on which
 * page, for a week. A page's address can be about one person (/u/jane), so it's only kept there, and its column in
 * error_days stays empty.
 * Whoever adds a place that keeps either has to add it to: erasing (erase.ts), a visitor who consents (ingest.ts), a
 * reset, deleting a website and turning this off (routes/sites.ts), and the job below.
 */

const DAY = 86_400_000;
/** Errors taken from one request: as many as the browser sends per page load. */
const MAX_PER_REQUEST = 10;
/** Per website and day: how many different errors, and how many are counted. An error counts once per page load, so ten different ones on a page are ten. */
export const MAX_DIFFERENT = 50;
export const MAX_DAILY = 2000;
/** In half an hour, one visit may send this many requests. What comes after that is left out, so one visit can't use up the day. */
const MAX_REQUESTS = 30;
const requests = new RateLimiter(30 * 60_000, 10_000);
/** A page can stay open for long after its last sign of life. */
const VISIT_MS = DAY;
/** How long it's known which visits had an error, and how long the counts are kept. */
export const VISITS_KEPT_MS = 7 * DAY;
const DAYS_KEPT_MS = 30 * DAY;

const KINDS = ["error", "script", "style"] as const;
export type ErrorKind = (typeof KINDS)[number];

export interface PageError {
  /** The same for one error whoever has it: made from its cleaned message and its file. */
  id: string;
  kind: ErrorKind;
  /** Empty for a file that didn't load. */
  message: string;
  /** Empty when the script is in the page itself, or the browser doesn't say. */
  file: string;
  line: number | null;
}

/** A build puts a new hash into the names of its files. The error is the same one after it. */
const withoutHash = (file: string) => file.replace(/(^|[./-])(\w{6,})(?=[./])/g, (all, before, word) => (/\d/.test(word) || (word.length === 8 && /[A-Z]/.test(word) && /[a-z]/.test(word)) ? `${before}*` : all));

const bare = (host: string) => host.replace(/^www\./, "");

/** One error as it's stored, or null when it's none to keep. `page` is where it happened. */
export async function readError(input: unknown, page: URL): Promise<PageError | null> {
  if (!input || typeof input !== "object") return null;
  const { kind, message: text, file: address, line } = input as Record<string, unknown>;
  if (!(KINDS as readonly unknown[]).includes(kind)) return null;
  const given = typeof address === "string" ? cleanFile(address) : "";
  let file = "";
  if (URL.canParse(given)) {
    const url = new URL(given);
    if (isNoise("", given) || isBlocked(url.hostname)) return null;
    const own = bare(url.hostname) === bare(page.hostname);
    // What's written into the page is named by the page already. Blobs and data have no name.
    if (/^https?:$/.test(url.protocol) && !(own && url.pathname === page.pathname)) file = cleanFile(own ? url.pathname : url.hostname + url.pathname).slice(0, 300);
  }
  // Digits of other scripts are numbers too.
  const message = kind === "error" ? cleanMessage(typeof text === "string" ? text.replace(/\p{Surrogate}/gu, "").replace(/\p{Nd}/gu, (d) => (/\d/.test(d) ? d : "0")) : "") : "";
  if (kind === "error" ? !message || isNoise(message, file) : !file) return null;
  const same = kind === "error" ? message.replace(/\d+/g, "0") : "";
  return {
    id: (await sha256Hex(`${kind}|${same}|${withoutHash(file)}`)).slice(0, 16),
    kind: kind as ErrorKind,
    message,
    file,
    line: typeof line === "number" && Number.isInteger(line) && line > 0 && line < 10_000_000 ? line : null,
  };
}

/** The day's row that has no error: how many page loads were counted, how many errors were different, and what was left out. */
const TOTAL = "site_id = ? AND day = ? AND error = '' AND page = '' AND browser = ''";
/** One error's row in one browser. */
const ROW = "site_id = ? AND day = ? AND error = ? AND page = ? AND browser = ?";
/** Makes that row, and holds it until all is stored: others who send an error then wait. */
const begin = (siteId: string, sessionId: string, day: string, left: number): Statement => ({
  sql: `INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, loads, left_out, different, shared)
        SELECT s.site_id, ?, '', '', '', '', '', '', 0, CAST(? AS INTEGER), 0, 1 FROM sessions s WHERE s.id = ? AND s.site_id = ?
        ON CONFLICT (site_id, day, error, page, browser) DO UPDATE SET left_out = error_days.left_out + excluded.left_out`,
  params: [day, left, sessionId, siteId],
});

/** Stores what a page view's errors were. `url` and `page` are the page's address, and the name it's counted under. */
export async function recordErrors(
  rt: Runtime,
  site: Site,
  body: { sessionId?: string | null; errors?: unknown; left?: unknown },
  at: { url: URL; page: string; optedOut?: boolean },
  now = Date.now(),
): Promise<IngestResult> {
  const no = (reason: string): IngestResult => ({ ok: false, reason });
  if (!site.settings.errors) return no("errors_off");
  // A demo's share links show the texts to anyone: nobody may put theirs there.
  if (rt.config.demoMode) return no("demo");
  // The browser doesn't load the file with Do Not Track or Global Privacy Control either.
  if (at.optedOut) return no("opted_out");
  const { sessionId } = body;
  if (!isValidClientId(sessionId) || !Array.isArray(body.errors)) return no("invalid_errors");
  const sent = body.errors.slice(0, MAX_PER_REQUEST);
  const left = Math.min(body.errors.length - sent.length + (typeof body.left === "number" && body.left > 0 ? Math.floor(body.left) : 0), 100);
  if (!sent.length && !left) return no("no_errors");

  // Cleaning the texts is the most work, so it comes last: only for a visit that exists and may still send some.
  const session = await rt.db.first<{ visitor_id: string; browser: string | null }>("SELECT visitor_id, browser FROM sessions WHERE id = ? AND site_id = ? AND last_seen_at > ?", [sessionId, site.id, now - VISIT_MS]);
  if (!session) return no("no_visit");
  const day = formatLocalDate(site.timezone, now);
  const visit = `${site.id} ${sessionId}`;
  if (requests.limited(visit, MAX_REQUESTS)) {
    await rt.db.batch([begin(site.id, sessionId, day, left + sent.length)]);
    return no("too_many");
  }
  requests.record(visit);
  const read = await Promise.all(sent.map((e) => readError(e, at.url)));
  const errors = [...new Map(read.filter((e) => e !== null).map((e) => [e.id, e])).values()];
  if (!errors.length && !left) return no("no_errors");

  const { page } = at;
  const browser = session.browser ?? "";
  const room = `(SELECT t.loads FROM error_days t WHERE ${TOTAL}) < ${MAX_DAILY}`;
  const total = [site.id, day];
  const storing = rt.db.batch([
    // Holds the visit until this is done: erasing its visitor waits, and then finds this.
    { sql: "UPDATE sessions SET last_seen_at = last_seen_at WHERE id = ? AND site_id = ?", params: [sessionId, site.id] },
    begin(site.id, sessionId, day, left),
    ...errors.flatMap((e): Statement[] => {
      const row = [site.id, day, e.id, "", browser];
      return [
        {
          // Everything is checked again here: the visit can be deleted since it was read. An error that's known today is
          // counted however many different ones there are.
          sql: `INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, line, loads, left_out, different, shared)
                SELECT s.site_id, ?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), 1, 0, 0, 0 FROM sessions s WHERE s.id = ? AND s.site_id = ? AND ${room}
                   AND (EXISTS (SELECT 1 FROM error_days k WHERE k.site_id = ? AND k.day = ? AND k.error = ?) OR (SELECT t.different FROM error_days t WHERE ${TOTAL}) < ${MAX_DIFFERENT})
                ON CONFLICT (site_id, day, error, page, browser) DO UPDATE SET loads = error_days.loads + 1, message = excluded.message, file = excluded.file, line = excluded.line`,
          params: [day, e.id, "", browser, e.kind, e.message, e.file, e.line, sessionId, site.id, ...total, ...total, e.id, ...total],
        },
        {
          sql: `INSERT INTO error_visits (site_id, error, session_id, page, visitor_id, ts)
                SELECT s.site_id, ?, s.id, ?, s.visitor_id, CAST(? AS BIGINT) FROM sessions s WHERE s.id = ? AND s.site_id = ? AND ${room} AND EXISTS (SELECT 1 FROM error_days k WHERE k.${ROW.replaceAll(" AND ", " AND k.")})
                ON CONFLICT (site_id, error, session_id, page) DO NOTHING`,
          params: [e.id, page, now, sessionId, site.id, ...total, ...row],
        },
        {
          // Last: until here, `loads` said whether there was room for this one. It's a new one when this is its only load.
          sql: `UPDATE error_days SET
                  loads = loads + CASE WHEN loads < ${MAX_DAILY} AND EXISTS (SELECT 1 FROM error_days k WHERE k.${ROW.replaceAll(" AND ", " AND k.")}) THEN 1 ELSE 0 END,
                  left_out = left_out + CASE WHEN loads < ${MAX_DAILY} AND EXISTS (SELECT 1 FROM error_days k WHERE k.${ROW.replaceAll(" AND ", " AND k.")}) THEN 0 ELSE 1 END,
                  different = different + CASE WHEN loads < ${MAX_DAILY} AND (SELECT SUM(o.loads) FROM (SELECT k.loads FROM error_days k WHERE k.site_id = ? AND k.day = ? AND k.error = ? LIMIT 2) o) = 1 THEN 1 ELSE 0 END
                WHERE ${TOTAL} AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = ? AND s.site_id = ?)`,
          params: [...row, ...row, ...total, e.id, ...total, sessionId, site.id],
        },
      ];
    }),
  ]);
  try {
    await storing;
  } catch (err) {
    // Nothing was stored, and a busy database is tried again: that's still the same request.
    requests.release(visit);
    throw err;
  }
  return { ok: true, visitorId: "", sessionId };
}

// ---- keeping and deleting -------------------------------------------------------------

const marks = (list: unknown[]) => list.map(() => "?").join(", ");

/**
 * Site Health keeps an error's text with its problem (error-health.ts), for longer than it's kept here. Once it's gone
 * here it goes there too: only that there was one stays.
 */
const forgetTexts = (siteId?: string): Statement => ({
  sql: `UPDATE health_problems SET detail = '{}' WHERE kind = 'script_error' AND detail <> '{}'${siteId ? " AND site_id = ?" : ""}
          AND NOT EXISTS (SELECT 1 FROM error_days d WHERE d.site_id = health_problems.site_id AND d.error = health_problems.target)`,
  params: siteId ? [siteId] : [],
});

/** Before 0.6, error_days had a row per page. They become one, without it. */
const withoutPages = (siteId?: string): Statement[] => {
  const old = `page <> ''${siteId ? " AND site_id = ?" : ""}`;
  const params = siteId ? [siteId] : [];
  return [
    {
      sql: `INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, line, loads, left_out, different, shared)
            SELECT site_id, day, error, '', browser, MAX(kind), MAX(message), MAX(file), MAX(line), SUM(loads), 0, 0, MAX(shared) FROM error_days WHERE ${old} GROUP BY site_id, day, error, browser
            ON CONFLICT (site_id, day, error, page, browser) DO UPDATE SET loads = error_days.loads + excluded.loads, shared = CASE WHEN excluded.shared = 1 THEN 1 ELSE error_days.shared END`,
      params,
    },
    { sql: `DELETE FROM error_days WHERE ${old}`, params },
  ];
};

/** Deletes which errors these visitors had, and the texts and pages that only they had. After their visits: an error that's being stored holds on to its visit. */
export function eraseErrors(siteId: string, visitors: string[]): Statement[] {
  const theirs = `visitor_id IN (${marks(visitors)})`;
  return [
    ...withoutPages(siteId),
    {
      // Site Health keeps an error's pages too. The next check writes its details anew, without this one.
      sql: `UPDATE health_problems SET detail = '{}' WHERE site_id = ? AND kind = 'script_error' AND EXISTS (SELECT 1 FROM error_visits v WHERE v.site_id = ? AND v.error = health_problems.target AND v.${theirs}
              AND REPLACE(health_problems.detail, '"page":"' || v.page || '"', '') <> health_problems.detail
              AND NOT EXISTS (SELECT 1 FROM error_visits o WHERE o.site_id = v.site_id AND o.error = v.error AND o.page = v.page AND o.visitor_id NOT IN (${marks(visitors)})))`,
      params: [siteId, siteId, ...visitors, ...visitors],
    },
    {
      sql: `DELETE FROM error_days WHERE site_id = ? AND error IN (SELECT v.error FROM error_visits v WHERE v.site_id = ? AND v.${theirs})
              AND NOT EXISTS (SELECT 1 FROM error_visits o WHERE o.site_id = error_days.site_id AND o.error = error_days.error AND o.visitor_id NOT IN (${marks(visitors)}))`,
      params: [siteId, siteId, ...visitors, ...visitors],
    },
    { sql: `DELETE FROM error_visits WHERE site_id = ? AND ${theirs}`, params: [siteId, ...visitors] },
    forgetTexts(siteId),
  ];
}

/** Everything a website has of errors, when it's turned off. */
export const deleteErrors = (siteId: string): Statement[] => [
  ...["error_visits", "error_days"].map((table) => ({ sql: `DELETE FROM ${table} WHERE site_id = ?`, params: [siteId] })),
  { sql: "DELETE FROM health_problems WHERE site_id = ? AND kind = 'script_error'", params: [siteId] },
];

/**
 * The daily job. Which visits had an error is known for a week, and the counts are kept for a month, or both as long as
 * RETENTION_DAYS when that's less. A text that only one visitor had goes with their visit: what cleaning didn't
 * recognize in it can be about them.
 */
export async function deleteOldErrors(rt: Runtime, now = Date.now()): Promise<typeof UNFINISHED | void> {
  const { db } = rt;
  if (queriesLeft(rt) < 1) return UNFINISHED;
  const days = rt.config.retentionDays;
  const most = days && days > 0 ? days * DAY : Infinity;
  const visits = now - Math.min(VISITS_KEPT_MS, most);
  // The day a cutoff is in goes a day later, in every timezone.
  const dayOf = (t: number) => new Date(t - DAY).toISOString().slice(0, 10);
  await db.batch([
    ...withoutPages(),
    // Also what a server that didn't know yet still stored, after a website was deleted or turned this off.
    ...["error_visits", "error_days"].map((table) => ({ sql: `DELETE FROM ${table} WHERE site_id NOT IN (SELECT id FROM sites WHERE settings LIKE '%"errors":true%')` })),
    // Stops at the second visitor: a common error has thousands of visits.
    {
      sql: `UPDATE error_days SET shared = 1 WHERE shared = 0 AND EXISTS (SELECT 1 FROM error_visits v WHERE v.site_id = error_days.site_id AND v.error = error_days.error
              AND v.visitor_id <> (SELECT f.visitor_id FROM error_visits f WHERE f.site_id = error_days.site_id AND f.error = error_days.error LIMIT 1))`,
    },
    { sql: "DELETE FROM error_visits WHERE ts < ?", params: [visits] },
    // In the same step: without the visit, erasing its visitor wouldn't find the text any more.
    { sql: "DELETE FROM error_days WHERE day < ? OR (shared = 0 AND NOT EXISTS (SELECT 1 FROM error_visits v WHERE v.site_id = error_days.site_id AND v.error = error_days.error))", params: [dayOf(now - Math.min(DAYS_KEPT_MS, most))] },
    forgetTexts(),
  ]);
}

/** Whether there's anything for that job. */
export const errorsKept: Statement = { sql: "SELECT 1 FROM error_days" };

/** Moves what a visit had to the visitor who consented (adoptConsentedVisitor). */
export const adoptErrors = (siteId: string, sessionId: string, from: string, to: string): Statement => ({
  sql: "UPDATE error_visits SET visitor_id = ? WHERE site_id = ? AND visitor_id = ? AND session_id = ?",
  params: [to, siteId, from, sessionId],
});

/** Of these days: whether anything came in, and how many errors were left out on which of them, the latest first. */
export async function errorsTaken(db: Database, siteId: string, days: string[]): Promise<{ collected: boolean; left_out: { day: string; errors: number }[] }> {
  const rows = await db.all<{ day: string; left_out: number }>(`SELECT day, left_out FROM error_days WHERE site_id = ? AND day IN (${marks(days)}) AND error = '' ORDER BY day DESC`, [siteId, ...days]);
  return { collected: rows.length > 0, left_out: rows.filter((r) => Number(r.left_out) > 0).map((r) => ({ day: r.day, errors: Number(r.left_out) })) };
}
