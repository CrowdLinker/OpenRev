import type { Database, SqlValue } from "../db/types";
import { countChange, MAX_WEEKS, shareChange, windowsAround, type Change, type Window } from "../lib/before-after";
import type { Share } from "../lib/chance";
import { formatLocalDate, type ResolvedRange } from "../lib/time";
import { rangeNotes } from "./rollup-reports";
import type { Site } from "./sites";
import { overview, timeseries, type StatsQuery } from "./stats";

/** What changed after a note on the chart: the same number of whole weeks before and after its day (lib/before-after.ts). */

export const NOT_PROOF = "Ads, the season and other changes count in these numbers too, so this isn't proof that the note's change made the difference.";
/** Other notes that are named, of those in the same weeks. */
const OTHER_NOTES = 10;

export interface Note {
  id: string;
  ts: number;
  text: string;
}

/** A number that can't be compared, although the website had visits: the first sale or goal is from later. */
interface Unknown {
  /** The date of the first one, YYYY-MM-DD. Before it, OpenRev may just not have known of them. */
  first: string;
}
/** A share, with how many people it's of. */
type ShareResult = (Change & { people_before: number; people_after: number }) | Unknown;
interface Amounts {
  before: number;
  after: number;
}

export interface NoteEffect {
  note: Note & { date: string };
  /** too_early: no whole week since the note, `look_again` says when. no_before: the website has no whole week before it. */
  state: "ready" | "too_early" | "no_before";
  look_again?: string;
  /** On each side, up to `weeks_max`. */
  weeks: number;
  weeks_max: number;
  before?: { from: string; to: string };
  after?: { from: string; to: string };
  visitors?: Change;
  /** Visitors are estimated: some of the days only have daily totals left. */
  estimated?: true;
  /** The #1 KPI: visitors who completed it, as a share. */
  goal?: { name: string } & ShareResult;
  /** New sales only. Left out, as all below, for viewers who don't see revenue. */
  new_sales?: Change | Unknown;
  /** Visitors who bought something new, as a share. */
  customers?: ShareResult;
  /** In minor units of the website's currency. Numbers only: a few large orders decide them. Left out with new_sales.first. */
  new_revenue?: Amounts;
  refunds?: Amounts;
  /** Older payments are still being converted to the website's new currency, so there are no amounts yet. */
  converting?: true;
  /** Other notes in the same weeks. */
  other_notes: (Note & { date: string })[];
  other_notes_left_out?: number;
  caveat: string;
}

const n = (v: unknown) => Number(v ?? 0) || 0;
const time = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** All notes of a website, the latest first. */
export const listNotes = (db: Database, siteId: string, limit: number) =>
  db.all<Note & { url: string | null }>("SELECT id, ts, text, url FROM notes WHERE site_id = ? ORDER BY ts DESC LIMIT ?", [siteId, limit]);

/** When OpenRev first knew of a visit, a sale and the goal. Imported history is left out: other tools count differently. */
async function firsts(db: Database, site: Site, goal: string | undefined, revenue: boolean) {
  const params: SqlValue[] = [site.id, site.id];
  if (revenue) params.push(site.id);
  if (goal) params.push(site.id, goal, site.id, goal);
  const row = await db.first<Record<string, unknown>>(
    `SELECT (SELECT MIN(started_at) FROM sessions WHERE site_id = ?) AS visit, (SELECT MIN(ts) FROM rollup_days WHERE site_id = ? AND visits > 0) AS visit_day,
            ${revenue ? "(SELECT MIN(ts) FROM payments WHERE site_id = ?)" : "NULL"} AS sale,
            ${goal ? "(SELECT MIN(ts) FROM events WHERE site_id = ? AND type = 'goal' AND name = ?)" : "NULL"} AS goal,
            ${goal ? "(SELECT MIN(ts) FROM rollup_stats WHERE site_id = ? AND dim = 'goal' AND value = ?)" : "NULL"} AS goal_day`,
    params,
  );
  const earliest = (...keys: string[]) => {
    const times = keys.map((k) => time(row?.[k])).filter((t): t is number => t !== null);
    return times.length ? Math.min(...times) : null;
  };
  return { visit: earliest("visit", "visit_day"), sale: earliest("sale"), goal: earliest("goal", "goal_day") };
}

const SALES = "SUM(CASE WHEN type = 'new' THEN 1 ELSE 0 END) AS sales, COUNT(DISTINCT CASE WHEN type = 'new' THEN visitor_id END) AS buyers";

/** Sales on both sides, and in each week before the note. */
async function salesAround(db: Database, site: Site, before: Window, after: Window, history: number[]) {
  const [sides, weeks] = await Promise.all([
    db.all<Record<string, unknown>>(
      `SELECT CASE WHEN ts < ? THEN 0 ELSE 1 END AS side, ${SALES}, SUM(CASE WHEN type = 'new' THEN revenue ELSE 0 END) AS revenue, SUM(CASE WHEN type = 'refund' THEN -revenue ELSE 0 END) AS refunds,
              MAX(CASE WHEN revenue_currency <> ? THEN 1 ELSE 0 END) AS converting
       FROM payments WHERE site_id = ? AND ((ts >= ? AND ts < ?) OR (ts >= ? AND ts < ?)) GROUP BY side`,
      [before.to, site.currency, site.id, before.from, before.to, after.from, after.to],
    ),
    db.all<Record<string, unknown>>(
      `SELECT CASE ${history.map((t, i) => `WHEN ts >= ${t} THEN ${i}`).join(" ")} END AS week, ${SALES}
       FROM payments WHERE site_id = ? AND ts >= ? AND ts < ? GROUP BY week`,
      [site.id, history[history.length - 1], before.to],
    ),
  ]);
  const read = (r?: Record<string, unknown>) => ({ sales: n(r?.sales), buyers: n(r?.buyers), revenue: n(r?.revenue), refunds: n(r?.refunds) });
  const side = (i: number) => read(sides.find((r) => n(r.side) === i));
  return { before: side(0), after: side(1), weekly: history.map((_, i) => read(weeks.find((r) => n(r.week) === i))), converting: sides.some((r) => n(r.converting) > 0) };
}

/** Null when the website has no such note. */
export async function noteEffect(db: Database, site: Site, noteId: string, opts: { revenue: boolean; now?: number }): Promise<NoteEffect | null> {
  const goal = site.settings.kpiGoal || undefined;
  const [row, first] = await Promise.all([
    db.first<Note>("SELECT id, ts, text FROM notes WHERE id = ? AND site_id = ?", [noteId, site.id]),
    firsts(db, site, goal, opts.revenue),
  ]);
  if (!row) return null;
  const tz = site.timezone;
  const date = (t: number) => formatLocalDate(tz, t);
  const dated = (x: Note) => ({ id: x.id, ts: Number(x.ts), text: x.text, date: date(Number(x.ts)) });
  const w = windowsAround(tz, Number(row.ts), first.visit, opts.now ?? Date.now());
  const base = { note: dated(row), state: w.state, weeks: w.weeks, weeks_max: MAX_WEEKS, caveat: NOT_PROOF };
  if (w.state !== "ready") return { ...base, ...(w.lookAgain ? { look_again: w.lookAgain } : {}), other_notes: [] };

  const { before, after, history, weeks } = w;
  const query = (from: number, to: number, previous: Window): StatsQuery => {
    const range: ResolvedRange = { period: "custom", from, to, interval: "day", previous, fromDate: date(from), toDate: date(to - 1) };
    return { site, range, filters: [], imported: false, revenue: false };
  };
  const q = query(after.from, after.to, before);
  const earliest = history[history.length - 1];
  const [totals, days, sold, others] = await Promise.all([
    overview(db, q),
    // Visitors per day, added up: not a week's visitors, but they change alike.
    timeseries(db, query(earliest, before.to, before), "day"),
    opts.revenue ? salesAround(db, site, before, after, history) : null,
    db.all<Note & { total: number }>("SELECT id, ts, text, COUNT(*) OVER () AS total FROM notes WHERE site_id = ? AND id <> ? AND ts >= ? AND ts < ? ORDER BY ts LIMIT ?", [site.id, row.id, before.from, after.to, OTHER_NOTES]),
  ]);
  const visitors = { before: totals.previous!.visitors, after: totals.current.visitors };
  const weekly = history.map((from, i) => {
    const in_week = days.filter((d) => d.start >= from && d.start < (i ? history[i - 1] : before.to));
    return { visitors: in_week.reduce((sum, d) => sum + d.visitors, 0), goal: in_week.reduce((sum, d) => sum + (d.conversions ?? 0), 0) };
  });
  /** The whole weeks since something was known. */
  const since = <T>(list: T[], t: number | null) => list.filter((_, i) => t !== null && history[i] >= t);
  // A provider that was connected later, or a goal that was added later, looks like a rise from nothing.
  const unknown = (t: number | null): Unknown | null => (t !== null && date(t) > date(before.from) ? { first: date(t) } : null);
  const share = (known: number | null, a: Share, b: Share, list: Share[]): ShareResult =>
    unknown(known) ?? { ...shareChange(a, b, since(list, known), weeks), people_before: a.conversions, people_after: b.conversions };

  const out: NoteEffect = {
    ...base,
    before: { from: date(before.from), to: date(before.to - 1) },
    after: { from: date(after.from), to: date(after.to - 1) },
    visitors: countChange(visitors.before, visitors.after, weekly.map((x) => x.visitors), weeks),
    ...(rangeNotes(q).estimated || rangeNotes(query(before.from, before.to, before)).estimated ? { estimated: true as const } : {}),
    other_notes: others.map(dated),
  };
  const more = n(others[0]?.total) - others.length;
  if (more > 0) out.other_notes_left_out = more;
  if (goal) {
    const people = (side: typeof totals.current | null) => side?.kpi?.visitors ?? 0;
    out.goal = { name: goal, ...share(first.goal, { of: visitors.before, conversions: people(totals.previous) }, { of: visitors.after, conversions: people(totals.current) }, weekly.map((x) => ({ of: x.visitors, conversions: x.goal }))) };
  }
  if (sold) {
    out.new_sales = unknown(first.sale) ?? countChange(sold.before.sales, sold.after.sales, since(sold.weekly.map((x) => x.sales), first.sale), weeks);
    out.customers = share(first.sale, { of: visitors.before, conversions: sold.before.buyers }, { of: visitors.after, conversions: sold.after.buyers }, weekly.map((x, i) => ({ of: x.visitors, conversions: sold.weekly[i].buyers })));
    if (sold.converting) out.converting = true;
    else if (!unknown(first.sale)) {
      out.new_revenue = { before: sold.before.revenue, after: sold.after.revenue };
      out.refunds = { before: sold.before.refunds, after: sold.after.refunds };
    }
  }
  return out;
}
