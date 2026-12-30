import type { Database, SqlValue, Statement } from "../db/types";
import { CRAWLER_CATEGORIES, CRAWLER_PATTERN, CRAWLERS, crawlerByName, matchCrawler, type Crawler, type CrawlerCategory } from "../lib/crawlers";
import { localParts, planBuckets, startOfLocalDay, zonedTime, type Interval } from "../lib/time";
import { checkCrawler, type CrawlerLists } from "./crawler-lists";
import { splitRange, valueTotals, type Split } from "./rollup-reports";
import type { Site } from "./sites";
import { attributionColumn, includesRevenue, type StatsQuery } from "./stats";

/** A request the website's server saw, as reported to POST /api/v1/crawls. */
export interface CrawlHit {
  path: string;
  userAgent: string;
  /** Epoch milliseconds; defaults to now. */
  timestamp?: number | null;
  /** The address it came from. Only compared, never stored. */
  ip?: string | null;
}

/** The path as OpenRev stores pages: no query string or fragment, decoded, without a trailing slash. */
export function crawlPath(input: string): string {
  let path = input.trim();
  try {
    path = /^https?:\/\//i.test(path) ? new URL(path).pathname : new URL(path, "https://x.invalid").pathname;
  } catch {
    path = "/";
  }
  try {
    path = decodeURI(path);
  } catch {
    /* keep encoded */
  }
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path.slice(0, 500) || "/";
}

const ROWS_PER_INSERT = 14; // 7 parameters each: D1 allows 100 per statement
const MAX_FUTURE_MS = 5 * 60_000;
/** A website whose last real crawler is longer ago than this may be sending the wrong address. */
const PROVEN_MS = 7 * 86_400_000;

/**
 * For each day, the last one up to it on which a crawler's address was real, or null. Each is one row of an index that
 * has only those. A list is only trusted for a few days around a request, so there are few days to ask about.
 */
async function lastVerified(db: Database, siteId: string, days: number[]): Promise<Map<number, number | null>> {
  const found = new Map<number, number | null>();
  // 2 parameters each: D1 allows 100 per statement.
  for (let i = 0; i < days.length; i += 40) {
    const part = days.slice(i, i + 40);
    const row = await db.first<Record<string, number | null>>(
      `SELECT ${part.map((_, n) => `(SELECT MAX(ts) FROM crawler_stats WHERE site_id = ? AND verified_hits > 0 AND ts <= ?) AS d${n}`).join(", ")}`,
      part.flatMap((day) => [siteId, day]),
    );
    part.forEach((day, n) => found.set(day, row?.[`d${n}`] == null ? null : Number(row[`d${n}`])));
  }
  return found;
}

/**
 * Counts the hits from known crawlers, per day, crawler and path. Others are ignored. With `lists`, hits that say their
 * address are checked: one that isn't real is counted apart. Without an address they count as before.
 *
 * Behind a CDN, a server often sends the CDN's address, and then every crawler would look fake. Such a website never has
 * a real one. So a hit is only called fake when the website had a real one on its day or in the 7 days before. One that
 * came later says nothing about it: the address may have been put right in between.
 */
export async function recordCrawls(db: Database, site: Site, hits: CrawlHit[], now = Date.now(), lists: CrawlerLists | null = null) {
  const counts = new Map<string, { ts: number; bot: string; path: string; hits: number; verified: number; fake: number }>();
  let ignored = 0;
  let verified = 0;
  let fake = 0;
  const known: { crawler: Crawler; path: string; at: number; real: boolean | null }[] = [];
  for (const h of hits) {
    const crawler = matchCrawler(h.userAgent);
    if (!crawler) {
      ignored++;
      continue;
    }
    const at = h.timestamp && Number.isFinite(h.timestamp) && h.timestamp <= now + MAX_FUTURE_MS ? h.timestamp : now;
    known.push({ crawler, path: crawlPath(h.path), at, real: lists && h.ip ? checkCrawler(crawler, h.ip, at, lists) : null });
  }
  // Whole days, as they're stored.
  const dayOf = (at: number) => startOfLocalDay(site.timezone, at);
  const suspects = [...new Set(known.filter((k) => k.real === false).map((k) => dayOf(k.at)))];
  const stored = await lastVerified(db, site.id, suspects);
  const sent = suspects.length ? [...new Set(known.filter((k) => k.real).map((k) => dayOf(k.at)))] : [];
  const proven = new Set(
    suspects.filter((day) => {
      const since = dayOf(day - PROVEN_MS);
      return (stored.get(day) ?? -Infinity) >= since || sent.some((d) => d >= since && d <= day);
    }),
  );
  for (const { crawler, path, at, real } of known) {
    const ts = dayOf(at);
    const key = `${ts}\u0000${crawler.name}\u0000${path}`;
    const c = counts.get(key) ?? { ts, bot: crawler.name, path, hits: 0, verified: 0, fake: 0 };
    if (real === false && proven.has(ts)) {
      c.fake++;
      fake++;
    } else c.hits++;
    if (real) {
      c.verified++;
      verified++;
    }
    counts.set(key, c);
  }
  const rows = [...counts.values()];
  const statements: Statement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const part = rows.slice(i, i + ROWS_PER_INSERT);
    const params: SqlValue[] = [];
    for (const r of part) params.push(site.id, r.ts, r.bot, r.path, r.hits, r.verified, r.fake);
    statements.push({
      sql: `INSERT INTO crawler_stats (site_id, ts, bot, path, hits, verified_hits, fake_hits) VALUES ${part.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}
            ON CONFLICT (site_id, ts, bot, path) DO UPDATE SET hits = crawler_stats.hits + excluded.hits,
              verified_hits = crawler_stats.verified_hits + excluded.verified_hits, fake_hits = crawler_stats.fake_hits + excluded.fake_hits`,
      params,
    });
  }
  if (statements.length) await db.batch(statements);
  return { recorded: hits.length - ignored, ignored, ...(lists ? { verified, fake } : {}) };
}

type ByCategory = Record<CrawlerCategory, number>;
const emptyCategories = (): ByCategory => ({ ai_training: 0, ai_search: 0, ai_user: 0, search: 0 });
const categoryOf = (bot: string): CrawlerCategory => crawlerByName(bot)?.category ?? "ai_training";

/** The AI visits from the daily totals (services/rollup-reports.ts), with what they paid. */
async function aiTotals(db: Database, q: StatsQuery, split: Split, revenue: { sql: string; params: SqlValue[] } | null) {
  const [rows, paid] = await Promise.all([valueTotals(db, q.site, split, "channel", "AI"), revenue && db.first<{ revenue: number }>(revenue.sql, revenue.params)]);
  return { visitors: Number(rows[0]?.visitors ?? 0), sessions: Number(rows[0]?.sessions ?? 0), revenue: Number(paid?.revenue ?? 0) };
}

/**
 * Crawler hits in the range: totals per category, over time, per crawler and per page, next to the visits and revenue
 * that AI assistants sent (the AI channel). Filters don't apply: crawler hits have no visitor attributes.
 *
 * Hits are stored per day at midnight in the website's timezone (`opts.timezone`, which the query may override). So
 * the hits cover every website day the range overlaps: "Last 24 hours" reads yesterday and today. The AI visits and
 * revenue use the exact range, like the rest of the dashboard.
 */
export async function crawlerReport(db: Database, q: StatsQuery, opts: { timezone: string; interval?: Interval; category?: string | null }) {
  const tz = opts.timezone;
  const from = startOfLocalDay(tz, q.range.from);
  const last = localParts(tz, q.range.to - 1);
  const to = zonedTime(tz, last.year, last.month, last.day + 1);
  const plan = planBuckets(tz, from, to, opts.interval ?? (q.range.interval === "hour" ? "day" : q.range.interval));
  const base = [q.site.id, from, to];
  const exact = [q.site.id, q.range.from, q.range.to];
  const category = (CRAWLER_CATEGORIES as readonly string[]).includes(opts.category ?? "") ? (opts.category as CrawlerCategory) : null;
  const attr = attributionColumn(q.site, q.attribution);
  // Viewers who can't see revenue (`q.revenue` false) get the AI visits without what they paid.
  const withRevenue = includesRevenue(q);
  const aiRevenue = withRevenue
    ? `(SELECT SUM(p.revenue) FROM payments p JOIN sessions ps ON ps.id = p.${attr} WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND ps.channel = 'AI')`
    : "0";
  // Pages are added up in SQL: a large website can have tens of thousands of crawled paths in a range.
  const names = category ? CRAWLERS.filter((c) => c.category === category).map((c) => c.name) : [];
  const botFilter = category ? ` AND bot IN (${names.map(() => "?").join(", ")})` : "";
  const split = splitRange(q.site, q.range.from, q.range.to);
  const [series, bots, topPages, pageCount, ai] = await Promise.all([
    db.all<{ b: number; bot: string; hits: number }>(
      `SELECT ${plan.sql("ts")} AS b, bot, SUM(hits) AS hits FROM crawler_stats WHERE site_id = ? AND ts >= ? AND ts < ? GROUP BY b, bot`,
      base,
    ),
    db.all<{ bot: string; hits: number; verified: number; fake: number; pages: number; last_seen: number | null; fake_seen: number | null }>(
      `SELECT bot, SUM(hits) AS hits, SUM(verified_hits) AS verified, SUM(fake_hits) AS fake, COUNT(DISTINCT CASE WHEN hits > 0 THEN path END) AS pages,
              MAX(CASE WHEN hits > 0 THEN ts END) AS last_seen, MAX(CASE WHEN fake_hits > 0 THEN ts END) AS fake_seen FROM crawler_stats
       WHERE site_id = ? AND ts >= ? AND ts < ? GROUP BY bot ORDER BY hits DESC`,
      base,
    ),
    db.all<{ path: string; hits: number }>(
      `SELECT path, SUM(hits) AS hits FROM crawler_stats WHERE site_id = ? AND ts >= ? AND ts < ? AND hits > 0${botFilter}
       GROUP BY path ORDER BY hits DESC, path LIMIT 50`,
      [...base, ...names],
    ),
    db.first<{ n: number }>("SELECT COUNT(DISTINCT path) AS n FROM crawler_stats WHERE site_id = ? AND ts >= ? AND ts < ? AND hits > 0", base),
    split ? aiTotals(db, q, split, withRevenue ? { sql: `SELECT ${aiRevenue} AS revenue`, params: exact } : null) : db.first<{ visitors: number; sessions: number; revenue: number }>(
      `SELECT COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(DISTINCT s.id) AS sessions, ${aiRevenue} AS revenue
       FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ? AND s.channel = 'AI'`,
      withRevenue ? [...exact, ...exact] : exact,
    ),
  ]);

  const totals = emptyCategories();
  for (const b of bots) totals[categoryOf(b.bot)] += Number(b.hits);
  const byBucket = new Map<number, ByCategory>();
  for (const r of series) {
    const m = byBucket.get(Number(r.b)) ?? emptyCategories();
    m[categoryOf(r.bot)] += Number(r.hits);
    byBucket.set(Number(r.b), m);
  }
  // The crawlers of the top pages only: 3 + 50 + at most a category's names parameters, under D1's 100.
  const pageBots = topPages.length
    ? await db.all<{ path: string; bot: string }>(
        `SELECT DISTINCT path, bot FROM crawler_stats WHERE site_id = ? AND ts >= ? AND ts < ? AND hits > 0${botFilter} AND path IN (${topPages.map(() => "?").join(", ")})`,
        [...base, ...names, ...topPages.map((p) => p.path)],
      )
    : [];
  const botsOf = new Map<string, string[]>();
  for (const r of pageBots) botsOf.set(r.path, [...(botsOf.get(r.path) ?? []), r.bot]);

  return {
    summary: {
      hits: Object.values(totals).reduce((a, b) => a + b, 0),
      ...totals,
      // Of `hits`, those from an address of the operator. The rest came without an address, or can't be checked.
      verified: bots.reduce((a, b) => a + Number(b.verified), 0),
      // Not in `hits`.
      fake: bots.reduce((a, b) => a + Number(b.fake), 0),
      crawlers: bots.filter((b) => Number(b.hits) > 0).length,
      pages: Number(pageCount?.n) || 0,
      ai_visitors: Number(ai?.visitors) || 0,
      ai_sessions: Number(ai?.sessions) || 0,
      ai_revenue: Number(ai?.revenue) || 0,
    },
    timeseries: plan.buckets.map((b) => ({ date: b.label, start: b.start, ...(byBucket.get(b.key) ?? emptyCategories()) })),
    crawlers: bots
      .filter((b) => Number(b.hits) > 0)
      .map((b) => {
        const c = crawlerByName(b.bot);
        return { name: b.bot, operator: c?.operator ?? null, category: categoryOf(b.bot), hits: Number(b.hits), verified: Number(b.verified), checkable: !!c?.list, pages: Number(b.pages), last_seen: Number(b.last_seen) };
      })
      .filter((b) => !category || b.category === category),
    // Requests that said they were a crawler, from an address its operator doesn't use.
    fake: bots
      .filter((b) => Number(b.fake) > 0 && (!category || categoryOf(b.bot) === category))
      .map((b) => ({ name: b.bot, operator: crawlerByName(b.bot)?.operator ?? null, category: categoryOf(b.bot), hits: Number(b.fake), last_seen: Number(b.fake_seen) }))
      .sort((a, b) => b.hits - a.hits),
    pages: topPages.map((p) => ({ path: p.path, hits: Number(p.hits), crawlers: (botsOf.get(p.path) ?? []).sort() })),
    pattern: CRAWLER_PATTERN,
  };
}
