import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../context";
import type { Database } from "../db/types";
import { proxyAuthEnabled } from "../lib/proxy-auth";
import { REVENUE_HIDDEN, REVENUE_HIDDEN_PUBLIC } from "../lib/revenue";
import { IMPROVEMENTS } from "../lib/test-size";
import { withoutEmails } from "../lib/plain";
import { resolveRange } from "../lib/time";
import { sanitizeGoalName } from "../lib/validate";
import { rangeNotes } from "../services/rollup-reports";
import { FilterError, firstDataTimestamp, goalOfPages, parseFilters, type Dimension, type StatsQuery } from "../services/stats";
import { testPage, testSizeQuery, testSizeReport } from "../services/test-size";
import { getMembership, getSite, proxySiteAccess, roleAtLeast, sharedSections, type Role, type Site } from "../services/sites";

export function fail(status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500, message: string): never {
  throw new HTTPException(status, { message });
}

/** The request's JSON body: an empty body reads as `{}`, and anything but a JSON object is a 400. */
export async function readJson<T = Record<string, unknown>>(c: Context): Promise<T> {
  let body: unknown;
  try {
    const text = await c.req.text();
    if (!text) return {} as T;
    if (text.length > 1_000_000) fail(413, "Request body too large");
    // No text field can hold a NUL character (PostgreSQL refuses it). Refused here, before anything is derived from
    // the value: a rate-limit key built from an address, say, must be the address the account is looked up by.
    let nul = false;
    body = JSON.parse(text, (key, value) => {
      if (key.includes("\0") || (typeof value === "string" && value.includes("\0"))) nul = true;
      return value;
    });
    if (nul) fail(400, "Text can't contain the NUL character");
  } catch (err) {
    if (err instanceof HTTPException) throw err;
    fail(400, "Invalid JSON body");
  }
  // Routes read fields from the body, so `null` or a bare value would fail as a 500 instead.
  if (typeof body !== "object" || body === null || Array.isArray(body)) fail(400, "The body must be a JSON object");
  return body as T;
}

/** An optional text field, trimmed. Anything but text is a 400 (calling `.trim()` on a number was a 500). */
export function optionalText(v: unknown, label = "name"): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") fail(400, `The ${label} must be text`);
  return v.trim();
}

export function requireUser(c: Context<AppEnv>) {
  const user = c.get("user");
  if (!user) fail(401, "Not signed in");
  return user;
}

/**
 * Loads a site the current user (or API key) can access with at least `min` role, and whether they see revenue. API keys
 * act as the member who created them, so they see revenue when that member does.
 */
export async function siteForUser(c: Context<AppEnv>, siteId: string, min: Role = "viewer"): Promise<{ site: Site; role: Role; canSeeRevenue: boolean }> {
  const rt = c.get("rt");
  const site = await getSite(rt.db, siteId);
  if (!site) fail(404, "Website not found");
  const user = c.get("user");
  const apiKey = c.get("apiKey");
  const userId = user?.id ?? apiKey?.userId;
  if (!userId) fail(401, "Not signed in");
  if (apiKey?.siteId && apiKey.siteId !== site.id) fail(403, "This API key belongs to another website");
  // With proxy sign-in, members of the proxy see every website (effectiveAccess), with an API key too.
  const member = proxyAuthEnabled(rt.config)
    ? await proxySiteAccess(rt.db, site.id, userId)
    : ((await getMembership(rt.db, site.id, userId)) ?? (user?.is_admin ? { role: "owner" as const, canSeeRevenue: true } : null));
  if (!member) fail(404, "Website not found");
  if (!roleAtLeast(member.role, min)) fail(403, `This action requires the ${min} role`);
  return { site, role: member.role, canSeeRevenue: member.canSeeRevenue };
}

/** Refuses revenue reports (payments, LTV, MRR) to viewers who can't see revenue. */
export function requireRevenue(c: Context<AppEnv>) {
  if (!c.get("canSeeRevenue")) fail(403, c.get("isPublic") ? REVENUE_HIDDEN_PUBLIC : REVENUE_HIDDEN);
}

/** Whether this is a share link, which never says who someone is. Only on a demo instance can one have the Visitors tab. */
export const hidesPeople = (c: Context<AppEnv>) => c.get("isPublic") && !sharedSections(c.get("site").settings, !!c.get("rt").config.demoMode).includes("visitors");

/** What the Revenue tab breaks revenue down by: all that a share link without the Dashboard can be asked about visits. */
export const REVENUE_DIMENSIONS: readonly Dimension[] = ["channel", "source", "utm_campaign", "country", "entry_page"];

/** What goes with `goal_visitors`: without cookies, someone who comes back on another day is a new person, so it's too low. */
export const goalNote = (q: StatsQuery, dim: Dimension): { cookieless?: boolean } => (goalOfPages(q, dim) === null ? {} : { cookieless: !!q.site.settings.cookieless });

/** Builds the stats query (date range + filters) from request query params, or from `query`. */
export async function statsQuery(c: Context<AppEnv>, site: Site, query: Record<string, string | undefined> = c.req.query()): Promise<StatsQuery> {
  const q = await buildStatsQuery(c.get("rt").db, site, query, { revenue: c.get("canSeeRevenue"), hideEmails: hidesPeople(c) });
  if (c.get("isPublic") && q.filters.some((f) => !REVENUE_DIMENSIONS.includes(f.dim))) {
    // A filter answers the same question as a table of what it filters by.
    const tabs = sharedSections(site.settings, !!c.get("rt").config.demoMode);
    if (!tabs.some((t) => t === "dashboard" || t === "visitors" || t === "recordings")) fail(403, "This public dashboard doesn't share what this filter is about.");
  }
  return q;
}

/**
 * Builds a stats query from plain params (`period`, `from`, `to`, `interval`, `filters`, `filter_*`, `timezone`).
 * `revenue: false` is for viewers who can't see revenue: reports then skip payments. `hideEmails` is for share links.
 */
export async function buildStatsQuery(db: Database, site: Site, q: Record<string, string | undefined>, opts: { revenue: boolean; hideEmails?: boolean }): Promise<StatsQuery> {
  const tz = q.timezone && isTz(q.timezone) ? q.timezone : site.timezone;
  const siteForTz = tz === site.timezone ? site : { ...site, timezone: tz };
  // "All time" starts at the first visit, payment or imported day; without revenue, payments don't move it.
  const first = q.period === "all" ? await firstDataTimestamp(db, site.id, { payments: opts.revenue }) : null;
  const range = resolveRange(
    tz,
    { period: q.period, from: q.from ?? q.startAt ?? q.start_at, to: q.to ?? q.endAt ?? q.end_at, interval: q.interval },
    Date.now(),
    first ?? site.created_at,
  );
  let filters: StatsQuery["filters"];
  try {
    filters = parseFilters(q);
    if (opts.hideEmails) filters = filters.map((f) => ({ ...f, values: f.values.map(withoutEmails), hideEmails: true }));
  } catch (err) {
    if (err instanceof FilterError) fail(400, err.message);
    throw err;
  }
  return {
    site: siteForTz,
    range,
    filters,
    attribution: q.attribution ?? null,
    imported: q.imported !== "false" && q.imported !== "0",
    revenue: opts.revenue,
  };
}

function isTz(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The range of a report, with what limits it when older days only have daily totals left: see rangeNotes for `kind`. */
export function rangeInfo(q: StatsQuery, kind?: Parameters<typeof rangeNotes>[1]) {
  return {
    period: q.range.period,
    from: q.range.from,
    to: q.range.to,
    fromDate: q.range.fromDate,
    toDate: q.range.toDate,
    interval: q.range.interval,
    timezone: q.site.timezone,
    ...rangeNotes(q, kind),
  };
}

/**
 * Whether an A/B test would give an answer (services/test-size.ts), for the dashboard, the API and MCP. Without a goal
 * it's about purchases: how many visitors buy is revenue data, so those are refused to viewers who can't see revenue.
 */
export async function testSizeAnswer(db: Database, site: Site, ask: { goal?: string; page?: string; improvement?: string }, opts: { revenue: boolean; isPublic?: boolean }) {
  const goal = ask.goal?.trim() ? sanitizeGoalName(ask.goal) : null;
  if (ask.goal?.trim() && !goal) fail(400, "Unknown goal");
  if (!goal && !opts.revenue) fail(403, opts.isPublic ? REVENUE_HIDDEN_PUBLIC : REVENUE_HIDDEN);
  const page = ask.page?.trim() ? testPage(site, ask.page) : null;
  if (ask.page?.trim() && !page) fail(400, "That isn't a page's address. Use one like /pricing.");
  const improvement = ask.improvement ? Number(ask.improvement) : 20;
  if (!(IMPROVEMENTS as readonly number[]).includes(improvement)) fail(400, `improvement is one of ${IMPROVEMENTS.join(", ")} (percent)`);
  const q = await testSizeQuery(db, site);
  return { range: rangeInfo(q, page ? "visits" : "totals"), ...(await testSizeReport(db, q, { goal, page, improvement })) };
}

export function stringList(v: unknown, max = 200): string[] {
  if (!Array.isArray(v)) {
    if (typeof v === "string") v = v.split(/[\n,]/);
    else return [];
  }
  return (v as unknown[])
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, max);
}
