import type { Runtime } from "../context";
import type { Database, SqlValue, Statement } from "../db/types";
import { withoutRevenue } from "../lib/revenue";
import type { SpeedMetric } from "../lib/speed";
import { resolveRange } from "../lib/time";
import { matchPath } from "../lib/validate";
import { sendHealthAlerts } from "./alerts";
import type { MatchReason } from "./match";
import { parseSite, type Site } from "./sites";
import { speedReport, type FixFirst } from "./speed-report";
import { tracedRevenue } from "./traced";

/**
 * Site Health: what's wrong with a website, and what to do about it. The checks here only read what OpenRev already
 * has; they ask nothing of the website. The scheduler runs them for each website every few hours, and keeps every
 * problem with when it began and ended.
 */

export const HEALTH_KINDS = ["script_quiet", "page_error", "not_found", "payments_untraced", "page_quiet", "slow_page"] as const;
export type HealthKind = (typeof HEALTH_KINDS)[number];
export type HealthLevel = "high" | "medium";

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

interface ProblemRow {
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
/** Visitors who must have met a broken page in a week: one person's typo isn't a problem of the website. */
const MIN_VISITORS = 3;
/** Pageviews that normally come in, before their absence means something. */
const MIN_EXPECTED = 20;
/** Pageviews a week that make a page one whose visits don't just stop. */
const MIN_WEEKLY = 50;
/** Payments that must be missing a visit for the same reason, and the least share of all payments. */
const MIN_UNTRACED = 3;
const MIN_UNTRACED_SHARE = 0.2;
/** Reasons the owner can do something about. */
const FIXABLE = new Set<MatchReason>(["no_visitor_id", "unknown_visitor_id", "no_checkout"]);

const n = (v: unknown) => Number(v ?? 0);

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/** No pageviews at all, while the same hours of the last two weeks had some. */
async function scriptQuiet(db: Database, site: Site, last: number, now: number): Promise<Found[]> {
  const silence = now - last;
  if (silence < 3 * HOUR) return [];
  const r = await db.first<{ one: number; two: number }>(
    `SELECT SUM(CASE WHEN ts > ? AND ts <= ? THEN 1 ELSE 0 END) AS one, SUM(CASE WHEN ts > ? AND ts <= ? THEN 1 ELSE 0 END) AS two
     FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ?`,
    [last - 7 * DAY, now - 7 * DAY, last - 14 * DAY, now - 14 * DAY, site.id, last - 14 * DAY],
  );
  const usual = Math.min(n(r?.one), n(r?.two));
  return usual < MIN_EXPECTED ? [] : [{ kind: "script_quiet", target: "", level: "high", visits: 0, revenue: 0, detail: { last_pageview: last, usual_pageviews: usual } }];
}

interface PageRow {
  path: string;
  recent: number;
  bad: number;
  worst: number | null;
  last_bad: number | null;
  last_ok: number | null;
  week2: number;
  week3: number;
  quiet_views: number;
}

/** Broken pages that visitors reach, and pages whose visits stopped. */
async function pages(db: Database, site: Site, now: number): Promise<{ found: Found[]; known: number; views: number }> {
  const week = now - 7 * DAY;
  const quiet = now - 3 * DAY;
  const totals = await db.first<{ views: number; known: number; quiet: number; before: number }>(
    `SELECT SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS views, SUM(CASE WHEN ts >= ? AND status IS NOT NULL THEN 1 ELSE 0 END) AS known,
            SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS quiet, SUM(CASE WHEN ts < ? THEN 1 ELSE 0 END) AS before
     FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ?`,
    [week, week, quiet, quiet, site.id, now - 21 * DAY],
  );
  const rows = await db.all<PageRow>(
    `SELECT * FROM (
       SELECT path, SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS recent,
              SUM(CASE WHEN ts >= ? AND status >= 400 THEN 1 ELSE 0 END) AS bad, MAX(CASE WHEN ts >= ? THEN status END) AS worst,
              MAX(CASE WHEN status >= 400 THEN ts END) AS last_bad, MAX(CASE WHEN status < 400 THEN ts END) AS last_ok,
              SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS quiet_views,
              SUM(CASE WHEN ts >= ? AND ts < ? THEN 1 ELSE 0 END) AS week2, SUM(CASE WHEN ts < ? THEN 1 ELSE 0 END) AS week3
       FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? GROUP BY path) p
     WHERE bad >= ${MIN_VISITORS} OR (quiet_views = 0 AND week2 >= ${MIN_WEEKLY} AND week3 >= ${MIN_WEEKLY})
     ORDER BY bad DESC, week2 DESC LIMIT 200`,
    [week, week, week, quiet, now - 14 * DAY, week, now - 14 * DAY, site.id, now - 21 * DAY],
  );
  const found: Found[] = [];

  // A page that worked since is fixed, except that a server's error can come and go: that counts while it still
  // happens and hits one load in ten.
  const comesAndGoes = (r: PageRow) => n(r.worst) >= 500 && n(r.last_bad) > now - DAY && n(r.bad) >= n(r.recent) / 10;
  const broken = rows.filter((r) => n(r.bad) >= MIN_VISITORS && (n(r.last_bad) > n(r.last_ok) || comesAndGoes(r))).slice(0, 2 * MAX_PER_KIND);
  if (broken.length) {
    const loads = await db.all<{ path: string; status: number; ts: number; session_id: string; visitor_id: string; previous: string | null; referrer: string | null; source: string | null; channel: string | null }>(
      // The page before it in the visit has the link; for a visit's first page, that's where the visit came from. The
      // COALESCE keeps SQLite on the events_session index.
      `SELECT e.path, e.status, e.ts, e.session_id, e.visitor_id, s.referrer, s.source, s.channel,
              (SELECT p.path FROM events p WHERE p.session_id = e.session_id AND COALESCE(p.type, '') = 'pageview' AND p.ts < e.ts ORDER BY p.ts DESC LIMIT 1) AS previous
       FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.status >= 400 AND e.path IN (${broken.map(() => "?").join(", ")})
       ORDER BY e.ts DESC LIMIT 2000`,
      [site.id, week, ...broken.map((r) => r.path)],
    );
    for (const { path } of broken) {
      const mine = loads.filter((l) => l.path === path);
      if (new Set(mine.map((l) => l.visitor_id)).size < MIN_VISITORS) continue;
      const status = n(mine[0].status);
      // A page behind a sign-in, or one that turns a visitor away, does what it should.
      if (status === 401 || status === 403 || status === 429) continue;
      const from = new Map<string, { page?: string; address?: string; source?: string; visits: Set<string> }>();
      const paid = new Set<string>();
      for (const l of mine) {
        const link = l.previous !== null && l.previous !== path ? { page: l.previous } : l.referrer ? { address: l.referrer } : { source: l.source ?? "Direct" };
        const key = JSON.stringify(link);
        const entry = from.get(key) ?? { ...link, visits: new Set<string>() };
        entry.visits.add(l.session_id);
        from.set(key, entry);
        if (l.previous === null && l.channel?.startsWith("Paid")) paid.add(l.session_id);
      }
      const gone = status === 404 || status === 410;
      found.push({
        kind: gone ? "not_found" : "page_error",
        target: path,
        level: gone && !paid.size ? "medium" : "high",
        visits: new Set(mine.map((l) => l.session_id)).size,
        revenue: 0,
        detail: {
          status,
          paid_visits: paid.size,
          from: [...from.values()].map((f) => ({ ...f, visits: f.visits.size })).sort((a, b) => b.visits - a.visits).slice(0, 5),
        },
      });
    }
  }

  // Only while the rest of the website is about as busy as before: otherwise it isn't about this page.
  if (n(totals?.quiet) / 3 >= n(totals?.before) / 18 / 2) {
    const excluded = (path: string) => site.settings.excludedPaths?.some((p) => p.trim() && matchPath(p.trim(), path));
    const stopped = rows.filter((r) => !n(r.quiet_views) && n(r.week2) >= MIN_WEEKLY && n(r.week3) >= MIN_WEEKLY && !excluded(r.path));
    for (const r of stopped.slice(0, MAX_PER_KIND)) {
      found.push({ kind: "page_quiet", target: r.path, level: "medium", visits: 0, revenue: 0, detail: { usual_pageviews: Math.min(n(r.week2), n(r.week3)) } });
    }
  }
  return { found, known: n(totals?.known), views: n(totals?.views) };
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

/** Poor pages, from the speed report. Empty when the website doesn't measure speed. */
async function slowPages(db: Database, site: Site, now: number): Promise<Found[]> {
  if (!site.settings.speed) return [];
  const report = await speedReport(db, { site, range: resolveRange(site.timezone, { period: "30d" }, now), filters: [] }, { timezone: site.timezone });
  return (report.fix_first as FixFirst[])
    .filter((p) => p.rating === "poor" && p.visitors > 0)
    .slice(0, MAX_PER_KIND)
    .map((p) => ({ kind: "slow_page", target: p.page, level: "medium", visits: p.visitors, revenue: p.revenue ?? 0, detail: { metric: p.metric, p75: p.p75, share: p.share } }));
}

/** What visitors who saw each page paid in the last 30 days, like the dashboard's Pages report. */
async function pageRevenue(db: Database, site: Site, found: Found[], now: number): Promise<void> {
  const mine = found.filter((f) => f.kind === "not_found" || f.kind === "page_error" || f.kind === "page_quiet").slice(0, 80);
  if (!mine.length) return;
  const rows = await db.all<{ path: string; revenue: number }>(
    `SELECT x.path, SUM(x.revenue) AS revenue FROM (
       SELECT DISTINCT p.id, p.revenue, e.path FROM payments p
       JOIN events e ON e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND e.type = 'pageview' AND e.ts <= p.ts
       WHERE p.site_id = ? AND p.ts >= ? AND p.visitor_id IS NOT NULL AND e.path IN (${mine.map(() => "?").join(", ")})) x GROUP BY x.path`,
    [site.id, now - 30 * DAY, ...mine.map((f) => f.target)],
  );
  const by = new Map(rows.map((r) => [r.path, n(r.revenue)]));
  for (const f of mine) f.revenue = by.get(f.target) ?? 0;
}

// ---------------------------------------------------------------------------
// Running them
// ---------------------------------------------------------------------------

interface RunResult {
  /** Pageviews of the last 7 days, and those whose page's status the browser told. */
  views?: number;
  known?: number;
  speed_at?: number;
}

/**
 * Checks one website, and writes what began, changed and ended. Returns the problems that are new, except on the first
 * run: what was already wrong then isn't news.
 */
export async function checkSite(rt: Runtime, site: Site, now = Date.now()): Promise<Found[]> {
  const db = rt.db;
  const [before, open] = await Promise.all([
    db.first<{ result: string | null }>("SELECT result FROM health_runs WHERE site_id = ? AND kind = 'data'", [site.id]),
    db.all<ProblemRow>("SELECT * FROM health_problems WHERE site_id = ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY started_at", [site.id, now - SAME_PROBLEM_MS]),
  ]);
  const old = JSON.parse(before?.result ?? "{}") as RunResult;
  const last = n((await db.first<{ ts: number }>("SELECT MAX(ts) AS ts FROM events WHERE site_id = ? AND type = 'pageview'", [site.id]))?.ts);
  // Never used, or not for a month: there's nothing new to say.
  if (last < now - 30 * DAY) return [];

  const result: RunResult = {};
  const found = await scriptQuiet(db, site, last, now);
  const p = await pages(db, site, now);
  found.push(...p.found, ...(await paymentsUntraced(db, site, now)));
  await pageRevenue(db, site, found, now);
  result.views = p.views;
  result.known = p.known;
  const skipSpeed = !!site.settings.speed && n(old.speed_at) > now - SPEED_EVERY_MS;
  if (skipSpeed) result.speed_at = old.speed_at;
  else {
    found.push(...(await slowPages(db, site, now)));
    result.speed_at = now;
  }

  const key = (f: { kind: string; target: string }) => `${f.kind} ${f.target}`;
  // The latest of each: one that ended and began again within three days is one problem.
  const known = new Map(open.map((r) => [key(r), r]));
  const seen = new Set(found.map(key));
  const statements: Statement[] = [];
  const news: Found[] = [];
  for (const f of found) {
    const row = known.get(key(f));
    const values: SqlValue[] = [f.level, f.visits, f.revenue, JSON.stringify(f.detail)];
    if (!row) {
      news.push(f);
      statements.push({
        sql: `INSERT INTO health_problems (site_id, kind, target, started_at, level, visits, revenue, detail, ignored) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
              ON CONFLICT (site_id, kind, target, started_at) DO NOTHING`,
        params: [site.id, f.kind, f.target, now, ...values],
      });
    } else if (row.ended_at !== null || row.level !== f.level || n(row.visits) !== f.visits || n(row.revenue) !== f.revenue || row.detail !== values[3]) {
      statements.push({
        sql: "UPDATE health_problems SET level = ?, visits = ?, revenue = ?, detail = ?, ended_at = NULL WHERE site_id = ? AND kind = ? AND target = ? AND started_at = ?",
        params: [...values, site.id, f.kind, f.target, n(row.started_at)],
      });
    }
  }
  for (const r of open) {
    if (r.ended_at !== null || seen.has(key(r)) || (skipSpeed && r.kind === "slow_page")) continue;
    statements.push({
      sql: "UPDATE health_problems SET ended_at = ? WHERE site_id = ? AND kind = ? AND target = ? AND started_at = ?",
      params: [now, site.id, r.kind, r.target, n(r.started_at)],
    });
  }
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
      // Payments aren't in alerts: those go to people who may not see revenue.
      const news = (await checkSite(rt, site, now)).filter((f) => f.kind !== "payments_untraced").sort(worstFirst);
      if (news.length) await sendHealthAlerts(rt, site, news.map((f) => describe(f, site.timezone)));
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
  const order = (f: Found) => (f.kind === "script_quiet" ? 0 : f.level === "high" ? 1 : 2);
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

/** A problem in words, for the dashboard, the API and alerts. */
export function describe<T extends Found>(f: T, timezone: string): T & { title: string; text: string; fix: string } {
  const d = f.detail;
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
      const where = !from ? "" : from.source === "Direct" ? " Most opened it directly, without a link OpenRev can see." : ` Most came from ${from.page !== undefined ? `your page ${from.page}` : (from.address ?? from.source)}.`;
      const paid = n(d.paid_visits) ? ` ${count(d.paid_visits, "visit")} came from ads you pay for.` : "";
      const text = `${count(f.visits, "visit")} ended up there in the last 7 days.${where}${paid}`;
      return f.kind === "not_found"
        ? say(`${f.target} doesn't exist (${n(d.status)})`, text, "Put the page back or redirect its address to the right one, and correct the link if it's yours.")
        : say(`${f.target} gives an error (${n(d.status)})`, text, "Look for this address in your server's error log, or ask whoever builds your website.");
    }
    case "page_quiet":
      return say(
        `${f.target} gets no visits any more`,
        `It had at least ${count(d.usual_pageviews, "pageview")} a week, and none in the last 3 days, while the rest of the website went on as usual.`,
        "If you removed the page, ignore this. Otherwise open it and check that it works, that it's still linked, and that the tracking code is in it.",
      );
    case "slow_page": {
      const p75 = n(d.p75);
      const value = d.metric === "cls" ? p75.toFixed(2) : p75 < 1000 ? `${Math.round(p75)} ms` : `${(p75 / 1000).toFixed(1)} s`;
      return say(
        `${f.target} is slow`,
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
  }
}

/** What's wrong now, worst first, and what ended in the last 30 days. Without `revenue`, nothing in it tells of payments. */
export async function healthReport(db: Database, site: Site, opts: { revenue: boolean; now?: number }) {
  const now = opts.now ?? Date.now();
  const [run, rows] = await Promise.all([
    db.first<{ ran_at: number; result: string | null }>("SELECT ran_at, result FROM health_runs WHERE site_id = ? AND kind = 'data'", [site.id]),
    db.all<ProblemRow>("SELECT * FROM health_problems WHERE site_id = ? AND (ended_at IS NULL OR ended_at > ?)", [site.id, now - 30 * DAY]),
  ]);
  const result = JSON.parse(run?.result ?? "{}") as RunResult;
  const all: HealthProblem[] = rows
    .filter((r) => opts.revenue || r.kind !== "payments_untraced")
    .map((r) => ({
      ...describe({ kind: r.kind, target: r.target, level: r.level, visits: n(r.visits), revenue: opts.revenue ? n(r.revenue) : 0, detail: JSON.parse(r.detail) }, site.timezone),
      started_at: n(r.started_at),
      ended_at: r.ended_at === null ? null : n(r.ended_at),
      ignored: !!r.ignored,
    }))
    .sort(worstFirst);
  const report = {
    checked_at: run?.result ? n(run.ran_at) : null,
    /** The share of pageviews in the last 7 days whose page's status is known: broken pages rest on these. */
    status_share: result.views ? n(result.known) / result.views : null,
    problems: all.filter((p) => p.ended_at === null && !p.ignored),
    ignored: all.filter((p) => p.ended_at === null && p.ignored),
    ended: all.filter((p) => p.ended_at !== null).sort((a, b) => b.ended_at! - a.ended_at!).slice(0, 50),
  };
  return opts.revenue ? report : withoutRevenue(report);
}

/** Hides a problem from the list and from alerts until it ends, or shows it again. False when there's no such problem. */
export async function ignoreProblem(db: Database, siteId: string, p: { kind: string; target: string; ignored: boolean }): Promise<boolean> {
  const res = await db.run("UPDATE health_problems SET ignored = ? WHERE site_id = ? AND kind = ? AND target = ? AND ended_at IS NULL", [p.ignored ? 1 : 0, siteId, p.kind, p.target]);
  return res.changes > 0;
}
