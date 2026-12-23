import type { Runtime } from "../context";
import type { Database, SqlValue, Statement } from "../db/types";
import { withoutRevenue } from "../lib/revenue";
import type { SpeedMetric } from "../lib/speed";
import { offsetAt, resolveRange } from "../lib/time";
import { matchPath } from "../lib/validate";
import { sendHealthAlerts } from "./alerts";
import type { MatchReason } from "./match";
import { parseSite, type Site } from "./sites";
import { speedReport } from "./speed-report";
import { tracedRevenue } from "./traced";

/**
 * Site Health: what's wrong with a website, and what to do about it. The checks here only read what OpenRev already
 * has; they ask nothing of the website. The scheduler runs them for each website every few hours, and keeps every
 * problem with when it began and ended. The daily look at the website itself is in health-check.ts, and keeps its
 * problems here too.
 */

const DATA_KINDS = ["script_quiet", "page_error", "not_found", "payments_untraced", "page_quiet", "slow_page"] as const;
/** What the daily look at the website finds. */
export const CHECK_KINDS = ["site_down", "certificate", "no_https", "robots_blocked", "broken_page", "tags_lost", "noindex", "no_script", "mixed_content", "canonical_away", "missing_tags", "no_sitemap"] as const;
export const HEALTH_KINDS = [...DATA_KINDS, ...CHECK_KINDS] as const;
export type HealthKind = (typeof HEALTH_KINDS)[number];
export type HealthLevel = "high" | "medium" | "low";

/** A problem found now. `target` tells problems of one kind apart: a page's path, or a reason. */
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
/** Each website is checked this often, and a few per run: D1 allows about 1,000 statements per Worker invocation. */
const EVERY_MS = 6 * HOUR;
const SITES_PER_RUN = 8;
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
/** Loads of each broken page that are looked at for where visitors came from. */
const MAX_LOADS = 200;
/** Payments that must be missing a visit for the same reason, and the least share of all payments. */
const MIN_UNTRACED = 3;
const MIN_UNTRACED_SHARE = 0.2;
/** Reasons the owner can do something about. */
const FIXABLE = new Set<MatchReason>(["no_visitor_id", "unknown_visitor_id", "no_checkout"]);

const n = (v: unknown) => Number(v ?? 0);
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

/** Leaves out screens of the website's apps: they come in whatever happens to the website. */
function web(site: Site): { sql: string; params: SqlValue[] } {
  const ids = (site.settings.appIds ?? []).slice(0, 10);
  return ids.length ? { sql: ` AND COALESCE(e.hostname, '') NOT IN (${marks(ids)})`, params: ids } : { sql: "", params: [] };
}

/** Pages are named by path, and by host too when it isn't the website's own domain. */
export const pageName = (site: Site, host: string | null, path: string) => (!host || host === site.domain ? path : host + path);
const pathOf = (target: string) => target.slice(Math.max(0, target.indexOf("/")));

/** The same time of day so many weeks ago, also when the clocks changed in between. */
function weeksAgo(tz: string, t: number, weeks: number): number {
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

/**
 * Broken pages that visitors reach. A page that was found broken stays so until it's seen working, or nobody met it
 * broken for a month: no news isn't good news.
 */
async function brokenPages(db: Database, site: Site, open: ProblemRow[], now: number): Promise<Found[]> {
  const week = now - 7 * DAY;
  const month = now - 30 * DAY;
  const w = web(site);
  const earlier = open.filter((r) => r.ended_at === null && (r.kind === "not_found" || r.kind === "page_error")).slice(0, 2 * MAX_PER_KIND);
  const paths = [...new Set(earlier.map((r) => pathOf(r.target)))];
  const rows = await db.all<{ hostname: string | null; path: string; bad: number; visits: number; paid: number; last_bad: number }>(
    `SELECT e.hostname, e.path, COUNT(*) AS bad, COUNT(DISTINCT e.session_id) AS visits, MAX(e.ts) AS last_bad,
            COUNT(DISTINCT CASE WHEN s.channel LIKE 'Paid%' AND s.entry_page = e.path THEN e.session_id END) AS paid
     FROM events e JOIN sessions s ON s.id = e.session_id
     WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND ${BAD}${w.sql}
     GROUP BY e.hostname, e.path
     HAVING COUNT(DISTINCT e.visitor_id) >= ${MIN_VISITORS}${paths.length ? ` OR e.path IN (${marks(paths)})` : ""}
     ORDER BY visits DESC, last_bad DESC LIMIT ${4 * MAX_PER_KIND}`,
    [site.id, week, ...w.params, ...paths],
  );
  const known = new Map(earlier.map((r) => [r.target, r]));
  const all = new Map(rows.map((r) => [pageName(site, r.hostname, r.path), { ...r, status: 0, from: [] as unknown[] }]));
  // Those nobody met this week.
  for (const r of earlier) {
    const lastBad = n((JSON.parse(r.detail) as { last_bad?: number }).last_bad);
    if (!all.has(r.target) && lastBad > month) all.set(r.target, { hostname: null, path: pathOf(r.target), bad: 0, visits: 0, paid: 0, last_bad: lastBad, status: 0, from: [] });
  }
  if (!all.size) return [];
  const names = [...new Set([...all.values()].map((r) => r.path))].slice(0, 80);
  const fine = new Map(
    (
      await db.all<{ hostname: string | null; path: string; last_ok: number; week: number }>(
        `SELECT e.hostname, e.path, MAX(e.ts) AS last_ok, SUM(CASE WHEN e.ts >= ? THEN 1 ELSE 0 END) AS week FROM events e
         WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.status IS NOT NULL AND NOT (${BAD})${w.sql} AND e.path IN (${marks(names)})
         GROUP BY e.hostname, e.path`,
        [week, site.id, month, ...w.params, ...names],
      )
    ).map((r) => [pageName(site, r.hostname, r.path), r]),
  );
  // Where they came from: of each page's latest loads, the page before it in the visit (not itself, after a reload), or
  // for a visit's first page where the visit came from. COALESCE keeps SQLite on the events_session index.
  const loads = await db.all<{ hostname: string | null; path: string; status: number; session_id: string; previous: string | null; referrer: string | null; source: string | null }>(
    `SELECT x.hostname, x.path, x.status, x.session_id, s.referrer, s.source,
            (SELECT p.path FROM events p WHERE p.session_id = x.session_id AND COALESCE(p.type, '') = 'pageview' AND p.ts < x.ts AND p.path <> x.path ORDER BY p.ts DESC LIMIT 1) AS previous
     FROM (SELECT e.hostname, e.path, e.status, e.ts, e.session_id, ROW_NUMBER() OVER (PARTITION BY e.hostname, e.path ORDER BY e.ts DESC) AS nr
           FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND ${BAD}${w.sql} AND e.path IN (${marks(names)})) x
     JOIN sessions s ON s.id = x.session_id WHERE x.nr <= ${MAX_LOADS} ORDER BY x.ts DESC`,
    [site.id, week, ...w.params, ...names],
  );
  const byPage = new Map<string, typeof loads>();
  for (const l of loads) {
    const name = pageName(site, l.hostname, l.path);
    byPage.set(name, [...(byPage.get(name) ?? []), l]);
  }

  const found: Found[] = [];
  for (const [target, r] of all) {
    const ok = fine.get(target);
    const old = known.get(target);
    const mine = byPage.get(target) ?? [];
    const before = old ? (JSON.parse(old.detail) as { status: number; from?: unknown[] }) : null;
    const status = n(mine[0]?.status ?? before?.status);
    // Seen working since: fixed. But a server's error can come and go: that counts while it still happens, in one load in ten.
    const comesAndGoes = status >= 500 && n(r.last_bad) > now - DAY && n(r.bad) >= (n(r.bad) + n(ok?.week)) / 10;
    if (!status || (n(ok?.last_ok) > n(r.last_bad) && !comesAndGoes)) continue;
    const from = new Map<string, { page?: string; address?: string; source?: string; visits: number }>();
    const counted = new Set<string>();
    for (const l of mine) {
      if (counted.has(l.session_id)) continue;
      counted.add(l.session_id);
      const link = l.previous !== null ? { page: l.previous } : l.referrer ? { address: l.referrer } : { source: l.source ?? "Direct" };
      const key = JSON.stringify(link);
      from.set(key, { ...link, visits: (from.get(key)?.visits ?? 0) + 1 });
    }
    const gone = status === 404 || status === 410;
    found.push({
      kind: gone ? "not_found" : "page_error",
      target,
      level: gone && !n(r.paid) ? "medium" : "high",
      visits: n(r.visits),
      revenue: 0,
      detail: { status, paid_visits: n(r.paid), last_bad: n(r.last_bad), from: mine.length ? [...from.values()].sort((a, b) => b.visits - a.visits).slice(0, 5) : (before?.from ?? []) },
    });
  }
  return found.sort((a, b) => b.visits - a.visits).slice(0, 2 * MAX_PER_KIND);
}

/** Pages whose visits stopped, while the same days of both earlier weeks had some. It goes on until they get visits again. */
async function quietPages(db: Database, site: Site, open: ProblemRow[], now: number): Promise<{ found: Found[]; known: number; views: number }> {
  const w = web(site);
  const [week, quiet] = [now - 7 * DAY, now - 3 * DAY];
  const at = (t: number, weeks: number) => weeksAgo(site.timezone, t, weeks);
  const totals = await db.first<{ views: number; known: number; quiet: number; before: number }>(
    `SELECT SUM(CASE WHEN e.ts >= ? THEN 1 ELSE 0 END) AS views, SUM(CASE WHEN e.ts >= ? AND e.status IS NOT NULL THEN 1 ELSE 0 END) AS known,
            SUM(CASE WHEN e.ts >= ? THEN 1 ELSE 0 END) AS quiet, SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) AS before
     FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ?${w.sql}`,
    [week, week, quiet, at(quiet, 1), at(now, 1), site.id, at(quiet, 1), ...w.params],
  );
  const result = { found: [] as Found[], known: n(totals?.known), views: n(totals?.views) };
  const excluded = (path: string) => !!site.settings.excludedPaths?.some((p) => p.trim() && matchPath(p.trim(), path));

  const earlier = open.filter((r) => r.kind === "page_quiet" && r.ended_at === null && n(r.started_at) > now - 30 * DAY && !excluded(r.target)).slice(0, MAX_PER_KIND);
  if (earlier.length) {
    const alive = await db.all<{ path: string }>(
      `SELECT DISTINCT e.path FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ?${w.sql} AND e.path IN (${marks(earlier)})`,
      [site.id, quiet, ...w.params, ...earlier.map((r) => r.target)],
    );
    const back = new Set(alive.map((r) => r.path));
    for (const r of earlier) if (!back.has(r.target)) result.found.push({ kind: "page_quiet", target: r.target, level: "medium", visits: 0, revenue: 0, detail: JSON.parse(r.detail) });
  }
  // Only while the rest of the website is about as busy as before: otherwise it isn't about this page.
  if (n(totals?.quiet) < n(totals?.before) / 2) return result;
  const stopped = await db.all<{ path: string; week2: number; week3: number }>(
    `SELECT e.path, SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) AS week2, SUM(CASE WHEN e.ts < ? THEN 1 ELSE 0 END) AS week3
     FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ?${w.sql} GROUP BY e.path
     HAVING MAX(e.ts) < ? AND SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_WEEKLY} AND SUM(CASE WHEN e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_WEEKLY}
        AND SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_SAME_DAYS} AND SUM(CASE WHEN e.ts >= ? AND e.ts < ? THEN 1 ELSE 0 END) >= ${MIN_SAME_DAYS}
     ORDER BY week2 DESC LIMIT 100`,
    [now - 14 * DAY, week, now - 14 * DAY, site.id, now - 21 * DAY, ...w.params, quiet, now - 14 * DAY, week, now - 14 * DAY, at(quiet, 1), at(now, 1), at(quiet, 2), at(now, 2)],
  );
  const listed = new Set(result.found.map((f) => f.target));
  for (const r of stopped) {
    if (result.found.length >= MAX_PER_KIND) break;
    if (listed.has(r.path) || excluded(r.path)) continue;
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
async function slowPages(db: Database, site: Site, now: number): Promise<Found[]> {
  if (!site.settings.speed) return [];
  const report = await speedReport(db, { site, range: resolveRange(site.timezone, { period: "30d" }, now), filters: [], revenue: false }, { timezone: site.timezone, limit: 500 });
  return report.pages
    .flatMap((p) => {
      const poor = CORE_METRICS.filter((m) => p[m] && !p[m]!.few && p[m]!.rating === "poor").sort((a, b) => p[b]!.poor - p[a]!.poor)[0];
      return poor && p.visitors > 0 ? [{ kind: "slow_page" as const, target: p.page, level: "medium" as const, visits: p.visitors, revenue: 0, detail: { metric: poor, p75: p[poor]!.p75 } }] : [];
    })
    .sort((a, b) => b.visits - a.visits)
    .slice(0, MAX_SLOW);
}

/** What visitors who saw each page paid in the last 30 days, like the dashboard's Pages report. */
export async function pageRevenue(db: Database, site: Site, found: Found[], now: number): Promise<void> {
  const mine = found.filter((f) => f.target.includes("/"));
  const paths = [...new Set(mine.map((f) => pathOf(f.target)))].slice(0, 90);
  if (!paths.length) return;
  const rows = await db.all<{ path: string; revenue: number }>(
    `SELECT x.path, SUM(x.revenue) AS revenue FROM (
       SELECT DISTINCT p.id, p.revenue, e.path FROM payments p
       JOIN events e ON e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND e.type = 'pageview' AND e.ts <= p.ts
       WHERE p.site_id = ? AND p.ts >= ? AND p.visitor_id IS NOT NULL AND e.path IN (${marks(paths)})) x GROUP BY x.path`,
    [site.id, now - 30 * DAY, ...paths],
  );
  const by = new Map(rows.map((r) => [r.path, n(r.revenue)]));
  for (const f of mine) f.revenue = by.get(pathOf(f.target)) ?? 0;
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

/** The problems that are there, or ended so lately that they'd go on, and those someone ignored. */
export async function knownProblems(db: Database, siteId: string, now: number) {
  const [rows, ignored] = await Promise.all([
    db.all<ProblemRow>("SELECT * FROM health_problems WHERE site_id = ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY started_at", [siteId, now - SAME_PROBLEM_MS]),
    db.all<{ kind: string; target: string }>("SELECT DISTINCT kind, target FROM health_problems WHERE site_id = ? AND ignored = 1 LIMIT 1000", [siteId]),
  ]);
  return { rows, ignored };
}

/** The statements that write what began, changed and ended among the problems of `kinds`, and which are new. */
export function problemChanges(siteId: string, found: Found[], known: Awaited<ReturnType<typeof knownProblems>>, kinds: readonly HealthKind[], now: number): { statements: Statement[]; news: Found[] } {
  const key = (f: { kind: string; target: string }) => `${f.kind} ${f.target}`;
  // The latest of each: one that ended and began again within three days is one problem.
  const rows = new Map(known.rows.map((r) => [key(r), r]));
  const seen = new Set(found.map(key));
  // Ignored stays ignored, however often it ends and comes back.
  const ignored = new Set(known.ignored.map(key));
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

/** Sends alerts about new problems. Nothing about payments, nor an order that tells of revenue: they go to people who may not see it. */
export async function tellNews(rt: Runtime, site: Site, news: Found[]): Promise<void> {
  const shown = news
    .filter((f) => f.kind !== "payments_untraced" && f.level !== "low")
    .map((f) => ({ ...f, revenue: 0 }))
    .sort(worstFirst);
  if (shown.length) await sendHealthAlerts(rt, site, shown.map((f) => describe(f, site.timezone)));
}

/**
 * Checks one website, and writes what began, changed and ended. Returns the problems that are new, except on the first
 * run: what was already wrong then isn't news.
 */
export async function checkSite(rt: Runtime, site: Site, now = Date.now()): Promise<Found[]> {
  const db = rt.db;
  const w = web(site);
  const [before, known, lastRow] = await Promise.all([
    db.first<{ result: string | null }>("SELECT result FROM health_runs WHERE site_id = ? AND kind = 'data'", [site.id]),
    knownProblems(db, site.id, now),
    db.first<{ ts: number }>(`SELECT e.ts FROM events e WHERE e.site_id = ? AND e.type = 'pageview'${w.sql} ORDER BY e.ts DESC LIMIT 1`, [site.id, ...w.params]),
  ]);
  const old = JSON.parse(before?.result ?? "{}") as RunResult;
  const open = known.rows;
  const last = n(lastRow?.ts);
  // Never used: there's nothing to say.
  if (!last) return [];

  const result: RunResult = { at: now, last_pageview: last };
  const found: Found[] = [];
  let skipSpeed = false;
  if (last < now - 30 * DAY) {
    // Nothing for a month: that it stopped is all that's left to say, if it was noticed.
    const quiet = open.find((r) => r.kind === "script_quiet" && r.ended_at === null);
    if (quiet) found.push({ kind: quiet.kind, target: quiet.target, level: quiet.level, visits: 0, revenue: 0, detail: JSON.parse(quiet.detail) });
    result.views = 0;
  } else {
    const q = await quietPages(db, site, open, now);
    result.views = q.views;
    result.known = q.known;
    found.push(...(await scriptQuiet(db, site, last, now)), ...(await brokenPages(db, site, open, now)), ...q.found, ...(await paymentsUntraced(db, site, now)));
    skipSpeed = !!site.settings.speed && n(old.speed_at) > now - SPEED_EVERY_MS;
    if (!skipSpeed) found.push(...(await slowPages(db, site, now)));
    result.speed_at = skipSpeed ? old.speed_at : now;
    await pageRevenue(db, site, found, now);
  }

  const kinds = DATA_KINDS.filter((k) => !(skipSpeed && k === "slow_page"));
  const { statements, news } = problemChanges(site.id, found, known, kinds, now);
  statements.push({ sql: "UPDATE health_runs SET result = ? WHERE site_id = ? AND kind = 'data'", params: [JSON.stringify(result), site.id] });
  await db.batch(statements);
  return before?.result ? news : [];
}

/** Checks the websites whose turn it is, and sends alerts about what's new. */
export async function runHealthChecks(rt: Runtime, now = Date.now()): Promise<void> {
  const rows = await rt.db.all<Parameters<typeof parseSite>[0] & { ran_at: number | null }>(
    `SELECT s.*, r.ran_at FROM sites s LEFT JOIN health_runs r ON r.site_id = s.id AND r.kind = 'data'
     WHERE r.ran_at IS NULL OR r.ran_at <= ? ORDER BY COALESCE(r.ran_at, 0), s.id LIMIT ${SITES_PER_RUN}`,
    [now - EVERY_MS],
  );
  for (const { ran_at: _ranAt, ...row } of rows) {
    // Its turn is over whatever happens, so a website whose checks fail doesn't hold up the others.
    await rt.db.run("INSERT INTO health_runs (site_id, kind, ran_at) VALUES (?, 'data', ?) ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at", [row.id, now]);
    try {
      const site = parseSite(row);
      await tellNews(rt, site, await checkSite(rt, site, now));
    } catch (err) {
      console.error(`[openrev] health check of ${row.id} failed:`, err);
    }
  }
}

export function deleteOldHealth(db: Database, now = Date.now()) {
  return db.run("DELETE FROM health_problems WHERE ended_at < ?", [now - KEEP_MS]);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

function worstFirst(a: Found, b: Found): number {
  const order = (f: Found) => (f.kind === "script_quiet" || f.kind === "site_down" ? 0 : f.level === "high" ? 1 : f.level === "medium" ? 2 : 3);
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

/** Text from visitors' browsers (paths, sources) on one line, so it can't pass for a line of ours in a message. */
export const oneLine = (v: unknown, max = 200) =>
  String(v ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim()
    .slice(0, max);

function hostOf(address: string): string {
  try {
    return new URL(address).hostname;
  } catch {
    return "another website";
  }
}

/** A problem in words, for the dashboard, the API and alerts. */
export function describe<T extends Found>(f: T, timezone: string): T & { title: string; text: string; fix: string } {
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
      const from = (d.from as { page?: string; address?: string; source?: string }[] | undefined)?.[0];
      const name = from && oneLine(from.page !== undefined ? `your page ${from.page}` : from.address ? hostOf(from.address) : from.source);
      const where = !name ? "" : name === "Direct" ? " Most opened it directly, without a link OpenRev can see." : ` Most came from ${name}.`;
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
    case "site_down":
      return d.status === "certificate"
        ? say("Browsers may refuse to open your website", "Its certificate isn't valid, so browsers warn visitors and most turn back. OpenRev saw it twice, and no pageviews came in meanwhile.", "Renew the certificate at your host, and check that it covers your domain, also with www.")
        : say(
            "Your website doesn't answer",
            `${typeof d.status === "number" ? `It answers with an error (${d.status}).` : "OpenRev couldn't reach it."} It tried at least twice, half an hour apart, and no pageviews came in meanwhile.`,
            "Open your website from another network, such as your phone's. If it's down there too, ask your host. If not, your host may be turning OpenRev away.",
          );
    case "certificate":
      return say(
        n(d.ends) > n(d.now) ? "Your website's certificate ends soon" : "Your website's certificate has ended",
        `It's valid until ${new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "long", day: "numeric" }).format(n(d.ends))}. After that, browsers warn visitors before they open your website.`,
        "Most hosts renew it by themselves about a month ahead, so that probably failed. Renew it at your host.",
      );
    case "no_https":
      return say("Your website also opens without https", "Visitors who type your address or follow an old link get it over http. Browsers call that not secure.", "Turn on the redirect from http to https at your host.");
    case "robots_blocked":
      return say("robots.txt keeps Google out", "It asks Google not to open your home page, so your website can disappear from the results.", 'Look for "Disallow: /" in your robots.txt. It\'s often left over from before the website was public.');
    case "broken_page": {
      const why = d.status === "too_many_redirects" ? "redirects in circles" : n(d.status) >= 500 ? `gives an error (${n(d.status)})` : `doesn't exist (${n(d.status)})`;
      return say(
        `${page} ${why}`,
        f.visits ? `OpenRev opened it and got no page. It had ${count(f.visits, "pageview")} in the last 7 days.` : "OpenRev opened it and got no page. It's in your sitemap, so search engines send people there.",
        f.visits ? "Open it to check. Put the page back, or redirect its address to the right one." : "Put the page back, or take it out of your sitemap.",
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
      return say(`${page} has no tracking code`, "Your other pages have it in their HTML, and no visit to this one ever came in.", "Add the tracking code to this page. On a page after checkout, OpenRev needs it to link the payment to the visit.");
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
  down?: unknown;
  pages?: { at: number }[];
}

function checkSummary(on: boolean, r: CheckState) {
  const at = r.at ?? null;
  return { on, checked_at: on ? at : null, outcome: !on || !at ? null : r.notAllowed ? ("not_allowed" as const) : r.refused ? ("refused" as const) : r.down !== undefined ? ("no_answer" as const) : ("ok" as const), pages: on && at ? (r.pages ?? []).filter((p) => p.at === at).length : 0 };
}

/** What's wrong now, worst first, and what ended in the last 30 days. Without `revenue`, nothing in it tells of payments. */
export async function healthReport(db: Database, site: Site, opts: { revenue: boolean; now?: number }) {
  const now = opts.now ?? Date.now();
  const visible = opts.revenue ? "" : " AND kind <> 'payments_untraced'";
  const [runs, open, over] = await Promise.all([
    db.all<{ kind: string; result: string | null }>("SELECT kind, result FROM health_runs WHERE site_id = ?", [site.id]),
    db.all<ProblemRow>(`SELECT * FROM health_problems WHERE site_id = ? AND ended_at IS NULL${visible}`, [site.id]),
    db.all<ProblemRow>(`SELECT * FROM health_problems WHERE site_id = ? AND ended_at > ?${visible} ORDER BY ended_at DESC, started_at DESC, target LIMIT 50`, [site.id, now - 30 * DAY]),
  ]);
  const resultOf = (kind: string) => JSON.parse(runs.find((r) => r.kind === kind)?.result ?? "{}");
  const result = resultOf("data") as RunResult;
  const problem = (r: ProblemRow): HealthProblem => ({
    ...describe({ kind: r.kind, target: r.target, level: r.level, visits: n(r.visits), revenue: opts.revenue ? n(r.revenue) : 0, detail: JSON.parse(r.detail) }, site.timezone),
    started_at: n(r.started_at),
    ended_at: r.ended_at === null ? null : n(r.ended_at),
    ignored: !!r.ignored,
  });
  const current = open.map(problem).sort(worstFirst);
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
    site_check: checkSummary(!!site.settings.siteCheck, resultOf("check") as CheckState),
    problems: current.filter((p) => !p.ignored),
    ignored: current.filter((p) => p.ignored),
    ended: over.map(problem),
  };
  return opts.revenue ? report : withoutRevenue(report);
}

/** Hides a problem from the list and from alerts, also when it comes back, or shows it again. False when there's no such problem. */
export async function ignoreProblem(db: Database, siteId: string, p: { kind: string; target: string; ignored: boolean; revenue: boolean }): Promise<boolean> {
  if (p.kind === "payments_untraced" && !p.revenue) return false;
  // Every time it was there, so that showing it again holds too.
  const res = await db.run(
    `UPDATE health_problems SET ignored = ? WHERE site_id = ? AND kind = ? AND target = ?
       AND EXISTS (SELECT 1 FROM health_problems o WHERE o.site_id = ? AND o.kind = ? AND o.target = ? AND o.ended_at IS NULL)`,
    [p.ignored ? 1 : 0, siteId, p.kind, p.target, siteId, p.kind, p.target],
  );
  return res.changes > 0;
}
