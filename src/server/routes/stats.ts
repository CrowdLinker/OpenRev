import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { withoutRevenue } from "../lib/revenue";
import { holdsPersonal, isPersonal } from "../lib/link-privacy";
import { withoutEmails } from "../lib/plain";
import { retentionGroup, retentionReport } from "../services/customer-retention";
import { mrrBreakdown, mrrGroup, mrrReport } from "../services/mrr";
import { tracedRevenue } from "../services/traced";
import { noteEffect } from "../services/before-after";
import { aiPages } from "../services/ai-pages";
import { crawlerReport } from "../services/crawlers";
import { hasInstalls, installGroup, installReport } from "../services/installs";
import { askedPage, searchKeywords } from "../services/search-console";
import { sharedSections, SHARE_SECTIONS, type ShareSection } from "../services/sites";
import { sharedTest, sharedTests } from "../services/test-share";
import { hasCosts } from "../services/costs";
import { failedGroup, failedReport } from "../services/failed-report";
import { profitGroup, profitNotes, profitReport } from "../services/profit";
import { forReports, isBusy } from "../services/rollup-reports";
import { hasSocialPosts, socialReport } from "../services/social";
import { errorAccess, sharedErrorAccess } from "../services/error-health";
import { timingReport } from "../services/timing";
import { healthReport } from "../services/health";
import { replaySettings } from "../services/replay";
import { speedReport } from "../services/speed-report";
import * as stats from "../services/stats";
import { fail, goalNote, hidesPeople, rangeInfo, readJson, requireRevenue, REVENUE_DIMENSIONS, statsQuery, testSizeAnswer } from "./helpers";

// Hidden on public share links: personal data, plus identifiers that would let a viewer follow one
// visitor or customer across responses (row ids stay, they're random and only used as list keys).
const PII_FIELDS = [
  "email",
  "name",
  "image",
  "user_id",
  "visitor_name",
  "visitor_image",
  "customer_id",
  "visitor_id",
  "session_id",
  "first_session_id",
  "last_session_id",
  "touch_session_id",
  "transaction_id",
  "subscription_id",
  "ref",
  "description",
  "received_via",
  // How the owner's checkout is set up, not something for the public
  "match_method",
  "match_reason",
  "match_set_by",
  "origin",
];

function scrub<T extends Record<string, unknown>>(row: T): T {
  const out = { ...row } as Record<string, unknown>;
  for (const f of PII_FIELDS) if (f in out) out[f] = null;
  return out as T;
}

/** Visitor lists and profiles are personal data: members see them, share links only on a demo instance (DEMO_MODE). */
function showsVisitors(c: Context<AppEnv>): boolean {
  return !c.get("isPublic") || !!c.get("rt").config.demoMode;
}

/** The tabs this viewer has: on a share link the ones its website shares (Settings → Public dashboard), for members all. */
function sections(c: Context<AppEnv>): readonly ShareSection[] {
  return c.get("isPublic") ? sharedSections(c.get("site").settings, !!c.get("rt").config.demoMode) : SHARE_SECTIONS;
}

/**
 * Refuses a share-link request for data only the given tabs show, unless the website shares one of them. Hiding a tab
 * on the page isn't enough: its numbers would still be one request away.
 */
function shared(c: Context<AppEnv>, ...tabs: ShareSection[]) {
  if (!c.get("isPublic")) return;
  const open = sections(c);
  if (!tabs.some((t) => open.includes(t))) fail(403, "This public dashboard doesn't share this.");
}

/** A name that someone asks for: on a share link without email addresses, as they can't have read one there. */
const asShown = (c: Context<AppEnv>, v: string | undefined) => (v && hidesPeople(c) ? withoutEmails(v) : v);

const goalsShown = (c: Context<AppEnv>, goals: string[]) => (hidesPeople(c) ? [...new Set(goals.map(withoutEmails))] : goals);

/** Goal properties for a share link: without the ones about a person, and values that only differ in an email address as one. */
function impersonal(properties: Awaited<ReturnType<typeof stats.goalProperties>>) {
  return properties
    .filter((p) => !isPersonal(p.key))
    .map(({ key, values }) => {
      const merged = new Map<string, (typeof values)[number]>();
      for (const v of values) {
        if (holdsPersonal(v.value)) continue;
        const value = withoutEmails(v.value);
        const m = merged.get(value);
        merged.set(value, { ...v, value, completions: v.completions + (m?.completions ?? 0), visitors: v.visitors + (m?.visitors ?? 0) });
      }
      return { key, values: [...merged.values()].sort((a, b) => b.visitors - a.visitors) };
    })
    .filter((p) => p.values.length);
}

/** Costs, and all that's worked out from them: for viewers who see revenue, and on share links only when they're shared. */
const showsCosts = (c: Context<AppEnv>) => c.get("canSeeRevenue") && (!c.get("isPublic") || !!c.get("site").settings.shareCosts);

/** Sends a response, without its revenue data for viewers who can't see revenue (lib/revenue.ts). */
function send(c: Context<AppEnv>, data: Record<string, unknown>, opts: { purchaseConversion?: boolean } = {}) {
  return c.json(c.get("canSeeRevenue") ? data : withoutRevenue(data, opts));
}

/**
 * Read-only analytics endpoints. Mounted for signed-in members (/api/sites/:siteId/stats)
 * and for public share links (/api/share/:token/stats). Expects `site` and `canSeeRevenue` to be set.
 */
export function statsRoutes() {
  const app = new Hono<AppEnv>();

  // On D1, a busy website's reports send one query at a time, with rests once they're a lot of work. The dashboard hears
  // how much it was, and rests too (its lib/requests.ts): together, a page's reports would use up what D1 allows, and
  // then it refuses visits. That can happen to a smaller website as well, when nobody has asked for a while.
  app.use("*", async (c, next) => {
    const rt = c.get("rt");
    if (!rt.db.limitedQueries) return next();
    const busy = isBusy(c.get("site"));
    if (busy) c.set("rt", { ...rt, db: forReports(rt.db, c.get("site")) });
    await next();
    c.header("Server-Timing", `db;dur=${Math.round(rt.db.busyMs?.() ?? 0)}${busy ? ", busy" : ""}`);
  });

  // The Revenue tab shows the overview's revenue cards and the revenue breakdowns too.
  app.get("/overview", async (c) => {
    shared(c, "dashboard", "revenue");
    const q = await statsQuery(c, c.get("site"));
    const result = await stats.overview(c.get("rt").db, q, c.req.query("compare") !== "0");
    // The #1 KPI is a goal name: only the Dashboard tab shows it.
    if (!sections(c).includes("dashboard")) {
      result.current.kpi = null;
      if (result.previous) result.previous.kpi = null;
    }
    return send(c, { range: rangeInfo(q), currency: q.site.currency, ...result }, { purchaseConversion: true });
  });

  app.get("/timeseries", async (c) => {
    shared(c, "dashboard");
    const q = await statsQuery(c, c.get("site"));
    const points = await stats.timeseries(c.get("rt").db, q);
    return send(c, { range: rangeInfo(q), currency: q.site.currency, interval: q.range.interval, points });
  });

  app.get("/breakdown/:dimension", async (c) => {
    const dim = c.req.param("dimension");
    // The Revenue tab breaks revenue down by where visitors came from. The rest is on the Dashboard tab only.
    shared(c, ...(REVENUE_DIMENSIONS.some((d) => d === dim) ? (["dashboard", "revenue"] as const) : (["dashboard"] as const)));
    if (!stats.isDimension(dim)) fail(400, `Unknown dimension "${dim}"`);
    const q = await statsQuery(c, c.get("site"));
    const sort = c.req.query("sort") as "visitors" | "revenue" | "conversion_rate" | "completions" | undefined;
    const rows = await stats.breakdown(c.get("rt").db, q, dim, { limit: Number(c.req.query("limit") || 10), sort, hideEmails: hidesPeople(c), goalVisitors: !c.get("isPublic") });
    return send(c, { range: rangeInfo(q), currency: q.site.currency, dimension: dim, ...(c.get("isPublic") ? {} : goalNote(q, dim)), rows }, { purchaseConversion: dim !== "goal" });
  });

  /** New against returning visitors, and visitors and purchases by weekday and hour. */
  app.get("/timing", async (c) => {
    shared(c, "dashboard");
    const q = await statsQuery(c, c.get("site"));
    return send(c, { range: rangeInfo(q), currency: q.site.currency, ...(await timingReport(c.get("rt").db, q)) }, { purchaseConversion: true });
  });

  app.get("/goals/:goal/properties", async (c) => {
    shared(c, "dashboard");
    const q = await statsQuery(c, c.get("site"));
    const properties = await stats.goalProperties(c.get("rt").db, q, asShown(c, c.req.param("goal")) ?? "");
    return c.json({ range: rangeInfo(q), properties: hidesPeople(c) ? impersonal(properties) : properties });
  });

  /** Lightweight "visitors online" counter for the dashboard header. */
  app.get("/live", async (c) => {
    shared(c, "dashboard");
    const row = await c
      .get("rt")
      .db.first<{ visitors: number }>("SELECT COUNT(DISTINCT visitor_id) AS visitors FROM sessions WHERE site_id = ? AND last_seen_at > ?", [
        c.get("site").id,
        Date.now() - stats.REALTIME_WINDOW,
      ]);
    return c.json({ visitors: Number(row?.visitors ?? 0) });
  });

  app.get("/realtime", async (c) => {
    shared(c, "realtime");
    const data = await stats.realtime(c.get("rt").db, c.get("site"), Date.now(), { revenue: c.get("canSeeRevenue") });
    if (c.get("isPublic")) {
      data.sessions = data.sessions.map((s) => scrub({ ...s, id: null }));
      // Event names are goal/outbound labels the public feed shows, so only drop the identifiers.
      data.events = data.events.map(({ channel: _channel, ...e }) => ({ ...e, visitor_id: null, session_id: null }));
      // Which of them came from ads is for members.
      data.payments = data.payments.map(({ channel: _channel, ...p }) => scrub(p));
    }
    return send(c, { currency: c.get("site").currency, ...data });
  });

  app.get("/visitors", async (c) => {
    if (!showsVisitors(c)) fail(403, "Visitor details are not available on public dashboards");
    shared(c, "visitors");
    // Listing only the visitors who paid would list the customers.
    if (c.req.query("customers") === "1") requireRevenue(c);
    const q = await statsQuery(c, c.get("site"));
    const rows = await stats.listVisitors(c.get("rt").db, q, {
      search: c.req.query("search") || undefined,
      customersOnly: c.req.query("customers") === "1",
      goal: c.req.query("goal") || null,
      limit: Number(c.req.query("limit") || 50),
      offset: Number(c.req.query("offset") || 0),
    });
    return send(c, { range: rangeInfo(q, c.req.query("customers") === "1" ? "payments" : "visits"), currency: q.site.currency, visitors: rows });
  });

  app.get("/visitors/:visitorId", async (c) => {
    if (!showsVisitors(c)) fail(403, "Visitor details are not available on public dashboards");
    shared(c, "visitors");
    const profile = await stats.visitorProfile(c.get("rt").db, c.get("site"), c.req.param("visitorId"), { revenue: c.get("canSeeRevenue") });
    if (!profile) fail(404, "Visitor not found");
    return send(c, { currency: c.get("site").currency, ...profile });
  });

  // Payments, lifetime value and MRR are revenue as a whole: refused to viewers who can't see revenue.
  app.get("/payments", async (c) => {
    shared(c, "revenue");
    requireRevenue(c);
    const q = await statsQuery(c, c.get("site"));
    let rows = await stats.listPayments(c.get("rt").db, q, {
      limit: Number(c.req.query("limit") || 50),
      offset: Number(c.req.query("offset") || 0),
    });
    if (c.get("isPublic")) rows = rows.map((r) => scrub(r));
    return c.json({ range: rangeInfo(q, "payments"), currency: q.site.currency, payments: rows });
  });

  app.get("/ltv", async (c) => {
    shared(c, "revenue");
    requireRevenue(c);
    const q = await statsQuery(c, c.get("site"));
    const group = (c.req.query("group") ?? "source") as "source" | "channel" | "country" | "utm_campaign";
    return c.json({ range: rangeInfo(q, "payments"), currency: q.site.currency, rows: await stats.customerLtv(c.get("rt").db, q, group) });
  });

  app.get("/mrr", async (c) => {
    shared(c, "mrr");
    requireRevenue(c);
    const q = await statsQuery(c, c.get("site"));
    const report = await mrrReport(c.get("rt").db, q);
    return c.json({ range: rangeInfo(q, "payments"), currency: q.site.currency, interval: q.range.interval, ...report });
  });

  /** "Revenue traced". Members only: it's about how the checkout is set up. */
  app.get("/traced", async (c) => {
    if (c.get("isPublic")) fail(403, "This public dashboard doesn't share this.");
    requireRevenue(c);
    const q = await statsQuery(c, c.get("site"));
    return c.json({ range: rangeInfo(q, "payments"), currency: q.site.currency, ...(await tracedRevenue(c.get("rt").db, q)) });
  });

  /** App installs by source. Members only. */
  app.get("/installs", async (c) => {
    if (c.get("isPublic")) fail(403, "This public dashboard doesn't share this.");
    const q = await statsQuery(c, c.get("site"));
    return send(c, { range: rangeInfo(q, "payments"), currency: q.site.currency, ...(await installReport(c.get("rt").db, q, installGroup(c.req.query("group")))) });
  });

  app.get("/crawlers", async (c) => {
    shared(c, "crawlers");
    const q = await statsQuery(c, c.get("site"));
    const report = await crawlerReport(c.get("rt").db, q, { timezone: c.get("site").timezone, category: c.req.query("category") });
    return send(c, { range: rangeInfo({ ...q, filters: [] }), currency: q.site.currency, ...report });
  });

  // Apart from the report, so sorting the table doesn't read all of it again.
  app.get("/crawlers/pages", async (c) => {
    shared(c, "crawlers");
    const q = await statsQuery(c, c.get("site"));
    const report = await aiPages(c.get("rt").db, q, {
      timezone: c.get("site").timezone,
      sort: c.req.query("page_sort"),
      unvisited: c.req.query("unvisited") === "1",
      limit: Number(c.req.query("limit")) || undefined,
    });
    return send(c, { currency: q.site.currency, ...report });
  });

  app.get("/social", async (c) => {
    shared(c, "social");
    const q = await statsQuery(c, c.get("site"));
    const report = await socialReport(c.get("rt").db, q, { platform: c.req.query("platform"), limit: Number(c.req.query("limit")) || undefined });
    return send(c, { range: rangeInfo(q, "visits"), currency: q.site.currency, ...report });
  });

  // How slow a website is isn't something a share link was made to show: only a demo instance's has this one and the next.
  app.get("/speed", async (c) => {
    shared(c, "speed");
    const q = await statsQuery(c, c.get("site"));
    const report = await speedReport(c.get("rt").db, q, { timezone: c.get("site").timezone, device: c.req.query("device"), limit: Number(c.req.query("limit")) || undefined });
    return send(c, { range: rangeInfo(q), currency: q.site.currency, ...report });
  });

  app.get("/health", async (c) => {
    shared(c, "health");
    const site = c.get("site");
    return c.json({ currency: site.currency, ...(await healthReport(c.get("rt").db, site, { revenue: c.get("canSeeRevenue"), errors: c.get("isPublic") ? sharedErrorAccess(!!c.get("rt").config.demoMode) : errorAccess(c.get("role"), site, !!c.get("apiKey")), checksOff: c.get("rt").config.siteChecksOff, jobsWait: c.get("rt").config.jobsWait, shared: c.get("isPublic") })) });
  });

  app.get("/search-keywords", async (c) => {
    shared(c, "dashboard");
    const q = await statsQuery(c, c.get("site"));
    const sort = c.req.query("sort");
    const report = await searchKeywords(c.get("rt").db, q, {
      limit: Number(c.req.query("limit") || 10),
      sort: sort === "revenue" || sort === "impressions" ? sort : "clicks",
      page: askedPage(asShown(c, c.req.query("page"))),
      hideEmails: hidesPeople(c),
    });
    return send(c, { range: rangeInfo(q, "payments"), currency: q.site.currency, ...report });
  });

  app.get("/profit", async (c) => {
    shared(c, "dashboard", "revenue");
    requireRevenue(c);
    if (!showsCosts(c)) fail(403, "This public dashboard doesn't share this.");
    const q = await statsQuery(c, c.get("site"));
    const report = await profitReport(c.get("rt").db, q, profitGroup(c.req.query("group")), { limit: Number(c.req.query("limit")) || undefined, installs: !c.get("isPublic") });
    return c.json({ range: rangeInfo(q, profitNotes(report.group)), currency: q.site.currency, ...report });
  });

  app.get("/failed-payments", async (c) => {
    shared(c, "revenue");
    requireRevenue(c);
    const q = await statsQuery(c, c.get("site"));
    const report = await failedReport(c.get("rt").db, q, failedGroup(c.req.query("group")), { limit: Number(c.req.query("limit")) || undefined });
    return c.json({ range: rangeInfo(q, "payments"), currency: q.site.currency, ...report });
  });

  app.get("/mrr/breakdown", async (c) => {
    shared(c, "mrr");
    requireRevenue(c);
    const q = await statsQuery(c, c.get("site"));
    const group = mrrGroup(c.req.query("group"));
    return c.json({ range: rangeInfo(q, "payments"), currency: q.site.currency, group, rows: await mrrBreakdown(c.get("rt").db, q, group) });
  });

  /** How many customers of each channel still pay after some months. On share links it's a part of the MRR tab. */
  app.get("/retention", async (c) => {
    shared(c, "mrr");
    requireRevenue(c);
    const q = await statsQuery(c, c.get("site"), { period: "all", ...c.req.query() });
    const report = await retentionReport(c.get("rt").db, q, retentionGroup(c.req.query("group")), { limit: Number(c.req.query("limit")) || undefined, costs: showsCosts(c) });
    return c.json({ range: rangeInfo(q, "payments"), currency: q.site.currency, ...report });
  });

  /** What a viewer of a link may know of tests on purchases, and of those on goals, which are on the Dashboard, like pages. */
  const testViewer = (c: Context<AppEnv>) => ({ revenue: c.get("canSeeRevenue"), dashboard: sections(c).includes("dashboard") });

  app.get("/tests", async (c) => {
    shared(c, "tests");
    return c.json({ tests: await sharedTests(c.get("rt").db, c.get("site"), testViewer(c)) });
  });

  app.get("/tests/:testId", async (c) => {
    shared(c, "tests");
    return c.json((await sharedTest(c.get("rt").db, c.get("site"), c.req.param("testId"), testViewer(c))) ?? fail(404, "Test not found"));
  });

  // The Dashboard shows a funnel too.
  app.get("/funnels/:funnelId", async (c) => {
    shared(c, "funnels", "dashboard");
    const site = c.get("site");
    const row = await c
      .get("rt")
      .db.first<{ id: string; name: string; steps: string }>("SELECT id, name, steps FROM funnels WHERE id = ? AND site_id = ?", [
        c.req.param("funnelId"),
        site.id,
      ]);
    if (!row) fail(404, "Funnel not found");
    const q = await statsQuery(c, site);
    const steps = JSON.parse(row.steps) as stats.FunnelStep[];
    return send(c, { range: rangeInfo(q, "visits"), currency: site.currency, funnel: { id: row.id, name: row.name, steps }, results: await stats.funnelResults(c.get("rt").db, q, steps) });
  });

  /** For who builds a funnel. Its steps can ask about any page and goal, so share links don't have it. */
  app.post("/funnels/preview", async (c) => {
    if (c.get("isPublic")) fail(403, "This public dashboard doesn't share this.");
    const body = await readJson<{ steps?: stats.FunnelStep[] }>(c);
    const q = await statsQuery(c, c.get("site"));
    return send(c, { range: rangeInfo(q, "visits"), results: await stats.funnelResults(c.get("rt").db, q, Array.isArray(body.steps) ? body.steps : []) });
  });

  /** Whether an A/B test would give an answer, and after how long. `goal`: without it, a purchase. */
  app.get("/test-size", async (c) => {
    shared(c, "funnels");
    const ask = { goal: asShown(c, c.req.query("goal")), page: asShown(c, c.req.query("page")), improvement: c.req.query("improvement") };
    return c.json(await testSizeAnswer(c.get("rt").db, c.get("site"), ask, { revenue: c.get("canSeeRevenue"), isPublic: c.get("isPublic") }));
  });

  app.get("/notes", async (c) => {
    shared(c, "dashboard");
    const q = await statsQuery(c, c.get("site"));
    return c.json({ notes: await stats.notesInRange(c.get("rt").db, q) });
  });

  /** Read when someone opens a note, so that the dashboard itself doesn't wait for it. */
  app.get("/notes/:noteId/effect", async (c) => {
    shared(c, "dashboard");
    const site = c.get("site");
    const effect = await noteEffect(c.get("rt").db, site, c.req.param("noteId"), { revenue: c.get("canSeeRevenue") });
    if (!effect) fail(404, "Note not found");
    return send(c, { currency: site.currency, ...effect });
  });

  /** The goals of the last year, to pick from: in the visitor filter, funnels, alerts and the #1 KPI. */
  app.get("/goal-names", async (c) => {
    shared(c, "dashboard", "visitors");
    return c.json({ goals: goalsShown(c, await stats.goalNames(c.get("rt").db, c.get("site"))) });
  });

  app.get("/meta", async (c) => {
    const site = c.get("site");
    const db = c.get("rt").db;
    const tabs = sections(c);
    const has = (...t: ShareSection[]) => t.some((x) => tabs.includes(x));
    const replay = replaySettings(site.settings);
    const [funnels, goals, imports, searchConsole, crawlers, social, installs, costs] = await Promise.all([
      db.all<{ id: string; name: string; steps: string }>("SELECT id, name, steps FROM funnels WHERE site_id = ? ORDER BY created_at ASC", [site.id]),
      // The dashboard asks for them where it lists them (below): on a cold D1, reading a year of goals would hold up every page.
      c.req.query("goals") === "0" ? [] : stats.goalNames(db, site),
      db.all<{ source: string; date_from: string; date_to: string }>(
        "SELECT source, date_from, date_to FROM imports WHERE site_id = ? AND status = 'done' ORDER BY date_from",
        [site.id],
      ),
      db.first<{ oldest: string | null }>("SELECT oldest FROM search_console WHERE site_id = ?", [site.id]),
      db.first("SELECT 1 AS found FROM crawler_stats WHERE site_id = ? LIMIT 1", [site.id]),
      hasSocialPosts(db, site.id),
      !c.get("isPublic") && hasInstalls(db, site.id),
      showsCosts(c) && hasCosts(db, site.id),
    ]);
    return c.json({
      site: {
        id: site.id,
        name: site.name,
        domain: site.domain,
        timezone: site.timezone,
        currency: site.currency,
        kpiGoal: has("dashboard") ? (site.settings.kpiGoal ?? null) : null,
        attribution: site.settings.attribution ?? "last_non_direct",
        created_at: site.created_at,
      },
      /** Whether this viewer sees revenue. When not, the server leaves it out of every response, and the dashboard hides it. */
      canSeeRevenue: c.get("canSeeRevenue"),
      // Funnels and goal names (with the #1 KPI above) only go to share links that show them (the Dashboard, the Funnels tab, the visitor filter).
      funnels: has("dashboard", "funnels") ? funnels.map((f) => ({ id: f.id, name: f.name, steps: JSON.parse(f.steps) })) : [],
      goals: has("dashboard", "visitors") ? goalsShown(c, goals) : [],
      /** Completed history imports: the dashboard says when a chart includes them, or leaves them out under filters. */
      imports,
      /** Whether Google Search Console is connected, so the dashboard shows search keywords. */
      searchConsole: !!searchConsole,
      /** Whether the website's server has reported crawler requests: shared dashboards only show the Crawlers page then. */
      crawlers: !!crawlers,
      /** Whether posts on X or Hacker News were found: shared dashboards only show the Social page then. */
      social,
      /** Whether an app of this website has reported installs. Members only. */
      installs,
      /** Whether there are costs this viewer may see, so the dashboard shows profit. */
      showCosts: costs,
      /** Whether this dashboard has the Visitors tab: always for members, on share links only on a demo instance. */
      visitors: showsVisitors(c) && has("visitors"),
      // Share links of a demo instance only: shared dashboards show these pages when the website uses them.
      ...(c.get("isPublic") && c.get("rt").config.demoMode ? { recordings: has("recordings") && replay.enabled, heatmaps: has("heatmaps") && replay.heatmaps, speed: has("speed") && !!site.settings.speed } : {}),
      /** The tabs this viewer has: all for members; on a share link, the ones its website shares. */
      sections: tabs,
    });
  });

  return app;
}
