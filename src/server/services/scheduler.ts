import type { Runtime } from "../context";
import { cleanAssistants } from "./assistants";
import { convertWaitingCosts } from "./costs";
import { runScheduledAlerts, sealAlertSecrets } from "./alerts";
import { forgetSealed, settleInstalls } from "./installs";
import { explainOldPayments } from "./match";
import { deleteOldHealth, runHealthChecks } from "./health";
import { runSiteChecks } from "./health-check";
import { deleteOldCheckoutHints, relinkCheckoutHints } from "./payments";
import { deleteArchivedDays, deleteOldArchives } from "./archive";
import { makeRoom } from "./raw-rows";
import { deleteLeftoverRecordings, maintainRecordings, purgeRecordings } from "./replay";
import { deleteOldRows, passDays } from "./retention";
import { rollUp } from "./rollups";
import { syncAllAds } from "./ads";
import { syncAllSearchConsole } from "./search-console";
import { syncAllSocial } from "./social";
import { deleteOldSpeed, updateSpeedRates } from "./speed";
import { getRates } from "../lib/currency";
import { deleteOldTestPayments } from "./test-payments";

/** Statements the scheduled syncs may write in one run, together. */
const SYNC_BUDGET = 600;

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

/**
 * Periodic work. Called by a Cloudflare Cron Trigger, an in-process timer on Node, or Vercel Cron and incoming
 * requests on Vercel. Safe to call as often as you like: every job tracks its own last run.
 */
export async function runScheduled(rt: Runtime, now = Date.now()): Promise<string[]> {
  const ran: string[] = [];
  // A job that fails, even to be claimed, doesn't stop the ones after it.
  const run = async (name: string, everyMs: number, fn: () => Promise<unknown>) => {
    try {
      if (!(await due(rt, name, everyMs, now))) return;
      await fn();
      ran.push(name);
    } catch (err) {
      console.error(`[openrev] scheduled job ${name} failed:`, err);
    }
  };

  // Alerts (traffic spikes, digests) are evaluated a few minutes after each hour.
  const minute = new Date(now).getUTCMinutes();
  if (minute >= 2) {
    await run(`alerts:${Math.floor(now / 3_600_000)}`, 2 * 3_600_000, () => runScheduledAlerts(rt, now));
  }

  await run("fx-rates", 6 * 3_600_000, async () => {
    await getRates(rt.db, now);
    await convertWaitingCosts(rt);
  });

  // Alert destinations saved before they were encrypted (or before OPENREV_SECRET was set) are encrypted with the
  // current key. Each run looks at up to 200 alerts (D1 runs about 1,000 statements per invocation) and updates those
  // that need it. The first run is the first time scheduled jobs run after an upgrade (on Vercel, a request can start
  // them), then hourly, going through all alerts.
  await run("alert-secrets", 3_600_000, () => sealAlertSecrets(rt));

  // The syncs share one statement budget, since D1 runs about 1,000 queries per Worker invocation. They take turns
  // going first, so none can hold the others back.
  const budget = { left: SYNC_BUDGET, wrote: false };
  // Apple Ads answers that weren't there yet when the app was first opened. Before the syncs, as they're gone after a day.
  await run("installs", 10 * 60_000, async () => {
    budget.left -= await settleInstalls(rt, now);
  });
  const syncs = [
    // Each round syncs a few days per connected website; recent days refresh every 6 hours, then history fills in.
    () => run("search-console", 10 * 60_000, () => syncAllSearchConsole(rt, now, budget)),
    // Hacker News is checked every hour and 𝕏 every 6 hours; each website keeps its own times.
    () => run("social", 10 * 60_000, () => syncAllSocial(rt, now, budget)),
    // Ad accounts: the last days every 6 hours, 30 days once a day, then history.
    () => run("ads", 10 * 60_000, () => syncAllAds(rt, now, budget)),
  ];
  syncs.push(...syncs.splice(0, Math.floor(now / 600_000) % syncs.length));
  for (const sync of syncs) await sync();

  await run("speed-rates", 3 * 3_600_000, () => updateSpeedRates(rt.db, now));

  await run("cleanup", 24 * 3_600_000, async () => {
    await forgetSealed(rt.db, now);
    // Before old success-page hints are deleted below; the ones still waiting for this stay until it reaches them.
    await relinkCheckoutHints(rt);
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
    await rt.db.run("DELETE FROM jobs WHERE name LIKE 'alerts:%' AND last_run_at < ?", [now - 2 * 86_400_000]);
  });

  // Daily totals of a database that's filling up, then the raw rows of its oldest days once it's too big. Before old
  // rows go, so that their days are added up first.
  if (rt.config.rawMaxGb) {
    await run("rollups", 60_000, () => rollUp(rt, now));
    await run("make-room", 60_000, () => makeRoom(rt, now));
  }

  // Old rows go in small batches, a limited number per run, so a big backlog can't time out or hold up other queries.
  const days = rt.config.retentionDays;
  if (days && days > 0) {
    const cutoff = now - days * 86_400_000;
    await run("retention", 60_000, async () => deleteOldRows(rt.db, cutoff, undefined, await passDays(rt, cutoff, now)));
  }

  // The archive follows the database: it goes with a deleted website, and with RETENTION_DAYS.
  const archive = rt.archive;
  if (archive) {
    await run("archive-delete", 60_000, () => deleteOldArchives(rt.db, archive));
    if (days && days > 0) await run("archive-retention", 24 * 3_600_000, () => deleteArchivedDays(rt.db, archive, now - days * 86_400_000));
  }

  // Session recordings: mark the visits that paid and the recordings that are too old, then delete files.
  await run("replay", 10 * 60_000, () => maintainRecordings(rt, now));
  if (rt.replay?.store) await run("replay-delete", 60_000, () => purgeRecordings(rt, now));

  // Site Health: what OpenRev knows, for a few websites per run, each of them every 6 hours, and below a look at the
  // websites themselves, daily. After the upkeep above, which has to fit in the queries of a run: on Cloudflare its free
  // plan allows 50, so there the two take turns, and neither runs together with the daily clean-up.
  const tight = rt.platform === "cloudflare";
  const lookTurn = Math.floor(now / 600_000) % 3 === 2;
  if (!tight || (!lookTurn && !ran.includes("cleanup"))) await run("health", 10 * 60_000, () => runHealthChecks(rt, now));

  // Imported payments, and those stored before OpenRev kept how they were traced: some per run until none are left.
  // Last, so that a backlog can't take the queries D1 allows per run from the jobs above.
  await run("explain-payments", 10 * 60_000, () => explainOldPayments(rt));

  // Waits for other people's servers, up to half a minute, so nothing comes after it.
  if (!tight || (lookTurn && !ran.includes("cleanup"))) await run("site-check", 10 * 60_000, () => runSiteChecks(rt, now));
  return ran;
}
