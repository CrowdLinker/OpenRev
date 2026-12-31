import type { Runtime } from "../context";
import type { SqlValue, Statement } from "../db/types";
import { HEALTH_WAITING } from "./alerts";
import { failedAlertsWaiting } from "./failed-alerts";
import { failedDue } from "./failed-payments";
import { healthDue } from "./health";
import { siteChecksDue } from "./health-check";
import { PICTURE_WAIT_MS } from "./heat-pictures";
import { answersKept } from "./form-answers";
import { listsWanted } from "./crawler-lists";
import { foldDue } from "./heatmap";
import { errorsKept } from "./page-errors";
import { numbersDue } from "./public-numbers";
import { UPLOAD_MS } from "./replay";
import { testsUnsettled } from "./tests";
import { uptimeDue } from "./uptime";

/**
 * Whether the jobs that run most often have anything to do. runScheduled asks all of this in its first query, and doesn't
 * start those that haven't: on Cloudflare's Free plan a run may compute for 10 ms, and every query takes a part of that.
 *
 * Each is a SELECT that has a row if there's work. They run 144 times a day and more, and D1 counts the rows they read:
 * only an index, or a small table, and nothing that grows with the visits. If in doubt it finds something: then the job
 * looks for itself. With ORDER BY where an index has that order, or PostgreSQL may read all of the table instead.
 *
 * Not here: `alerts`. Without any, its hour still has to be over, or one that's made later would be sent for it.
 */
export function scheduledWork(rt: Runtime, now: number): Record<string, Statement> {
  return {
    installs: { sql: "SELECT 1 FROM installs WHERE try_at IS NOT NULL AND try_at <= ? ORDER BY try_at", params: [now] },
    "search-console": { sql: "SELECT 1 FROM search_console" },
    social: { sql: "SELECT 1 FROM social_config" },
    ads: { sql: "SELECT 1 FROM ad_accounts WHERE retry_at IS NULL OR retry_at <= ?", params: [now] },
    // The days are counted for two months after the last recording.
    replay: { sql: "SELECT 1 WHERE EXISTS (SELECT 1 FROM replay_recordings) OR EXISTS (SELECT 1 FROM replay_days)" },
    "replay-delete": { sql: "SELECT 1 FROM replay_recordings WHERE deleted_at IS NOT NULL AND deleted_at < ? ORDER BY deleted_at", params: [now - UPLOAD_MS] },
    "heat-delete": { sql: "SELECT 1 FROM heat_pictures WHERE deleted_at IS NOT NULL AND deleted_at < ?", params: [now - PICTURE_WAIT_MS] },
    heatmaps: foldDue(rt, now),
    forms: answersKept,
    "crawler-lists": listsWanted,
    "failed-payments": either(failedDue(rt, now), failedAlertsWaiting),
    errors: errorsKept,
    health: either(healthDue(now), waitingAlerts),
    "explain-payments": { sql: "SELECT 1 FROM payments WHERE match_reason IS NULL AND (last_session_id IS NULL OR match_method IS NULL) ORDER BY site_id, ts, id" },
    "public-numbers": numbersDue(now),
    tests: testsUnsettled,
    "site-check": either(siteChecksDue(now), waitingAlerts),
    uptime: either(uptimeDue(now), waitingAlerts),
  };
}

/** Alerts about problems that there were no queries left for. */
const waitingAlerts: Statement = { sql: "SELECT 1 FROM instance WHERE key IN (?, ?, ?) AND value <> ''", params: Object.values(HEALTH_WAITING) };

const either = (a: Statement, b: Statement): Statement => ({
  sql: `SELECT 1 WHERE EXISTS (${a.sql}) OR EXISTS (${b.sql})`,
  params: [...(a.params ?? []), ...(b.params ?? [])],
});

export interface JobRows {
  /** last_run_at of each job that has a row. */
  last: Map<string, number>;
  /** The jobs that have nothing to do. */
  idle: Set<string>;
}

/** One query for everything a run has to know before it starts: when each job last ran, and whether there's work for it. */
export async function readJobs(rt: Runtime, jobs: { name: string; work?: Statement }[]): Promise<JobRows> {
  const asked = jobs.filter((j) => j.work);
  const params: SqlValue[] = [...asked.flatMap((j) => j.work!.params ?? []), ...jobs.map((j) => j.name)];
  const rows = await rt.db.all<Record<string, string | number | null>>(
    `SELECT jobs.name, jobs.last_run_at${asked.map((j, i) => `, (${j.work!.sql} LIMIT 1) AS w${i}`).join("")}
     FROM (SELECT 1 AS one) o LEFT JOIN jobs ON jobs.name IN (${jobs.map(() => "?").join(", ")})`,
    params,
  );
  return {
    last: new Map(rows.filter((r) => r.name !== null).map((r) => [String(r.name), Number(r.last_run_at)])),
    idle: new Set(asked.filter((_, i) => rows.length && !Number(rows[0][`w${i}`])).map((j) => j.name)),
  };
}
