import type { Runtime } from "../context";
import { unlimitedReads, type Database, type SqlValue, type Statement } from "../db/types";
import { SESSION_DIMENSIONS, type SessionDimension } from "../lib/dimensions";
import { localParts, offsetAt, offsetSegments, offsetSql, startOfLocalDay, zonedTime } from "../lib/time";
import { setInstanceValue } from "./instance";
import { parseSite, type Site } from "./sites";

/**
 * Daily totals, for websites too big to keep every visit in the database for ever (RAW_MAX_GB).
 *
 * Once the database is half as big as RAW_MAX_GB, every day that is over is added up: per hour (rollup_hours), per
 * source, page, country and so on (rollup_stats), and as a whole (rollup_days). A day counts only once its totals were
 * checked against the raw rows; the row in rollup_days and `sites.rolled_until` are written last, together, so a run can
 * stop anywhere and the next one does that day again. Nothing is deleted here: raw-rows.ts does that, much later.
 *
 * Totals add up exactly. Visitors don't: someone who came on two days is one visitor. So each row also says how many of
 * its visitors had been there before, and how long ago (g1 to g8, see GAPS). A visitor counts on their first day in a
 * range, and that is the day whose previous visit lies before the range. That makes the count over any range exact,
 * except for the visitors whose previous visit falls in the same group of days as the start of the range.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const GB = 1_000_000_000;

/** A day is added up once it's been over for this long: visits that ran past midnight have ended by then. */
export const SETTLE = 2 * DAY;
/** The most values kept per dimension and day, the ones with the most visitors. The others are added up as OTHER. */
export const MAX_VALUES = 2000;
export const OTHER = "__other__";
/** How many days ago a visitor's previous visit was: the groups behind the columns g1 to g8, first and last day of each. */
export const GAPS = [
  [1, 1],
  [2, 3],
  [4, 7],
  [8, 15],
  [16, 31],
  [32, 63],
  [64, 127],
  [128, 400],
] as const;
const LOOKBACK = GAPS[GAPS.length - 1][1] * DAY;
/** Separates a goal from its property in the `meta` of the dimension "prop". */
export const PROP_SEPARATOR = "\u001f";
/** Values kept per goal property and day. The report shows as many. */
const MAX_PROP_VALUES = 100;

const SESSION_DIMS = Object.keys(SESSION_DIMENSIONS) as SessionDimension[];
const EVENT_DIMS = { page: ["pageview", "path"], goal: ["goal", "name"], outbound: ["outbound", "name"] } as const;
/** goal_hour: a goal (`value`) in one hour (`meta`), for charts by the hour. */
const ALL_DIMS = [...SESSION_DIMS, ...Object.keys(EVENT_DIMS), "goal_hour", "prop"];
const inDims = ALL_DIMS.map((d) => `'${d}'`).join(", ");
const G = GAPS.map((_, i) => `g${i + 1}`);

const BOUNCE = "CASE WHEN o.pageviews <= 1 AND o.goals = 0 THEN 1 ELSE 0 END";

/**
 * The visitor of a row, where the day's rows are grouped by visitor. Without the "|| ''" (as in rawTotals), SQLite reads the website's
 * whole (site_id, visitor_id) index because its order suits the grouping, instead of only the day's rows.
 */
const VISITOR = "(o.visitor_id || '')";

export function rawMaxGbFromEnv(value: string | number | undefined): number | undefined {
  const gb = Number(value || 0);
  return Number.isFinite(gb) && gb > 0 ? gb : undefined;
}

/** Whether this website's regions and cities, say, need their country next to them. */
const withCountry = (dim: SessionDimension) => dim === "region" || dim === "city";

// ---------------------------------------------------------------------------
// Adding up one day
// ---------------------------------------------------------------------------

/** One SUM per gap column, over the previous visit `p.t` (null for someone who wasn't seen before `start`). */
function gapSums(start: number): string {
  const gap = `((${start} - p.t - 1) / ${DAY} + 1)`;
  return GAPS.map(([from, to], i) => `SUM(CASE WHEN p.t IS NOT NULL AND ${gap} BETWEEN ${from} AND ${to} THEN 1 ELSE 0 END) AS g${i + 1}`).join(", ");
}

/** `seen`: one row per visitor and value of the day. `prior`: the last time before the day that each was seen. Both have the columns visitor_id, value, meta. */
function statsInsert(site: Site, dim: string, start: number, seen: string, prior: string, group: "value" | "value, meta", params: SqlValue[]): Statement {
  const meta = group === "value" ? "MAX(v.meta)" : "v.meta";
  const top = (column: string, other: string) => `CASE WHEN rn <= ${MAX_VALUES} THEN ${column} ELSE '${other}' END`;
  const sums = ["visitors", "visits", "pageviews", "bounces", "duration", "events", ...G];
  return {
    sql: `INSERT INTO rollup_stats (site_id, dim, ts, value, meta, ${sums.join(", ")})
      SELECT CAST(? AS TEXT), '${dim}', ${start}, ${top("value", OTHER)}, ${top("meta", "")}, ${sums.map((c) => `SUM(${c})`).join(", ")}
      FROM (
        SELECT x.*, ROW_NUMBER() OVER (ORDER BY visitors DESC, visits DESC, pageviews DESC, value, meta) AS rn
        FROM (
          SELECT v.value AS value, ${meta} AS meta, COUNT(*) AS visitors, SUM(v.visits) AS visits, SUM(v.pageviews) AS pageviews,
                 SUM(v.bounces) AS bounces, SUM(v.duration) AS duration, SUM(v.events) AS events, ${gapSums(start)}
          FROM (${seen}) v
          LEFT JOIN (${prior}) p ON p.visitor_id = v.visitor_id AND p.value = v.value${group === "value" ? "" : " AND p.meta = v.meta"}
          GROUP BY v.value${group === "value" ? "" : ", v.meta"}
        ) x
      ) y
      GROUP BY ${top("value", OTHER)}, ${top("meta", "")}`,
    params: [site.id, ...params],
  };
}

/**
 * The day's visitors, each with the rows of theirs that came before. CROSS JOIN makes SQLite start from the visitors and
 * look each one up in the (site_id, visitor_id, time) index, instead of reading the website's whole past.
 */
function priorSql(table: "sessions" | "events", time: string, start: number, end: number, columns: string, group: string, where = ""): string {
  return `SELECT o.visitor_id AS visitor_id, ${columns} MAX(o.${time}) AS t
    FROM (SELECT DISTINCT ${VISITOR} AS visitor_id FROM ${table} o WHERE o.site_id = ? AND o.${time} >= ${start} AND o.${time} < ${end}${where}) d
    CROSS JOIN ${table} o
    WHERE o.site_id = ? AND o.visitor_id = d.visitor_id AND o.${time} >= ${start - LOOKBACK} AND o.${time} < ${start}${where}
    GROUP BY o.visitor_id${group}`;
}

function sessionStats(site: Site, dim: SessionDimension, start: number, end: number): Statement {
  const value = `COALESCE(o.${SESSION_DIMENSIONS[dim]}, '')`;
  const country = withCountry(dim);
  // As in the reports: a source shows the icon of one of its domains, and a region or city belongs to its country.
  const meta = country ? "COALESCE(o.country, '')" : dim === "source" ? "MAX(COALESCE(o.referrer_domain, ''))" : "''";
  const seen = `SELECT ${VISITOR} AS visitor_id, ${value} AS value, ${meta} AS meta, COUNT(*) AS visits, SUM(o.pageviews) AS pageviews,
      SUM(${BOUNCE}) AS bounces, SUM(o.duration) AS duration, 0 AS events
    FROM sessions o WHERE o.site_id = ? AND o.started_at >= ${start} AND o.started_at < ${end}
    GROUP BY ${VISITOR}, ${value}${country ? `, ${meta}` : ""}`;
  const prior = priorSql("sessions", "started_at", start, end, `${value} AS value, ${country ? meta : "''"} AS meta,`, `, ${value}${country ? `, ${meta}` : ""}`);
  return statsInsert(site, dim, start, seen, prior, country ? "value, meta" : "value", [site.id, site.id, site.id]);
}

function eventStats(site: Site, dim: keyof typeof EVENT_DIMS, start: number, end: number): Statement {
  const [type, column] = EVENT_DIMS[dim];
  const value = `COALESCE(o.${column}, '')`;
  const seen = `SELECT ${VISITOR} AS visitor_id, ${value} AS value, '' AS meta, 0 AS visits, ${dim === "page" ? "COUNT(*)" : "0"} AS pageviews,
      0 AS bounces, 0 AS duration, ${dim === "page" ? "0" : "COUNT(*)"} AS events
    FROM events o WHERE o.site_id = ? AND o.type = '${type}' AND o.ts >= ${start} AND o.ts < ${end}
    GROUP BY ${VISITOR}, ${value}`;
  // COALESCE keeps SQLite off the (site_id, type, ts) index, which would read months of events for every visitor.
  const prior = priorSql("events", "ts", start, end, `${value} AS value, '' AS meta,`, `, ${value}`, ` AND COALESCE(o.type, '') = '${type}'`);
  return statsInsert(site, dim, start, seen, prior, "value", [site.id, site.id, site.id]);
}

/**
 * The start of the hour of `col`. Hours start on the hour both in UTC and in the website's timezone: where the two
 * differ (India is 5:30 ahead), an hour is split in two, so that days, and months in UTC, are made of whole rows.
 */
function hourSql(col: string, tz: string, start: number, end: number): string {
  const utc = `(${col} - ${col} % ${HOUR})`;
  const later = (a: string, b: string) => `CASE WHEN ${a} > ${b} THEN ${a} ELSE ${b} END`;
  const segments = offsetSegments(tz, start, end);
  let hour = utc;
  if (segments.some((s) => s.offset % HOUR)) {
    const offset = offsetSql(col, segments);
    hour = `(${later(utc, `((${col} + ${offset}) - (${col} + ${offset}) % ${HOUR} - ${offset})`)})`;
  }
  return start % HOUR ? `(${later(hour, String(start))})` : hour;
}

function hourStats(site: Site, start: number, end: number): Statement[] {
  const visit = hourSql("o.started_at", site.timezone, start, end);
  const event = hourSql("o.ts", site.timezone, start, end);
  return [
    {
      sql: `INSERT INTO rollup_hours (site_id, ts, visitors, new_visitors, visits, pageviews, bounces, duration)
        SELECT CAST(? AS TEXT), ${visit}, COUNT(DISTINCT o.visitor_id), COUNT(DISTINCT CASE WHEN o.is_new = 1 THEN o.visitor_id END),
               COUNT(*), SUM(o.pageviews), SUM(${BOUNCE}), SUM(o.duration)
        FROM sessions o WHERE o.site_id = ? AND o.started_at >= ${start} AND o.started_at < ${end}
        GROUP BY ${visit}`,
      params: [site.id, site.id],
    },
    {
      sql: `INSERT INTO rollup_hours (site_id, ts, views)
        SELECT CAST(? AS TEXT), ${event}, COUNT(*)
        FROM events o WHERE o.site_id = ? AND o.type = 'pageview' AND o.ts >= ${start} AND o.ts < ${end}
        GROUP BY ${event}
        ON CONFLICT (site_id, ts) DO UPDATE SET views = excluded.views`,
      params: [site.id, site.id],
    },
  ];
}

/** The start of the hour of one time, as in hourSql. */
function hourOf(t: number, tz: string, dayStart: number): number {
  const offset = offsetAt(tz, t);
  return Math.max(t - (t % HOUR), t + offset - ((t + offset) % HOUR) - offset, dayStart);
}

function goalHours(site: Site, start: number, end: number): Statement {
  const hour = hourSql("o.ts", site.timezone, start, end);
  return {
    sql: `INSERT INTO rollup_stats (site_id, dim, ts, value, meta, visitors, events)
      SELECT CAST(? AS TEXT), 'goal_hour', ${start}, COALESCE(o.name, ''), CAST(${hour} AS TEXT), COUNT(DISTINCT o.visitor_id), COUNT(*)
      FROM events o WHERE o.site_id = ? AND o.type = 'goal' AND o.ts >= ${start} AND o.ts < ${end}
      GROUP BY COALESCE(o.name, ''), CAST(${hour} AS TEXT)
      ORDER BY COUNT(*) DESC LIMIT ${MAX_VALUES}`,
    params: [site.id, site.id],
  };
}

/** Goal properties are JSON, which the databases read in different ways, so they're added up here. */
async function propStats(db: Database, site: Site, start: number, end: number): Promise<Statement[]> {
  const props = new Map<string, Map<string, { events: number; visitors: Set<string> }>>();
  const page = 10_000;
  for (let after = ""; ; ) {
    const rows = await db.all<{ id: string; name: string; props: string; visitor_id: string }>(
      `SELECT o.id, o.name, o.props, o.visitor_id FROM events o
       WHERE o.site_id = ? AND o.type = 'goal' AND o.ts >= ? AND o.ts < ? AND o.props IS NOT NULL AND o.id > ?
       ORDER BY o.id LIMIT ${page}`,
      [site.id, start, end, after],
    );
    for (const row of rows) {
      for (const [key, value] of parseProps(row.props)) {
        const meta = row.name + PROP_SEPARATOR + key;
        const values = props.get(meta) ?? new Map<string, { events: number; visitors: Set<string> }>();
        props.set(meta, values);
        const entry = values.get(value) ?? { events: 0, visitors: new Set<string>() };
        values.set(value, entry);
        entry.events++;
        entry.visitors.add(row.visitor_id);
      }
    }
    if (rows.length < page) break;
    after = rows[rows.length - 1].id;
  }
  const out: { meta: string; value: string; events: number; visitors: number }[] = [];
  for (const [meta, values] of props) {
    const sorted = [...values].map(([value, e]) => ({ meta, value, events: e.events, visitors: e.visitors.size })).sort((a, b) => b.visitors - a.visitors || b.events - a.events);
    out.push(...sorted.slice(0, MAX_PROP_VALUES));
    const rest = sorted.slice(MAX_PROP_VALUES);
    if (rest.length) out.push({ meta, value: OTHER, events: rest.reduce((n, r) => n + r.events, 0), visitors: rest.reduce((n, r) => n + r.visitors, 0) });
  }
  const statements: Statement[] = [];
  // D1 takes 100 parameters per statement.
  for (let i = 0; i < out.length; i += 16) {
    const part = out.slice(i, i + 16);
    statements.push({
      sql: `INSERT INTO rollup_stats (site_id, dim, ts, value, meta, visitors, events) VALUES ${part.map(() => "(?, 'prop', ?, ?, ?, ?, ?)").join(", ")}
            ON CONFLICT (site_id, dim, ts, value, meta) DO UPDATE SET visitors = rollup_stats.visitors + excluded.visitors, events = rollup_stats.events + excluded.events`,
      params: part.flatMap((r) => [site.id, start, r.value, r.meta, r.visitors, r.events]),
    });
  }
  return statements;
}

/** A goal's properties, as [name, value] pairs. Empty when they can't be read. */
export function parseProps(json: string | null | undefined): [string, string][] {
  if (!json) return [];
  try {
    const props: unknown = JSON.parse(json);
    return props && typeof props === "object" ? Object.entries(props).map(([k, v]) => [k, String(v)]) : [];
  } catch {
    return [];
  }
}

export interface DayTotals {
  visitors: number;
  new_visitors: number;
  visits: number;
  pageviews: number;
  bounces: number;
  duration: number;
  views: number;
  goals: number;
  outbounds: number;
}
const TOTALS = ["visitors", "new_visitors", "visits", "pageviews", "bounces", "duration", "views", "goals", "outbounds"] as const;

/** A day's totals from the raw rows. `views` counts pageview events by their own time, `pageviews` those of the visits that started that day. */
export async function rawTotals(db: Database, siteId: string, start: number, end: number): Promise<DayTotals> {
  const [visits, events] = await Promise.all([
    db.first<Record<string, number>>(
      `SELECT COUNT(DISTINCT o.visitor_id) AS visitors, COUNT(DISTINCT CASE WHEN o.is_new = 1 THEN o.visitor_id END) AS new_visitors, COUNT(*) AS visits,
              SUM(o.pageviews) AS pageviews, SUM(${BOUNCE}) AS bounces, SUM(o.duration) AS duration
       FROM sessions o WHERE o.site_id = ? AND o.started_at >= ? AND o.started_at < ?`,
      [siteId, start, end],
    ),
    db.all<{ type: string; n: number }>("SELECT MAX(type) AS type, COUNT(*) AS n FROM events WHERE site_id = ? AND ts >= ? AND ts < ? GROUP BY type || ''", [siteId, start, end]),
  ]);
  const n = (type: string) => Number(events.find((e) => e.type === type)?.n ?? 0);
  return {
    ...(Object.fromEntries(TOTALS.slice(0, 6).map((k) => [k, Number(visits?.[k] ?? 0)])) as unknown as DayTotals),
    views: n("pageview"),
    goals: n("goal"),
    outbounds: n("outbound"),
  };
}

/**
 * Compares a day's stored totals, dimension by dimension and hour by hour, with totals counted from the raw rows.
 * Returns what differs: nothing, when the day is right.
 */
export async function checkDay(db: Database, siteId: string, start: number, end: number, raw: DayTotals): Promise<string[]> {
  const [dims, hours] = await Promise.all([
    db.all<Record<string, number> & { dim: string }>(
      `SELECT dim, SUM(visits) AS visits, SUM(pageviews) AS pageviews, SUM(bounces) AS bounces, SUM(duration) AS duration, SUM(events) AS events, COUNT(*) AS n
       FROM rollup_stats WHERE site_id = ? AND dim IN (${inDims}) AND ts = ? GROUP BY dim`,
      [siteId, start],
    ),
    db.first<Record<string, number>>(
      `SELECT SUM(new_visitors) AS new_visitors, SUM(visits) AS visits, SUM(pageviews) AS pageviews, SUM(bounces) AS bounces, SUM(duration) AS duration, SUM(views) AS views
       FROM rollup_hours WHERE site_id = ? AND ts >= ? AND ts < ?`,
      [siteId, start, end],
    ),
  ]);
  const wrong: string[] = [];
  const compare = (what: string, stored: Record<string, unknown> | null | undefined, expected: Record<string, number>) => {
    for (const [key, value] of Object.entries(expected)) {
      const got = Number(stored?.[key] ?? 0);
      if (got !== value) wrong.push(`${what} ${key}: ${got} instead of ${value}`);
    }
  };
  const visit = { visits: raw.visits, pageviews: raw.pageviews, bounces: raw.bounces, duration: raw.duration };
  const stored = new Map(dims.map((d) => [d.dim, d]));
  for (const dim of SESSION_DIMS) compare(dim, stored.get(dim), visit);
  compare("page", stored.get("page"), { pageviews: raw.views });
  compare("goal", stored.get("goal"), { events: raw.goals });
  compare("outbound", stored.get("outbound"), { events: raw.outbounds });
  if (Number(stored.get("goal_hour")?.n ?? 0) < MAX_VALUES) compare("goal_hour", stored.get("goal_hour"), { events: raw.goals });
  // Someone's first visit is in one hour, so new visitors add up too.
  compare("hours", hours, { ...visit, new_visitors: raw.new_visitors, views: raw.views });
  return wrong;
}

function clearDay(siteId: string, start: number, end: number): Statement[] {
  return [
    { sql: `DELETE FROM rollup_stats WHERE site_id = ? AND dim IN (${inDims}) AND ts = ?`, params: [siteId, start] },
    { sql: "DELETE FROM rollup_hours WHERE site_id = ? AND ts >= ? AND ts < ?", params: [siteId, start, end] },
    { sql: "DELETE FROM rollup_days WHERE site_id = ? AND ts = ?", params: [siteId, start] },
  ];
}

/**
 * How a day that was added up before compares with its raw rows now.
 *
 * - "right": they match. Visitors aren't compared: two visitors who turn out to be one person are fewer than before.
 * - "missing": some of its raw rows are gone, because deleting them had begun before a backup was restored, or someone
 *   deleted a person's visits. The totals are right, and must never be added up from what's left.
 * - "differs": all rows are there, and the totals are off. It has to be added up again.
 */
export async function compareDay(db: Database, siteId: string, start: number, end: number): Promise<{ state: "right" | "missing" | "differs"; wrong: string[]; raw: DayTotals } | null> {
  const [raw, stored] = await Promise.all([
    rawTotals(db, siteId, start, end),
    db.first<Record<string, number>>("SELECT * FROM rollup_days WHERE site_id = ? AND ts = ?", [siteId, start]),
  ]);
  if (!stored) return null;
  const wrong: string[] = [];
  for (const key of TOTALS.slice(2)) if (Number(stored[key]) !== raw[key]) wrong.push(`day ${key}: ${stored[key]} instead of ${raw[key]}`);
  // What is only ever added to: late goals make these grow.
  const missing = (["visits", "pageviews", "views", "goals", "outbounds"] as const).some((key) => raw[key] < Number(stored[key]));
  if (!missing) wrong.push(...(await checkDay(db, siteId, start, end, { ...raw, new_visitors: Number(stored.new_visitors) })));
  return { state: missing ? "missing" : wrong.length ? "differs" : "right", wrong, raw };
}

/** Adds up one day and checks it. Returns what's wrong with it; only a day that's right is kept. */
export async function rollUpDay(database: Database, site: Site, start: number, end: number, now: number): Promise<string[]> {
  const db = unlimitedReads(database);
  // Whatever a run that was cut short left behind.
  await db.batch(clearDay(site.id, start, end));
  const inserts = [
    ...SESSION_DIMS.map((dim) => sessionStats(site, dim, start, end)),
    ...(Object.keys(EVENT_DIMS) as (keyof typeof EVENT_DIMS)[]).map((dim) => eventStats(site, dim, start, end)),
    ...hourStats(site, start, end),
    goalHours(site, start, end),
  ];
  // A few at a time: a batch is one query towards D1's limit per invocation, but holds up every other query while it runs.
  for (let i = 0; i < inserts.length; i += 5) {
    await db.batch(inserts.slice(i, i + 5));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  const props = await propStats(db, site, start, end);
  for (let i = 0; i < props.length; i += 50) await db.batch(props.slice(i, i + 50));

  const raw = await rawTotals(db, site.id, start, end);
  const wrong = await checkDay(db, site.id, start, end, raw);
  if (wrong.length) {
    await db.batch(clearDay(site.id, start, end));
    return wrong;
  }
  const gaps = await db.first<Record<string, number>>(`SELECT ${gapSums(start)} FROM (${priorSql("sessions", "started_at", start, end, "", "")}) p`, [site.id, site.id]);
  const columns = ["site_id", "ts", "ts_end", ...TOTALS, ...G, "created_at"];
  await db.batch([
    {
      sql: `INSERT INTO rollup_days (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      params: [site.id, start, end, ...TOTALS.map((k) => raw[k]), ...G.map((g) => Number(gaps?.[g] ?? 0)), now],
    },
    // A day can be added up again later, when days after it have totals already.
    { sql: "UPDATE sites SET rolled_until = ? WHERE id = ? AND COALESCE(rolled_until, 0) < ?", params: [end, site.id, end] },
  ]);
  return [];
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

/** The first midnight in `tz` after `t`. */
export function nextMidnight(tz: string, t: number): number {
  const p = localParts(tz, t);
  return zonedTime(tz, p.year, p.month, p.day + 1);
}

/** The websites that may have a day to add up, longest waiting first. One query for all of them: an instance can have hundreds. */
async function waitingSites(db: Database, now: number): Promise<Site[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT s.*, (SELECT MIN(o.started_at) FROM sessions o WHERE o.site_id = s.id AND o.started_at >= COALESCE(s.rolled_until, 0)) AS next_visit,
            (SELECT MIN(o.ts) FROM events o WHERE o.site_id = s.id AND o.ts >= COALESCE(s.rolled_until, 0)) AS next_event
     FROM sites s WHERE COALESCE(s.rolled_until, 0) + ? < ? ORDER BY COALESCE(s.rolled_until, 0), s.id`,
    [SETTLE, now],
  );
  const due = (t: unknown) => t !== null && t !== undefined && Number(t) + SETTLE < now;
  return rows.filter((r) => due(r.next_visit) || due(r.next_event)).map(({ next_visit: _visit, next_event: _event, ...site }) => parseSite(site as never));
}

/** Days that can't be added up, and days that can't be deleted (raw-rows.ts). */
type ProblemKind = "rollup" | "delete";
const problemKey = (kind: ProblemKind, siteId = "") => `${kind}-problem:${siteId}`;

/** A day that can't be added up, or that doesn't match its visits. Its website's later days wait for it. */
export interface RollupProblem {
  /** When the day starts. */
  day: number;
  since: number;
  tries: number;
  /** What was different the last time. */
  differs: string[];
}

export async function rollupProblems(db: Database, kind: ProblemKind = "rollup"): Promise<Map<string, RollupProblem>> {
  const rows = await db.all<{ key: string; value: string }>(`SELECT key, value FROM instance WHERE key LIKE '${problemKey(kind)}%'`);
  return new Map(rows.map((r) => [r.key.slice(problemKey(kind).length), JSON.parse(r.value) as RollupProblem]));
}

/** Remembers what's wrong with a website's day, or that nothing is any more. `known` is what rollupProblems returned. */
export async function noteProblem(db: Database, known: Map<string, RollupProblem>, siteId: string, day: number, wrong: string[], now: number, kind: ProblemKind = "rollup"): Promise<void> {
  const before = known.get(siteId);
  if (!wrong.length) {
    if (before) await db.run("DELETE FROM instance WHERE key = ?", [problemKey(kind, siteId)]);
    known.delete(siteId);
    return;
  }
  const same = before?.day === day ? before : null;
  const problem = { day, since: same?.since ?? now, tries: (same?.tries ?? 0) + 1, differs: wrong.slice(0, 5) };
  known.set(siteId, problem);
  await setInstanceValue(db, problemKey(kind, siteId), JSON.stringify(problem));
}

/** The oldest day with visits or events that has no totals yet, once it's long enough over. Days without any are skipped. */
async function nextDay(db: Database, site: Site, now: number): Promise<{ start: number; end: number } | null> {
  const from = site.rolled_until ?? 0;
  const row = await db.first<{ visit: number | null; event: number | null }>(
    `SELECT (SELECT MIN(started_at) FROM sessions WHERE site_id = ? AND started_at >= ?) AS visit,
            (SELECT MIN(ts) FROM events WHERE site_id = ? AND ts >= ?) AS event`,
    [site.id, from, site.id, from],
  );
  const times = [row?.visit, row?.event].filter((t) => t !== null && t !== undefined).map(Number);
  if (!times.length) return null;
  // A day starts where the last one ended, even if the website's timezone changed since.
  const start = Math.max(from, startOfLocalDay(site.timezone, Math.min(...times)));
  const end = nextMidnight(site.timezone, start);
  return end + SETTLE <= now ? { start, end } : null;
}

/**
 * Adds up a day, unless it has totals that hold: when `rolled_until` went back to repair an earlier day, the days after
 * it are only looked at.
 */
async function addUpOnce(db: Database, site: Site, day: { start: number; end: number }, now: number): Promise<string[]> {
  const before = await db.first<{ ts: number; ts_end: number }>("SELECT ts, ts_end FROM rollup_days WHERE site_id = ? AND ts_end > ? AND ts < ? ORDER BY ts LIMIT 1", [site.id, day.start, day.end]);
  if (before) {
    // Its own start and end, in case the website's timezone changed since.
    day.start = Number(before.ts);
    day.end = Number(before.ts_end);
    const found = await compareDay(db, site.id, day.start, day.end);
    if (found && found.state !== "differs") {
      await db.run("UPDATE sites SET rolled_until = ? WHERE id = ? AND COALESCE(rolled_until, 0) < ?", [day.end, site.id, day.end]);
      return [];
    }
  }
  return rollUpDay(db, site, day.start, day.end, now);
}

export interface RollUpBudget {
  /** Days this run may still add up. Each takes about 17 D1 queries, of the 1,000 one Worker invocation may run. */
  days: number;
  /** When to stop, on the clock of `Date.now()`. */
  until: number;
}

/** Adds up the days that are over, oldest first, all websites in turn. Returns how many days it did. */
export async function rollUp(rt: Runtime, now = Date.now(), budget: RollUpBudget = { days: 8, until: Date.now() + 20_000 }): Promise<number> {
  const max = rt.config.rawMaxGb;
  if (!max) return 0;
  const db = unlimitedReads(rt.db);
  // A small database never needs totals, so it doesn't pay for them. Once begun they go on, or days would be missing.
  if (!(await db.first("SELECT 1 AS begun FROM sites WHERE rolled_until IS NOT NULL LIMIT 1")) && ((await db.size?.()) ?? 0) < (max * GB) / 2) return 0;
  const problems = await rollupProblems(db);
  let done = 0;
  let tried = 0;
  let failure: unknown;
  // Websites with a day that failed before come after the others, so they can't use up every run.
  const waiting = await waitingSites(db, now);
  let pending = [...waiting.filter((s) => !problems.has(s.id)), ...waiting.filter((s) => problems.has(s.id))];
  while (pending.length) {
    const again: Site[] = [];
    for (const site of pending) {
      if (tried >= budget.days || Date.now() >= budget.until) break;
      const day = await nextDay(db, site, now);
      if (!day) continue;
      tried++;
      let wrong: string[];
      try {
        wrong = await addUpOnce(db, site, day, now);
      } catch (err) {
        // The other websites go on.
        failure ??= err;
        wrong = [`failed: ${err instanceof Error ? err.message : String(err)}`];
      }
      await noteProblem(db, problems, site.id, day.start, wrong, now);
      if (wrong.length) {
        // Usually a goal sent for an old visit in the meantime: the next run does the day again.
        console.error(`[openrev] The totals of ${site.id} for ${new Date(day.start).toISOString()} don't match its visits, so they aren't used: ${wrong.slice(0, 5).join("; ")}`);
        continue;
      }
      done++;
      again.push({ ...site, rolled_until: day.end });
    }
    pending = tried >= budget.days || Date.now() >= budget.until ? [] : again;
  }
  if (failure) throw failure;
  return done;
}

// ---------------------------------------------------------------------------
// Goals that arrive later
// ---------------------------------------------------------------------------

/**
 * A server can record a goal for a visit, or a time, whose day was added up already (services/ingest.ts). These
 * statements bring the stored totals along; run them with the goal itself. Tracked visits never need it: they end long
 * before their day is added up.
 */
export async function lateGoalStatements(db: Database, site: Site, goal: { sessionId: string; visitorId: string; name: string; ts: number; props: Record<string, string> | null }, now = Date.now()): Promise<Statement[]> {
  const siteId = site.id;
  const session = await db.first<Record<string, string | number | null>>("SELECT * FROM sessions WHERE id = ? AND site_id = ?", [goal.sessionId, siteId]);
  const started = Number(session?.started_at ?? now);
  if (Math.min(started, goal.ts) + SETTLE > now) return [];
  const dayOf = async (t: number) =>
    Number((await db.first<{ ts: number }>("SELECT ts FROM rollup_days WHERE site_id = ? AND ts <= ? AND ts_end > ? ORDER BY ts DESC LIMIT 1", [siteId, t, t]))?.ts ?? 0) || null;
  const out: Statement[] = [];

  // The visit's first goal: a visit of one page with a goal isn't a bounce.
  const visitDay = await dayOf(started);
  if (session && visitDay !== null && Number(session.pageviews) <= 1 && Number(session.goals) === 0) {
    out.push({ sql: "UPDATE rollup_days SET bounces = bounces - 1 WHERE site_id = ? AND ts = ?", params: [siteId, visitDay] });
    out.push({
      sql: `UPDATE rollup_hours SET bounces = bounces - 1 WHERE site_id = ? AND ts = (SELECT MAX(h.ts) FROM rollup_hours h WHERE h.site_id = ? AND h.ts <= ? AND h.visits > 0)`,
      params: [siteId, siteId, started],
    });
    for (const dim of SESSION_DIMS) {
      const value = String(session[SESSION_DIMENSIONS[dim]] ?? "");
      const country = withCountry(dim) ? String(session.country ?? "") : null;
      const meta = country === null ? "" : " AND meta = ?";
      const own = [siteId, visitDay, value, ...(country === null ? [] : [country])];
      // In its value's row, or among the others when that value isn't one of the day's biggest.
      const kept = `EXISTS (SELECT 1 FROM rollup_stats k WHERE k.site_id = ? AND k.dim = '${dim}' AND k.ts = ? AND k.value = ?${meta.replace("meta", "k.meta")})`;
      out.push({
        sql: `UPDATE rollup_stats SET bounces = bounces - 1 WHERE site_id = ? AND dim = '${dim}' AND ts = ? AND ((value = ?${meta}) OR (value = '${OTHER}' AND NOT ${kept}))`,
        params: [...own, ...own],
      });
    }
  }

  const goalDay = await dayOf(goal.ts);
  if (goalDay !== null) {
    const end = Number((await db.first<{ ts_end: number }>("SELECT ts_end FROM rollup_days WHERE site_id = ? AND ts = ?", [siteId, goalDay]))?.ts_end);
    const hour = hourOf(goal.ts, site.timezone, goalDay);
    // The next hour starts within an hour: on the hour in UTC, or in the website's timezone.
    const local = hour + offsetAt(site.timezone, hour);
    const nextHour = Math.min(hour + HOUR - (hour % HOUR), hour + HOUR - (local % HOUR), end);
    const seen = async (from: number, to: number) =>
      !!(await db.first("SELECT 1 AS seen FROM events WHERE site_id = ? AND visitor_id = ? AND type = 'goal' AND name = ? AND ts >= ? AND ts < ? LIMIT 1", [siteId, goal.visitorId, goal.name, from, to]));
    const [today, thisHour] = await Promise.all([seen(goalDay, end), seen(hour, nextHour)]);
    const add = (dim: string, value: string, meta: string, visitor = today ? 0 : 1): Statement => ({
      sql: `INSERT INTO rollup_stats (site_id, dim, ts, value, meta, visitors, events) VALUES (?, '${dim}', ?, ?, ?, ?, 1)
            ON CONFLICT (site_id, dim, ts, value, meta) DO UPDATE SET visitors = rollup_stats.visitors + excluded.visitors, events = rollup_stats.events + 1`,
      params: [siteId, goalDay, value, meta, visitor],
    });
    out.push({ sql: "UPDATE rollup_days SET goals = goals + 1 WHERE site_id = ? AND ts = ?", params: [siteId, goalDay] }, add("goal", goal.name, ""), add("goal_hour", goal.name, String(hour), thisHour ? 0 : 1));
    for (const [key, value] of Object.entries(goal.props ?? {})) out.push(add("prop", value, goal.name + PROP_SEPARATOR + key));
  }
  return out;
}
