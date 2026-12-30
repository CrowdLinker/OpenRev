import type { Database } from "../db/types";
import { CRAWLERS, type CrawlerCategory } from "../lib/crawlers";
import { formatLocalDate, localParts, startOfLocalDay, zonedTime } from "../lib/time";
import { splitRange } from "./rollup-reports";
import { attributionColumn, includesRevenue, type StatsQuery } from "./stats";

const DAY = 86_400_000;

export const AI_PAGE_SORTS = ["reads", "ai_training", "ai_search", "ai_user", "visitors", "customers", "revenue"] as const;
export type AiPageSort = (typeof AI_PAGE_SORTS)[number];

/** One page: how often AI read it, and what the visits that AI assistants sent to it brought. */
export interface AiPageRow {
  path: string;
  /** Requests from AI crawlers of the three kinds below. Search engines don't count. */
  reads: number;
  ai_training: number;
  ai_search: number;
  ai_user: number;
  /** People who came from an AI assistant and started their visit on this page, and their visits. */
  visitors: number;
  sessions: number;
  /** How many of them bought for the first time, and all that was paid, by the attribution model. */
  customers: number;
  revenue: number;
}

export interface AiPages {
  rows: AiPageRow[];
  /** How many pages there are, of which `rows` has the first ones. */
  total: number;
  sort: AiPageSort;
  /** The date the numbers start on, when that's later than the range does. Else null. */
  from: string | null;
}

const named = (category: CrawlerCategory) => CRAWLERS.filter((c) => c.category === category).map((c) => `'${c.name}'`).join(", ");
/** Crawlers read these too, but nobody lands on them: robots.txt would top every list of pages without visitors. */
const FILES = ["txt", "xml", "json", "js", "css", "map", "ico", "png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "woff", "woff2", "pdf"];

/**
 * Which page a visit started on isn't known per channel in the daily totals, so this reads the visits. A dashboard reads
 * them about ten times, and this once: so it may go this many times further back than other reports do (`raw_days`)
 * before that's too much for D1.
 */
const FURTHER = 4;
const LONGEST = 92;

/** The first moment of the range whose visits are there, and few enough to read: a midnight in `timezone`, like the reads. */
function readableFrom(q: StatsQuery, timezone: string): number {
  const { site, range } = q;
  if (!splitRange(site, range.from, range.to)) return range.from;
  const days = Math.min(LONGEST, (site.raw_days ?? Infinity) * FURTHER);
  const first = Math.max(site.raw_from ?? 0, range.to - days * DAY);
  if (first <= range.from) return range.from;
  const day = startOfLocalDay(timezone, first);
  return Math.min(day < first ? startOfLocalDay(timezone, day + 1.5 * DAY) : day, range.to);
}

/**
 * AI reads, AI visits and their revenue per page. Reads are stored per day of the website (`opts.timezone`) and cover
 * every day the range overlaps; visits and revenue use the exact range, like the rest of the Crawlers report. All start
 * at the same day, or a page could look read and never visited only because its visits are gone.
 *
 * Both sides store a page as its path: decoded, without the query string and the slash at the end. Upper and lower case
 * are put together here, for A to Z: SQLite's LOWER() knows no other letters. Language folders stay: /de/pricing is
 * another page than /pricing.
 *
 * `unvisited`: only pages that AI read and that no visitor from AI started on.
 */
export async function aiPages(db: Database, q: StatsQuery, opts: { timezone: string; sort?: string | null; unvisited?: boolean; limit?: number }): Promise<AiPages> {
  const withRevenue = includesRevenue(q);
  const wanted = (AI_PAGE_SORTS as readonly string[]).includes(opts.sort ?? "") ? (opts.sort as AiPageSort) : "reads";
  const sort = !withRevenue && (wanted === "customers" || wanted === "revenue") ? "reads" : wanted;
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 500);
  const from = readableFrom(q, opts.timezone);
  const { to } = q.range;
  const last = localParts(opts.timezone, to - 1);
  const days = [startOfLocalDay(opts.timezone, from), zonedTime(opts.timezone, last.year, last.month, last.day + 1)];
  const landing = "COALESCE(s.entry_page, '/')";

  // `hits > 0`: a page that only fake crawlers asked for has a row too.
  const parts = [
    `SELECT LOWER(c.path) AS page, c.path AS path,
            CASE WHEN c.bot NOT IN (${named("ai_search")}, ${named("ai_user")}) THEN c.hits ELSE 0 END AS ai_training,
            CASE WHEN c.bot IN (${named("ai_search")}) THEN c.hits ELSE 0 END AS ai_search,
            CASE WHEN c.bot IN (${named("ai_user")}) THEN c.hits ELSE 0 END AS ai_user,
            0 AS visitors, 0 AS sessions, 0 AS customers, 0 AS revenue
     FROM crawler_stats c
     WHERE c.site_id = ? AND c.ts >= ? AND c.ts < ? AND c.hits > 0 AND c.bot NOT IN (${named("search")})
       AND NOT (${FILES.map((f) => `LOWER(c.path) LIKE '%.${f}'`).join(" OR ")})`,
    `SELECT LOWER(${landing}), MAX(${landing}), 0, 0, 0, COUNT(DISTINCT s.visitor_id), COUNT(*), 0, 0
     FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ? AND s.channel = 'AI'
     GROUP BY LOWER(${landing})`,
  ];
  const params = [q.site.id, ...days, q.site.id, from, to];
  if (withRevenue) {
    parts.push(
      `SELECT LOWER(${landing}), MAX(${landing}), 0, 0, 0, 0, 0, COUNT(DISTINCT CASE WHEN p.type = 'new' THEN p.visitor_id END), SUM(p.revenue)
       FROM payments p JOIN sessions s ON s.id = p.${attributionColumn(q.site, q.attribution)}
       WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND s.channel = 'AI'
       GROUP BY LOWER(${landing})`,
    );
    params.push(q.site.id, from, to);
  }
  const sums = ["ai_training", "ai_search", "ai_user", "visitors", "sessions", "customers", "revenue"];
  const rows = await db.all<Record<string, unknown>>(
    `SELECT y.*, COUNT(*) OVER () AS total FROM (
       SELECT x.page AS page, MIN(x.path) AS a, MAX(x.path) AS b, SUM(x.ai_training + x.ai_search + x.ai_user) AS reads, ${sums.map((s) => `SUM(x.${s}) AS ${s}`).join(", ")}
       FROM (${parts.join("\nUNION ALL\n")}) x GROUP BY x.page
     ) y
     ${opts.unvisited ? "WHERE y.reads > 0 AND y.visitors = 0" : ""}
     ORDER BY y.${sort} DESC, y.reads DESC, y.visitors DESC, y.page
     LIMIT ${limit}`,
    params,
  );
  const n = (v: unknown) => Number(v ?? 0) || 0;
  return {
    rows: rows.map((r) => ({
      // Written in more than one way: lower case.
      path: String(r.a === r.b ? r.a : r.page),
      reads: n(r.reads),
      ai_training: n(r.ai_training),
      ai_search: n(r.ai_search),
      ai_user: n(r.ai_user),
      visitors: n(r.visitors),
      sessions: n(r.sessions),
      customers: n(r.customers),
      revenue: n(r.revenue),
    })),
    total: n(rows[0]?.total),
    sort,
    from: from > q.range.from ? formatLocalDate(opts.timezone, from) : null,
  };
}
