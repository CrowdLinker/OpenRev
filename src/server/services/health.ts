import type { Runtime } from "../context";
import { together } from "../db/query-budget";
import { inBackground } from "../db/while-busy";
import type { Database, SqlValue, Statement } from "../db/types";
import { oneLine, withoutEmails } from "../lib/plain";
import { withoutRevenue } from "../lib/revenue";
import type { SpeedMetric } from "../lib/speed";
import { formatLocalDate, offsetAt, resolveRange } from "../lib/time";
import { matchPath } from "../lib/validate";
import { HEALTH_WAITING, healthAlerts, sendWaitingHealthAlerts, type HealthNews } from "./alerts";
import { describeError, errorFor, errorProblems, recordingsLeft, type ErrorAccess, type ErrorDetail } from "./error-health";
import type { MatchReason } from "./match";
import { errorsTaken } from "./page-errors";
import { parseSite, type Site } from "./sites";
import { oldUptime, tellsUptime, uptimeReport, type UptimeState } from "./uptime-state";
import { speedReport } from "./speed-report";
import { tracedRevenue } from "./traced";

/**
 * Site Health: what's wrong with a website, and what to do about it. The checks here only read what OpenRev already
 * has; they ask nothing of the website. The scheduler runs them for each website every few hours, and keeps every
 * problem with when it began and ended. The daily look at the website itself is in health-check.ts, and keeps its
 * problems here too.
 */

const DATA_KINDS = ["script_quiet", "page_error", "not_found", "payments_untraced", "page_quiet", "slow_page", "script_error"] as const;
/** What the daily look at the website finds. */
export const CHECK_KINDS = ["site_down", "certificate", "no_https", "robots_blocked", "broken_page", "tags_lost", "noindex", "no_script", "mixed_content", "canonical_away", "missing_tags", "no_sitemap"] as const;
/** From the look every few minutes (services/uptime.ts). */
export const UPTIME_KINDS = ["offline"] as const;
export const HEALTH_KINDS = [...DATA_KINDS, ...CHECK_KINDS, ...UPTIME_KINDS] as const;
export type HealthKind = (typeof HEALTH_KINDS)[number];
export type HealthLevel = "high" | "medium" | "low";

/** A problem found now. `target` tells problems of one kind apart: a page's path, a reason, or an error's id. */
export interface Found {
  kind: HealthKind;
  target: string;
  level: HealthLevel;
  /** Visits that met it in the period its check looks at. */
  visits: number;
  /** In the website's currency, minor units: what visitors who saw the page paid, or the sales it's about. */
  revenue: number;
  detail: Record<string, unknown>;
}

export interface ProblemRow {
  kind: HealthKind;
  target: string;
  started_at: number;
  ended_at: number | null;
  level: HealthLevel;
  visits: number;
  revenue: number;
  detail: string;
  ignored: number;
}

export interface HealthProblem extends Found {
  title: string;
  text: string;
  fix: string;
  started_at: number;
  ended_at: number | null;
  ignored: boolean;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/**
 * Each website is checked this often, and a few per run. On Cloudflare one: its free plan allows 50 queries per run, for
 * all scheduled jobs together, and a website takes 15 to 20.
 */
const EVERY_MS = 6 * HOUR;
const sitesPerRun = (rt: Runtime) => (rt.platform === "cloudflare" ? 1 : 8);
/** The speed report reads the most, and speed changes slowly. */
const SPEED_EVERY_MS = DAY;
/** A problem that comes back this soon goes on: it isn't new, and sends no new alert. */
const SAME_PROBLEM_MS = 3 * DAY;
/** Ended problems are kept this long. */
const KEEP_MS = 180 * DAY;
const MAX_PER_KIND = 20;
const MAX_SLOW = 10;
/** What Google rates pages by. */
const CORE_METRICS = ["lcp", "inp", "cls"] as const;
/** Visitors who must have met a broken page in a week: one person's typo isn't a problem of the website. */
const MIN_VISITORS = 3;
/** Pageviews that normally come in, before their absence means something. */
const MIN_EXPECTED = 20;
/** Pageviews a week that make a page one whose visits don't just stop. */
const MIN_WEEKLY = 50;
/** And in the same three days of each week: a page can have its visits on one day of the week. */
const MIN_SAME_DAYS = 10;
/** Visits to each broken page that are looked at for where visitors came from. */
const MAX_LOADS = 30;
/** Events of a visit that are read to find the page before. */
const MAX_EVENTS = 300;
/** Visits in a week that meet a server error, before it counts however rare it is. */
const MANY_VISITS = 20;
/** Payments that must be missing a visit for the same reason, and the least share of all payments. */
const MIN_UNTRACED = 3;
const MIN_UNTRACED_SHARE = 0.2;
/** Reasons the owner can do something about. */
const FIXABLE = new Set<MatchReason>(["no_visitor_id", "unknown_visitor_id", "no_checkout"]);

const n = (v: unknown) => Number(v ?? 0);
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

/** Leaves out screens of the website's apps: they come in whatever happens to the website. */
function web(site: Site): { sql: string; params: SqlValue[] } {
  const ids = (site.settings.appIds ?? []).slice(0, 20);
  return ids.length ? { sql: ` AND COALESCE(e.hostname, '') NOT IN (${marks(ids)})`, params: ids } : { sql: "", params: [] };
}

/** Pages are named by path, and by host too when it isn't the website's own domain. */
export const pageName = (site: Site, host: string | null, path: string) => (!host || host === site.domain ? path : host + path);
const isExcludedPath = (site: Site, path: string) => !!site.settings.excludedPaths?.some((p) => p.trim() && matchPath(p.trim(), path));
const pathOf = (target: string) => target.slice(Math.max(0, target.indexOf("/")));

/** The same time of day so many weeks ago, also when the clocks changed in between. */
export function weeksAgo(tz: string, t: number, weeks: number): number {
  const then = t - weeks * 7 * DAY;
  return then + offsetAt(tz, t) - offsetAt(tz, then);
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/** No pageviews at all, while the same hours of the last two weeks had some. */
async function scriptQuiet(db: Database, site: Site, last: number, now: number): Promise<Found[]> {
  if (now - last < 3 * HOUR) return [];
  const w = web(site);
  const at = (t: number, weeks: number) => weeksAgo(site.timezone, t, weeks);
  const r = await db.first<{ one: number; two: number }>(
    `SELECT SUM(CASE WHEN e.ts > ? AND e.ts <= ? THEN 1 ELSE 0 END) AS one, SUM(CASE WHEN e.ts > ? AND e.ts <= ? THEN 1 ELSE 0 END) AS two
     FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts > ?${w.sql}`,
    [at(last, 1), at(now, 1), at(last, 2), at(now, 2), site.id, at(last, 2), ...w.params],
  );
  const usual = Math.min(n(r?.one), n(r?.two));
  return usual < MIN_EXPECTED ? [] : [{ kind: "script_quiet", target: "", level: "high", visits: 0, revenue: 0, detail: { last_pageview: last, usual_pageviews: usual } }];
}

/** Statuses that say something's wrong. Asking to sign in, or turning someone away, is what such a page should do. */
const BAD = "e.status >= 400 AND e.status NOT IN (401, 403, 429)";

const parseDetail = (r: ProblemRow) => JSON.parse(r.detail) as Record<string, unknown>;
const isOpen = (r: ProblemRow, ...kinds: HealthKind[]) => r.ended_at === null && kinds.includes(r.kind);

/** Room for new problems of a kind, next to the open ones. Ignored ones take none. */
const room = (max: number, open: ProblemRow[]) => Math.max(0, max - open.filter((r) => !r.ignored).length);

/**
 * Broken pages that visitors reach. A page that was found broken stays so until it's seen working, or nobody met it
 * broken for a month: no news isn't good news.
 *
 * Anyone can send pageviews, so what's read and kept is limited per page and per visit.
 */
async function brokenPages(db: Database, site: Site, known: ProblemRow[], ignored: Set<string>, now: number): Promise<Found[]> {
  const week = now - 7 * DAY;
  const w = web(site);
  const host = "COALESCE(e.hostname, ?)";
  const allowed = (path: string) => !isExcludedPath(site, path);
  const open = known.filter((r) => isOpen(r, "not_found", "page_error") && allowed(pathOf(r.target)));
  const rows = await db.all<{ host: string; path: string }>(
    `SELECT ${host} AS host, e.path FROM events e
     WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND ${BAD}${w.sql} GROUP BY e.hostname, e.path
     HAVING COUNT(DISTINCT e.visitor_id) >= ${MIN_VISITORS} ORDER BY COUNT(DISTINCT e.session_id) DESC, e.path LIMIT 200`,
    [site.domain, site.id, week, ...w.params],
  );
  const pages = new Map<string, { host: string; path: string; old?: ProblemRow }>();
  for (const old of open) pages.set(old.target, { host: old.target.slice(0, old.target.indexOf("/")) || site.domain, path: pathOf(old.target), old });
  let left = room(2 * MAX_PER_KIND, open);
  for (const r of rows) {
    const target = pageName(site, r.host, r.path);
    // Longer than a name can be: made up.
    if (pages.has(target) || r.host.length > 253 || !r.path.startsWith("/") || !allowed(r.path)) continue;
    if (!ignored.has(`not_found ${target}`) && !ignored.has(`page_error ${target}`) && left-- <= 0) continue;
    pages.set(target, r);
  }

  const found: Found[] = [];
  const targets = [...pages];
  // D1 takes 100 parameters: a host and a path for each page, and up to 20 app ids.
  for (let at = 0; at < targets.length; at += 35) {
    const some = targets.slice(at, at + 35);
    const [paths, hosts] = [[...new Set(some.map(([, p]) => p.path))], [...new Set(some.map(([, p]) => p.host))]];
    const these = `${w.sql} AND e.path IN (${marks(paths)}) AND ${host} IN (${marks(hosts)})`;
    const params = [...w.params, ...paths, site.domain, ...hosts];
    const [bad, fine, loads] = await Promise.all([
      db.all<{ host: string; path: string; bad: number; visits: number; paid: number; last_bad: number }>(
        `SELECT MIN(${host}) AS host, e.path, COUNT(*) AS bad, COUNT(DISTINCT e.session_id) AS visits, MAX(e.ts) AS last_bad,
                COUNT(DISTINCT CASE WHEN s.channel LIKE 'Paid%' AND s.entry_page = e.path THEN e.session_id END) AS paid
         FROM events e JOIN sessions s ON s.id = e.session_id
         WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND ${BAD}${these} GROUP BY e.hostname, e.path`,
        [site.domain, site.id, week, ...params],
      ),
      db.all<{ host: string; path: string; last_ok: number; week: number }>(
        `SELECT MIN(${host}) AS host, e.path, MAX(e.ts) AS last_ok, SUM(CASE WHEN e.ts >= ? THEN 1 ELSE 0 END) AS week FROM events e
         WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.status IS NOT NULL AND NOT (${BAD})${these} GROUP BY e.hostname, e.path`,
        [site.domain, week, site.id, now - 30 * DAY, ...params],
      ),
      // Where they came from: of each page's latest visits, the page before it (not itself, after a reload), or for a
      // visit's first page where the visit came from. Very long visits are only read in part.
      db.all<{ host: string; path: string; status: number; previous: string | null; referrer: string | null; source: string | null }>(
        `SELECT y.host, y.path, y.status, s.referrer, s.source,
                (SELECT p.path FROM (SELECT path, ts, type FROM events WHERE session_id = y.session_id LIMIT ${MAX_EVENTS}) p
                 WHERE p.type = 'pageview' AND p.ts < y.ts AND p.path <> y.path ORDER BY p.ts DESC LIMIT 1) AS previous
         FROM (SELECT x.*, ROW_NUMBER() OVER (PARTITION BY x.host, x.path ORDER BY x.ts DESC) AS nr
               FROM (SELECT ${host} AS host, e.path, e.status, e.ts, e.session_id, ROW_NUMBER() OVER (PARTITION BY e.session_id, e.hostname, e.path ORDER BY e.ts) AS again
                     FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND ${BAD}${these}) x WHERE x.again = 1) y
         JOIN sessions s ON s.id = y.session_id WHERE y.nr <= ${MAX_LOADS} ORDER BY y.ts DESC LIMIT ${35 * MAX_LOADS}`,
        [site.domain, site.id, week, ...params],
      ),
    ]);
    const nameOf = (r: { host: string; path: string }) => pageName(site, r.host, r.path);
    const badBy = new Map(bad.map((r) => [nameOf(r), r]));
    const fineBy = new Map(fine.map((r) => [nameOf(r), r]));
    for (const [target, { old }] of some) {
      const before = old ? (parseDetail(old) as { status: number; last_bad: number; from?: unknown[]; looked_at?: number }) : null;
      const b = badBy.get(target);
      const ok = fineBy.get(target);
      const mine = loads.filter((l) => nameOf(l) === target);
      const status = n(mine[0]?.status ?? before?.status);
      const lastBad = n(b?.last_bad ?? before?.last_bad);
      if (!status || lastBad <= now - 30 * DAY) continue;
      // Seen working since: fixed. But a server's error can come and go: that counts while it still happens, to one load
      // in ten or to many visits.
      const comesAndGoes = status >= 500 && lastBad > now - DAY && (n(b?.visits) >= MANY_VISITS || n(b?.bad) >= (n(b?.bad) + n(ok?.week)) / 10);
      if (n(ok?.last_ok) > lastBad && !comesAndGoes) continue;
      const from = new Map<string, { page?: string; address?: string; source?: string; visits: number }>();
      for (const l of mine) {
        const link = l.previous !== null ? { page: withoutEmails(l.previous) } : l.referrer ? { address: withoutEmails(l.referrer) } : { source: l.source ?? "Direct" };
        const key = JSON.stringify(link);
        from.set(key, { ...link, visits: (from.get(key)?.visits ?? 0) + 1 });
      }
      const gone = status === 404 || status === 410;
      found.push({
        kind: gone ? "not_found" : "page_error",
        target,
        level: gone && !n(b?.paid) ? "medium" : "high",
        visits: n(b?.visits),
        revenue: 0,
        detail: {
          status,
          paid_visits: n(b?.paid),
          last_bad: lastBad,
          from: mine.length ? [...from.values()].sort((a, c) => c.visits - a.visits).slice(0, 5) : (before?.from ?? []),
          looked_at: mine.length || n(before?.looked_at),
        },
      });
    }
  }
  return found;
}

/** Pages whose visits stopped, while the same days of both earlier weeks had some. It goes on until they get visits again. */
async function quietPages(db: Database, site: Site, known: ProblemRow[], ignored: Set<string>, now: number): Promise<{ found: Found[]; known: number; views: number }> {
  const w = web(site);
  const [week, quiet] = [now - 7 * DAY, now - 3 * DAY];
  const at = (t: number, weeks: number) => weeksAgo(site.timezone, t, weeks);
  const earlier = known.filter((r) => isOpen(r, "page_quiet") && n(r.started_at) > now - 30 * DAY && !isExcludedPath(site, r.target)).slice(0, 70);
  const [totals, alive, stopped] = await together(
    db,
    () => db.first<{ views: number; known: number; quiet: number; before: number }>(
    `SELECT SUM(CASE WHEN e.ts >= ? THEN 1 ELSE 0 END) AS views, SUM(CASE WHEN e.ts >= ? AND e.status IS NOT NULL THEN 1 ELSE 0 END) AS known,
            SUM(CASE WHEN e.ts >= ? THEN 1 ELSE 0 END) AS quiet, SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) AS before
     FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ?${w.sql}`,
    [week, week, quiet, at(quiet, 1), at(now, 1), site.id, at(quiet, 1), ...w.params],
  ),
    async () => earlier.length ? db.all<{ path: string }>(
      `SELECT DISTINCT e.path FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ?${w.sql} AND e.path IN (${marks(earlier)})`,
      [site.id, quiet, ...w.params, ...earlier.map((r) => r.target)],
    ) : [],
    () => db.all<{ path: string; week2: number; week3: number; before: number }>(
    `SELECT e.path, SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) AS week2, SUM(CASE WHEN e.ts < ? THEN 1 ELSE 0 END) AS week3,
            SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) AS before
     FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ?${w.sql} GROUP BY e.path
     HAVING MAX(e.ts) < ? AND SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_WEEKLY} AND SUM(CASE WHEN e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_WEEKLY}
        AND SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_SAME_DAYS} AND SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_SAME_DAYS}
     ORDER BY week2 DESC LIMIT 100`,
    [now - 14 * DAY, week, now - 14 * DAY, at(quiet, 1), at(now, 1), site.id, now - 21 * DAY, ...w.params, quiet, now - 14 * DAY, week, now - 14 * DAY, at(quiet, 1), at(now, 1), at(quiet, 2), at(now, 2)],
  ),
  );
  const result = { found: [] as Found[], known: n(totals?.known), views: n(totals?.views) };
  const back = new Set(alive.map((r) => r.path));
  for (const r of earlier) if (!back.has(r.target)) result.found.push({ kind: "page_quiet", target: r.target, level: "medium", visits: 0, revenue: 0, detail: JSON.parse(r.detail) });
  // Only while the rest of the website is about as busy as before: otherwise it isn't about these pages.
  const rest = n(totals?.before) - stopped.reduce((sum, r) => sum + n(r.before), 0);
  if (n(totals?.quiet) < Math.max(MIN_SAME_DAYS, rest / 2)) return result;
  const listed = new Set(result.found.map((f) => f.target));
  let left = room(MAX_PER_KIND, earlier);
  for (const r of stopped) {
    if (listed.has(r.path) || isExcludedPath(site, r.path) || (!ignored.has(`page_quiet ${r.path}`) && left-- <= 0)) continue;
    result.found.push({ kind: "page_quiet", target: r.path, level: "medium", visits: 0, revenue: 0, detail: { usual_pageviews: Math.min(n(r.week2), n(r.week3)) } });
  }
  return result;
}

/** Payments that can't be credited to a visit, for a reason the owner can fix. */
async function paymentsUntraced(db: Database, site: Site, now: number): Promise<Found[]> {
  const report = await tracedRevenue(db, { site, range: resolveRange(site.timezone, { period: "30d" }, now), filters: [] });
  return report.reasons
    .filter((r) => FIXABLE.has(r.reason) && r.payments >= MIN_UNTRACED && r.payments >= report.payments * MIN_UNTRACED_SHARE)
    .map((r) => ({
      kind: "payments_untraced" as const,
      target: `${r.reason} ${r.provider}`,
      level: "high" as const,
      visits: 0,
      revenue: r.revenue,
      detail: { reason: r.reason, provider: r.provider, payments: r.payments, all_payments: report.payments },
    }));
}

/**
 * Poor pages, from the speed report. Those with the most visitors, not the most revenue: the choice itself would tell
 * members who don't see revenue which pages earn.
 */
async function slowPages(db: Database, site: Site, known: ProblemRow[], ignored: Set<string>, now: number): Promise<Found[]> {
  if (!site.settings.speed) return [];
  const report = await speedReport(db, { site, range: resolveRange(site.timezone, { period: "30d" }, now), filters: [], revenue: false }, { timezone: site.timezone, limit: 500 });
  const open = known.filter((r) => isOpen(r, "slow_page"));
  const listed = new Set(open.map((r) => r.target));
  let left = room(MAX_SLOW, open);
  return report.pages
    .flatMap((p) => {
      const poor = CORE_METRICS.filter((m) => p[m] && !p[m]!.few && p[m]!.rating === "poor").sort((a, b) => p[b]!.poor - p[a]!.poor)[0];
      return poor && p.visitors > 0 ? [{ kind: "slow_page" as const, target: p.page, level: "medium" as const, visits: p.visitors, revenue: 0, detail: { metric: poor, p75: p[poor]!.p75 } }] : [];
    })
    .sort((a, b) => b.visits - a.visits)
    // One that's listed stays while it's slow, also when others get more visitors.
    .filter((f) => listed.has(f.target) || ignored.has(`slow_page ${f.target}`) || left-- > 0);
}

/** What visitors who saw each page paid in the last 30 days, like the dashboard's Pages report. */
export async function pageRevenue(db: Database, site: Site, found: Found[], now: number): Promise<void> {
  // Slow pages and those without visits are paths, on any host; the others are of one host.
  const onHost = (f: Found) => f.kind !== "slow_page" && f.kind !== "page_quiet";
  const mine = found.filter((f) => f.target.includes("/"));
  for (const [some, byHost] of [[mine.filter(onHost), true], [mine.filter((f) => !onHost(f)), false]] as const) {
    const paths = [...new Set(some.map((f) => pathOf(f.target)))].slice(0, 90);
    if (!paths.length) continue;
    const rows = await db.all<{ host: string | null; path: string; revenue: number }>(
      `SELECT x.host, x.path, SUM(x.revenue) AS revenue FROM (
         SELECT DISTINCT p.id, p.revenue, e.path, ${byHost ? "e.hostname" : "NULL"} AS host FROM payments p
         JOIN events e ON e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND e.type = 'pageview' AND e.ts <= p.ts
         WHERE p.site_id = ? AND p.ts >= ? AND p.visitor_id IS NOT NULL AND e.path IN (${marks(paths)})) x GROUP BY x.host, x.path`,
      [site.id, now - 30 * DAY, ...paths],
    );
    const by = new Map(rows.map((r) => [pageName(site, r.host, r.path), n(r.revenue)]));
    for (const f of some) f.revenue = by.get(f.target) ?? 0;
  }
}

// ---------------------------------------------------------------------------
// Running them
// ---------------------------------------------------------------------------

interface RunResult {
  /** When the checks last finished. */
  at?: number;
  last_pageview?: number;
  /** Pageviews of the last 7 days, and those whose page's status the browser told. */
  views?: number;
  known?: number;
  speed_at?: number;
}

const problemKey = (f: { kind: string; target: string }) => `${f.kind} ${f.target}`;

/** The problems that are there, or ended so lately that they'd go on, and those someone ignored. */
export async function knownProblems(db: Database, siteId: string, now: number) {
  const [rows, ignored] = await Promise.all([
    db.all<ProblemRow>("SELECT * FROM health_problems WHERE site_id = ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY started_at", [siteId, now - SAME_PROBLEM_MS]),
    db.all<{ kind: string; target: string }>("SELECT DISTINCT kind, target FROM health_problems WHERE site_id = ? AND ignored = 1 LIMIT 1000", [siteId]),
  ]);
  return { rows, ignored: new Set(ignored.map(problemKey)) };
}

/** The statements that write what began, changed and ended among the problems of `kinds`, and which are new. */
export function problemChanges(siteId: string, found: Found[], known: Awaited<ReturnType<typeof knownProblems>>, kinds: readonly HealthKind[], now: number): { statements: Statement[]; news: Found[] } {
  const key = problemKey;
  // The latest of each: one that ended and began again within three days is one problem.
  const rows = new Map(known.rows.map((r) => [key(r), r]));
  const seen = new Set(found.map(key));
  // Ignored stays ignored, however often it ends and comes back.
  const { ignored } = known;
  const statements: Statement[] = [];
  const news: Found[] = [];
  for (const f of found) {
    const row = rows.get(key(f));
    const values: SqlValue[] = [f.level, f.visits, f.revenue, JSON.stringify(f.detail)];
    if (!row) {
      if (!ignored.has(key(f))) news.push(f);
      statements.push({
        sql: `INSERT INTO health_problems (site_id, kind, target, started_at, level, visits, revenue, detail, ignored) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (site_id, kind, target, started_at) DO NOTHING`,
        params: [siteId, f.kind, f.target, now, ...values, ignored.has(key(f)) ? 1 : 0],
      });
    } else if (row.ended_at !== null || row.level !== f.level || n(row.visits) !== f.visits || n(row.revenue) !== f.revenue || row.detail !== values[3]) {
      statements.push({
        sql: "UPDATE health_problems SET level = ?, visits = ?, revenue = ?, detail = ?, ended_at = NULL WHERE site_id = ? AND kind = ? AND target = ? AND started_at = ?",
        params: [...values, siteId, f.kind, f.target, n(row.started_at)],
      });
    }
  }
  for (const r of known.rows) {
    if (r.ended_at !== null || seen.has(key(r)) || !kinds.includes(r.kind)) continue;
    statements.push({
      sql: "UPDATE health_problems SET ended_at = ? WHERE site_id = ? AND kind = ? AND target = ? AND started_at = ?",
      params: [now, siteId, r.kind, r.target, n(r.started_at)],
    });
  }
  return { statements, news };
}

/** A problem as alerts and emails tell it, which go to people who may not see an error's text, or revenue. */
export const forAnyone = <T extends Found>(f: T): T => errorFor(f, { texts: false, watch: false, revenue: false });

/** The alerts about new problems, if anyone gets them. Nothing about payments, nor an order that tells of revenue: they go to people who may not see it. */
export async function tellNews(rt: Runtime, site: Site, news: Found[], from: keyof typeof HEALTH_WAITING): Promise<HealthNews | null> {
  const shown = news
    .filter((f) => f.kind !== "payments_untraced" && f.level !== "low")
    .map((f) => forAnyone({ ...f, revenue: 0 }))
    .sort(worstFirst);
  return shown.length ? healthAlerts(rt, site, HEALTH_WAITING[from], shown.map((f) => describe(f, site.timezone))) : null;
}

/**
 * Checks one website, and writes what began, changed and ended. Returns the problems that are new, except on the first
 * run: what was already wrong then isn't news.
 */
export async function checkSite(rt: Runtime, site: Site, now = Date.now()): Promise<HealthNews | null> {
  const db = rt.db;
  const calm = inBackground(db);
  const w = web(site);
  const [before, known, lastRow] = await Promise.all([
    db.first<{ result: string | null }>("SELECT result FROM health_runs WHERE site_id = ? AND kind = 'data'", [site.id]),
    knownProblems(db, site.id, now),
    db.first<{ ts: number }>(`SELECT e.ts FROM events e WHERE e.site_id = ? AND e.type = 'pageview'${w.sql} AND e.ts > ? ORDER BY e.ts DESC LIMIT 1`, [site.id, ...w.params, now - 30 * DAY]),
  ]);
  const old = JSON.parse(before?.result ?? "{}") as RunResult;
  const { rows: open, ignored } = known;
  const last = n(lastRow?.ts ?? old.last_pageview);

  const result: RunResult = { at: now, last_pageview: last || undefined };
  const found: Found[] = [];
  let skipSpeed = false;
  if (!lastRow) {
    // Nothing for a month: that it stopped is all that's left to say, if it was noticed.
    const quiet = open.find((r) => r.kind === "script_quiet" && r.ended_at === null);
    if (quiet) found.push({ kind: quiet.kind, target: quiet.target, level: quiet.level, visits: 0, revenue: 0, detail: JSON.parse(quiet.detail) });
    found.push(...(await paymentsUntraced(db, site, now)));
    result.views = 0;
  } else {
    skipSpeed = !!site.settings.speed && n(old.speed_at) > now - SPEED_EVERY_MS;
    const [q, script, broken, untraced, slow] = await together(
      db,
      () => quietPages(db, site, open, ignored, now),
      () => scriptQuiet(db, site, last, now),
      () => brokenPages(db, site, open, ignored, now),
      () => paymentsUntraced(db, site, now),
      async () => (skipSpeed ? [] : slowPages(db, site, open, ignored, now)),
    );
    const errors = await errorProblems(db, calm, site, open, ignored, now);
    result.views = q.views;
    result.known = q.known;
    found.push(...script, ...broken, ...q.found, ...untraced, ...slow, ...errors);
    result.speed_at = skipSpeed ? old.speed_at : now;
    await pageRevenue(calm, site, found, now);
  }

  const kinds = DATA_KINDS.filter((k) => !(skipSpeed && k === "slow_page"));
  const { statements, news } = problemChanges(site.id, found, known, kinds, now);
  statements.push({ sql: "UPDATE health_runs SET result = ? WHERE site_id = ? AND kind = 'data'", params: [JSON.stringify(result), site.id] });
  // The first time there are visits, what was already wrong isn't news.
  // Nor what the daily look at the website already told.
  const told = new Set(open.filter((r) => r.kind === "broken_page" && r.ended_at === null).map((r) => r.target));
  const alerts = old.last_pageview ? await tellNews(rt, site, news.filter((f) => !((f.kind === "not_found" || f.kind === "page_error") && told.has(f.target))), "data") : null;
  await calm.batch([...statements, ...(alerts ? [alerts.statement] : [])]);
  return alerts;
}

/** The websites whose turn it is. */
const DUE = "FROM sites s LEFT JOIN health_runs r ON r.site_id = s.id AND r.kind = 'data' WHERE (r.ran_at IS NULL OR r.ran_at <= ?)";
export const healthDue = (now: number): Statement => ({ sql: `SELECT 1 ${DUE}`, params: [now - EVERY_MS] });

/** False when some are left, also after an error: the next run sends those before it checks anything, or its own would take their place. */
export async function sendNews(alerts: HealthNews, siteId: string): Promise<boolean> {
  try {
    return await alerts.send();
  } catch (err) {
    console.error(`[openrev] sending the health alerts of ${siteId} failed:`, err);
    return false;
  }
}

/** Checks the websites whose turn it is, and sends alerts about what's new. */
export async function runHealthChecks(rt: Runtime, now = Date.now()): Promise<void> {
  if (!(await sendWaitingHealthAlerts(rt))) return;
  const rows = await rt.db.all<Parameters<typeof parseSite>[0] & { ran_at: number | null }>(
    `SELECT s.*, r.ran_at ${DUE} ORDER BY COALESCE(r.ran_at, 0), s.id LIMIT ${sitesPerRun(rt)}`,
    [now - EVERY_MS],
  );
  for (const { ran_at: _ranAt, ...row } of rows) {
    // Its turn is over whatever happens, so a website whose checks fail doesn't hold up the others.
    await rt.db.run("INSERT INTO health_runs (site_id, kind, ran_at) VALUES (?, 'data', ?) ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at", [row.id, now]);
    let alerts: HealthNews | null = null;
    try {
      alerts = await checkSite(rt, parseSite(row), now);
    } catch (err) {
      console.error(`[openrev] health check of ${row.id} failed:`, err);
    }
    if (alerts && !(await sendNews(alerts, row.id))) return;
  }
}

export function deleteOldHealth(db: Database, now = Date.now()) {
  // An ignored one is how OpenRev knows to stay quiet about it.
  return db.batch([
    { sql: "DELETE FROM health_problems WHERE ended_at < ? AND ignored = 0", params: [now - KEEP_MS] },
    { sql: "DELETE FROM jobs WHERE name LIKE 'site-check:%' AND last_run_at < ?", params: [now - 2 * DAY] },
    // This one isn't a time: see readSpent.
    { sql: "DELETE FROM jobs WHERE name LIKE 'site-asked:%' AND last_run_at < ?", params: [Math.floor((now - 2 * DAY) / 1000) * 100] },
    ...oldUptime(now),
  ]);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

function worstFirst(a: Found, b: Found): number {
  const order = (f: Found) => (f.kind === "script_quiet" || f.kind === "site_down" || f.kind === "offline" ? 0 : f.level === "high" ? 1 : f.level === "medium" ? 2 : 3);
  return order(a) - order(b) || b.revenue - a.revenue || b.visits - a.visits || a.target.localeCompare(b.target);
}

const METRIC_NAMES: Record<SpeedMetric, string> = {
  lcp: "main content time (LCP)",
  inp: "reaction to a click (INP)",
  cls: "layout shift (CLS)",
  fcp: "first paint (FCP)",
  ttfb: "server answer (TTFB)",
};

const count = (v: unknown, one: string, many = `${one}s`) => `${n(v).toLocaleString("en-US")} ${n(v) === 1 ? one : many}`;

function hostOf(address: string): string {
  try {
    return new URL(address).hostname;
  } catch {
    return "another website";
  }
}

/** Every text in it without emails: an address can have one, such as /u/jane@example.com. */
function emailsOut<T>(v: T): T {
  if (typeof v === "string") return withoutEmails(v) as T;
  if (Array.isArray(v)) return v.map(emailsOut) as T;
  return v && typeof v === "object" ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, emailsOut(x)])) as T) : v;
}

/** A problem in words, for the dashboard, the API and alerts. */
export function describe<T extends Found>(problem: T, timezone: string): T & { title: string; text: string; fix: string } {
  const f = { ...problem, target: withoutEmails(problem.target), detail: emailsOut(problem.detail) };
  const d = f.detail;
  const page = oneLine(f.target);
  const say = (title: string, text: string, fix: string) => ({ ...f, title, text, fix });
  switch (f.kind) {
    case "script_quiet": {
      const when = new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(n(d.last_pageview));
      return say(
        `No pageviews since ${when}`,
        `Going by the last two weeks, at least ${count(d.usual_pageviews, "pageview")} would have come in since then.`,
        "Open your website and check that it works and that the tracking code is still in it. A new theme, a new release or a changed content security policy often removes or blocks it.",
      );
    }
    case "not_found":
    case "page_error": {
      const from = (d.from as { page?: string; address?: string; source?: string; visits: number }[] | undefined)?.[0];
      const name = from && oneLine(from.page !== undefined ? `your page ${from.page}` : from.address ? hostOf(from.address) : from.source);
      const some = n(from?.visits);
      const looked = n(d.looked_at);
      const direct = name === "Direct";
      const where = !name || !looked ? "" : some > looked / 2 ? (direct ? " Most opened it directly, without a link OpenRev can see." : ` Most came from ${name}.`) : direct ? "" : ` ${some} of the last ${looked} came from ${name}.`;
      const paid = n(d.paid_visits) ? ` ${count(d.paid_visits, "visit")} came from ads you pay for.` : "";
      const text = f.visits ? `${count(f.visits, "visit")} ended up there in the last 7 days.${where}${paid}` : "Nobody ended up there in the last 7 days, but OpenRev hasn't seen it work since either.";
      return f.kind === "not_found"
        ? say(`${page} doesn't exist (${n(d.status)})`, text, "Put the page back or redirect its address to the right one, and correct the link if it's yours.")
        : say(`${page} gives an error (${n(d.status)})`, text, "Look for this address in your server's error log, or ask whoever builds your website.");
    }
    case "page_quiet":
      return say(
        `${page} gets no visits any more`,
        `It had at least ${count(d.usual_pageviews, "pageview")} a week, and then none for at least 3 days, while the rest of the website went on.`,
        "If you removed the page, ignore this. Otherwise open it and check that it works, that it's still linked, and that the tracking code is in it.",
      );
    case "slow_page": {
      const p75 = n(d.p75);
      const value = d.metric === "cls" ? p75.toFixed(2) : p75 < 1000 ? `${Math.round(p75)} ms` : `${(p75 / 1000).toFixed(1)} s`;
      return say(
        `${page} is slow`,
        `One in four loads has a ${METRIC_NAMES[d.metric as SpeedMetric]} of ${value} or worse, which Google calls poor. ${count(f.visits, "visitor")} saw it in the last 30 days.`,
        "Open Speed to see on which devices and in which countries. Large images, heavy scripts and a slow server are the usual causes.",
      );
    }
    case "payments_untraced": {
      const text = `${count(d.payments, "payment")} of ${n(d.all_payments).toLocaleString("en-US")} in the last 30 days (${d.provider}) can't be credited to a visit, so their source is unknown.`;
      const fix =
        d.reason === "unknown_visitor_id"
          ? "Your checkout sends an id that isn't an OpenRev visitor's, such as your own user id. Send the openrev_visitor_id cookie instead."
          : d.reason === "no_checkout"
            ? "These subscriptions are made by your own server. Send the openrev_visitor_id cookie with them."
            : "Send the openrev_visitor_id cookie with your checkout, and put the tracking code on its success page.";
      return say("Payments aren't linked to visits", text, fix);
    }
    case "script_error": {
      const e = describeError(d);
      return say(e.title, e.text, e.fix);
    }
    case "offline": {
      const since = new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }).format(n(d.since));
      const why = d.reason === "certificate" ? "Its certificate isn't valid, so browsers warn visitors." : d.reason === "circles" ? "It redirects in circles." : typeof d.reason === "number" ? `It answers with an error (${d.reason}).` : "OpenRev got no answer.";
      return say(
        "Your website is down",
        `${why} That's so since ${since}, seen at least twice, a few minutes apart.`,
        d.reason === "certificate" ? "Renew the certificate at your host, and check that it covers your domain, also with www." : "Open your website from another network, such as your phone's. If it's down there too, ask your host. If not, your host may be turning OpenRev away.",
      );
    }
    case "site_down":
      return d.status === "certificate"
        ? say("Browsers may refuse to open your website", "Its certificate isn't valid, so browsers warn visitors and most turn back. OpenRev saw it twice, and no pageviews came in meanwhile.", "Renew the certificate at your host, and check that it covers your domain, also with www.")
        : say(
            "Your website doesn't answer",
            `${typeof d.status === "number" ? `It answers with an error (${d.status}).` : "OpenRev couldn't reach it."} It tried at least twice, half an hour apart or more, and no pageviews came in meanwhile.`,
            "Open your website from another network, such as your phone's. If it's down there too, ask your host. If not, your host may be turning OpenRev away.",
          );
    case "certificate":
      if (d.apex)
        return say("Browsers refuse your address without www", "The certificate there isn't valid for it. Visitors who type your domain without www get a warning, and most turn back.", "Get a certificate for both addresses, with and without www, at your host.");
      return say(
        d.ended ? "Your website's certificate has ended" : "Your website's certificate ends soon",
        `It ${d.ended ? "was" : "is"} valid until ${new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "long", day: "numeric" }).format(n(d.ends))}. ${d.ended ? "Browsers now" : "After that, browsers"} warn visitors before they open your website.`,
        "Most hosts renew it by themselves about a month ahead, so that probably failed. Renew it at your host.",
      );
    case "no_https":
      return say("Your website also opens without https", "Visitors who type your address or follow an old link get it over http. Browsers call that not secure.", "Turn on the redirect from http to https at your host.");
    case "robots_blocked":
      return say("robots.txt keeps Google out", "It asks Google not to open your home page, so your website can disappear from the results.", 'Look for "Disallow: /" in your robots.txt. It\'s often left over from before the website was public.');
    case "broken_page": {
      const why = d.status === "circles" ? "redirects in circles" : n(d.status) >= 500 ? `gives an error (${n(d.status)})` : `doesn't exist (${n(d.status)})`;
      return say(
        `${page} ${why}`,
        `OpenRev opened it and got no page.${f.visits ? ` It had ${count(f.visits, "pageview")} in the last 7 days.` : d.listed ? " It's in your sitemap, so search engines send people there." : ""}`,
        f.visits || !d.listed ? "Open it to check. Put the page back, or redirect its address to the right one." : "Put the page back, or take it out of your sitemap.",
      );
    }
    case "tags_lost":
      return say(
        `${page} loses campaign tags`,
        "It redirects, and drops what comes after the ? in the address. Visits from your ads and campaigns then count as direct, and ad clicks can't be matched.",
        "Use the final address in your ads and links, or make the redirect keep the whole address.",
      );
    case "noindex":
      return say(`${page} is hidden from search engines`, `The page asks search engines to leave it out of their results (noindex). It had ${count(f.visits, "pageview")} in the last 7 days.`, "Fine if you meant it: then ignore this. Otherwise remove the noindex tag or header.");
    case "no_script":
      return say(`${page} has no tracking code`, "Your other pages have it in their HTML, and no visit to this one came in for a month.", "Add the tracking code to this page. On a page after checkout, OpenRev needs it to link the payment to the visit.");
    case "mixed_content":
      return say(`${page} loads files without https`, `${count(d.count, "file")} on it ${n(d.count) === 1 ? "has an address" : "have addresses"} that ${n(d.count) === 1 ? "starts" : "start"} with http://. Browsers block some of those, so parts of the page can be missing.`, "Change these addresses to https://.");
    case "canonical_away":
      return say(`${page} points search engines to another website`, `Its canonical address is on ${oneLine(d.canonical)}, so search engines show that website instead.`, "Fine if the original is there: then ignore this. Otherwise set the canonical link to the page's own address.");
    case "missing_tags": {
      const names: Record<string, string> = { title: "title", description: "description", canonical: "canonical link" };
      const missing = (d.missing as string[]).map((m) => names[m]);
      return say(
        `${page} has no ${missing.join(" and no ")}`,
        "OpenRev didn't find it in the page's HTML. Search engines show the title and description in their results; the canonical link tells them which address counts when a page has several.",
        "Add it in your website's page settings. If a script adds it later, ignore this.",
      );
    }
    case "no_sitemap":
      return say("There's no sitemap", "OpenRev found none at /sitemap.xml or in robots.txt. A sitemap helps search engines find all your pages.", "Most website builders can make one. Name its address in robots.txt if it's somewhere else.");
  }
}

/** What the daily look at the website keeps about how it went (health-check.ts). */
export interface CheckState {
  at?: number;
  refused?: boolean;
  notAllowed?: boolean;
  noVisits?: boolean;
  late?: number;
  down?: unknown;
  /** When it last looked at everything. */
  full?: number;
  pages?: { at: number }[];
}

function checkSummary(on: boolean, r: CheckState) {
  const at = r.at ?? null;
  return { on, checked_at: on ? at : null, outcome: !on || !at ? null : r.noVisits ? ("no_visits" as const) : r.late ? ("slow" as const) : r.notAllowed ? ("not_allowed" as const) : r.refused ? ("refused" as const) : r.down !== undefined ? ("no_answer" as const) : ("ok" as const), pages: on && at ? (r.pages ?? []).filter((p) => p.at >= (r.full ?? at)).length : 0 };
}

/**
 * What's wrong now, worst first, and what ended in the last 30 days. Without `revenue`, nothing in it tells of payments.
 * Without `errors`, nothing tells of errors on the pages: that's for share links, but not a demo instance's.
 * `shared`: for a share link, which doesn't say which page is watched.
 */
export async function healthReport(db: Database, site: Site, opts: { revenue: boolean; errors?: ErrorAccess; now?: number; checksOff?: boolean; jobsWait?: boolean; shared?: boolean }) {
  const now = opts.now ?? Date.now();
  // Turned off just while it was looking, the last check may have left some.
  const errors = site.settings.errors ? opts.errors : undefined;
  const visible = (opts.revenue ? "" : " AND kind <> 'payments_untraced'") + (errors ? "" : " AND kind <> 'script_error'");
  // Counted back from today's date: when the clocks change, a day has 23 or 25 hours.
  const today = Date.parse(formatLocalDate(site.timezone, now));
  const week = Array.from({ length: 7 }, (_, i) => new Date(today - i * DAY).toISOString().slice(0, 10));
  // The outages that ended are in `uptime`, each by itself.
  const [taken, runs, open, over] = await Promise.all([
    errors ? errorsTaken(db, site.id, week) : { collected: false, left_out: [] },
    db.all<{ kind: string; result: string | null }>("SELECT kind, result FROM health_runs WHERE site_id = ?", [site.id]),
    db.all<ProblemRow>(`SELECT * FROM health_problems WHERE site_id = ? AND ended_at IS NULL${visible}`, [site.id]),
    db.all<ProblemRow>(`SELECT * FROM health_problems WHERE site_id = ? AND ended_at > ? AND kind <> 'offline'${visible} ORDER BY ended_at DESC, started_at DESC, target LIMIT 50`, [site.id, now - 30 * DAY]),
  ]);
  const resultOf = (kind: string) => JSON.parse(runs.find((r) => r.kind === kind)?.result ?? "{}");
  const result = resultOf("data") as RunResult;
  const may = { ...(errors ?? { texts: false, watch: false }), revenue: opts.revenue };
  const recorded = may.watch ? [...open, ...over].flatMap((r) => (r.kind === "script_error" ? ((parseDetail(r) as ErrorDetail).recording ?? []) : [])) : [];
  const recordings = await recordingsLeft(db, site.id, [...new Set(recorded)].slice(0, 90));
  const problem = (r: ProblemRow): HealthProblem => ({
    ...describe(errorFor({ kind: r.kind, target: r.target, level: r.level, visits: n(r.visits), revenue: opts.revenue ? n(r.revenue) : 0, detail: parseDetail(r) }, may, recordings), site.timezone),
    started_at: n(r.started_at),
    ended_at: r.ended_at === null ? null : n(r.ended_at),
    ignored: !!r.ignored,
  });
  const watched = !!site.settings.uptime && !opts.checksOff;
  const uptimeState = resultOf("uptime") as UptimeState;
  const uptime = await uptimeReport(db, site, uptimeState, watched, now, { address: !!opts.errors && !opts.shared, jobsWait: opts.jobsWait });
  const hidden = (kind: string) => (kind === "offline" ? !watched : kind === "site_down" && watched && tellsUptime(uptimeState, now));
  // Turned off just while it was looking, the last look may have left some.
  const looks = !!site.settings.siteCheck && !opts.checksOff;
  // And a broken page that visitors' browsers told of is listed once, as that.
  const told = new Set(open.filter((r) => r.kind === "not_found" || r.kind === "page_error").map((r) => r.target));
  const current = open.filter((r) => (looks || !(CHECK_KINDS as readonly string[]).includes(r.kind)) && !(r.kind === "broken_page" && told.has(r.target)) && !hidden(r.kind)).map(problem).sort(worstFirst);
  const report = {
    checked_at: result.at ?? null,
    last_pageview: result.last_pageview ?? null,
    /** In the last 7 days, without the website's apps. */
    pageviews: result.views ?? 0,
    /** With fewer, there's no telling what's normal. */
    enough: n(result.views) >= MIN_EXPECTED,
    /** The share of those pageviews whose page's status is known: broken pages rest on these. */
    status_share: result.views ? n(result.known) / result.views : null,
    /** The daily look at the website itself. */
    site_check: checkSummary(looks, resultOf("check") as CheckState),
    /** Whether it's up, from a look every few minutes. */
    uptime,
    /** Whether errors on the pages are collected, whether any came in in the last 7 days, and how many the limits left out. */
    ...(opts.errors ? { page_errors: { on: !!errors, ...taken } } : {}),
    problems: current.filter((p) => !p.ignored),
    ignored: current.filter((p) => p.ignored),
    ended: over.map(problem),
  };
  return opts.revenue ? report : withoutRevenue(report);
}

/** Hides a problem from the list and from alerts, also when it comes back, or shows it again. False when there's no such problem. */
export async function ignoreProblem(db: Database, siteId: string, p: { kind: string; target: string; ignored: boolean; revenue: boolean }): Promise<boolean> {
  if (p.kind === "payments_untraced" && !p.revenue) return false;
  // It's named without emails (describe), so that can be more than one page.
  const named = p.target.includes("[email]") ? await db.all<{ target: string }>("SELECT DISTINCT target FROM health_problems WHERE site_id = ? AND kind = ?", [siteId, p.kind]) : [];
  const targets = new Set([p.target, ...named.map((r) => r.target).filter((target) => withoutEmails(target) === p.target)]);
  let changed = false;
  for (const target of targets) if (await ignoreOne(db, siteId, { ...p, target })) changed = true;
  return changed;
}

async function ignoreOne(db: Database, siteId: string, p: { kind: string; target: string; ignored: boolean }): Promise<boolean> {
  // Every time it was there, so that showing it again holds too, also after it ended.
  const res = await db.run(
    `UPDATE health_problems SET ignored = ? WHERE site_id = ? AND kind = ? AND target = ?
       AND (? = 0 OR EXISTS (SELECT 1 FROM health_problems o WHERE o.site_id = ? AND o.kind = ? AND o.target = ? AND o.ended_at IS NULL))`,
    [p.ignored ? 1 : 0, siteId, p.kind, p.target, p.ignored ? 1 : 0, siteId, p.kind, p.target],
  );
  return res.changes > 0;
}
