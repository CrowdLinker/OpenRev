import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { traceReason } from "../../shared/trace-reasons";
import { getPeerIp, publicUrl, type AppEnv } from "../context";
import { DatabaseBusyError } from "../db/types";
import { parseInterval } from "../lib/billing";
import { isValidCurrency, toMinor } from "../lib/currency";
import { isValidClientId } from "../lib/ids";
import { proxyAuthEnabled } from "../lib/proxy-auth";
import { RateLimiter } from "../lib/rate-limit";
import { reportPace } from "../lib/report-pace";
import { withoutRevenue } from "../lib/revenue";
import { comparedSoFar } from "../lib/time";
import { clampString, isEmail, sanitizeGoalName, sanitizeProps } from "../lib/validate";
import { claimPairing, verifyApiKey } from "../services/auth";
import { identifyVisitor, recordServerGoal } from "../services/ingest";
import { recordServerSeen } from "../services/test-recording";
import { flagPeople } from "../services/tests";
import { retentionGroup, retentionReport } from "../services/customer-retention";
import { mrrBreakdown, mrrGroup, mrrReport } from "../services/mrr";
import { installGroup, installReport } from "../services/installs";
import { tracedRevenue } from "../services/traced";
import { noteEffect } from "../services/before-after";
import { aiPages } from "../services/ai-pages";
import { crawlerLists } from "../services/crawler-lists";
import { crawlerReport, recordCrawls, type CrawlHit } from "../services/crawlers";
import { searchKeywords } from "../services/search-console";
import { socialReport } from "../services/social";
import { errorAccess } from "../services/error-health";
import { timingReport } from "../services/timing";
import { healthReport } from "../services/health";
import { speedReport } from "../services/speed-report";
import { failedGroup, failedReport } from "../services/failed-report";
import { profitGroup, profitNotes, profitReport } from "../services/profit";
import { deletePayment, recordPayment, withoutBefore } from "../services/payments";
import { notifyPayment } from "../services/notify";
import { proxySitesFor, type Role, type Site } from "../services/sites";
import * as stats from "../services/stats";
import { addV1CostRoutes } from "./costs";
import { addV1FormRoutes } from "./forms";
import { addV1HeatRoutes } from "./heatmaps";
import { buildStatsQuery, fail, rangeInfo, readJson, requireRevenue, siteForUser, testSizeAnswer } from "./helpers";
import { addV1TestRoutes } from "./test-api";
import { eraseRoute } from "./erase";
import { openApiSpec } from "./openapi";

/** Breakdown names used by DataFast's API, mapped to OpenRev dimensions. */
const DIMENSION_ALIASES: Record<string, stats.Dimension> = {
  pages: "page",
  "entry-pages": "entry_page",
  "exit-pages": "exit_page",
  referrers: "source",
  sources: "source",
  channels: "channel",
  countries: "country",
  regions: "region",
  cities: "city",
  devices: "device",
  browsers: "browser",
  "operating-systems": "os",
  os: "os",
  campaigns: "utm_campaign",
  hostnames: "hostname",
  "exit-clicks": "outbound",
  goals: "goal",
};

export function resolveDimension(name: string): stats.Dimension | null {
  const d = DIMENSION_ALIASES[name] ?? name.replace(/-/g, "_");
  return stats.isDimension(d) ? d : null;
}

/** Unix seconds, unix milliseconds or ISO 8601 → epoch ms. */
function parseTimestamp(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = typeof v === "number" ? v : /^\d+$/.test(String(v)) ? Number(v) : NaN;
  const t = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

function visitorFrom(body: Record<string, unknown>): string | null {
  for (const k of ["openrev_visitor_id", "visitor_id", "visitorId", "datafast_visitor_id"]) {
    const v = body[k];
    if (isValidClientId(v)) return v;
  }
  return null;
}

/** The largest `amount` the Payments API takes, in major units. */
export const MAX_PAYMENT_AMOUNT = 1_000_000_000;

/** Converts a Payments API body (DataFast-compatible) into a recorded payment. */
export async function createPaymentFromApi(c: Context<AppEnv>, site: Site, body: Record<string, unknown>) {
  const rt = c.get("rt");
  // Only a number, or a number as text: Number() would read null, true and [] as 0 or 1.
  const raw = body.amount;
  const amount = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(amount) || amount < 0) fail(422, "`amount` must be a number, zero or more (e.g. 29.99)");
  // Larger amounts don't fit the integer the database stores, and every revenue report of the website then fails.
  if (amount > MAX_PAYMENT_AMOUNT) fail(422, "`amount` is too large");
  const currency = String(body.currency ?? site.currency).toUpperCase();
  if (!isValidCurrency(currency)) fail(422, "`currency` must be an ISO 4217 code like USD");
  const rawId = body.transaction_id ?? body.transactionId;
  const transactionId = typeof rawId === "string" || typeof rawId === "number" ? clampString(String(rawId), 200) : null;
  if (!transactionId) fail(422, "`transaction_id` is required");
  const refunded = body.refunded === true || body.type === "refund";
  const renewal = body.renewal === true || body.type === "renewal";
  const ts = parseTimestamp(body.timestamp);
  const provider = clampString(body.provider, 40)?.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "api";
  const { payment, created } = await recordPayment(rt, site, {
    provider,
    receivedVia: "api",
    transactionId,
    type: refunded ? "refund" : renewal ? "renewal" : "new",
    amount: toMinor(amount, currency),
    currency,
    timestamp: ts,
    visitorId: visitorFrom(body),
    sessionId: isValidClientId(body.openrev_session_id ?? body.datafast_session_id) ? String(body.openrev_session_id ?? body.datafast_session_id) : null,
    customerId: clampString(body.customer_id, 200),
    email: isEmail(body.email) ? body.email : null,
    name: clampString(body.name, 200),
    description: clampString(body.description, 300),
    subscriptionId: clampString(body.subscription_id, 200),
    interval: parseInterval(body.interval, body.interval_count),
    relatedTransactionId: clampString(body.related_transaction_id ?? (refunded ? body.original_transaction_id : null), 200),
  });
  if (created) rt.waitUntil(notifyPayment(rt, site, payment).catch(() => {}));
  return { payment, created };
}

/** Whether a request is for the public API, which answers errors as `{ status: "error", error: { code, message } }`. */
export const isV1Path = (path: string) => path === "/api/v1" || path.startsWith("/api/v1/");

/** The public API can be called from any website. */
const V1_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
};

/**
 * The public API's answer while the database is busy: 503 with Retry-After, in its own error format. It carries the
 * API's CORS headers itself, because the migration check can be busy before the API's own middleware has run, and
 * exposes Retry-After so that scripts on other websites can read it.
 */
export function v1BusyResponse(c: Context, err: DatabaseBusyError): Response {
  const message = "The database is busy. Try again in a few seconds.";
  return c.json({ status: "error", error: { code: 503, message } }, 503, {
    ...V1_CORS,
    "Access-Control-Expose-Headers": "Retry-After",
    "Retry-After": String(err.retryAfter),
  });
}

/** Failed pairing codes per network peer. Codes can't be guessed, but each try is a write. */
const pairingAttempts = new RateLimiter(15 * 60 * 1000);

export function v1Routes() {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    for (const [name, value] of Object.entries(V1_CORS)) c.header(name, value);
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    if (c.req.method === "GET" && c.req.path === "/api/v1/openapi.json") return next();
    if (c.req.method === "POST" && c.req.path === "/api/v1/pair") return next();
    const auth = c.req.header("authorization") ?? "";
    const key = auth.replace(/^Bearer\s+/i, "").trim();
    const apiKey = key ? await verifyApiKey(c.get("rt").db, key) : null;
    if (!apiKey) return c.json({ status: "error", error: { code: 401, message: "Missing or invalid API key (Authorization: Bearer <key>)" } }, 401);
    c.set("apiKey", apiKey);
    const pace = reportPace(c.get("rt"));
    c.set("reportPace", pace);
    await next();
    const timing = pace.timing();
    if (!timing) return;
    c.header("Server-Timing", timing);
    c.header("Access-Control-Expose-Headers", "Retry-After, Server-Timing");
  });

  app.onError((err, c) => {
    if (err instanceof DatabaseBusyError) return v1BusyResponse(c, err);
    const status = err instanceof HTTPException ? err.status : 500;
    return c.json({ status: "error", error: { code: status, message: err.message } }, status);
  });

  /**
   * The key's website. Keys act as the member who created them, so they see revenue when that member does. What a viewer
   * may do only reads, so from here on it takes turns on a busy website (lib/report-pace.ts). Writes don't wait.
   */
  const member = async (c: Context<AppEnv>, min: Role = "viewer") => {
    const apiKey = c.get("apiKey")!;
    const id = apiKey.siteId ?? c.req.query("websiteId") ?? c.req.query("website_id");
    if (!id) fail(400, "`websiteId` query parameter is required with account tokens");
    const found = await siteForUser(c, id, min);
    c.set("role", found.role);
    c.set("canSeeRevenue", found.canSeeRevenue);
    if (min === "viewer") c.set("rt", c.get("reportPace")!.runtime(found.site));
    return found;
  };
  const site = async (c: Context<AppEnv>, min?: Role) => (await member(c, min)).site;
  const query = (c: Context<AppEnv>, s: Site) => buildStatsQuery(c.get("rt").db, s, c.req.query(), { revenue: c.get("canSeeRevenue") });
  /** Success envelope, without revenue data for keys that can't see revenue (lib/revenue.ts). */
  const ok = (c: Context<AppEnv>, data: unknown, extra: Record<string, unknown> = {}, opts: { purchaseConversion?: boolean } = {}) => {
    const body = { status: "success", data, ...extra };
    return c.json(c.get("canSeeRevenue") ? body : withoutRevenue(body, opts));
  };

  /** Signs a phone in: exchanges the code in the dashboard's QR code for an account token. Needs no key. */
  app.post("/pair", async (c) => {
    const peer = getPeerIp(c) ?? "unknown";
    if (pairingAttempts.limited(peer, 20)) fail(429, "Too many attempts. Try again in a few minutes.");
    pairingAttempts.record(peer);
    const body = await readJson(c);
    const paired = await claimPairing(c.get("rt").db, body.code, clampString(body.device, 100));
    if (!paired) fail(400, "This code has expired or was already used. Show a new one in OpenRev under Account → Phone app.");
    pairingAttempts.release(peer);
    return c.json({ status: "success", data: paired }, 201, { "Cache-Control": "no-store" });
  });

  /** Signs a phone out: deletes the account token that makes the call. */
  app.delete("/pair", async (c) => {
    const key = c.get("apiKey")!;
    if (key.siteId) fail(400, "Website keys are deleted in the website's settings");
    await c.get("rt").db.run("DELETE FROM api_keys WHERE id = ?", [key.id]);
    return c.json({ status: "success", data: { deleted: true } });
  });

  app.get("/openapi.json", (c) => c.json(openApiSpec(publicUrl(c))));

  /** Whose token it is, for apps and for what stands in front of OpenRev. Only ids: a name or an email isn't needed to tell people apart. */
  app.get("/account", async (c) => {
    const apiKey = c.get("apiKey")!;
    if (apiKey.siteId) fail(403, "This is a website's key. Only account tokens belong to a person.");
    const user = await c.get("rt").db.first<{ id: string; external_id: string | null }>("SELECT id, external_id FROM users WHERE id = ?", [apiKey.userId]);
    if (!user) fail(401, "The account of this token doesn't exist anymore");
    return ok(c, { id: user.id, external_id: user.external_id, rights: apiKey.rights ?? [] });
  });

  app.get("/websites", async (c) => {
    const apiKey = c.get("apiKey")!;
    const db = c.get("rt").db;
    // With proxy sign-in, members of the proxy see every website (effectiveAccess).
    if (!apiKey.siteId && proxyAuthEnabled(c.get("rt").config)) {
      const sites = await proxySitesFor(db, apiKey.userId, "s.id, s.domain, s.name, s.timezone, s.currency, s.created_at");
      return ok(c, sites.map(({ row, access }) => ({ ...row, role: access.role })));
    }
    const rows = apiKey.siteId
      ? await db.all("SELECT id, domain, name, timezone, currency, created_at FROM sites WHERE id = ?", [apiKey.siteId])
      : await db.all(
          "SELECT s.id, s.domain, s.name, s.timezone, s.currency, s.created_at, m.role FROM sites s JOIN site_members m ON m.site_id = s.id WHERE m.user_id = ?",
          [apiKey.userId],
        );
    return ok(c, rows);
  });

  app.get("/analytics/overview", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    // `compare=elapsed`: a period that isn't over compares with the same part of the previous one, and says which.
    const elapsed = c.req.query("compare") === "elapsed";
    if (elapsed) q.range = comparedSoFar(q.range, s.timezone);
    const { current, previous } = await stats.overview(c.get("rt").db, q, c.req.query("compare") !== "0");
    const extra = { previous, range: rangeInfo(q), ...(elapsed ? { previous_range: q.range.previous } : {}) };
    return ok(c, { ...current, currency: s.currency }, extra, { purchaseConversion: true });
  });

  app.get("/analytics/timeseries", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    return ok(c, await stats.timeseries(c.get("rt").db, q), { currency: s.currency, interval: q.range.interval, range: rangeInfo(q) });
  });

  app.get("/analytics/timing", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    return ok(c, await timingReport(c.get("rt").db, q), { currency: s.currency, range: rangeInfo(q) }, { purchaseConversion: true });
  });

  app.get("/analytics/realtime", async (c) => {
    const s = await site(c);
    const r = await stats.realtime(c.get("rt").db, s, Date.now(), { revenue: c.get("canSeeRevenue") });
    return ok(c, { visitors: r.visitors, sessions: r.sessions, recent_events: r.events, recent_payments: r.payments }, { currency: s.currency });
  });

  const breakdownHandler = async (c: Context<AppEnv>, dimName: string) => {
    const dim = resolveDimension(dimName);
    if (!dim) fail(404, `Unknown breakdown "${dimName}"`);
    const s = await site(c);
    const q = await query(c, s);
    const rows = await stats.breakdown(c.get("rt").db, q, dim, {
      limit: Number(c.req.query("limit") || 50),
      sort: c.req.query("sort") as never,
    });
    return ok(c, rows, { dimension: dim, currency: s.currency, range: rangeInfo(q) }, { purchaseConversion: dim !== "goal" });
  };
  app.get("/notes/:noteId/effect", async (c) => {
    const s = await site(c);
    const effect = await noteEffect(c.get("rt").db, s, c.req.param("noteId"), { revenue: c.get("canSeeRevenue") });
    if (!effect) fail(404, "Note not found");
    return ok(c, effect, { currency: s.currency });
  });

  // Registered before /analytics/:dimension, which would otherwise take "mrr".
  // Payments, lifetime value and MRR are revenue as a whole: refused to keys that can't see revenue.
  app.get("/analytics/mrr", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    return ok(c, await mrrReport(c.get("rt").db, q), { currency: s.currency, interval: q.range.interval, range: rangeInfo(q, "payments") });
  });

  app.get("/analytics/profit", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    const { rows, ...report } = await profitReport(c.get("rt").db, q, profitGroup(c.req.query("group")), { limit: Number(c.req.query("limit")) || undefined, installs: true });
    return ok(c, rows, { ...report, currency: s.currency, range: rangeInfo(q, profitNotes(report.group)) });
  });

  app.get("/analytics/failed-payments", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    const { rows, ...report } = await failedReport(c.get("rt").db, q, failedGroup(c.req.query("group")), { limit: Number(c.req.query("limit")) || undefined });
    return ok(c, rows, { ...report, currency: s.currency, range: rangeInfo(q, "payments") });
  });

  app.get("/analytics/search-keywords", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    const sort = c.req.query("sort");
    const report = await searchKeywords(c.get("rt").db, q, {
      limit: Number(c.req.query("limit") || 50),
      sort: sort === "revenue" || sort === "impressions" ? sort : "clicks",
    });
    return ok(c, report.rows, { totals: report.totals, currency: s.currency, range: rangeInfo(q, "payments") });
  });

  app.get("/analytics/crawlers", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    const report = await crawlerReport(c.get("rt").db, q, { timezone: s.timezone, category: c.req.query("category") });
    const ai_pages = await aiPages(c.get("rt").db, q, {
      timezone: s.timezone,
      sort: c.req.query("page_sort"),
      unvisited: c.req.query("unvisited") === "1",
      limit: Number(c.req.query("limit")) || undefined,
    });
    return ok(c, { ...report, ai_pages }, { currency: s.currency, range: rangeInfo({ ...q, filters: [] }) });
  });

  app.get("/analytics/social", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    const report = await socialReport(c.get("rt").db, q, { platform: c.req.query("platform"), limit: Number(c.req.query("limit")) || undefined });
    return ok(c, report, { currency: s.currency, range: rangeInfo(q, "visits") });
  });

  app.get("/analytics/speed", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    const report = await speedReport(c.get("rt").db, q, { timezone: s.timezone, device: c.req.query("device"), limit: Number(c.req.query("limit")) || undefined });
    return ok(c, report, { currency: s.currency, range: rangeInfo(q) });
  });

  app.get("/analytics/health", async (c) => {
    const s = await site(c);
    return ok(c, await healthReport(c.get("rt").db, s, { revenue: c.get("canSeeRevenue"), errors: errorAccess(c.get("role"), s, true), checksOff: c.get("rt").config.siteChecksOff, jobsWait: c.get("rt").config.jobsWait }), { currency: s.currency });
  });

  app.get("/analytics/mrr/breakdown", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    const group = mrrGroup(c.req.query("group"));
    return ok(c, await mrrBreakdown(c.get("rt").db, q, group), { currency: s.currency, group, range: rangeInfo(q, "payments") });
  });

  app.get("/analytics/retention", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const { db } = c.get("rt");
    const q = await buildStatsQuery(db, s, { period: "all", ...c.req.query() }, { revenue: true });
    const { rows, ...report } = await retentionReport(db, q, retentionGroup(c.req.query("group")), { limit: Number(c.req.query("limit")) || undefined });
    return ok(c, rows, { ...report, currency: s.currency, range: rangeInfo(q, "payments") });
  });

  app.get("/analytics/test-size", async (c) => {
    const s = await site(c);
    const ask = { goal: c.req.query("goal"), page: c.req.query("page"), improvement: c.req.query("improvement") };
    const { range, ...report } = await testSizeAnswer(c.get("rt").db, s, ask, { revenue: c.get("canSeeRevenue") });
    return ok(c, report, { range });
  });

  app.get("/analytics/traced", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    const report = await tracedRevenue(c.get("rt").db, q);
    // In the dashboard's words, so that an app needs none of its own.
    const reasons = report.reasons.map((r) => {
      const { label, why, fix } = traceReason(r.reason, r.provider);
      return { ...r, label, why, fix };
    });
    return ok(c, { ...report, reasons }, { currency: s.currency, range: rangeInfo(q, "payments") });
  });

  app.get("/analytics/installs", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    return ok(c, await installReport(c.get("rt").db, q, installGroup(c.req.query("group"))), { currency: s.currency, range: rangeInfo(q, "payments") });
  });

  app.get("/analytics/breakdowns/:dimension", (c) => breakdownHandler(c, c.req.param("dimension")));
  app.get("/analytics/:dimension", (c) => breakdownHandler(c, c.req.param("dimension")));

  app.get("/visitors", async (c) => {
    const s = await site(c);
    const customersOnly = c.req.query("customers") === "1" || c.req.query("customers") === "true";
    // Listing only the visitors who paid would list the customers.
    if (customersOnly) requireRevenue(c);
    const q = await query(c, s);
    const rows = await stats.listVisitors(c.get("rt").db, q, {
      search: c.req.query("search"),
      customersOnly,
      goal: c.req.query("goal") ?? c.req.query("completed_goal") ?? null,
      limit: Number(c.req.query("limit") || 50),
      offset: Number(c.req.query("offset") || 0),
    });
    return ok(c, rows, { currency: s.currency, range: rangeInfo(q, customersOnly ? "payments" : "visits") });
  });

  app.get("/visitors/:visitorId", async (c) => {
    const s = await site(c);
    const profile = await stats.visitorProfile(c.get("rt").db, s, c.req.param("visitorId"), { revenue: c.get("canSeeRevenue") });
    if (!profile) fail(404, "Visitor not found");
    return ok(c, profile, { currency: s.currency });
  });

  /** Erases a person: their visits and identity go, their payments stay as amounts. */
  app.post("/erase", async (c) => {
    const s = await site(c, "admin");
    return ok(c, await eraseRoute(c, { site: s, canSeeRevenue: c.get("canSeeRevenue") }));
  });

  app.get("/payments", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    return ok(c, await stats.listPayments(c.get("rt").db, q, { limit: Number(c.req.query("limit") || 50), offset: Number(c.req.query("offset") || 0) }), {
      currency: s.currency,
      range: rangeInfo(q, "payments"),
    });
  });

  app.post("/payments", async (c) => {
    const s = await site(c, "admin");
    const body = await readJson(c);
    const { payment, created } = await createPaymentFromApi(c, s, body);
    // A key that can't see revenue can still send payments, but only gets their id back: a repeat returns the stored one.
    const data = c.get("canSeeRevenue") ? withoutBefore(payment) : { id: payment.id, transaction_id: payment.transaction_id };
    return c.json({ status: "success", data, created }, created ? 201 : 200);
  });

  app.delete("/payments/:id", async (c) => {
    const s = await site(c, "admin");
    const deleted = await deletePayment(c.get("rt").db, s.id, c.req.param("id"));
    if (!deleted) fail(404, "Payment not found");
    return ok(c, { deleted: true });
  });

  addV1CostRoutes(app, { site, query, ok });
  addV1FormRoutes(app, { member, ok });
  addV1HeatRoutes(app, { member, ok });
  addV1TestRoutes(app, { member, ok });

  /** Requests from crawlers, reported by the website's server (middleware or access logs). Up to 1,000 per call. */
  app.post("/crawls", async (c) => {
    const s = await site(c, "admin");
    const body = await readJson<Record<string, unknown>>(c);
    const list = Array.isArray(body.hits) ? body.hits : [body];
    if (!list.length || list.length > 1000) fail(422, "Send between 1 and 1000 hits");
    const hits: CrawlHit[] = [];
    for (const h of list as Record<string, unknown>[]) {
      const path = h?.path ?? h?.url;
      const userAgent = h?.user_agent ?? h?.userAgent;
      if (typeof path !== "string" || typeof userAgent !== "string") fail(422, "Each hit needs `path` (or `url`) and `user_agent`");
      hits.push({ path, userAgent: userAgent.slice(0, 1000), timestamp: parseTimestamp(h.timestamp), ip: typeof h.ip === "string" ? h.ip : null });
    }
    // Used here and dropped: it's not stored and not in any log.
    const lists = hits.some((h) => h.ip) ? await crawlerLists(c.get("rt")) : null;
    return ok(c, await recordCrawls(c.get("rt").db, s, hits, Date.now(), lists));
  });

  app.post("/goals", async (c) => {
    const s = await site(c, "admin");
    const body = await readJson(c);
    const name = sanitizeGoalName(body.name ?? body.goal);
    if (!name) fail(422, "`name` is required (lowercase letters, numbers, _ - :)");
    const visitorId = visitorFrom(body);
    if (!visitorId) fail(422, "`openrev_visitor_id` (or `visitor_id`) is required");
    const result = await recordServerGoal(c.get("rt"), s, {
      name,
      visitorId,
      props: sanitizeProps(body.metadata ?? body.props ?? body.properties),
      timestamp: parseTimestamp(body.timestamp),
    });
    if (!result.ok) {
      fail(422, result.reason === "unknown_visitor" ? "No visit recorded for this visitor yet — make sure the tracking script runs before sending server-side goals." : result.reason);
    }
    return c.json({ status: "success", data: { name, visitor_id: visitorId } }, 201);
  });

  // For a server that shows who's on a flag's list what the flag turns on. It asks often, so it doesn't wait for reports.
  app.get("/flags/people", async (c) => {
    const { db } = c.get("rt");
    const { id } = await site(c);
    // The ids can be email addresses, and phones get none of those. A phone's token looks like any other account token.
    if (!c.get("apiKey")!.siteId) fail(403, "Only an API key of the website can read who is on a flag's list. Make one in its settings, under API & MCP");
    // Not through ok(): a flag may be called "revenue", and nothing here is about money.
    return c.json({ status: "success", data: await flagPeople(db, id) }, 200, { "Cache-Control": "private, no-store" });
  });

  // A server that shows a test's versions itself, where the page can't say so (data-openrev-test).
  app.post("/tests/:key/seen", async (c) => {
    const s = await site(c, "admin");
    const body = await readJson(c);
    const visitorId = visitorFrom(body);
    const sessionId = isValidClientId(body.openrev_session_id) ? body.openrev_session_id : null;
    if (!visitorId && !sessionId) fail(422, "`openrev_visitor_id` (or `visitor_id`) is required, or `openrev_session_id` on a website without cookies");
    const result = await recordServerSeen(c.get("rt"), s, { key: c.req.param("key"), version: typeof body.version === "string" ? body.version : null, visitorId, sessionId, timestamp: parseTimestamp(body.timestamp) });
    if (result.ok) return c.json({ status: "success" }, 201);
    if (result.reason === "no_test") fail(404, "No test with this key is running");
    fail(422, "No visit recorded for this visitor yet. Send it again after their first pageview, or let the page say it with data-openrev-test");
  });

  app.get("/goals", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    return ok(c, await stats.breakdown(c.get("rt").db, q, "goal", { limit: 200 }), { range: rangeInfo(q) });
  });

  app.get("/goals/:goal/properties", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    const goal = c.req.param("goal");
    return ok(c, await stats.goalProperties(c.get("rt").db, q, goal), { goal, range: rangeInfo(q) });
  });

  app.get("/notes", async (c) => {
    const s = await site(c);
    const q = await query(c, s);
    return ok(c, await stats.notesInRange(c.get("rt").db, q), { range: rangeInfo(q, "payments") });
  });

  app.post("/identify", async (c) => {
    const s = await site(c, "admin");
    const body = await readJson(c);
    const visitorId = visitorFrom(body);
    if (!visitorId) fail(422, "`openrev_visitor_id` (or `visitor_id`) is required");
    const { user_id, name, image, email, ...rest } = body as Record<string, unknown>;
    for (const k of ["openrev_visitor_id", "visitor_id", "visitorId", "datafast_visitor_id"]) delete rest[k];
    if (!user_id && !isEmail(email)) fail(422, "`user_id` (or `email`) is required");
    await identifyVisitor(c.get("rt"), s, {
      visitorId,
      userId: clampString(user_id, 200),
      name: clampString(name, 200),
      email: isEmail(email) ? email : null,
      image: clampString(image, 250),
      props: rest as Record<string, unknown>,
    });
    return ok(c, { visitor_id: visitorId });
  });

  app.get("/funnels", async (c) => {
    const s = await site(c);
    const rows = await c.get("rt").db.all<{ id: string; name: string; steps: string }>("SELECT id, name, steps FROM funnels WHERE site_id = ?", [s.id]);
    return ok(c, rows.map((r) => ({ ...r, steps: JSON.parse(r.steps) })));
  });

  app.get("/funnels/:funnelId", async (c) => {
    const s = await site(c);
    const row = await c.get("rt").db.first<{ id: string; name: string; steps: string }>("SELECT * FROM funnels WHERE id = ? AND site_id = ?", [c.req.param("funnelId"), s.id]);
    if (!row) fail(404, "Funnel not found");
    const q = await query(c, s);
    const steps = JSON.parse(row.steps);
    return ok(c, await stats.funnelResults(c.get("rt").db, q, steps), { funnel: { id: row.id, name: row.name, steps }, range: rangeInfo(q, "visits") });
  });

  app.get("/ltv", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    return ok(c, await stats.customerLtv(c.get("rt").db, q, (c.req.query("group") as "source") ?? "source"), { currency: s.currency, range: rangeInfo(q, "payments") });
  });

  return app;
}
