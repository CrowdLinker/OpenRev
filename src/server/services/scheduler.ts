import type { Runtime } from "../context";
import { queriesLeft, UNFINISHED } from "../db/query-budget";
import { cleanAssistants } from "./assistants";
import { convertWaitingCosts } from "./costs";
import { runScheduledAlerts, sealAlertSecrets } from "./alerts";
import { forgetSealed, settleInstalls } from "./installs";
import { explainOldPayments } from "./match";
import { deleteOldHealth, runHealthChecks } from "./health";
import { runSiteChecks, SITE_CHECK_QUERIES } from "./health-check";
import { deleteOldCheckoutHints, relinkCheckoutHints } from "./payments";
import { deleteArchivedDays, deleteOldArchives } from "./archive";
import { makeRoom } from "./raw-rows";
import { deleteLeftoverRecordings, maintainRecordings, purgeRecordings } from "./replay";
import { deleteBudget, deleteOldRows, passDays } from "./retention";
import { rollUp } from "./rollups";
import { syncAllAds } from "./ads";
import { syncAllSearchConsole } from "./search-console";
import { syncAllSocial } from "./social";
import { purgePictures } from "./heat-pictures";
import { deleteOldHeat, foldAll } from "./heatmap";
import { deleteOldSpeed, updateSpeedRates } from "./speed";
import { getRates } from "../lib/currency";
import { deleteOldTestPayments } from "./test-payments";

/** Statements the scheduled syncs may write in one run, together. */
const SYNC_BUDGET = 600;

/** Queries makeRoom() may need in one run. */
const ROOM_QUERIES = 170;

/**
 * Claims a job's run in one statement, so two instances calling runScheduled at once (Vercel functions, Node
 * replicas sharing a PostgreSQL database) can't both run it.
 */
async function due(rt: Runtime, name: string, everyMs: number, now: number): Promise<boolean> {
  const res = await rt.db.run(
    "INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at WHERE jobs.last_run_at <= ?",
    [name, now, now - everyMs],
  );
  return res.changes > 0;
}

/** What has to be done, in this order. On Cloudflare, what waited longest goes first: there may be too few queries for all. */
async function waiting<T extends { name: string; everyMs: number }>(rt: Runtime, jobs: T[], now: number): Promise<T[]> {
  const last = new Map<string, number>();
  try {
    const rows = await rt.db.all<{ name: string; last_run_at: number }>(
      `SELECT name, last_run_at FROM jobs WHERE name IN (${jobs.map(() => "?").join(", ")})`,
      jobs.map((j) => j.name),
    );
    for (const r of rows) last.set(r.name, Number(r.last_run_at));
  } catch (err) {
    // Then each is asked for by itself.
    console.error("[openrev] reading the scheduled jobs failed:", err);
  }
  const dueAt = (j: T) => (last.has(j.name) ? last.get(j.name)! + j.everyMs : 0);
  const list = jobs.filter((j) => dueAt(j) <= now);
  return rt.queriesLeft ? list.sort((a, b) => dueAt(a) - dueAt(b)) : list;
}

/**
 * Periodic work. Called by a Cloudflare Cron Trigger, an in-process timer on Node, or Vercel Cron and incoming
 * requests on Vercel. Safe to call as often as you like: every job tracks its own last run.
 */
export async function runScheduled(rt: Runtime, now = Date.now()): Promise<string[]> {
  const jobs: { name: string; everyMs: number; needs: number; fn: () => Promise<unknown> }[] = [];
  /** `needs`: the queries it must have left to start, which matters on Cloudflare only (db/query-budget.ts). */
  const job = (name: string, everyMs: number, needs: number, fn: () => Promise<unknown>) => jobs.push({ name, everyMs, needs, fn });

  // Alerts (traffic spikes, digests) are evaluated a few minutes after each hour.
  const minute = new Date(now).getUTCMinutes();
  if (minute >= 2) {
    job(`alerts:${Math.floor(now / 3_600_000)}`, 2 * 3_600_000, 39, () => runScheduledAlerts(rt, now));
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

  job("cleanup", 24 * 3_600_000, 32, async () => {
    await forgetSealed(rt.db, now);
    await rt.db.run("DELETE FROM auth_sessions WHERE expires_at < ?", [now]);
    await rt.db.run("DELETE FROM password_resets WHERE expires_at < ?", [now]);
    await rt.db.run("DELETE FROM invite_sends WHERE ts < ?", [now - 86_400_000]);
    await cleanAssistants(rt.db, now);
    await deleteOldCheckoutHints(rt.db, now - 60 * 86_400_000);
    await deleteOldTestPayments(rt.db, now);
    await rt.db.run("DELETE FROM salts WHERE day < ?", [new Date(now - 3 * 86_400_000).toISOString().slice(0, 10)]);
    await deleteOldSpeed(rt.db, now);
    await deleteOldHealth(rt.db, now);
    await rt.db.run("DELETE FROM alert_history WHERE ts < ?", [now - 90 * 86_400_000]);
    await deleteLeftoverRecordings(rt.db, now);
    await deleteOldHeat(rt, now);
    await rt.db.run("DELETE FROM jobs WHERE name LIKE 'alerts:%' AND last_run_at < ?", [now - 2 * 86_400_000]);
  });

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
      // About 17 queries per day that's added up, and a day that changed later can come on top.
      job("rollups", 60_000, 50, () => rollUp(rt, now, { days: Math.min(8, Math.floor((queriesLeft(rt) - 25) / 17)), until: Date.now() + 20_000 }));
      job("make-room", 60_000, ROOM_QUERIES, () => makeRoom(rt, now));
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

  // A few websites per run, each of them every 6 hours.
  job("health", 10 * 60_000, 34, () => runHealthChecks(rt, now));

  // Imported payments, and those stored before OpenRev kept how they were traced: some per run until none are left.
  job("explain-payments", 10 * 60_000, 16, () => explainOldPayments(rt));
  // Page views into the heatmaps' daily totals.
  job("heatmaps", 5 * 60_000, 7, () => foldAll(rt, now));

  // Waits for other people's servers, up to half a minute.
  job("site-check", 10 * 60_000, SITE_CHECK_QUERIES + 2, () => runSiteChecks(rt, now));

  const ran: string[] = [];
  for (const { name, everyMs, needs, fn } of await waiting(rt, jobs, now)) {
    // It stays due, and comes before the jobs of this run in the next one.
    if (queriesLeft(rt) < needs) continue;
    // A job that fails, even to be claimed, doesn't stop the ones after it.
    try {
      if (!(await due(rt, name, everyMs, now))) continue;
      const result = await fn();
      ran.push(name);
      // Due again in the next run, but after the jobs that didn't get to start in this one.
      if (result === UNFINISHED) await rt.db.run("UPDATE jobs SET last_run_at = ? WHERE name = ? AND last_run_at = ?", [now - everyMs + 1, name, now]);
    } catch (err) {
      console.error(`[openrev] scheduled job ${name} failed:`, err);
    }
  }
  return ran;
}
