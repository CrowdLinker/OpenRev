import type { Database } from "../db/types";
import { testSize, type TestSize } from "../lib/test-size";
import { formatLocalDate, resolveRange, startOfLocalDay } from "../lib/time";
import { normalizePath } from "./ingest";
import { periodTotals, rawWindow, splitRange, valueTotals } from "./rollup-reports";
import type { Site } from "./sites";
import type { StatsQuery } from "./stats";

/** Whether an A/B test would give an answer on this website: reads the last weeks, and lib/test-size.ts does the sums. */

const DAY = 86_400_000;
const DAYS = 28;

export interface TestSizeReport extends TestSize {
  goal: string | null;
  page: string | null;
  improvement: number;
  days: number;
  visitors: number;
  conversions: number;
  /** In cookieless mode someone who comes back is a new visitor each day, so there seem to be more, who buy less often. */
  cookieless: boolean;
}

const num = (v: unknown) => Number(v ?? 0) || 0;

/** The page as events have it: people paste a full address, or leave out the first slash. Null when it isn't one. */
export function testPage(site: Site, input: string): string | null {
  const text = input.trim();
  const host = /^(?:https?:\/\/)?([^/?#]+)/i.exec(text)?.[1].toLowerCase().replace(/^www\./, "");
  const own = host === site.domain.toLowerCase().replace(/^www\./, "");
  try {
    const url = /^https?:\/\//i.test(text) ? new URL(text) : own ? new URL(`https://${text}`) : new URL(`https://${site.domain}${text.startsWith("/") ? "" : "/"}${text}`);
    // Only a route after the # is part of the path, not a place on the page.
    const path = normalizePath(url, url.hash.startsWith("#/"));
    // PostgreSQL takes no NUL character.
    return path.includes("\0") ? null : path;
  } catch {
    return null;
  }
}

/** The last 28 full days, or as many as there are visits of. A day that began before the first visit isn't a full one. */
export async function testSizeQuery(db: Database, site: Site, now = Date.now()): Promise<StatsQuery> {
  const tz = site.timezone;
  const today = startOfLocalDay(tz, now);
  const date = (days: number) => formatLocalDate(tz, today - days * DAY + DAY / 2);
  const range = resolveRange(tz, { from: date(DAYS), to: date(1) }, now);
  const first = await db.first<{ at: number | null }>("SELECT MIN(started_at) AS at FROM sessions WHERE site_id = ?", [site.id]);
  // Days whose visits were deleted were counted: their totals are there.
  if (!site.raw_from && first?.at && Number(first.at) >= range.from) {
    range.from = Math.min(range.to, startOfLocalDay(tz, startOfLocalDay(tz, Number(first.at)) + 1.5 * DAY));
    range.fromDate = formatLocalDate(tz, range.from);
  }
  return { site, range, filters: [], imported: false };
}

/** `goal`: null for a purchase, which only viewers who see revenue may ask for. */
export async function testSizeReport(db: Database, all: StatsQuery, opts: { goal: string | null; page: string | null; improvement: number }): Promise<TestSizeReport> {
  const { goal, page, improvement } = opts;
  // Who saw a page before they bought is only known from the visits themselves.
  const { site, range } = page === null ? all : rawWindow(all);
  const { from, to } = range;
  const days = Math.max(0, Math.round((to - from) / DAY));
  const split = page === null ? splitRange(site, from, to) : null;
  // COALESCE as in rollups.ts: looks each visitor up by their own index, not by the one on the type.
  const sawBefore = (row: string) =>
    ` AND ${row}.visitor_id IS NOT NULL AND EXISTS (SELECT 1 FROM events e WHERE e.site_id = ? AND e.visitor_id = ${row}.visitor_id AND e.ts >= ? AND e.ts <= ${row}.ts AND COALESCE(e.type, '') = 'pageview' AND e.path = ?)`;
  const saw = page === null ? [] : [site.id, from, page];

  const visitors = async () => {
    if (split) return num((await periodTotals(db, site, split)).visitors);
    const row =
      page === null
        ? await db.first<{ n: number }>("SELECT COUNT(DISTINCT visitor_id) AS n FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?", [site.id, from, to])
        : await db.first<{ n: number }>("SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? AND ts < ? AND path = ?", [site.id, from, to, page]);
    return num(row?.n);
  };
  const conversions = async () => {
    // Renewals happen by themselves: a test can only change one-time and first payments.
    if (goal === null) {
      const row = await db.first<{ n: number }>(
        `SELECT COUNT(DISTINCT COALESCE(p.visitor_id, p.customer_id, p.email, p.id)) AS n FROM payments p
         WHERE p.site_id = ? AND p.type = 'new' AND p.ts >= ? AND p.ts < ?${page === null ? "" : sawBefore("p")}`,
        [site.id, from, to, ...saw],
      );
      return num(row?.n);
    }
    if (split) return num((await valueTotals(db, site, split, "goal", goal))[0]?.visitors);
    const row = await db.first<{ n: number }>(
      `SELECT COUNT(DISTINCT g.visitor_id) AS n FROM events g
       WHERE g.site_id = ? AND g.type = 'goal' AND g.name = ? AND g.ts >= ? AND g.ts < ?${page === null ? "" : sawBefore("g")}`,
      [site.id, goal, from, to, ...saw],
    );
    return num(row?.n);
  };

  const [came, converted] = await Promise.all([visitors(), conversions()]);
  const counted = { days, visitors: came, conversions: Math.min(converted, came) };
  return { goal, page, improvement, ...counted, cookieless: !!site.settings.cookieless, ...testSize({ ...counted, goal, improvement }) };
}
