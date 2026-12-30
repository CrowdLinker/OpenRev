import type { Runtime } from "../context";
import { queriesLeft, together } from "../db/query-budget";
import type { Database, SqlValue, Statement } from "../db/types";
import { parseRobots, rulesToKeep } from "../lib/page-check";
import { backAlert, HEALTH_WAITING, sendWaitingHealthAlerts, type HealthNews } from "./alerts";
import { sendNews, tellNews, type Found } from "./health";
import { CHECK_AGENT, checker, isChallenge, isRisky, readable, TURNED_AWAY } from "./health-check";
import { parseSite, type Site } from "./sites";
import { lasted, LOOK_EVERY, nextLook, step, stepStatements, type Look, type Step, type UptimeState } from "./uptime-state";

/**
 * "Is the website up?": asks for one page of a website whose owner turned it on, every 10 minutes or as often as the
 * scheduled jobs run. What a look means is in uptime-state.ts.
 *
 * The rules of the daily look hold here too (health-check.ts): its client only opens the website's own domain, at public
 * addresses. A website without visits gets no requests, and one domain gets one per turn, however many websites here have it.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Runs that are 10 minutes apart aren't so to the second. */
const EARLY = 30_000;
/** All websites of a run together. One that hangs only holds up itself. */
const RUN_MS = 20_000;
/** Workers open six connections at a time. */
const AT_ONCE = 6;
/** Enough to see that it's not a firewall's page. */
const MAX_BYTES = 32 * 1024;
const ROBOTS_EVERY = DAY;
/** Visits this recent are from now. */
const VISITOR_MS = 10 * MINUTE;

/** What a run can take: four queries for all, and one website with an alert. */
export const UPTIME_QUERIES = 18;
const ALERT_QUERIES = 13;

const jobName = (domain: string) => `uptime:${domain}`;
const DUE = `FROM sites s LEFT JOIN health_runs r ON r.site_id = s.id AND r.kind = 'uptime' LEFT JOIN jobs j ON j.name = 'uptime:' || s.domain
       WHERE s.settings LIKE '%"uptime":true%' AND (j.last_run_at IS NULL OR j.last_run_at <= ?)`;
export const uptimeDue = (now: number): Statement => ({ sql: `SELECT 1 ${DUE}`, params: [now - LOOK_EVERY + EARLY] });

/** The address an owner picked: a path on the website, or nothing for its home page. `fail` refuses it. */
export function watchedPath(raw: unknown, fail: (why: string) => never): string | undefined {
  const path = typeof raw === "string" ? raw.trim() : "";
  if (!path || path === "/") return undefined;
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 300 || /[\\?#\s\p{Cc}]/u.test(path)) fail("Enter the path of a page on your website, like /pricing, without a ? or #");
  if (isRisky(path)) fail("OpenRev doesn't open addresses that look like they do something or belong to one person. Pick another page");
  return path;
}

interface Asked {
  look: Look;
  /** What it learned about the website itself. */
  keep: Pick<UptimeState, "base" | "robotsAt" | "robots">;
}

/** Asks for the page once, and once a day for robots.txt before it. */
export async function ask(rt: Pick<Runtime, "openPage" | "platform">, site: Site, state: UptimeState, now: number, opts: { deadline: number; pauseMs?: number }): Promise<Asked> {
  const path = site.settings.uptimePath ?? "/";
  let { base, robotsAt, robots } = state;
  const answer = (look: Look): Asked => ({ look, keep: { base, robotsAt, robots } });
  if (robotsAt === undefined || robots === undefined || now - robotsAt >= ROBOTS_EVERY) {
    const d = site.domain;
    for (const at of base ? [base] : [`https://${d}`, `https://www.${d}`, `http://${d}`, `http://www.${d}`]) {
      const res = await checker(rt, site, opts).open(new URL("/robots.txt", at), true);
      if ("failed" in res) {
        if (res.failed === "limit") return answer({ saw: "nothing", why: "server" });
        continue;
      }
      const { response, url } = res;
      if (response.status === 429 || isChallenge(response) || (response.status === 200 && !readable(response))) return answer({ saw: "nothing", why: "refused" });
      if (response.status < 500) {
        if (response.status === 200) robots = rulesToKeep(parseRobots(response.body), CHECK_AGENT, path);
        else if (response.status !== 401 && response.status !== 403) robots = "";
        // Hidden: what it said before still holds. A server that never had one may answer like that too.
        else robots ??= "";
        robotsAt = now;
        base = response.status < 400 ? url.origin : at;
      }
      break;
    }
    // Without rules to go by, only a website that was read before is asked: it may be down.
    if (robots === undefined) return answer({ saw: "nothing", why: "never" });
  }
  const http = checker(rt, site, { ...opts, maxBytes: MAX_BYTES });
  // Also for the pages it redirects to.
  http.follows(parseRobots(robots));
  const page = new URL(path, base);
  if (!http.allowed(page)) return answer({ saw: "nothing", why: "not_allowed" });

  const res = await http.open(page, true);
  if ("failed" in res) {
    if (res.failed === "limit") return answer({ saw: "nothing", why: "server" });
    if (res.failed === "unsure") return answer({ saw: "nothing", why: http.allowed(res.url) || isRisky(res.url.pathname) ? "refused" : "not_allowed" });
    // It sends visitors to another website, and does so.
    return answer(res.failed === "elsewhere" ? { saw: "up" } : { saw: "down", reason: res.failed });
  }
  const { status } = res.response;
  if (isChallenge(res.response) || TURNED_AWAY.includes(status)) return answer({ saw: "nothing", why: "refused" });
  if (status >= 500 || status === 404 || status === 410) return answer({ saw: "down", reason: status });
  return answer(status >= 400 ? { saw: "nothing", why: "refused" } : { saw: "up" });
}

interface Watched {
  site: Site;
  /** As they are stored, to see whether they changed meanwhile. */
  settings: string;
  state: UptimeState;
  /** A visitor's browser loaded a page since it failed. */
  visitors: boolean;
}

/**
 * Whether a visitor's browser loaded a page from the server since it failed: only asked then. Only such a pageview has a
 * status. An app that's already open, or a tab someone comes back to, sends pageviews and begins visits while the server
 * is down, but without one. Nor does an error page count. Some browsers never tell the status, most versions of Safari
 * among them: their visitors are no sign either way.
 *
 * Also keeps whether the website has visits at all. When all of them are on other host names, it takes reading a month
 * of them to find none. So that's done once a day, and in between only the last minutes are looked at.
 */
async function readVisits(db: Database, site: Site, state: UptimeState, now: number): Promise<boolean> {
  const since = (from: number) => db.first("SELECT 1 AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? AND hostname = ? LIMIT 1", [site.id, from, now, site.domain]).then((r) => !!r);
  const whole = state.visitsAt === undefined || now - state.visitsAt >= DAY;
  const failed = state.failing ?? (state.down !== undefined ? state.at : undefined);
  const [recent, any] = await together(
    db,
    async () =>
      failed !== undefined &&
      !!(await db.first("SELECT 1 AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? AND hostname = ? AND status < 500 LIMIT 1", [site.id, Math.max(failed, now - VISITOR_MS), now, site.domain])),
    async () => (whole ? since(now - 30 * DAY) : state.visits || since(now - 2 * LOOK_EVERY)),
  );
  state.visits = any;
  if (whole) state.visitsAt = now;
  return recent;
}

/** Runs `fn` for all, a few at a time. */
async function each<T>(list: T[], fn: (item: T) => Promise<void>): Promise<void> {
  const left = [...list];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await fn(item);
  }));
}

/** Asks the websites whose turn it is, all at once, and tells about those that went down or came back. */
export async function runUptime(rt: Runtime, now = Date.now(), opts: { pauseMs?: number } = {}): Promise<void> {
  if (rt.config.siteChecksOff) return;
  const { db } = rt;
  const most = rt.freePlan ? 5 : rt.platform === "cloudflare" ? 12 : 30;
  const rows = await db.all<Parameters<typeof parseSite>[0] & { settings: string; ran_at: number | null; result: string | null; waiting: number }>(
    // Asked along with the rest: every query takes a part of what a run may compute on Cloudflare's Free plan.
    `SELECT s.*, r.ran_at, r.result, (SELECT COUNT(*) FROM instance WHERE key IN (?, ?, ?) AND value <> '') AS waiting ${DUE} ORDER BY COALESCE(r.ran_at, 0), s.id LIMIT ${most}`,
    [...Object.values(HEALTH_WAITING), now - LOOK_EVERY + EARLY],
  );
  // Without a website to ask, a waiting alert is why this runs.
  if ((!rows.length || Number(rows[0].waiting)) && !(await sendWaitingHealthAlerts(rt))) return;
  if (!rows.length) return;
  const sites: Watched[] = rows.map(({ ran_at: _ranAt, waiting: _waiting, result, ...row }) => ({ site: parseSite(row), settings: row.settings, state: JSON.parse(result ?? "{}") as UptimeState, visitors: false }));
  await together(db, ...sites.map((w) => async () => void (w.visitors = await readVisits(db, w.site, w.state, now))));

  const deadline = Date.now() + RUN_MS;
  const done: { w: Watched; step: Step }[] = [];
  const finish = (w: Watched, look: Look, keep: Partial<UptimeState> = {}) => void done.push({ w, step: step({ ...w.state, ...keep }, look, now) });
  const domains = new Map<string, Watched[]>();
  for (const w of sites) {
    if (!w.state.visits) finish(w, { saw: "nothing", why: "no_visits" });
    else domains.set(w.site.domain, [...(domains.get(w.site.domain) ?? []), w]);
  }
  await each([...domains.values()], async (list) => {
    // Those with another page have their turn next time.
    const same = list.filter((w) => w.site.settings.uptimePath === list[0].site.settings.uptimePath);
    try {
      const { look, keep } = await ask(rt, list[0].site, list[0].state, now, { deadline, ...opts });
      for (const w of same) finish(w, { ...look, visitors: w.visitors }, keep);
    } catch (err) {
      console.error(`[openrev] asking whether ${list[0].site.id} is up failed:`, err);
      for (const w of same) finish(w, { saw: "nothing", why: "server" });
    }
  });

  // When a domain is asked again: soonest for one that just failed.
  const next = new Map<string, number>();
  for (const { w, step } of done) next.set(w.site.domain, Math.min(next.get(w.site.domain) ?? Infinity, nextLook(step.state, now)));
  const save = ({ w, step }: (typeof done)[number]): Statement[] => [
    ...stepStatements({ siteId: w.site.id, domain: w.site.domain, settings: w.settings }, w.site.timezone, step, now),
    {
      sql: "INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at",
      params: [jobName(w.site.domain), next.get(w.site.domain)! - LOOK_EVERY] as SqlValue[],
    },
  ];
  const quiet = done.filter((d) => !d.step.began && !d.step.ended);
  if (quiet.length) await db.batch(quiet.flatMap(save));
  for (const d of done) {
    if (quiet.includes(d)) continue;
    // Not written, so the next run looks at it again.
    if (queriesLeft(rt) < ALERT_QUERIES) return;
    const alerts = await tell(rt, d.w, d.step);
    await db.batch([...save(d), ...problemStatements(d.w, d.step), ...(alerts ? [alerts.statement] : [])]);
    if (alerts && !(await sendNews(alerts, d.w.site.id))) return;
  }
}

async function tell(rt: Runtime, { site }: Watched, { began, ended }: Step): Promise<HealthNews | null> {
  if (!began && !ended?.sure) return null;
  if (await rt.db.first("SELECT 1 AS n FROM health_problems WHERE site_id = ? AND kind = 'offline' AND ignored = 1 LIMIT 1", [site.id])) return null;
  if (began) return tellNews(rt, site, [offline(began)], "uptime");
  return backAlert(rt, site, HEALTH_WAITING.uptime, { ...ended!, lasted: lasted(ended!.at - ended!.began) });
}

const offline = (began: NonNullable<Step["began"]>): Found => ({ kind: "offline", target: "", level: "high", visits: 0, revenue: 0, detail: { reason: began.reason, since: began.at } });

/** An outage is a problem in the list too. Each is one of its own, and ignoring one ignores the next. */
function problemStatements({ site, settings }: Watched, { began, ended }: Step): Statement[] {
  const out: Statement[] = [];
  if (ended || began) out.push(endOffline(site.id, ended?.at ?? began!.at));
  if (began) {
    const f = offline(began);
    out.push({
      sql: `INSERT INTO health_problems (site_id, kind, target, started_at, level, visits, revenue, detail, ignored)
            SELECT id, 'offline', '', CAST(? AS BIGINT), 'high', 0, 0, CAST(? AS TEXT),
              CASE WHEN EXISTS (SELECT 1 FROM health_problems o WHERE o.site_id = sites.id AND o.kind = 'offline' AND o.ignored = 1) THEN 1 ELSE 0 END
            FROM sites WHERE id = ? AND domain = ? AND settings = ? ON CONFLICT (site_id, kind, target, started_at) DO NOTHING`,
      params: [began.at, JSON.stringify(f.detail), site.id, site.domain, settings],
    });
  }
  return out;
}

const endOffline = (siteId: string, at: number): Statement => ({ sql: "UPDATE health_problems SET ended_at = ? WHERE site_id = ? AND kind = 'offline' AND ended_at IS NULL", params: [at, siteId] });

/**
 * Turned off, or it watches something else now: an outage ends when it was last seen, and the next look starts afresh.
 * What was measured stays, unless the website has another domain (`forget`).
 */
export async function stopUptime(db: Database, siteId: string, forget: boolean): Promise<void> {
  const row = await db.first<{ ran_at: number; result: string | null }>("SELECT ran_at, result FROM health_runs WHERE site_id = ? AND kind = 'uptime'", [siteId]);
  const state = JSON.parse(row?.result ?? "{}") as UptimeState;
  const at = state.better ?? state.known ?? Number(row?.ran_at ?? Date.now());
  await db.batch([
    { sql: "DELETE FROM health_runs WHERE site_id = ? AND kind = 'uptime'", params: [siteId] },
    endOffline(siteId, at),
    ...(forget
      ? ["uptime_days", "uptime_outages"].map((t) => ({ sql: `DELETE FROM ${t} WHERE site_id = ?`, params: [siteId] }))
      : [{ sql: "UPDATE uptime_outages SET ended_at = ?, sure = 0 WHERE site_id = ? AND ended_at IS NULL", params: [at, siteId] }]),
  ]);
}
