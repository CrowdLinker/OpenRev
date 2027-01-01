import { together } from "../db/query-budget";
import type { Database, SqlValue } from "../db/types";
import { oneLine, withoutEmails } from "../lib/plain";
import { matchPath } from "../lib/validate";
import type { Found, ProblemRow } from "./health";
import type { ErrorKind } from "./page-errors";
import { replaySettings } from "./replay";
import { roleAtLeast, type Role, type Site } from "./sites";

/**
 * Errors on the website's pages, as problems of Site Health: which ones several visitors had, and whether those visitors
 * bought less than the others who saw the same page in the same days. page-errors.ts collects them.
 *
 * Runs with the other checks every few hours, never when someone opens a page: the comparison reads pageviews.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** Visitors who must have had an error in a week: one person's odd browser isn't a problem of the website. */
const MIN_VISITORS = 3;
/** Nobody had it for this long: it's gone. */
const GONE_MS = 3 * DAY;
const MAX_LISTED = 20;
/** Errors whose visitors are compared, those with the most visitors, and the latest pageviews that are read for it. */
export const MAX_COMPARED = 10;
const MAX_VIEWS = 100_000;
/** It's what reads the most: up to 1.8 million rows on D1, counting its own steps. So each error once a day, a little less for a check that's early. */
const COMPARE_EVERY = 23 * HOUR;
/** Whoever saw the page this lately may still buy. */
const TIME_TO_BUY = HOUR;
/** The least that says anything: visitors with the error, sales of the others, and sales to expect without the error. */
export const MIN_WITH = 30;
const MIN_SALES = 10;
const MIN_EXPECTED = 5;

/** Visitors, and how many of them bought after they saw the page. */
interface Buyers {
  visitors: number;
  bought: number;
}

export interface ErrorSales {
  /** `too_many`: only the errors with the most visitors are compared. */
  verdict: "costs" | "unclear" | "too_early" | "too_many";
  page?: string;
  /** When they were compared. */
  at?: number;
  /** Those who had the error, and those who saw the same page in the same time without it. */
  with?: Buyers;
  without?: Buyers;
}

export interface ErrorDetail {
  /** Missing once the texts are gone (forgetTexts in page-errors.ts). */
  type?: ErrorKind;
  message?: string;
  file?: string;
  line?: number | null;
  visitors?: number;
  pages?: { page: string; visitors: number }[];
  browsers?: { browser: string; loads: number }[];
  /** Null when the website never sold anything. */
  sales?: ErrorSales | null;
  /** One that was made while it happened. */
  recording?: string | null;
}

/** Where the true share most likely is, 19 times out of 20 (Wilson). */
function likely({ visitors, bought }: Buyers): [low: number, high: number] {
  const z = 1.96;
  const p = bought / visitors;
  const middle = p + (z * z) / (2 * visitors);
  const spread = z * Math.sqrt((p * (1 - p)) / visitors + (z * z) / (4 * visitors * visitors));
  const all = 1 + (z * z) / visitors;
  return [(middle - spread) / all, (middle + spread) / all];
}

/** Whether visitors with an error bought less. Only "costs" when chance hardly explains it. */
export function salesVerdict(had: Buyers, others: Buyers): "costs" | "unclear" | "too_early" {
  if (had.visitors < MIN_WITH || others.bought < MIN_SALES || (had.visitors * others.bought) / others.visitors < MIN_EXPECTED) return "too_early";
  return likely(had)[1] < likely(others)[0] ? "costs" : "unclear";
}

const n = (v: unknown) => Number(v ?? 0);
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

/** Pages for a report, without email addresses. Pages that differ only in those are one then. */
function named(pages: { page: string; visitors: number }[], most: number): { page: string; visitors: number }[] {
  const by = new Map<string, number>();
  for (const p of pages) by.set(withoutEmails(p.page), Math.min((by.get(withoutEmails(p.page)) ?? 0) + n(p.visitors), most));
  return [...by].map(([page, visitors]) => ({ page, visitors })).sort((a, b) => b.visitors - a.visitors);
}

/** `calm`: the same database, for what reads a lot and what comes after it. On D1 it rests in between. */
export async function errorProblems(db: Database, calm: Database, site: Site, known: ProblemRow[], ignored: Set<string>, now: number): Promise<Found[]> {
  if (!site.settings.errors) return [];
  const since = now - WEEK;
  const excluded = (page: string) => !!site.settings.excludedPaths?.some((p) => p.trim() && matchPath(p.trim(), page.slice(Math.max(0, page.indexOf("/")))));
  const rows = await db.all<{ error: string; visitors: number; visits: number }>(
    `SELECT error, COUNT(DISTINCT visitor_id) AS visitors, COUNT(DISTINCT session_id) AS visits FROM error_visits WHERE site_id = ? AND ts >= ? GROUP BY error
     HAVING COUNT(DISTINCT visitor_id) >= ${MIN_VISITORS} AND MAX(ts) >= ? ORDER BY COUNT(DISTINCT visitor_id) DESC, error LIMIT 80`,
    [site.id, since, now - GONE_MS],
  );
  // One that's listed stays while it's there, also when others get more visitors. Ignored ones take no room.
  const open = new Set(known.filter((r) => r.kind === "script_error" && r.ended_at === null).map((r) => r.target));
  let left = MAX_LISTED - rows.filter((r) => open.has(r.error) && !ignored.has(`script_error ${r.error}`)).length;
  const listed = rows.filter((r) => open.has(r.error) || ignored.has(`script_error ${r.error}`) || left-- > 0);
  if (!listed.length) return [];
  const ids = listed.map((r) => r.error);
  const mine = `site_id = ? AND error IN (${marks(ids)})`;
  // A day of the website can begin half a day before or after UTC's.
  const day = new Date(since - DAY).toISOString().slice(0, 10);

  const [texts, browsers, pages, sold] = await together(
    db,
    () => db.all<{ error: string; kind: ErrorKind; message: string; file: string; line: number | null }>(
      `SELECT error, kind, message, file, line FROM (
         SELECT error, kind, message, file, line, ROW_NUMBER() OVER (PARTITION BY error ORDER BY day DESC, loads DESC, page, browser) AS nr FROM error_days WHERE ${mine}) x WHERE nr = 1`,
      [site.id, ...ids],
    ),
    () => db.all<{ error: string; browser: string; loads: number }>(`SELECT error, browser, SUM(loads) AS loads FROM error_days WHERE ${mine} AND day >= ? GROUP BY error, browser ORDER BY loads DESC, browser`, [site.id, ...ids, day]),
    () => db.all<{ error: string; page: string; visitors: number }>(
      `SELECT error, page, visitors FROM (
         SELECT x.*, ROW_NUMBER() OVER (PARTITION BY x.error ORDER BY x.visitors DESC, x.page) AS nr
         FROM (SELECT error, page, COUNT(DISTINCT visitor_id) AS visitors FROM error_visits WHERE ${mine} AND ts >= ? GROUP BY error, page) x) y
       WHERE nr <= 20 ORDER BY error, nr`,
      [site.id, ...ids, since],
    ),
    () => db.first("SELECT 1 AS yes FROM payments WHERE site_id = ? AND type = 'new' LIMIT 1", [site.id]),
  );

  const found: (Found & { detail: ErrorDetail })[] = [];
  /** Where each had the most visitors, as the address is: that's what pageviews are found by. */
  const at = new Map<string, { page: string; visitors: number }>();
  for (const r of listed) {
    const text = texts.find((t) => t.error === r.error);
    const where = pages.filter((p) => p.error === r.error && !excluded(p.page));
    // Its text can be deleted, or its pages excluded, since it was collected.
    if (!text || !where.length) continue;
    at.set(r.error, where[0]);
    found.push({
      kind: "script_error",
      target: r.error,
      level: "medium",
      visits: n(r.visits),
      // How much is lost can't be known, so there's no amount.
      revenue: 0,
      detail: {
        type: text.kind,
        message: text.message,
        file: text.file,
        line: text.line === null ? null : n(text.line),
        visitors: n(r.visitors),
        pages: named(where, n(r.visitors)).slice(0, 5),
        browsers: browsers.filter((b) => b.error === r.error && b.browser).slice(0, 5).map((b) => ({ browser: b.browser, loads: n(b.loads) })),
        sales: sold ? { verdict: "too_early" } : null,
        recording: null,
      },
    });
  }

  const enough = sold ? found.filter((f) => n(at.get(f.target)!.visitors) >= MIN_WITH) : [];
  for (const f of enough.slice(MAX_COMPARED)) f.detail.sales = { verdict: "too_many" };
  const due = enough.slice(0, MAX_COMPARED).filter((f) => {
    const row = known.find((r) => r.kind === "script_error" && r.target === f.target);
    const old = row && (JSON.parse(row.detail) as ErrorDetail).sales;
    if (!old?.with || old.page !== withoutEmails(at.get(f.target)!.page) || n(old.at) <= now - COMPARE_EVERY) return true;
    f.detail.sales = old;
    return false;
  });
  const [recordings, oldest] = await together(
    db,
    async () => (site.settings.replay?.enabled && found.length ? recordingsOf(db, site.id, found.map((f) => f.target), since) : []),
    // It passes up to 100,000 pageviews, so only when there's something to compare.
    async () => (due.length ? db.first<{ ts: number }>(`SELECT ts FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? ORDER BY ts DESC LIMIT 1 OFFSET ${MAX_VIEWS}`, [site.id, since]) : null),
  );
  const compared = await compare(calm, site, due.map((f) => [f.target, at.get(f.target)!.page]), Math.max(since, n(oldest?.ts)), now);
  for (const f of due) {
    const of = (had: number): Buyers => {
      const row = compared.find((c) => c.error === f.target && n(c.had) === had);
      return { visitors: n(row?.visitors), bought: n(row?.bought) };
    };
    const [had, others] = [of(1), of(0)];
    f.detail.sales = { verdict: salesVerdict(had, others), page: withoutEmails(at.get(f.target)!.page), at: now, with: had, without: others };
  }
  for (const f of found) f.detail.recording = recordings.find((r) => r.error === f.target)?.id ?? null;
  return found;
}

/**
 * For each error on its page: the visitors who had it there, and those who saw the page in the same time without it, from
 * an hour before it first happened to when it last did. And how many of each bought after they came to the page.
 * Who had it only on another page belongs to neither.
 */
async function compare(db: Database, site: Site, errors: [error: string, page: string][], from: number, now: number): Promise<{ error: string; had: number; visitors: number; bought: number }[]> {
  if (!errors.length) return [];
  const until = now - TIME_TO_BUY;
  const params: SqlValue[] = [site.id, from, ...errors.flat()];
  return db.all(
    `WITH w AS (
       SELECT error, page, MIN(ts) - ${HOUR} AS first_at, MAX(ts) AS last_at FROM error_visits
       WHERE site_id = ? AND ts >= ? AND (${errors.map(() => "(error = ? AND page = ?)").join(" OR ")}) GROUP BY error, page),
     seen AS (
       SELECT w.error, e.visitor_id, MIN(e.ts) AS came FROM events e
       JOIN w ON w.page = CASE WHEN COALESCE(e.hostname, ?) = ? THEN e.path ELSE e.hostname || e.path END AND e.ts >= w.first_at AND e.ts <= w.last_at
       WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts <= ? GROUP BY w.error, e.visitor_id),
     had AS (
       SELECT v.error, v.visitor_id, MAX(CASE WHEN v.page = w.page THEN 1 ELSE 0 END) AS here FROM error_visits v JOIN w ON w.error = v.error
       WHERE v.site_id = ? AND v.ts >= ? GROUP BY v.error, v.visitor_id),
     buyers AS (
       SELECT visitor_id, MAX(ts) AS last_at FROM payments WHERE site_id = ? AND ts >= ? AND type = 'new' AND visitor_id IS NOT NULL GROUP BY visitor_id)
     SELECT s.error, COALESCE(h.here, 0) AS had, COUNT(*) AS visitors, SUM(CASE WHEN b.last_at >= s.came THEN 1 ELSE 0 END) AS bought
     FROM seen s LEFT JOIN had h ON h.error = s.error AND h.visitor_id = s.visitor_id LEFT JOIN buyers b ON b.visitor_id = s.visitor_id
     WHERE h.here IS NULL OR h.here = 1 GROUP BY s.error, COALESCE(h.here, 0)`,
    [...params, site.domain, site.domain, site.id, from, until, site.id, now - WEEK, site.id, from],
  );
}

/** For each error, the latest recording that was running when it happened. */
const recordingsOf = (db: Database, siteId: string, errors: string[], since: number) =>
  db.all<{ error: string; id: string }>(
    `SELECT error, id FROM (
       SELECT v.error, r.id, ROW_NUMBER() OVER (PARTITION BY v.error ORDER BY v.ts DESC, r.id) AS nr
       FROM error_visits v JOIN replay_recordings r ON r.site_id = v.site_id AND r.session_id = v.session_id
       WHERE v.site_id = ? AND v.ts >= ? AND v.error IN (${marks(errors)}) AND r.deleted_at IS NULL AND r.parts > 0 AND v.ts >= r.started_at AND v.ts <= r.last_at) x WHERE nr = 1`,
    [siteId, since, ...errors],
  );

/** Which of these recordings are still there. */
export async function recordingsLeft(db: Database, siteId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db.all<{ id: string }>(`SELECT id FROM replay_recordings WHERE id IN (${marks(ids)}) AND site_id = ? AND deleted_at IS NULL`, [...ids, siteId]);
  return new Set(rows.map((r) => r.id));
}

// ---------------------------------------------------------------------------
// Who sees what
// ---------------------------------------------------------------------------

/**
 * What a member may see of errors. Their texts can hold what a visitor typed or who they are, where cleaning doesn't
 * recognize it: like recordings, they're for owners and admins. Everyone else hears that a script fails, where, in which
 * browsers and for how many. Share links show nothing of errors, except on a demo instance: there they're made up, and
 * no browser can send any (recordErrors).
 */
export interface ErrorAccess {
  texts: boolean;
  /** May watch recordings. */
  watch: boolean;
}

/** What someone with this role sees. Without a role, on a share link, nothing. No API key can watch recordings. */
export const errorAccess = (role: Role | undefined, site: Site, withKey: boolean): ErrorAccess | undefined =>
  role && { texts: roleAtLeast(role, "admin"), watch: !withKey && (roleAtLeast(role, "admin") || replaySettings(site.settings).viewers) };

/** On a share link: nothing, or on a demo instance all but the link to a recording. */
export const sharedErrorAccess = (demoMode: boolean): ErrorAccess | undefined => (demoMode ? { texts: true, watch: false } : undefined);

/** An error without what this reader may not see. Before describe(), which says all it's given. */
export function errorFor<T extends Found>(f: T, may: ErrorAccess & { revenue: boolean }, recordings?: Set<string>): T {
  if (f.kind !== "script_error") return f;
  const { message, file, line, sales, recording, ...detail } = f.detail as ErrorDetail;
  if (may.texts && message !== undefined) Object.assign(detail, { message, file, line });
  if (may.revenue && sales !== undefined) Object.assign(detail, { sales });
  if (may.watch && recording && recordings?.has(recording)) Object.assign(detail, { recording });
  // That it's urgent would tell of sales too.
  return { ...f, level: may.revenue && sales?.verdict === "costs" ? "high" : "medium", detail };
}

const count = (v: number, one: string, many = `${one}s`) => `${v.toLocaleString("en-US")} ${v === 1 ? one : many}`;

function salesText(s: ErrorSales): string {
  if (s.verdict === "too_many") return ` OpenRev compares sales only for the ${MAX_COMPARED} errors with the most visitors.`;
  if (!s.with || !s.without) return ` It's too early to say whether it costs you sales: fewer than ${MIN_WITH} visitors had it.`;
  const page = oneLine(s.page);
  const numbers = `Of the ${count(s.with.visitors, "visitor")} who had it on ${page}, ${s.with.bought.toLocaleString("en-US")} bought. Of the ${count(s.without.visitors, "visitor")} who saw that page in the same days without it, ${s.without.bought.toLocaleString("en-US")} did.`;
  return ` ${numbers} ${s.verdict === "costs" ? "So it probably costs you sales." : s.verdict === "unclear" ? "That's no clear difference." : "It's too early to say whether it costs you sales."}`;
}

/** An error in words. Only what `detail` still has: see errorFor. */
export function describeError(detail: Record<string, unknown>): { title: string; text: string; fix: string } {
  const d = detail as ErrorDetail;
  const page = oneLine(d.pages?.[0]?.page);
  const on = page ? ` on ${page}` : "";
  const what = d.type === "script" ? `A script doesn't load${on}` : d.type === "style" ? `A stylesheet doesn't load${on}` : `A script fails${on}`;
  const named = d.type === "error" ? oneLine(d.message) : oneLine(d.file);
  const title = named ? `${what}: ${named}` : what;
  if (!d.type) return { title, text: "OpenRev no longer has the details of this error.", fix: "Nothing: it's kept here only to show that it was there." };
  const others = (d.pages?.length ?? 1) - 1;
  const loads = (d.browsers ?? []).reduce((sum, b) => sum + b.loads, 0);
  const top = d.browsers?.[0];
  const browser = !top ? "" : top.loads === loads ? `, all in ${oneLine(top.browser)}` : top.loads > loads / 2 ? `, most in ${oneLine(top.browser)}` : "";
  const place = d.type === "error" && d.message !== undefined ? (d.file ? ` It comes from ${oneLine(d.file)}${d.line ? `, line ${d.line}` : ""}.` : d.line ? ` It comes from line ${d.line} of the page itself.` : "") : "";
  const text = `${count(d.visitors ?? 0, "visitor")} had this in the last 7 days${browser}${others ? `, also on ${others === 4 ? "4 or more" : others} other ${others === 1 ? "page" : "pages"}` : ""}.${place}${d.sales ? salesText(d.sales) : ""}`;
  const see = d.message === undefined ? " An owner or admin can see which error it is." : "";
  return {
    title,
    text,
    fix:
      d.type === "error"
        ? `Open the page${top ? ` in ${oneLine(top.browser)}` : ""} and try what visitors do there. Give the message, file and line to whoever builds your website.${see}`
        : `Check that the file is still there and its address is right. If another company's server has it, ask them, or remove it if you don't need it.${see}`,
  };
}
