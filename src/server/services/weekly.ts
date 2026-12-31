import { AD_CHANNELS } from "../../shared/ads";
import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { currencyDigits, fromMinor } from "../lib/currency";
import { oneLine, unlinked } from "../lib/plain";
import { localParts, resolveRange, zonedTime, type ResolvedRange } from "../lib/time";
import { NO_SOURCE, risingSource, whyRevenue, whyVisitors, type Group, type Kind, type MoneyWeeks, type Part, type PastWeek, type VisitorWeeks, type Why } from "../lib/why";
import { getProvider } from "../providers";
import { describe, forAnyone, type Found, type ProblemRow } from "./health";
import { SET_BY_HAND } from "./match";
import { rangeNotes } from "./rollup-reports";
import { setupSteps } from "./setup";
import type { Site } from "./sites";
import { attributionColumn, breakdown, type BreakdownRow, type OverviewMetrics, type StatsQuery } from "./stats";
import { tracedRevenue } from "./traced";

/** What the weekly digest says besides the totals: why the week was better or worse (lib/why.ts), and what to look at. */

export interface Look {
  text: string;
  url?: string;
}
export interface Weekly extends Why {
  look: Look[];
  /** Whether visitors, and revenue, can be compared with the week before. Without that, a percentage would mislead. */
  compare: { visitors: boolean; revenue: boolean };
}

/** Weeks before that a source's best week is looked for in: with this one, a quarter. */
const PAST_WEEKS = 12;
/** Payments of both weeks together, above which that isn't looked up: it reads six times as many. */
const MAX_PAYMENTS = 2000;

const n = (v: unknown) => Number(v ?? 0) || 0;

/** An amount without cents when it has none, as in the dashboard. */
export function amount(minor: number, currency: string): string {
  const value = fromMinor(minor, currency);
  try {
    const digits = Number.isInteger(value) ? 0 : currencyDigits(currency);
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  } catch {
    return `${value} ${currency}`;
  }
}

/**
 * The last whole week, Monday to Sunday in the website's timezone, and the one before it. By the calendar: the week the
 * clocks change is an hour shorter or longer, and so many hours before it isn't a Monday's midnight.
 */
export function lastWeek(tz: string, now: number): ResolvedRange {
  const p = localParts(tz, now);
  const monday = p.day - ((new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7);
  const day = (d: number) => new Date(Date.UTC(p.year, p.month - 1, monday + d)).toISOString().slice(0, 10);
  const range = resolveRange(tz, { from: day(-7), to: day(-1) }, now);
  const { from, to } = resolveRange(tz, { from: day(-14), to: day(-8) }, now);
  return { ...range, previous: { from, to } };
}

/** "Dec 21–27", or "Dec 28 – Jan 3". */
export function weekLabel(range: ResolvedRange): string {
  const [from, to] = [range.fromDate, range.toDate].map((d) => new Date(`${d}T00:00:00Z`));
  const month = (d: Date) => new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" }).format(d);
  return month(from) === month(to) ? `${month(from)} ${from.getUTCDate()}–${to.getUTCDate()}` : `${month(from)} ${from.getUTCDate()} – ${month(to)} ${to.getUTCDate()}`;
}

/** Visits from ads (shared/ads.ts). A source can have both: "ChatGPT" is the name of its ads (Paid Other) and of its free visits (AI). */
const PAID = `s.channel IN (${AD_CHANNELS.map((c) => `'${c}'`).join(", ")})`;

/** Both weeks' payments by kind, source, country and landing page, in one read. The same numbers as the dashboard's tables. */
async function moneyWeeks(db: Database, q: StatsQuery): Promise<Omit<MoneyWeeks, "firstSale">> {
  const { site, range } = q;
  const of = (column: string) => `CASE WHEN s.id IS NULL THEN '${NO_SOURCE}' ELSE COALESCE(s.${column}, '') END`;
  const dims = { type: "x.type", source: "x.source", ads: "x.ads", unpaid: "x.unpaid", country: "x.country", page: "x.page" };
  const selects = Object.entries(dims).map(
    ([dim, column]) => `SELECT '${dim}' AS dim, ${column} AS value, x.cur AS cur, SUM(x.revenue) AS revenue, COUNT(*) AS n, SUM(CASE WHEN x.type <> 'refund' THEN 1 ELSE 0 END) AS payments,
              COUNT(DISTINCT x.paying) AS customers, SUM(x.by_hand) AS by_hand, MAX(ABS(x.revenue)) AS biggest, SUM(x.early) AS early, SUM(x.other) AS other
       FROM x GROUP BY ${column}, x.cur`,
  );
  // D1 takes at most five SELECTs in one UNION, so they're joined in two halves.
  const halves = [selects.slice(0, 3), selects.slice(3)].map((half, i) => `SELECT * FROM (${half.join(" UNION ALL ")}) AS half${i}`);
  const rows = await db.all<Record<string, unknown>>(
    `WITH x AS (
       SELECT CASE WHEN p.ts >= ? THEN 1 ELSE 0 END AS cur, p.type AS type, p.revenue AS revenue,
              CASE WHEN p.type = 'new' THEN p.visitor_id END AS paying, CASE WHEN ${SET_BY_HAND} THEN 1 ELSE 0 END AS by_hand,
              CASE WHEN p.match_reason = 'before_script' AND s.id IS NULL THEN 1 ELSE 0 END AS early,
              CASE WHEN p.revenue_currency <> ? THEN 1 ELSE 0 END AS other,
              ${of("source")} AS source, CASE WHEN ${PAID} THEN COALESCE(s.source, '') END AS ads, CASE WHEN ${PAID} THEN NULL ELSE ${of("source")} END AS unpaid, ${of("country")} AS country, ${of("entry_page")} AS page
       FROM payments p LEFT JOIN sessions s ON s.id = p.${attributionColumn(site, q.attribution)}
       WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?
     )
     ${halves.join(" UNION ALL ")}`,
    [range.from, site.currency, site.id, range.previous.from, range.to],
  );
  const part = (): Part => ({ revenue: 0, payments: 0, customers: 0, byHand: 0 });
  const groups = (dim: string): Group[] => {
    const out = new Map<string, Group>();
    for (const r of rows) {
      if (r.dim !== dim || r.value === null) continue;
      const value = String(r.value ?? "");
      const g = out.get(value) ?? { value, cur: part(), prev: part() };
      out.set(value, g);
      g[n(r.cur) ? "cur" : "prev"] = { revenue: n(r.revenue), payments: n(r.payments), customers: n(r.customers), byHand: n(r.by_hand) };
    }
    return [...out.values()];
  };
  const types = rows.filter((r) => r.dim === "type");
  const kinds = (["new", "renewal", "refund"] as const).map((type): Kind => {
    const week = (cur: number) => {
      const r = types.find((x) => x.value === type && n(x.cur) === cur);
      return { revenue: n(r?.revenue), count: n(r?.n), biggest: n(r?.biggest) };
    };
    return { type, cur: week(1), prev: week(0) };
  });
  const any = (key: string) => types.some((r) => n(r[key]) > 0);
  return { kinds, sources: groups("source"), parts: (["ads", "unpaid"] as const).flatMap((only) => groups(only).map((g) => ({ ...g, only }))), countries: groups("country"), pages: groups("page"), converting: any("other"), beforeScript: any("early") };
}

interface Known {
  first_visit: number | null;
  first_sale: number | null;
  imported: number;
}

/** Since when there are visits and sales, and whether the two weeks have imported ones. */
async function known(db: Database, q: StatsQuery, revenue: boolean): Promise<Known> {
  const { site, range } = q;
  const row = await db.first<Record<string, unknown>>(
    `SELECT (SELECT MIN(started_at) FROM sessions WHERE site_id = ?) AS visit, (SELECT MIN(ts) FROM rollup_days WHERE site_id = ? AND visits > 0) AS day,
            ${revenue ? "(SELECT MIN(ts) FROM payments WHERE site_id = ?)" : "NULL"} AS sale,
            (SELECT COUNT(*) FROM imported_stats i WHERE i.site_id = ? AND i.dim = '' AND i.ts >= ? AND i.ts < ? AND i.import_id IN (SELECT id FROM imports WHERE site_id = i.site_id AND status = 'done')) AS imported`,
    [site.id, site.id, ...(revenue ? [site.id] : []), site.id, range.previous.from, range.to],
  );
  const visits = [row?.visit, row?.day].filter((t) => t !== null && t !== undefined).map(Number);
  return { first_visit: visits.length ? Math.min(...visits) : null, first_sale: row?.sale === null || row?.sale === undefined ? null : Number(row.sale), imported: n(row?.imported) };
}

/** What a source brought in the weeks before the current one, the latest first. Only weeks that had visits from their start. */
async function pastWeeks(db: Database, q: StatsQuery, source: string, since: number): Promise<PastWeek[]> {
  const { site, range } = q;
  const p = localParts(site.timezone, range.from);
  const starts = [range.from];
  for (let i = 1; i <= PAST_WEEKS; i++) {
    const start = zonedTime(site.timezone, p.year, p.month, p.day - 7 * i);
    if (start < since) break;
    starts.push(start);
  }
  if (starts.length < 2) return [];
  const rows = await db.all<{ w: number; revenue: number }>(
    `SELECT CASE ${starts.slice(1).map((t, i) => `WHEN p.ts >= ${t} THEN ${i}`).join(" ")} END AS w, SUM(p.revenue) AS revenue
     FROM payments p JOIN sessions s ON s.id = p.${attributionColumn(site, q.attribution)}
     WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND s.source = ? GROUP BY w`,
    [site.id, starts[starts.length - 1], range.from, source],
  );
  const by = new Map(rows.map((r) => [n(r.w), n(r.revenue)]));
  const label = new Intl.DateTimeFormat("en-US", { timeZone: site.timezone, month: "long", day: "numeric" });
  return starts.slice(1).map((t, i) => ({ label: label.format(t), revenue: by.get(i) ?? 0 }));
}

/** New problems Site Health found, the worst first. Nothing about payments: the sales without a source have their own line. */
async function healthLook(db: Database, site: Site, since: number, url?: string): Promise<Look[]> {
  const rows = await db.all<ProblemRow & { total: number }>(
    `SELECT h.*, COUNT(*) OVER () AS total FROM health_problems h
     WHERE h.site_id = ? AND h.ended_at IS NULL AND h.ignored = 0 AND h.started_at >= ? AND h.level <> 'low' AND h.kind <> 'payments_untraced'
     ORDER BY CASE WHEN h.kind IN ('script_quiet', 'site_down', 'offline') THEN 0 WHEN h.level = 'high' THEN 1 ELSE 2 END, h.visits DESC, h.kind, h.target LIMIT 1`,
    [site.id, since],
  );
  const row = rows[0];
  if (!row) return [];
  const found: Found = { kind: row.kind, target: row.target, level: row.level, visits: n(row.visits), revenue: 0, detail: JSON.parse(row.detail) };
  const title = unlinked(oneLine(describe(forAnyone(found), site.timezone).title));
  const total = n(row.total);
  return [{ text: total === 1 ? `Site Health found a new problem: ${title}.` : `Site Health found ${total} new problems. The first: ${title}.`, url }];
}

/** What the set-up check sees failing. Sales that aren't traced have their own line. Without revenue, only what's about visits. */
async function setupLook(rt: Runtime, site: Site, revenue: boolean, link: (path: string) => string | undefined): Promise<Look[]> {
  const { steps } = await setupSteps(rt, site, { sales: revenue });
  const step = steps.find((s) => s.state === "problem" && (s.id === "visit" || (s.id === "provider" && revenue)));
  if (!step) return [];
  if (step.id === "visit") return [{ text: "OpenRev turns the visits of your website away. The set-up list says why.", url: link("") }];
  const name = getProvider(step.provider ?? "")?.name ?? "your payment provider";
  const text =
    step.reason === "paused"
      ? `The connection to ${name} is paused, so new sales don't come in.`
      : step.reason === "missing" || step.reason === "unfinished"
        ? `The connection to ${name} isn't finished, so sales may be missing.`
        : step.reason === "switched_off"
          ? `${name} switched the webhook off, so new sales don't come in.`
          : step.reason === "deleted"
            ? `The webhook that OpenRev made was deleted in ${name}, so new sales don't come in.`
            : `The last event from ${name} failed, so sales may be missing.`;
  return [{ text, url: link("/settings/revenue") }];
}

async function untracedLook(db: Database, q: StatsQuery, url?: string): Promise<Look[]> {
  const { reasons } = await tracedRevenue(db, q);
  const payments = reasons.reduce((a, r) => a + r.payments, 0);
  const revenue = reasons.reduce((a, r) => a + r.revenue, 0);
  return payments ? [{ text: `${payments === 1 ? "1 sale has" : `${payments.toLocaleString("en-US")} sales have`} no source (${amount(revenue, q.site.currency)}).`, url }] : [];
}

/**
 * `q` has the week from `lastWeek`; `current`, `previous` and `sources` are the digest's own numbers for it, with every
 * source. `link` makes an address of a path in the website's dashboard. With `q.revenue: false`, payments aren't read at
 * all, so nothing can tell of them.
 */
export async function weekly(
  rt: Runtime,
  q: StatsQuery,
  digest: { current: OverviewMetrics; previous: OverviewMetrics | null; sources: BreakdownRow[] },
  link: (path: string) => string | undefined,
): Promise<Weekly> {
  const { site, range } = q;
  const db = rt.db;
  const revenue = q.revenue !== false;
  const week = `?from=${range.fromDate}&to=${range.toDate}`;
  // Asked at the same moment, so that on D1 they're one query.
  const [facts, money, ...look] = await Promise.all([
    known(db, q, revenue),
    revenue ? moneyWeeks(db, q) : null,
    revenue ? untracedLook(db, q, link(`/revenue${week}`)) : [],
    setupLook(rt, site, revenue, link),
    healthLook(db, site, range.from, link("/health")),
  ]);
  const before: StatsQuery = { ...q, range: { ...range, ...range.previous } };
  const visitors: VisitorWeeks = {
    cur: digest.current.visitors,
    prev: digest.previous?.visitors ?? 0,
    estimated: !!(rangeNotes(q).estimated || rangeNotes(before).estimated),
    unknown: facts.imported ? "imported" : facts.first_visit === null || facts.first_visit >= range.previous.from ? "no_week_before" : null,
  };
  const firstSale = facts.first_sale === null || facts.first_sale >= range.to ? "never" : facts.first_sale >= range.from ? "current" : facts.first_sale >= range.previous.from ? "previous" : "known";
  let why: Why;
  if (money && firstSale !== "never") {
    const weeks: MoneyWeeks = { ...money, firstSale };
    // Which source a sale has isn't known from before there were visits.
    if (facts.first_visit === null || facts.first_visit >= range.previous.from) weeks.beforeScript = true;
    const rising = risingSource(weeks);
    const payments = weeks.kinds.reduce((a, k) => a + k.cur.count + k.prev.count, 0);
    const past = rising !== null && payments <= MAX_PAYMENTS ? await pastWeeks(db, q, rising, facts.first_visit ?? Infinity) : [];
    why = whyRevenue(weeks, visitors, (minor) => amount(minor, site.currency), past);
  } else {
    const earlier = visitors.unknown ? [] : await breakdown(db, { ...before, revenue: false }, "source", { limit: 1000 });
    const values = new Map(digest.sources.map((s) => [s.value, { value: s.value, cur: s.visitors, prev: 0 }]));
    for (const s of earlier) values.set(s.value, { value: s.value, cur: values.get(s.value)?.cur ?? 0, prev: s.visitors });
    why = whyVisitors(visitors, [...values.values()]);
  }
  return {
    ...why,
    look: look.flat(),
    compare: { visitors: !visitors.unknown, revenue: firstSale === "known" && !money?.converting },
  };
}
