import type { Runtime } from "../context";
import { queriesLeft, UNFINISHED, writeTogether } from "../db/query-budget";
import { whileBusy } from "../db/while-busy";
import type { Statement } from "../db/types";
import { cleanAssistants } from "./assistants";
import { convertWaitingCosts } from "./costs";
import { alertsJob, runScheduledAlerts, sealAlertSecrets } from "./alerts";
import { lookAtFailedPayments } from "./failed-payments";
import { forgetSealed, settleInstalls } from "./installs";
import { claimJob, dueBetween, giveUp, HOLD_MS, MAX_STOPS, readJob, SHORT_HOLD_MS } from "./job-claims";
import { explainOldPayments } from "./match";
import { deleteOldHealth, runHealthChecks } from "./health";
import { runSiteChecks, SITE_CHECK_QUERIES } from "./health-check";
import { readDueNumbers } from "./public-numbers";
import { deleteOldCheckoutHints, relinkCheckoutHints } from "./payments";
import { deleteArchivedDays, deleteOldArchives } from "./archive";
import { makeRoom, roomBudget } from "./raw-rows";
import { deleteLeftoverRecordings, maintainRecordings, purgeRecordings } from "./replay";
import { deleteBudget, deleteOldRows, passDays } from "./retention";
import { rollUp } from "./rollups";
import { type JobRows, readJobs, scheduledWork } from "./scheduled-work";
import { refreshCrawlerLists } from "./crawler-lists";
import { syncAllAds } from "./ads";
import { syncAllSearchConsole } from "./search-console";
import { syncAllSocial } from "./social";
import { deleteOldAnswers } from "./form-answers";
import { deleteOldErrors } from "./page-errors";
import { purgePictures } from "./heat-pictures";
import { deleteOldHeat, foldAll } from "./heatmap";
import { deleteOldSpeed, updateSpeedRates } from "./speed";
import { getRates } from "../lib/currency";
import { deleteOldTestPayments } from "./test-payments";
import { settleTests } from "./test-results";
import { runUptime, UPTIME_QUERIES } from "./uptime";

/** Statements the scheduled syncs may write in one run, together. */
const SYNC_BUDGET = 600;

/**
 * On Cloudflare's Free plan a run may compute for 10 ms, and each query takes about 1 ms. So after this many a run starts
 * nothing more, and a job that needs many starts only near the beginning: two of them never share a run.
 */
const FREE_RUN_QUERIES = 10;
const HEAVY = 26;
const HEAVY_AFTER = 5;

/** Queries makeRoom() may need in one run. */
const ROOM_QUERIES = 170;

interface Job {
  name: string;
  everyMs: number;
  /** The queries it must have left to start, which matters on Cloudflare only (db/query-budget.ts). */
  needs: number;
  fn: () => Promise<unknown>;
  /** Finds a row if it has something to do (scheduled-work.ts). Without one it starts whenever it's due. */
  work?: Statement;
}

/** What has to be done, in this order. On Cloudflare, what waited longest goes first: there may be too few queries for all. */
async function waiting(rt: Runtime, jobs: Job[], now: number): Promise<(Job & { last: number; stops: number })[]> {
  let read: JobRows = { last: new Map(), idle: new Set() };
  try {
    read = await readJobs(rt, jobs);
  } catch (err) {
    // Then each is asked for by itself.
    console.error("[openrev] reading the scheduled jobs failed:", err);
  }
  const list = jobs
    .filter((j) => !read.idle.has(j.name))
    .map((j) => {
      const last = read.last.get(j.name);
      return { ...j, last: last ?? 0, ...(last === undefined ? { dueAt: 0, stops: 0 } : readJob(last, j.everyMs)) };
    })
    .filter((j) => j.dueAt <= now);
  // Alerts whose run was stopped go first: they'd come too late behind jobs that have waited for longer.
  const turn = (j: (typeof list)[number]) => (j.stops && j.name.startsWith("alerts:") ? -1 : j.dueAt);
  return rt.queriesLeft ? list.sort((a, b) => turn(a) - turn(b)) : list;
}

/**
 * Periodic work. Called by a Cloudflare Cron Trigger, an in-process timer on Node, or Vercel Cron and incoming
 * requests on Vercel. Safe to call as often as you like: every job tracks its own last run.
 */
export async function runScheduled(rt: Runtime, now = Date.now()): Promise<string[]> {
  const began = Date.now();
  const atStart = queriesLeft(rt);
  const jobs: Job[] = [];
  const work = scheduledWork(rt, now);
  const job = (name: string, everyMs: number, needs: number, fn: () => Promise<unknown>) => jobs.push({ name, everyMs, needs, fn, work: work[name.replace(/:.*/, "")] });

  // Alerts (traffic spikes, digests) are evaluated a few minutes after each hour.
  const minute = new Date(now).getUTCMinutes();
  if (minute >= 2) {
    job(alertsJob(now), 2 * 3_600_000, 39, () => runScheduledAlerts(rt, now));
  }

  job("fx-rates", 6 * 3_600_000, 12, async () => {
    await getRates(rt.db, now);
    await convertWaitingCosts(rt);
  });

  // Alert destinations saved before they were encrypted (or before OPENREV_SECRET was set) are encrypted with the
  // current key. Each run looks at up to 200 alerts (D1 runs about 1,000 statements per invocation) and updates those
  // that need it. The first run is the first time scheduled jobs run after an upgrade (on Vercel, a request can start
  // them), then hourly, going through all alerts.
  job("alert-secrets", 3_600_000, 6, () => sealAlertSecrets(rt));

  // The syncs share one statement budget, since D1 runs about 1,000 queries per Worker invocation. They take turns
  // going first, so none can hold the others back.
  const budget = { left: SYNC_BUDGET, wrote: false };
  // Apple Ads answers that weren't there yet when the app was first opened. Before the syncs, as they're gone after a day.
  job("installs", 10 * 60_000, 18, async () => {
    budget.left -= await settleInstalls(rt, now);
  });
  const syncs = [
    // Each round syncs a few days per connected website; recent days refresh every 6 hours, then history fills in.
    () => job("search-console", 10 * 60_000, 14, () => syncAllSearchConsole(rt, now, budget)),
    // Hacker News is checked every hour and 𝕏 every 6 hours; each website keeps its own times.
    () => job("social", 10 * 60_000, 14, () => syncAllSocial(rt, now, budget)),
    // Ad accounts: the last days every 6 hours, 30 days once a day, then history.
    () => job("ads", 10 * 60_000, 14, () => syncAllAds(rt, now, budget)),
  ];
  syncs.push(...syncs.splice(0, Math.floor(now / 600_000) % syncs.length));
  for (const sync of syncs) sync();

  job("speed-rates", 3 * 3_600_000, 10, () => updateSpeedRates(rt.db, now));

  // Before the clean-up deletes old success-page hints; the ones still waiting for this stay until it reaches them.
  job("checkout-hints", 24 * 3_600_000, 10, () => relinkCheckoutHints(rt));

  job("cleanup", 24 * 3_600_000, 32, () => writeTogether(rt.db, async (db) => {
    await forgetSealed(db, now);
    await db.run("DELETE FROM auth_sessions WHERE expires_at < ?", [now]);
    await db.run("DELETE FROM password_resets WHERE expires_at < ?", [now]);
    await db.run("DELETE FROM invite_sends WHERE ts < ?", [now - 86_400_000]);
    await cleanAssistants(db, now);
    await deleteOldCheckoutHints(db, now - 60 * 86_400_000);
    await deleteOldTestPayments(db, now);
    await db.run("DELETE FROM salts WHERE day < ?", [new Date(now - 3 * 86_400_000).toISOString().slice(0, 10)]);
    await deleteOldSpeed(db, now);
    await deleteOldHealth(db, now);
    await db.run("DELETE FROM alert_history WHERE ts < ?", [now - 90 * 86_400_000]);
    await deleteLeftoverRecordings(db, now);
    await deleteOldHeat({ ...rt, db }, now);
    await db.run("DELETE FROM jobs WHERE name LIKE 'answers-left-out:%' AND last_run_at < ?", [now - 30 * 86_400_000]);
    await db.run("DELETE FROM jobs WHERE name LIKE 'alerts:%' AND last_run_at BETWEEN ? AND ?", dueBetween(now - 2 * 86_400_000, 0));
  }));

  // Daily totals of a database that's filling up, then the raw rows of its oldest days once it's too big. Before old
  // rows go, so that their days are added up first.
  if (rt.config.rawMaxGb) {
    if (queriesLeft(rt) < ROOM_QUERIES) {
      job("raw-limit", 24 * 3_600_000, 1, async () =>
        console.error("[openrev] RAW_MAX_GB does nothing: it needs more queries per run than D1_QUERIES_PER_RUN allows. On the Workers Paid plan, set that to 1000 or leave it out."),
      );
      // So RETENTION_DAYS doesn't wait for totals that nobody makes.
      rt = { ...rt, config: { ...rt.config, rawMaxGb: undefined } };
    } else {
      // About 27 queries per day that's added up, and a day that changed later can come on top. On D1 it rests in between.
      const time = rt.db.limitedQueries ? 45_000 : 20_000;
      job("rollups", 60_000, 60, () => rollUp(rt, now, { days: Math.min(8, Math.floor((queriesLeft(rt) - 25) / 27)), until: Date.now() + time }));
      job("make-room", 60_000, ROOM_QUERIES, () => makeRoom(rt, now, roomBudget(time)));
    }
  }

  // Old rows go in small batches, a limited number per run, so a big backlog can't time out or hold up other queries.
  const days = rt.config.retentionDays;
  if (days && days > 0) {
    const cutoff = now - days * 86_400_000;
    job("retention", 60_000, 14, async () => {
      const keepFrom = await passDays(rt, cutoff, now);
      const budget = deleteBudget();
      // At most three queries per batch, and a few to find the websites.
      budget.batches = Math.min(budget.batches, Math.floor((queriesLeft(rt) - 5) / 3));
      await deleteOldRows(rt.db, cutoff, budget, keepFrom);
    });
  }

  // The archive follows the database: it goes with a deleted website, and with RETENTION_DAYS.
  const archive = rt.archive;
  if (archive) {
    job("archive-delete", 60_000, 4, () => deleteOldArchives(rt.db, archive, queriesLeft(rt) - 1));
    if (days && days > 0) job("archive-retention", 24 * 3_600_000, 3, () => deleteArchivedDays(rt.db, archive, now - days * 86_400_000));
  }

  // Session recordings: mark the visits that paid and the recordings that are too old, then delete files.
  job("replay", 10 * 60_000, 12, () => maintainRecordings(rt, now));
  if (rt.replay?.store) job("replay-delete", 60_000, 9, () => purgeRecordings(rt, now));
  if (rt.replay?.store) job("heat-delete", 10 * 60_000, 4, () => purgePictures(rt, now));

  // Answers to forms: written text goes after a while, and all of them with RETENTION_DAYS.
  job("forms", 24 * 3_600_000, 12, () => deleteOldAnswers(rt, now));

  // Failed payments an hour later: still a problem? Then the alert. Also deletes what isn't kept about people who never paid.
  job("failed-payments", 10 * 60_000, 22, () => lookAtFailedPayments(rt, now));
  // Which visits had an error on a page, after a week, and the errors themselves after a month.
  job("errors", 24 * 3_600_000, 4, () => deleteOldErrors(rt, now));

  // A few websites per run, each of them every 6 hours.
  job("health", 10 * 60_000, 34, () => runHealthChecks(rt, now));

  // Imported payments, and those stored before OpenRev kept how they were traced: some per run until none are left.
  job("explain-payments", 10 * 60_000, 16, () => explainOldPayments(rt));
  // Page views into the heatmaps' daily totals.
  job("heatmaps", 5 * 60_000, 7, () => foldAll(rt, now));

  // Public numbers, once a day for each website that shows them. Waits for its payment provider.
  job("public-numbers", 10 * 60_000, 12, () => readDueNumbers(rt, now));

  // A/B tests: a daily look for harm, whether the second page is still there, the result after the end, and deleting what's stored of visitors.
  job("tests", 3_600_000, 22, () => settleTests(rt, now));

  // Which addresses crawlers have, once a day. Every hour, for the ones that couldn't be fetched.
  job("crawler-lists", 3_600_000, 19, () => refreshCrawlerLists(rt, now));

  // Waits for other people's servers, up to half a minute.
  if (!rt.config.siteChecksOff) job("site-check", 10 * 60_000, SITE_CHECK_QUERIES + 2, () => runSiteChecks(rt, now));

  // Every few minutes where jobs run that often: a failure is looked at again after four.
  if (!rt.config.siteChecksOff) job("uptime", 2 * 60_000, UPTIME_QUERIES, () => runUptime(rt, now));

  const ran: string[] = [];
  // The end of a job is written with the claim of the next one, in one trip to the database.
  let ended: Statement[] = [];
  for (const { name, everyMs, needs, fn, last, stops } of await waiting(rt, jobs, now)) {
    // It stays due, and comes before the jobs of this run in the next one.
    if (queriesLeft(rt) < needs) continue;
    if (rt.freePlan && atStart - queriesLeft(rt) > (needs >= HEAVY ? HEAVY_AFTER : FREE_RUN_QUERIES)) continue;
    // A job that fails, even to be claimed, doesn't stop the ones after it.
    try {
      if (stops >= MAX_STOPS) {
        if (await giveUp(rt.db, name, last, now)) {
          console.error(`[openrev] scheduled job ${name} was stopped ${stops} times in a row before it was done, so it waits its usual time. On Cloudflare's Free plan, a run may only compute for 10 ms.`);
        }
        continue;
      }
      const claim = claimJob(name, everyMs, now, rt.queriesLeft ? HOLD_MS : SHORT_HOLD_MS, () => now + Date.now() - began);
      const changes = (await rt.db.batch([...ended, claim.take])).at(-1)!.changes;
      ended = [];
      if (!changes) continue;
      // Nothing ends a run here, however long it takes.
      const release = rt.queriesLeft ? null : claim.renew(rt.db);
      let endedAt = now;
      try {
        // Unfinished: due again in the next run, but after the jobs that didn't get to start in this one.
        if ((await fn()) === UNFINISHED) endedAt = now - everyMs + 1;
        ran.push(name);
      } finally {
        await release?.();
        ended = [claim.finish(endedAt)];
      }
    } catch (err) {
      console.error(`[openrev] scheduled job ${name} failed:`, err);
    }
  }
  // A busy database is worth waiting for: a job without its end counts as stopped, and begins again 20 minutes later.
  if (ended.length) await whileBusy(() => rt.db.batch(ended)).catch((err) => console.error("[openrev] noting that a scheduled job is done failed:", err));
  return ran;
}
