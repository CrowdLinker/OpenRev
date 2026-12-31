import { onPage } from "../../shared/forms";
import { isTestKey, isUnit, placeOf, versionAt } from "../../shared/tests";
import type { Runtime } from "../context";
import type { Statement } from "../db/types";
import type { IngestResult } from "./ingest";
import type { Site, StoredTest } from "./sites";

/**
 * Who saw a test, and when they reached its goal: one row per visitor and test (`test_visitors`). They count once, from
 * the first time. The version isn't taken from the browser but calculated, like everywhere; what the browser says it
 * showed is only compared, so that a website that shows the wrong one is noticed.
 *
 * Purchases aren't noted here: a result finds them in the payments, where refunds come off later.
 */

const DAY = 86_400_000;
/** Who saw it just before the end still has a day for the goal. */
export const TEST_GRACE = DAY;
/** How long before the report a page can have shown it. A visit is over after that time without a sign of life. */
const MAX_AGO = 30 * 60_000;
/** No website has more on at once (TEST_LIMITS.live). */
const MAX_KEYS = 20;
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

const running = (site: Site, now: number, grace = 0): StoredTest[] => (site.settings.tests?.live ?? []).filter((t) => t.kind === "test" && !!t.until && now < t.until + grace);

/** The new version can be a page of its own: whoever gets it is sent there. */
const secondPage = (t: StoredTest) => (t.changes as { page?: string } | undefined)?.page;

/** The tests that count and may be on a page. Costs no query. */
export const testsOn = (site: Site, paths: string[], now = Date.now()): StoredTest[] =>
  paths.length ? running(site, now).filter((t) => onPage({ include: t.pages ?? [], exclude: t.not ?? [] }, ...paths) || paths.includes(secondPage(t) ?? "")) : [];

interface Seen {
  /** `{ key: version }`, or a version of null when it isn't said. */
  tests: unknown;
  ago?: unknown;
  /** The page where the versions came too late. Its tests get a number, no row: nobody saw a version. */
  latePaths?: string[];
}

/** The server makes these ids for visitors without cookies: the same person has another one tomorrow. */
const forADay = (visitorId: string) => /^h[0-9a-f]{31}$/.test(visitorId);

/**
 * Notes that a visitor saw tests, `ago` milliseconds before now. Where the website or this visitor has no cookies, it's
 * their visit that saw them. The visit has to be there: it's stored with the first pageview.
 */
export async function recordSeen(rt: Runtime, site: Site, by: { visitorId?: unknown; sessionId?: unknown }, { tests: seen, ago, latePaths = [] }: Seen, now = Date.now()): Promise<IngestResult> {
  const no = (reason: string): IngestResult => ({ ok: false, reason });
  if (!seen || typeof seen !== "object" || Array.isArray(seen)) return no("invalid_tests");
  const { sessionId } = by;
  if (!isUnit(sessionId)) return no("no_visit");
  const visitorId = !site.settings.cookieless && isUnit(by.visitorId) && !forADay(by.visitorId) ? by.visitorId : null;
  const unit = visitorId ?? sessionId;
  const said = new Map(Object.entries(seen).slice(0, MAX_KEYS).filter(([key]) => isTestKey(key)));
  const first = now - (typeof ago === "number" && ago > 0 ? Math.min(Math.round(ago), MAX_AGO) : 0);
  // By when they saw it: the news of the last ones comes after the end.
  const tests = running(site, first).filter((t) => said.has(t.key));
  // Only those that the browser changes can be late. A server has its version before the page.
  const late = latePaths.length ? testsOn(site, latePaths, now).filter((t) => t.changes) : [];
  if (!tests.length && !late.length) return no("no_test");

  // Right after a visitor consented, their visit may not be theirs yet. Then their id is the visit's.
  const theirs = visitorId && visitorId !== sessionId;
  const visit = `EXISTS (SELECT 1 FROM sessions WHERE id = ? AND site_id = ?${theirs ? " AND visitor_id = ?" : ""})`;
  const visitParams = [sessionId, site.id, ...(theirs ? [visitorId] : [])];
  // They may have been counted by a visit from before they consented. The first version they saw counts.
  const before = theirs ? " AND NOT EXISTS (SELECT 1 FROM test_visitors b WHERE b.test_id = t.id AND b.unit IN (SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ?))" : "";
  const noted = tests.map((t) => {
    const version = versionAt(t.versions, placeOf(t.key, unit));
    return { test: t, at: t.versions.findIndex(([name]) => name === version), wrong: typeof said.get(t.key) === "string" && said.get(t.key) !== version };
  });
  const insert = ({ test, at }: (typeof noted)[number]): Statement => {
    // They may have reached the goal before this arrived, a server's news in another visit too.
    const visits = theirs ? "IN (SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ?)" : "= ?";
    const goal = test.goal ? `(SELECT MIN(e.ts) FROM events e WHERE e.session_id ${visits} AND e.site_id = ? AND e.type = 'goal' AND e.name = ? AND e.ts >= ?)` : "NULL";
    return {
      sql: `INSERT INTO test_visitors (test_id, unit, version, first_at, goal_at)
            SELECT t.id, ?, CAST(? AS INTEGER), CAST(? AS BIGINT), ${goal} FROM tests t WHERE t.id = ? AND t.site_id = ? AND t.status = 'live' AND ${visit}${before}
            ON CONFLICT (test_id, unit) DO UPDATE SET first_at = excluded.first_at, goal_at = COALESCE(excluded.goal_at, test_visitors.goal_at) WHERE excluded.first_at < test_visitors.first_at`,
      params: [unit, at, first, ...(test.goal ? [...(theirs ? [site.id, visitorId] : [sessionId]), site.id, test.goal, first] : []), test.id, site.id, ...visitParams, ...(theirs ? [site.id, visitorId] : [])],
    };
  };
  const lateIn = (test: StoredTest): Statement => ({ sql: `UPDATE tests SET late = late + 1 WHERE id = ? AND site_id = ? AND status = 'live' AND ${visit}`, params: [test.id, site.id, ...visitParams] });
  // PostgreSQL does several at once. Holding the visit makes erasing its visitor wait, and then find this; and a goal at
  // the same moment comes before or after. The others do one after another anyway.
  const hold: Statement[] = rt.db.dialect === "postgres" ? [{ sql: "UPDATE sessions SET last_seen_at = last_seen_at WHERE id = ? AND site_id = ?", params: [sessionId, site.id] }] : [];
  const results = (await rt.db.batch([...hold, ...noted.map(insert), ...late.map(lateIn)])).slice(hold.length);
  const wrong = noted.filter((n, i) => n.wrong && results[i].changes > 0).map((n) => n.test.id);
  if (wrong.length) await rt.db.run(`UPDATE tests SET wrong = wrong + 1 WHERE site_id = ? AND id IN (${wrong.map(() => "?").join(", ")})`, [site.id, ...wrong]);
  return { ok: true, visitorId: visitorId ?? "", sessionId };
}

/** For a goal that's stored with these: whoever saw a test with that goal before has now reached it. The first time counts. */
export function goalReached(site: Site, goal: { name: string; visitorId: string; sessionId: string; ts: number }): Statement[] {
  const ids = running(site, goal.ts, TEST_GRACE).filter((t) => t.goal === goal.name).map((t) => t.id);
  if (!ids.length) return [];
  // Without cookies only this visit: it's the only one known to be theirs, and the next may have the other version.
  const [units, unitParams] = site.settings.cookieless || forADay(goal.visitorId) ? ["?", [goal.sessionId]] : ["SELECT ? UNION ALL SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ?", [goal.visitorId, site.id, goal.visitorId]];
  return [
    {
      sql: `UPDATE test_visitors SET goal_at = ? WHERE test_id IN (${marks(ids)}) AND unit IN (${units}) AND (goal_at IS NULL OR goal_at > ?) AND first_at <= ?`,
      params: [goal.ts, ...ids, ...unitParams, goal.ts, goal.ts],
    },
  ];
}

/**
 * After a visit became a visitor's who consented. Both may have been counted, when the visitor was here before: the first
 * version they saw counts, with the goal of either. To run once the visit is theirs, or it changes nothing.
 */
export function joinSeen(site: Site, visitorId: string): Statement[] {
  const ids = running(site, 0).map((t) => t.id);
  if (!ids.length) return [];
  // Two for all tests together: a request may only have so many on Cloudflare.
  const theirs = "(SELECT ? UNION ALL SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ?)";
  const units = [visitorId, site.id, visitorId];
  const params = [...units, ...ids, ...units];
  return [
    {
      sql: `UPDATE test_visitors SET goal_at = (SELECT MIN(o.goal_at) FROM test_visitors o WHERE o.test_id = test_visitors.test_id AND o.unit IN ${theirs})
            WHERE test_id IN (${marks(ids)}) AND unit IN ${theirs}`,
      params,
    },
    {
      sql: `DELETE FROM test_visitors WHERE EXISTS (SELECT 1 FROM test_visitors o WHERE o.test_id = test_visitors.test_id AND o.unit IN ${theirs}
            AND (o.first_at < test_visitors.first_at OR (o.first_at = test_visitors.first_at AND o.unit < test_visitors.unit)))
            AND test_id IN (${marks(ids)}) AND unit IN ${theirs}`,
      params,
    },
  ];
}

/** The same as recordSeen from a website's server, which knows the visitor or, without cookies, the visit. */
export async function recordServerSeen(rt: Runtime, site: Site, seen: { key: string; version: string | null; visitorId: string | null; sessionId: string | null; timestamp?: number | null }): Promise<IngestResult> {
  const now = Date.now();
  let { sessionId } = seen;
  // As for a goal from a server: it belongs to their last visit.
  if (seen.visitorId && !site.settings.cookieless) {
    sessionId = (await rt.db.first<{ id: string }>("SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 1", [site.id, seen.visitorId]))?.id ?? null;
  }
  const result = await recordSeen(rt, site, { visitorId: seen.visitorId, sessionId }, { tests: { [seen.key]: seen.version }, ago: seen.timestamp ? now - seen.timestamp : 0 }, now);
  if (!result.ok || (await rt.db.first("SELECT 1 AS found FROM sessions WHERE id = ? AND site_id = ?", [sessionId!, site.id]))) return result;
  return { ok: false, reason: "no_visit" };
}
