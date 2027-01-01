import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * With RAW_MAX_GB, visits and events of old days are deleted and only their daily totals stay (services/raw-rows.ts).
 * What stays of the rows: everything of people who paid, and a few visits of people who are identified.
 *
 * So everything that reads `sessions` or `events` has to be on this list, with what it does about that:
 *
 * - totals: reads those days from their totals.
 * - from: only covers the days whose visits are there, and says from which date (`limitedFrom`, `visits_from`).
 * - paid: only reads visits that payments are credited to. They stay.
 * - recent: only reads the last days, never more than 35, or what is happening now.
 * - job: makes the totals, or deletes rows.
 *
 * Beware of comparing buyers with all visitors over old days: the buyers' visits are there, and the others' aren't.
 */
const READS: Record<string, [how: ("totals" | "from" | "paid" | "recent" | "job")[], what: string]> = {
  "routes/sites.ts": [["recent", "totals"], "visitors online, and the install check (also takes a day with totals)"],
  "routes/stats.ts": [["recent"], "visitors online"],
  "services/ads.ts": [["recent", "totals"], "campaigns without visits in the last 30 days; what a campaign's visits were tagged with is stored apart"],
  "services/ai-pages.ts": [["from", "paid"], "visits and revenue from AI per landing page, with the reads of the same days"],
  "services/alerts.ts": [["paid", "recent"], "the visit and journey of a sale, and traffic spikes of the last week"],
  "services/archive.ts": [["job"], "copies a day before it's deleted"],
  "services/badge.ts": [["recent"], "visitors today and online"],
  "services/before-after.ts": [["totals"], "since when there are visits and the #1 goal (a day with totals counts too); the visitors around a note come from the reports in stats.ts, and its buyers from payments, which stay"],
  "services/by-hand.ts": [["paid"], "sources set by hand, kept with their payment"],
  "services/costs.ts": [["recent"], "guesses a cost's channel from the last 30 days"],
  "services/crawlers.ts": [["totals", "paid"], "visits and revenue from AI"],
  "services/erase.ts": [["job"], "deletes a person's rows, after marking their days to be added up again"],
  "services/failed-payments.ts": [["recent"], "the visit that a failed payment comes from, when it fails. The row copies its source, so it stays whole when the visit goes"],
  "services/failed-report.ts": [["paid", "recent"], "where people whose payment failed came from: a deleted visit's source is in the row. Sales and refunds by source"],
  "services/customer-retention.ts": [["paid"], "the visits behind first payments, and cancellations of people who paid"],
  "services/error-health.ts": [["recent"], "who saw a page in the last 7 days, with an error on it and without: when some are deleted, fewer are compared"],
  "services/export.ts": [["from"], "downloads of visits and events: what is left, and from which day that is"],
  "services/form-answers.ts": [["recent"], "the visit that an answer comes from. The answer copies its source, so it stays whole when the visit goes"],
  "services/form-results.ts": [["paid"], "which source the sales of people who answered are credited to"],
  "services/test-page.ts": [["recent"], "where a test's first page was seen in the last 7 days, and errors that visitors got on its second page in the last day"],
  "services/uptime.ts": [["recent"], "whether a visitor loaded a page in the last minutes, and whether the website had any in 30 days"],
  "services/health-check.ts": [["recent"], "the daily look: which pages had visits in the last 7 days, and whether the website had any in 30"],
  "services/health.ts": [["recent", "paid"], "Site Health: visits of the last 30 days at most, and which pages the buyers of those days had seen before"],
  "services/heat-pictures.ts": [["recent"], "the visit that is going on: which page it's on, for a picture of it"],
  "services/heatmap.ts": [["recent"], "the visit that is being measured; who bought comes from payments, which stay"],
  "services/imports.ts": [["totals"], "the first day OpenRev counted itself"],
  "services/ingest.ts": [["recent", "job"], "stores visits; a late goal is added to its day's totals"],
  "services/installs.ts": [["recent"], "which visit led to an install, once, when the app is first opened: what is left; the report reads installs and payments only"],
  "services/match.ts": [["totals", "paid"], "why a payment has no source: the first day comes from the totals too"],
  "services/mrr.ts": [["paid"], "the visits of subscribers"],
  "services/page-errors.ts": [["recent"], "the visit that an error comes from"],
  "services/payments.ts": [["paid"], "which visit a payment is credited to: the first and last ones of identified people stay"],
  "services/profit.ts": [["totals", "from"], "visitors per channel, source and campaign; from a date per ad group and ad"],
  "services/public-numbers.ts": [["recent"], "which channel the sales of the last 30 days came from: what is left; the amounts come from the payment provider"],
  "services/raw-rows.ts": [["job"], "deletes a day's rows"],
  "services/recordings.ts": [["recent", "paid"], "the visits behind recordings: what is left. One kept for more than 35 days still plays, but can be without its pages, goals and source, as the guide says"],
  "services/replay.ts": [["recent"], "the visit that is being recorded; recordings keep what they need of it, and go after their own number of days"],
  "services/retention.ts": [["job"], "RETENTION_DAYS"],
  "services/rollup-reports.ts": [["totals"], "the reports from totals, and raw rows for the days after them"],
  "services/rollups.ts": [["job"], "makes the totals"],
  "services/search-console.ts": [["paid"], "revenue per landing page"],
  "services/seller-report.ts": [["paid", "totals"], "sales by source; its traffic comes from the reports in stats.ts"],
  "services/setup.ts": [["totals"], "whether there ever was a visit: also takes a day with totals"],
  "services/social.ts": [["from"], "visits per post"],
  "services/speed-report.ts": [["from"], "fast and slow visits; the speeds have their own counters"],
  "services/speed.ts": [["recent"], "the visit that is being measured, and today's pageviews"],
  "services/stats.ts": [["totals", "from", "paid", "recent"], "the dashboard: totals without filters; from a date with filters, funnels, journeys and visitors; pages seen before a goal are missing when their day is deleted"],
  "services/suggest.ts": [["paid", "recent"], "visits around a payment without a source: what is left"],
  "services/test-checkout.ts": [["recent"], "the visit of a test payment"],
  "services/test-payments.ts": [["recent"], "the visit of a test payment"],
  "services/test-recording.ts": [["recent"], "the visit that sees a test, and its goals since: it has just happened"],
  "services/test-results.ts": [["paid"], "which visits a buyer had, for a sale of someone who was counted by a visit before they consented"],
  "services/test-size.ts": [["totals", "from"], "visitors and goals of the last 28 days; from a date with a page, and before that date nothing"],
  "services/tests.ts": [["job"], "deletes what someone who is erased saw of tests: without cookies, it's found through the visits that are erased with them"],
  "services/timing.ts": [["totals", "from", "paid"], "visitors by weekday and hour, from the hourly totals; from a date with filters"],
  "services/traced.ts": [["paid"], "how much revenue has a source"],
  "services/usage.ts": [["totals"], "pageviews per month"],
  "services/weekly.ts": [["totals", "paid"], "since when there are visits (a day with totals counts too), and the visits of the sales of two weeks and of one source's 12 weeks before; visitors come from the reports in stats.ts"],
};

const ROOT = join(__dirname, "../src/server");
const SQL = /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:sessions|events)\b|"sessions", "started_at"|"events", "ts"/;

describe("reading visits that may have been deleted", () => {
  it("is on the list for every file that reads sessions or events", () => {
    const files = (readdirSync(ROOT, { recursive: true }) as string[])
      .map((f) => f.replaceAll("\\", "/"))
      .filter((f) => f.endsWith(".ts") && f !== "db/migrations.ts" && SQL.test(readFileSync(join(ROOT, f), "utf8")));
    expect(files.length).toBeGreaterThan(20);
    // A new file here? Old visits may be gone while their totals stay: see above for what it can do, and add it.
    expect(files.sort()).toEqual(Object.keys(READS).sort());
  });
});
