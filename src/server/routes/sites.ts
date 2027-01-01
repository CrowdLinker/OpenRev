import { Hono } from "hono";
import { publicUrl, type AppEnv, type Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { isValidCurrency } from "../lib/currency";
import { sha256Hex } from "../lib/crypto";
import { randomId, randomToken, uuid } from "../lib/ids";
import { isValidTimezone, resolveRange } from "../lib/time";
import { publicHttpsUrl } from "../lib/net";
import { say } from "../lib/plain";
import { proxyAuthEnabled } from "../lib/proxy-auth";
import { REVENUE_ALERT, REVENUE_GRANT, REVENUE_HIDDEN, REVENUE_SHARE, withoutRevenue } from "../lib/revenue";
import { isEmail, sanitizeGoalName } from "../lib/validate";
import { getProvider, providerCatalog } from "../providers";
import type { ProviderConfig, ProviderField } from "../providers/types";
import { memberAlertScope, removeWithAlerts } from "../services/account-email";
import { asksBuyers } from "../../shared/forms";
import { getForm } from "../services/forms";
import { answerAlertProblem, BUYERS_ONLY, cleanAnswerAlert, leftOutJobs, takeLeftOut } from "../services/answer-alerts";
import { ALERT_CHANNELS, ALERT_SECRET_FIELDS, ALERT_TYPES, alertChanged, alertKeys, alertSecrets, CHANNEL_SECRET, invalidateAlerts, MASK, maskAlertConfig, notMembers, PAYMENT_ALERT_TYPES, REVENUE_ALERT_TYPES, sealAlertConfig, secretsAsText, sendTestAlert, TELEGRAM_TOKEN, type AlertChannel, type AlertRow, type AlertSecrets } from "../services/alerts";
import { archiveDeleteStatement } from "../services/archive";
import { createApiKey } from "../services/auth";
import { clearBadgeCache } from "../services/badge";
import { emailEnabled, escapeHtml, sendEmail } from "../services/email";
import { deleteOutdatedPictures } from "../services/heat-pictures";
import { handSiteId } from "../services/by-hand";
import { decryptConfig, encryptConfig, importPage, publicIntegration, type IntegrationRow } from "../services/integrations";
import { lastLeftOut } from "../services/products";
import { withProduct } from "../providers/products";
import { addressProblem, checkWebhook, connectWithKey, deleteOneKeyStatements, disconnect, isStale, lastSeen, managedOf, OneKeyError, removeKey, removeWithWebhooks } from "../services/one-key";
import { KeyError } from "../providers/one-key";
import { lockAdAccounts, resyncAdStatements } from "../services/ads";
import { EXPORT_KINDS, tableSource, type ExportKind } from "../services/export";
import { deleteErrors } from "../services/page-errors";
import { recomputeRevenue } from "../services/payments";
import { deleteDrafts } from "../services/rollups";
import { recomputeCosts } from "../services/costs";
import { resyncStatements } from "../services/search-console";
import {
  claimInvite,
  effectiveAccess,
  findInvite,
  getMemberRole,
  getSite,
  INVALID_INVITE,
  invalidateSite,
  inviteForAnotherEmail,
  isValidDomain,
  joinStatement,
  normalizeAppId,
  normalizeDomain,
  parseSettings,
  parseSite,
  proxySitesFor,
  roleAtLeast,
  seesRevenue,
  DEFAULT_SECTIONS,
  SHARE_SECTIONS,
  type AccessProfile,
  type AttributionModel,
  type Role,
  type ShareSection,
  type Site,
  type SiteSettings,
} from "../services/sites";
import { deleteRefusal } from "../services/setup";
import { updateSpeedRates } from "../services/speed";
import { ignoreProblem } from "../services/health";
import { stopSiteChecks } from "../services/health-check";
import { stopUptime, watchedPath } from "../services/uptime";
import { lastTestPayments } from "../services/test-payments";
import * as stats from "../services/stats";
import { exportRange, rawFromNote, sendExport } from "./export";
import { fail, optionalText, readJson, requireUser, siteForUser, stringList } from "./helpers";
import { adRoutes } from "./ads";
import { costRoutes } from "./costs";
import { importRoutes } from "./imports";
import { deleteSiteRecordings } from "../services/replay";
import { heatmapRoutes } from "./heatmaps";
import { eraseRoute } from "./erase";
import { formRoutes } from "./forms";
import { testRoutes } from "./tests";
import { replayRoutes } from "./replay";
import { publicNumberRoutes } from "./public-numbers";
import { otherProducts, saveConnection } from "../services/public-numbers";
import { sellerReportRoutes } from "./seller-reports";
import { shareLinkRoutes } from "./share-links";
import { searchConsoleRoutes } from "./search-console";
import { installRoutes } from "./installs";
import { socialRoutes } from "./social";
import { deleteTests } from "../services/tests";
import { statsRoutes } from "./stats";

/** Email recipients per alert: each delivery is one send through the operator's email account per recipient. */
const MAX_ALERT_RECIPIENTS = 10;
/** Deliveries of one alert in 10 minutes after which "Send test" waits. */
const TEST_ALERTS_PER_10_MIN = 5;

const ROLES: Role[] = ["owner", "admin", "viewer"];

/** With proxy sign-in: what tells members of the proxy and its owners and admins apart. */
type ProxyProfile = { is_admin: unknown; external_id?: unknown; proxy_role?: string | null; proxy_revenue?: unknown };
const PROXY_ADMIN = "This person is an owner or admin in the sign-in proxy, so they own every website. Change their role there.";
const isProxyAdmin = (u: ProxyProfile) => Number(u.is_admin) === 1 && (u.proxy_role === "owner" || u.proxy_role === "admin");
/** Whether anyone is an instance admin, an owner of every website: then a website can do without an owner of its own. */
const hasInstanceAdmin = async (db: Database) => !!(await db.first("SELECT id FROM users WHERE is_admin = 1 LIMIT 1"));

// Each invitation can send an email through the operator's Resend account or SMTP server. 20 an hour per member is
// plenty to invite a whole team in one sitting, and caps what a compromised or malicious admin account can send
// through the instance (at most 480 emails a day) before it eats the provider's quota or the sender's reputation.
// Counted in the database, not per process: Workers isolates and serverless instances each have their own memory, so
// a per-process count lets requests spread over them send far more. Deleting invitations doesn't give sends back.
export const INVITES_PER_HOUR = 20;

/**
 * Takes one of the member's invitations for the last hour, or returns false when they're used up. The count and the
 * insert are one statement, run after locking the member's row, so invitations created at once can't all see a free
 * slot (Postgres runs them one after another on that lock; SQLite and D1 write one statement at a time anyway).
 */
async function reserveInvite(db: Database, userId: string, now: number): Promise<boolean> {
  const [, inserted] = await db.batch([
    { sql: "UPDATE users SET name = name WHERE id = ?", params: [userId] },
    {
      sql: `INSERT INTO invite_sends (id, user_id, ts)
            SELECT ?, ?, CAST(? AS BIGINT) FROM (SELECT COUNT(*) AS n FROM invite_sends WHERE user_id = ? AND ts > ?) c WHERE c.n < ?`,
      params: [uuid(), userId, now, userId, now - 3_600_000, INVITES_PER_HOUR],
    },
  ]);
  return inserted.changes > 0;
}

/** Both kinds of errors were written for the person who reads them. Anything else is a fault of ours. */
function oneKeyFail(err: unknown): never {
  if (err instanceof OneKeyError) fail(err.status, err.message);
  if (err instanceof KeyError) fail(400, err.message);
  throw err;
}

export function siteRoutes() {
  const app = new Hono<AppEnv>();

  app.get("/providers", (c) => c.json({ providers: providerCatalog() }));

  // ---- list & create ---------------------------------------------------------

  app.get("/sites", async (c) => {
    const user = requireUser(c);
    const rt = c.get("rt");
    const db = rt.db;
    // Instance admins see every website, as an owner where they aren't a member. With proxy sign-in, so do members
    // of the proxy, as viewers (effectiveAccess).
    const rows = proxyAuthEnabled(rt.config)
      ? (await proxySitesFor(db, user.id, "s.*")).map(({ row, access }) => ({ ...row, role: access.role, can_see_revenue: access.canSeeRevenue ? 1 : 0 }))
      : await db.all<Record<string, unknown>>(
          user.is_admin
            ? `SELECT s.*, COALESCE(m.role, 'owner') AS role, m.can_see_revenue FROM sites s LEFT JOIN site_members m ON m.site_id = s.id AND m.user_id = ? ORDER BY s.created_at ASC`
            : `SELECT s.*, m.role, m.can_see_revenue FROM sites s JOIN site_members m ON m.site_id = s.id AND m.user_id = ? ORDER BY s.created_at ASC`,
          [user.id],
        );
    const sites = await Promise.all(
      rows.map(async (row) => {
        const site = parseSite(row as never);
        const canSeeRevenue = seesRevenue(row.role as string, row.can_see_revenue);
        const range = resolveRange(site.timezone, { period: "7d" });
        const q = { site, range, filters: [], revenue: canSeeRevenue };
        const [series, realtime] = await Promise.all([
          stats.timeseries(db, q, "day"),
          db.first<{ v: number }>("SELECT COUNT(DISTINCT visitor_id) AS v FROM sessions WHERE site_id = ? AND last_seen_at > ?", [site.id, Date.now() - stats.REALTIME_WINDOW]),
        ]);
        const summary = {
          id: site.id,
          name: site.name,
          domain: site.domain,
          currency: site.currency,
          timezone: site.timezone,
          role: row.role,
          canSeeRevenue,
          visitors: series.reduce((a, p) => a + p.visitors, 0),
          revenue: series.reduce((a, p) => a + p.revenue, 0),
          online: Number(realtime?.v ?? 0),
          series: series.map((p) => ({ date: p.date, visitors: p.visitors, revenue: p.revenue })),
        };
        return canSeeRevenue ? summary : withoutRevenue(summary);
      }),
    );
    return c.json({ sites });
  });

  app.post("/sites", async (c) => {
    const user = requireUser(c);
    const db = c.get("rt").db;
    const body = await readJson<{ domain?: string; name?: string; timezone?: string; currency?: string }>(c);
    const domain = typeof body.domain === "string" ? normalizeDomain(body.domain) : "";
    if (!isValidDomain(domain)) fail(400, "Please enter a valid domain, like example.com");
    const timezone = body.timezone && isValidTimezone(body.timezone) ? body.timezone : "UTC";
    const currency = body.currency && isValidCurrency(body.currency) ? body.currency.toUpperCase() : "USD";
    const id = randomId(12);
    const now = Date.now();
    await db.batch([
      {
        sql: "INSERT INTO sites (id, domain, name, timezone, currency, settings, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: [id, domain, optionalText(body.name) || domain, timezone, currency, JSON.stringify({ attribution: "last_non_direct" }), user.id, now],
      },
      { sql: "INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, 'owner', 1, ?)", params: [id, user.id, now] },
    ]);
    return c.json({ site: await getSite(db, id) });
  });

  // ---- single site -------------------------------------------------------------

  /**
   * A website as a member sees it. A share link that shows revenue is a way to read revenue, so members who can't see
   * revenue don't get its token (they still see that one exists).
   */
  const memberSite = (site: Site, canSeeRevenue: boolean) =>
    canSeeRevenue || site.settings.hideRevenue || !site.share_token ? site : { ...site, share_token: null, share_link_hidden: true };

  app.get("/sites/:siteId", async (c) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"));
    return c.json({ site: memberSite(site, canSeeRevenue), role, canSeeRevenue });
  });

  app.patch("/sites/:siteId", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const body = await readJson<{
      name?: string;
      domain?: string;
      timezone?: string;
      currency?: string;
      settings?: Partial<SiteSettings>;
    }>(c);
    const updates: Record<string, string> = {};
    if (body.name !== undefined) updates.name = String(body.name).trim().slice(0, 100) || site.domain;
    if (body.domain !== undefined) {
      const d = normalizeDomain(body.domain);
      if (!isValidDomain(d)) fail(400, "Invalid domain");
      updates.domain = d;
    }
    if (body.timezone !== undefined) {
      if (!isValidTimezone(body.timezone)) fail(400, "Invalid timezone");
      updates.timezone = body.timezone;
    }
    let currencyChanged = false;
    if (body.currency !== undefined) {
      if (!isValidCurrency(body.currency)) fail(400, "Invalid currency");
      updates.currency = body.currency.toUpperCase();
      currencyChanged = updates.currency !== site.currency;
    }
    // Settings are rebuilt from the stored value, so a change saved meanwhile (by another request, or while this
    // request's body was arriving) isn't overwritten with an old copy, and Hide revenue and the tabs are checked against what's stored.
    const settingsFrom = (current: SiteSettings): string => {
      const s = body.settings!;
      const next: SiteSettings = { ...current };
      if (s.allowedHostnames !== undefined) next.allowedHostnames = stringList(s.allowedHostnames).map(normalizeDomain).filter(isValidDomain);
      if (s.appIds !== undefined) {
        const ids = stringList(s.appIds);
        const bad = ids.find((x) => !normalizeAppId(x));
        if (bad) fail(400, `"${bad}" isn't an app id. Use the iOS bundle id or Android package name, like com.example.app`);
        next.appIds = [...new Set(ids.map((x) => normalizeAppId(x)!))].slice(0, 20);
      }
      if (s.excludedIps !== undefined) next.excludedIps = stringList(s.excludedIps);
      if (s.excludedPaths !== undefined) {
        const paths = stringList(s.excludedPaths);
        if (paths.some((p) => p.length > 300)) fail(400, "Path patterns can be at most 300 characters");
        next.excludedPaths = paths;
      }
      if (s.excludedCountries !== undefined) next.excludedCountries = stringList(s.excludedCountries).map((x) => x.toUpperCase().slice(0, 2));
      if (s.excludedHostnames !== undefined) next.excludedHostnames = stringList(s.excludedHostnames).map((h) => h.toLowerCase().replace(/^www\./, ""));
      if (s.cookieless !== undefined) next.cookieless = !!s.cookieless;
      if (s.speed !== undefined) next.speed = !!s.speed;
      if (s.siteCheck && rt.config.siteChecksOff) fail(400, "Whoever runs this server has turned this off (SITE_CHECKS).");
      if (s.siteCheck !== undefined) next.siteCheck = !!s.siteCheck;
      if (s.uptime && rt.config.siteChecksOff) fail(400, "Whoever runs this server has turned this off (SITE_CHECKS).");
      if (s.uptime !== undefined) next.uptime = !!s.uptime;
      if (s.uptimePath !== undefined) next.uptimePath = watchedPath(s.uptimePath, (why) => fail(400, why));
      if (s.errors !== undefined) next.errors = !!s.errors;
      if (s.allowLocalhost !== undefined) next.allowLocalhost = !!s.allowLocalhost;
      if (s.countTestPayments !== undefined) next.countTestPayments = !!s.countTestPayments;
      if (s.hideSetup !== undefined) next.hideSetup = !!s.hideSetup;
      if (s.strictHostnames !== undefined) next.strictHostnames = !!s.strictHostnames;
      if (s.hideRevenue !== undefined) {
        // Unhiding publishes revenue on the share link: only members who can see it may do that.
        if (!s.hideRevenue && current.hideRevenue && !canSeeRevenue) fail(403, REVENUE_SHARE);
        next.hideRevenue = !!s.hideRevenue;
      }
      if (s.shareCosts !== undefined) {
        // Like revenue: only members who see costs may publish them.
        if (s.shareCosts && !current.shareCosts && !canSeeRevenue) fail(403, REVENUE_SHARE);
        next.shareCosts = !!s.shareCosts;
      }
      if (s.shareSections !== undefined) {
        const picked = stringList(s.shareSections, 20);
        const unknown = picked.find((x) => !(SHARE_SECTIONS as readonly string[]).includes(x));
        if (unknown) fail(400, `"${unknown}" isn't a dashboard tab`);
        if (!picked.length) fail(400, "Pick at least one tab for the public dashboard, or turn the link off");
        // Showing Revenue or MRR publishes revenue: only members who can see it may add them.
        const before: readonly string[] = current.shareSections ?? DEFAULT_SECTIONS;
        if (!canSeeRevenue && picked.some((x) => (x === "revenue" || x === "mrr") && !before.includes(x))) {
          fail(403, "Only members who can see revenue can add the Revenue or MRR tab to the public dashboard");
        }
        next.shareSections = SHARE_SECTIONS.filter((x) => picked.includes(x)) as ShareSection[];
      }
      if (s.kpiGoal !== undefined) next.kpiGoal = s.kpiGoal ? sanitizeGoalName(s.kpiGoal) : null;
      if (s.attribution !== undefined) {
        if (!["last_non_direct", "last_touch", "first_touch"].includes(s.attribution as string)) fail(400, "Invalid attribution model");
        next.attribution = s.attribution as AttributionModel;
      }
      return JSON.stringify(next);
    };
    const timezone = updates.timezone ?? null;
    const currency = updates.currency ?? null;
    let applied = false;
    for (let attempt = 0; attempt < 3 && !applied && (body.settings || Object.keys(updates).length); attempt++) {
      // Without settings in the body, the update needs no condition. With them, it applies only over the settings read.
      const stored = body.settings ? await rt.db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = ?", [site.id]) : null;
      if (body.settings && !stored) fail(404, "Website not found");
      const values: Record<string, string> = stored ? { ...updates, settings: settingsFrom(parseSettings(stored.settings)) } : updates;
      const cols = Object.keys(values);
      // A new timezone restarts the Search Console history in the same transaction. With the website's row locked
      // first, the reset runs only if the update below applies and changes the stored timezone (not the one read when
      // the request started).
      const changesTimezone: Statement = {
        sql: `EXISTS (SELECT 1 FROM sites WHERE id = ? AND timezone <> ?${stored ? " AND settings = ?" : ""})`,
        params: [site.id, timezone, ...(stored ? [stored.settings] : [])],
      };
      // Ad costs are stored in the website's days and currency, so a change of either reads them again.
      const changesAdCosts: Statement = {
        sql: `EXISTS (SELECT 1 FROM sites WHERE id = ? AND (timezone <> COALESCE(?, timezone) OR currency <> COALESCE(?, currency))${stored ? " AND settings = ?" : ""})`,
        params: [site.id, timezone, currency, ...(stored ? [stored.settings] : [])],
      };
      const results = await rt.db.batch([
        ...(timezone || currency ? [{ sql: "UPDATE sites SET timezone = timezone WHERE id = ?", params: [site.id] }] : []),
        ...(timezone ? resyncStatements(site.id, changesTimezone) : []),
        ...(timezone || currency ? resyncAdStatements(site.id, changesAdCosts) : []),
        {
          sql: `UPDATE sites SET ${cols.map((k) => `${k} = ?`).join(", ")} WHERE id = ?${stored ? " AND settings = ?" : ""}`,
          params: [...cols.map((k) => values[k]), site.id, ...(stored ? [stored.settings] : [])],
        },
      ]);
      // The last statement is the update: it applied if it matched the website (with a condition, over the settings
      // read). A save that changes the settings after it doesn't make it look failed.
      applied = (results.at(-1)?.changes ?? 0) > 0;
      if (!applied && !stored) fail(404, "Website not found");
    }
    if (body.settings && !applied) fail(409, "The settings changed while saving. Reload and try again.");
    invalidateSite(site.id);
    // The live badge follows the tabs the link shows. Every token is cleared: the link may have been created, with a new
    // token, after this request read the website.
    if (body.settings?.shareSections !== undefined) clearBadgeCache();
    const updated = (await getSite(rt.db, site.id))!;
    // What's excluded from now on mustn't be seen on a heatmap either.
    if (body.settings) await deleteOutdatedPictures(rt.db, updated);
    // How many visits to measure, so a busy website doesn't start with all of them.
    if (body.settings?.speed) await updateSpeedRates(rt.db, Date.now(), site.id);
    if ((body.settings?.siteCheck !== undefined && !body.settings.siteCheck) || updated.domain !== site.domain) await stopSiteChecks(rt.db, site.id);
    if ((body.settings?.uptime !== undefined && !updated.settings.uptime) || updated.domain !== site.domain || updated.settings.uptimePath !== site.settings.uptimePath) await stopUptime(rt.db, site.id, updated.domain !== site.domain);
    if (body.settings?.errors !== undefined && !updated.settings.errors) await rt.db.batch(deleteErrors(site.id));
    if (currencyChanged) {
      rt.waitUntil(recomputeRevenue(rt, updated).catch(() => {}));
      rt.waitUntil(recomputeCosts(rt, updated).catch(() => {}));
    }
    return c.json({ site: memberSite(updated, canSeeRevenue) });
  });

  app.delete("/sites/:siteId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "owner");
    const rt = c.get("rt");
    const left = await removeWithWebhooks(rt, site.id, () => rt.db.batch([...deleteSiteStatements(site.id, true), ...(rt.archive ? [archiveDeleteStatement(site.id)] : [])])).catch(oneKeyFail);
    invalidateSite(site.id);
    return c.json({ ok: true, webhooks_left: left });
  });

  app.post("/sites/:siteId/reset", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "owner");
    await c.get("rt").db.batch([...deleteSiteStatements(site.id, false), ...(c.get("rt").archive ? [archiveDeleteStatement(site.id)] : [])]);
    return c.json({ ok: true });
  });

  /** Installation check: has the tracker sent anything yet? */
  app.get("/sites/:siteId/verify", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"));
    const db = c.get("rt").db;
    const last = await db.first<{ ts: number; hostname: string; path: string }>(
      "SELECT ts, hostname, path FROM events WHERE site_id = ? ORDER BY ts DESC LIMIT 1",
      [site.id],
    );
    const count = await db.first<{ c: number }>("SELECT COUNT(*) AS c FROM events WHERE site_id = ?", [site.id]);
    // The events may all have been deleted since, and only their days' totals are left.
    const before = last ? null : await db.first("SELECT 1 AS found FROM rollup_days WHERE site_id = ? AND visits > 0 LIMIT 1", [site.id]);
    return c.json({ installed: !!last || !!before, lastEvent: last ? { ...last, ts: Number(last.ts) } : null, events: Number(count?.c ?? 0) });
  });

  app.post("/sites/:siteId/share", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const body = await readJson<{ enabled?: boolean; new_address?: boolean }>(c);
    const db = c.get("rt").db;
    let token: string | null = null;
    if (body.enabled) {
      // The address is written only while the stored one is still the one read here: a slower request would otherwise
      // bring back an address that was replaced or switched off meanwhile.
      for (let attempt = 0; ; attempt++) {
        const stored = await db.first<{ settings: string; share_token: string | null }>("SELECT settings, share_token FROM sites WHERE id = ?", [site.id]);
        if (!stored) fail(404, "Website not found");
        // A link that shows revenue publishes it, and its token reads it: only members who can see revenue get one. For
        // anyone else, the link is written only while the stored settings still hide revenue.
        if (!canSeeRevenue && !(JSON.parse(stored.settings || "{}") as SiteSettings).hideRevenue) fail(403, REVENUE_SHARE);
        token = (body.new_address === true ? null : stored.share_token) ?? randomId(20);
        const res = await db.run(`UPDATE sites SET share_token = ? WHERE id = ? AND COALESCE(share_token, '') = ?${canSeeRevenue ? "" : " AND settings = ?"}`, [
          token,
          site.id,
          stored.share_token ?? "",
          ...(canSeeRevenue ? [] : [stored.settings]),
        ]);
        if (res.changes > 0) break;
        if (attempt === 2) fail(409, "The settings changed while saving. Reload and try again.");
      }
    } else {
      await db.run("UPDATE sites SET share_token = NULL WHERE id = ?", [site.id]);
    }
    invalidateSite(site.id);
    // The live badge caches counts per token; drop them so an old address stops answering here at once. Every token is
    // cleared, as the link may have been created after this request read the website.
    if (token !== site.share_token) clearBadgeCache();
    // A link made later starts counting from zero.
    if (!token) await db.run("DELETE FROM share_opens WHERE site_id = ? AND link_id = ''", [site.id]);
    return c.json({ share_token: token, url: token ? `${publicUrl(c)}/share/${token}` : null });
  });

  // ---- stats -------------------------------------------------------------------

  const statsApp = statsRoutes();
  app.use("/sites/:siteId/stats/*", async (c, next) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!);
    c.set("site", site);
    c.set("role", role);
    c.set("isPublic", false);
    // Members follow their own "Can see revenue"; a share link's own choice doesn't apply here.
    c.set("canSeeRevenue", canSeeRevenue);
    await next();
  });
  app.route("/sites/:siteId/stats", statsApp);
  app.route("/sites/:siteId/imports", importRoutes());
  app.route("/sites/:siteId/search-console", searchConsoleRoutes());
  app.route("/sites/:siteId/social", socialRoutes());
  app.route("/sites/:siteId/replay", replayRoutes());
  app.route("/sites/:siteId/heatmaps", heatmapRoutes());
  app.route("/sites/:siteId/forms", formRoutes());
  app.route("/sites/:siteId/tests", testRoutes());
  app.post("/sites/:siteId/erase", async (c) => c.json(await eraseRoute(c, await siteForUser(c, c.req.param("siteId"), "admin"))));
  app.route("/sites/:siteId/costs", costRoutes());
  app.route("/sites/:siteId/installs", installRoutes());
  app.route("/sites/:siteId/ads", adRoutes());
  app.route("/sites/:siteId/reports", sellerReportRoutes());
  app.route("/sites/:siteId/public-numbers", publicNumberRoutes());
  app.route("/sites/:siteId/share-links", shareLinkRoutes());

  // ---- team -------------------------------------------------------------------

  app.get("/sites/:siteId/members", async (c) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"));
    const user = requireUser(c);
    const db = c.get("rt").db;
    if (proxyAuthEnabled(c.get("rt").config)) {
      // With proxy sign-in: everyone with a row here, and everyone the proxy has signed in (they see every website).
      // People join and leave in the proxy, so there are no invitations. `override`: a row here sets their role and
      // revenue on this website. `locked`: an owner or admin of the proxy, an owner of every website.
      type Row = ProxyProfile & { id: string; email: string; name: string | null; user_created_at: unknown; role: string | null; can_see_revenue: unknown; revenue_notice: unknown; created_at: unknown };
      const rows = await db.all<Row>(
        `SELECT u.id, u.email, u.name, u.is_admin, u.proxy_role, u.proxy_revenue, u.created_at AS user_created_at,
                m.role, m.can_see_revenue, m.revenue_notice, m.created_at
         FROM users u LEFT JOIN site_members m ON m.site_id = ? AND m.user_id = u.id
         WHERE m.user_id IS NOT NULL OR (u.external_id IS NOT NULL AND u.proxy_role IN ('owner', 'admin', 'member'))`,
        [site.id],
      );
      const members = rows
        .map((r) => {
          const access = effectiveAccess(r.role ? r : null, r as AccessProfile, true);
          return {
            id: r.id,
            email: r.email,
            name: r.name,
            role: access?.role ?? "viewer",
            can_see_revenue: access?.canSeeRevenue ?? false,
            created_at: r.created_at ?? r.user_created_at,
            proxy_role: r.proxy_role ?? null,
            override: !!r.role,
            locked: isProxyAdmin(r),
          };
        })
        .sort((a, b) => Number(a.created_at) - Number(b.created_at));
      const me = rows.find((m) => m.id === user.id);
      return c.json({
        members,
        invites: [],
        revenue_notice: roleAtLeast(role, "admin") && canSeeRevenue && Number(me?.revenue_notice) === 1,
        proxyAuth: true,
      });
    }
    const [members, invites] = await Promise.all([
      db.all<Record<string, unknown>>(
        "SELECT u.id, u.email, u.name, m.role, m.can_see_revenue, m.revenue_notice, m.created_at FROM site_members m JOIN users u ON u.id = m.user_id WHERE m.site_id = ? ORDER BY m.created_at ASC",
        [site.id],
      ),
      db.all("SELECT id, email, role, can_see_revenue, created_at, expires_at FROM invites WHERE site_id = ? AND expires_at > ? ORDER BY created_at DESC", [site.id, Date.now()]),
    ]);
    const me = members.find((m) => m.id === user.id);
    return c.json({
      members: members.map(({ revenue_notice: _notice, ...m }) => ({ ...m, can_see_revenue: seesRevenue(m.role as string, m.can_see_revenue) })),
      invites: invites.map((i) => ({ ...i, id: String(i.id).slice(0, 12), can_see_revenue: Number(i.can_see_revenue) === 1 })),
      // Shown once to the owners and admins of websites whose members lost revenue in the upgrade (migration 7), once
      // they can see revenue: only they can give it back.
      revenue_notice: roleAtLeast(role, "admin") && canSeeRevenue && Number(me?.revenue_notice) === 1,
    });
  });

  /** Dismisses the "revenue is now hidden from team members" notice, for the signed-in member. */
  app.delete("/sites/:siteId/revenue-notice", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"));
    const user = requireUser(c);
    await c.get("rt").db.run("UPDATE site_members SET revenue_notice = 0 WHERE site_id = ? AND user_id = ?", [site.id, user.id]);
    return c.json({ ok: true });
  });

  app.post("/sites/:siteId/invites", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const user = requireUser(c);
    const body = await readJson<{ email?: string; role?: Role; can_see_revenue?: boolean }>(c);
    if (body.can_see_revenue === true && !canSeeRevenue) fail(403, REVENUE_GRANT);
    const role: Role = body.role && ROLES.includes(body.role) && body.role !== "owner" ? body.role : "viewer";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!isEmail(email)) fail(400, "Enter the email address of the person you're inviting");
    if (!(await reserveInvite(rt.db, user.id, Date.now()))) fail(429, "You've created a lot of invitations in the last hour. Try again later.");
    // Everyone gets a link, even if an account with this email exists: account emails aren't verified,
    // so membership is only granted to whoever opens the link sent to that mailbox. The link only works for this
    // address (signing up with it, or accepting while signed in with it), so a forwarded link is no use to others.
    const token = randomToken(24);
    await rt.db.run("INSERT INTO invites (id, site_id, email, role, can_see_revenue, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      await sha256Hex(token),
      site.id,
      email,
      role,
      // New members don't see revenue unless whoever invites them ticks "Can see revenue".
      body.can_see_revenue === true ? 1 : 0,
      user.id,
      Date.now(),
      Date.now() + 14 * 86_400_000,
    ]);
    const url = `${publicUrl(c)}/invite/${token}`;
    // The link is always returned so admins can copy it, e.g. when strict mail policies block the email.
    let emailed = false;
    let emailError: string | undefined;
    if (emailEnabled(rt)) {
      // For whoever gets this, all of it comes from a stranger.
      const inviter = say`${user.name || user.email}`;
      const website = say`${site.domain}`;
      try {
        await sendEmail(rt, {
          to: email,
          subject: say`You've been invited to ${site.name} on OpenRev`,
          html:
            `<p>${escapeHtml(inviter)} invited you to view analytics for <b>${escapeHtml(website)}</b> on OpenRev.</p>` +
            `<p><a href="${escapeHtml(url)}">Accept invitation →</a></p>` +
            `<p style="color:#888;font-size:12px">This invitation is for ${escapeHtml(email)} and expires in 14 days.</p>`,
          text: `${inviter} invited you to view analytics for ${website} on OpenRev.\n\nAccept the invitation: ${url}\n\nThis invitation is for ${email} and expires in 14 days.`,
        });
        emailed = true;
      } catch (err) {
        // Shown to the admin next to the link, so a misconfigured mail server doesn't fail silently.
        emailError = (err as Error).message;
        console.error("[openrev] invitation email failed:", emailError);
      }
    }
    return c.json({ url, email, emailed, ...(emailError ? { emailError } : {}) });
  });

  app.delete("/sites/:siteId/invites/:inviteId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    // The list gives the first 12 characters of each id (the whole id is the invitation link). Anything shorter, such
    // as "%", which is empty once the wildcards are out, would match many invitations, or all of them.
    const prefix = c.req.param("inviteId").replace(/[%_\\]/g, "");
    if (prefix.length < 12) fail(400, "Unknown invitation");
    await c.get("rt").db.run("DELETE FROM invites WHERE site_id = ? AND id LIKE ?", [site.id, prefix + "%"]);
    return c.json({ ok: true });
  });

  /** Changes a member's role, or "Can see revenue" (`can_see_revenue`). Owners and admins can change roles; only those
   * who can see revenue themselves can change who sees it, so an admin without it can't grant it to anyone, themselves
   * included. */
  app.patch("/sites/:siteId/members/:userId", async (c) => {
    const { site, role: myRole, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const body = await readJson<{ role?: Role; can_see_revenue?: boolean }>(c);
    if (body.role === undefined && typeof body.can_see_revenue !== "boolean") fail(400, "Nothing to change");
    if (typeof body.can_see_revenue === "boolean" && !canSeeRevenue) fail(403, REVENUE_GRANT);
    if (body.role !== undefined && !ROLES.includes(body.role)) fail(400, "Invalid role");
    if (body.role === "owner" && myRole !== "owner") fail(403, "Only owners can grant the owner role");
    const rt = c.get("rt");
    const db = rt.db;
    const target = c.req.param("userId");
    const proxy = proxyAuthEnabled(rt.config);
    let current = await getMemberRole(db, site.id, target);
    // With proxy sign-in, a member of the proxy without a row here is a viewer: the change gives them a row.
    const addRow: Statement[] = [];
    if (proxy) {
      const who = await db.first<ProxyProfile>("SELECT is_admin, external_id, proxy_role, proxy_revenue FROM users WHERE id = ?", [target]);
      if (who && isProxyAdmin(who)) fail(400, PROXY_ADMIN);
      if (!current && who?.external_id && who.proxy_role === "member") {
        current = "viewer";
        // Only while they're still a member: a removal that lands after the read above leaves no row behind.
        addRow.push({
          sql: `INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at)
                SELECT ?, id, 'viewer', proxy_revenue, CAST(? AS BIGINT) FROM users WHERE id = ? AND external_id IS NOT NULL AND proxy_role = 'member'
                ON CONFLICT (site_id, user_id) DO NOTHING`,
          params: [site.id, Date.now(), target],
        });
      }
    }
    if (!current) fail(404, "Member not found");
    const role = body.role ?? current;
    if (current === "owner" && role !== "owner") {
      if (myRole !== "owner") fail(403, "Only owners can change an owner's role");
      const owners = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM site_members WHERE site_id = ? AND role = 'owner'", [site.id]);
      if (Number(owners?.n ?? 0) <= 1 && !(proxy && (await hasInstanceAdmin(db)))) fail(400, "A website needs at least one owner");
    }
    // Owners always see revenue. An owner who becomes an admin or viewer keeps it until someone turns it off.
    if (role === "owner" && body.can_see_revenue === false) fail(400, "Owners always see revenue");
    const revenue = role === "owner" ? true : body.can_see_revenue;
    await db.batch([
      ...addRow,
      { sql: "UPDATE site_members SET role = ? WHERE site_id = ? AND user_id = ?", params: [role, site.id, target] },
      ...(revenue === undefined ? [] : [{ sql: "UPDATE site_members SET can_see_revenue = ? WHERE site_id = ? AND user_id = ?", params: [revenue ? 1 : 0, site.id, target] }]),
      // A member who loses "Can see revenue" can't pass it on through their pending invitations either.
      ...(revenue === false ? [{ sql: "UPDATE invites SET can_see_revenue = 0 WHERE site_id = ? AND created_by = ?", params: [site.id, target] }] : []),
      // A member who can no longer invite loses the invitation links they created.
      ...(roleAtLeast(role, "admin") ? [] : [{ sql: "DELETE FROM invites WHERE site_id = ? AND created_by = ?", params: [site.id, target] }]),
    ]);
    return c.json({ ok: true });
  });

  app.delete("/sites/:siteId/members/:userId", async (c) => {
    const user = requireUser(c);
    const target = c.req.param("userId");
    const { site, role: myRole, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), target === user.id ? "viewer" : "admin");
    const rt = c.get("rt");
    const db = rt.db;
    // With proxy sign-in, removing a member of the proxy puts them back to the default: a viewer, revenue as the proxy says.
    const proxy = proxyAuthEnabled(rt.config);
    if (proxy) {
      const who = await db.first<ProxyProfile>("SELECT is_admin, external_id, proxy_role, proxy_revenue FROM users WHERE id = ?", [target]);
      if (who && isProxyAdmin(who)) fail(400, PROXY_ADMIN);
    }
    const owners = await db.all<{ user_id: string }>("SELECT user_id FROM site_members WHERE site_id = ? AND role = 'owner'", [site.id]);
    if (target !== user.id && myRole !== "owner" && owners.some((o) => o.user_id === target)) fail(403, "Only owners can remove an owner");
    if (owners.length === 1 && owners[0].user_id === target && !(proxy && (await hasInstanceAdmin(db)))) fail(400, "A website needs at least one owner");
    // That default can come with revenue the row hides: only those who see revenue can hand it out (as with PATCH), on
    // their own row too. Checked by the delete itself, so a sync that turns the default's revenue on meanwhile can't
    // slip through. Their invitations go only with the row.
    const guard = proxy && !canSeeRevenue;
    const removal = [
      {
        sql: `DELETE FROM site_members WHERE site_id = ? AND user_id = ?${guard ? " AND (role = 'owner' OR can_see_revenue = 1 OR NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND proxy_role = 'member' AND proxy_revenue = 1))" : ""}`,
        params: [site.id, target, ...(guard ? [target] : [])],
      },
      {
        sql: `DELETE FROM invites WHERE site_id = ? AND created_by = ?${guard ? " AND NOT EXISTS (SELECT 1 FROM site_members WHERE site_id = ? AND user_id = ?)" : ""}`,
        params: [site.id, target, ...(guard ? [site.id, target] : [])],
      },
      // Their connected assistants lose the website for good: someone added back has to allow it again.
      {
        sql: `DELETE FROM assistant_sites WHERE site_id = ? AND assistant_id IN (SELECT id FROM assistants WHERE user_id = ?)${proxy ? " AND NOT EXISTS (SELECT 1 FROM site_members WHERE site_id = ? AND user_id = ?) AND NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND proxy_role IS NOT NULL)" : ""}`,
        params: [site.id, target, ...(proxy ? [site.id, target, target] : [])],
      },
    ];
    if (proxy) {
      // They still see the website, so their address stays in its email alerts.
      // Takes the account's row first, as allowing an assistant does (services/assistants.ts).
      const [, removed] = await db.batch([{ sql: "UPDATE users SET password_hash = password_hash WHERE id = ?", params: [target] }, ...removal]);
      if (guard && !removed.changes && (await getMemberRole(db, site.id, target))) fail(403, REVENUE_GRANT);
    } else if (!(await removeWithAlerts(db, target, memberAlertScope(target, site.id), removal))) {
      fail(409, "The website's email alerts kept changing, so they weren't removed. Try again.");
    }
    return c.json({ ok: true });
  });

  // Invitations (accepting). The link holder sees the address it was sent to: the page shows it, read-only, as the
  // only address that can sign up or accept with it.
  app.get("/invites/:token", async (c) => {
    const db = c.get("rt").db;
    const invite = await findInvite(db, await sha256Hex(c.req.param("token")));
    if (!invite) fail(404, INVALID_INVITE);
    const site = await getSite(db, invite.site_id);
    return c.json({ site: site ? { name: site.name, domain: site.domain } : null, role: invite.role, email: invite.email });
  });

  app.post("/invites/:token/accept", async (c) => {
    const user = requireUser(c);
    const db = c.get("rt").db;
    const claim = await claimInvite(db, await sha256Hex(c.req.param("token")), user.email);
    if (!claim.ok) fail(claim.reason === "wrong_email" ? 403 : 404, claim.reason === "wrong_email" ? inviteForAnotherEmail(claim.invitedEmail, user.email) : INVALID_INVITE);
    const join = joinStatement(claim.invite, user.id);
    await db.run(join.sql, join.params);
    return c.json({ siteId: claim.invite.site_id });
  });

  // ---- API keys ------------------------------------------------------------------

  app.get("/sites/:siteId/keys", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const keys = await c.get("rt").db.all("SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE site_id = ? ORDER BY created_at DESC", [site.id]);
    return c.json({ keys });
  });

  app.post("/sites/:siteId/keys", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const user = requireUser(c);
    const body = await readJson<{ name?: string }>(c);
    return c.json(await createApiKey(c.get("rt").db, { userId: user.id, siteId: site.id, name: optionalText(body.name) || "API key" }));
  });

  app.delete("/sites/:siteId/keys/:keyId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    await c.get("rt").db.run("DELETE FROM api_keys WHERE id = ? AND site_id = ?", [c.req.param("keyId"), site.id]);
    return c.json({ ok: true });
  });

  // ---- revenue integrations ------------------------------------------------------------

  /** A submitted setting, trimmed and cleaned by its field ("" when empty). An invalid value is a 400 naming the field. */
  const settingValue = (f: ProviderField, v: unknown): string => {
    if (typeof v !== "string" || !v.trim()) return "";
    try {
      return f.normalize ? f.normalize(v.trim()) : v.trim();
    } catch (err) {
      fail(400, `${f.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  app.get("/sites/:siteId/integrations", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const rows = await rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? ORDER BY created_at ASC", [site.id]);
    const base = publicUrl(c);
    const tests = await lastTestPayments(rt, site.id);
    const integrations = await Promise.all(
      rows.map(async (r) => {
        const shown = await publicIntegration(rt, r, base);
        return { ...shown, last_test: tests.get(r.id) ?? null, left_out: canSeeRevenue ? await lastLeftOut(rt.db, r.id, shown.config.productIds) : null };
      }),
    );
    return c.json({ integrations, providers: providerCatalog(), address: { url: base, problem: addressProblem(base) } });
  });

  /** One key instead of a webhook by hand. With `integration_id`, repairs or changes that connection. */
  app.post("/sites/:siteId/integrations/one-key", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const body = await readJson<{ provider?: unknown; key?: unknown; integration_id?: unknown; name?: unknown; config?: Record<string, string> }>(c);
    const base = publicUrl(c);
    const provider = getProvider(optionalText(body.provider, "provider") ?? "");
    const options: Record<string, string> = {};
    for (const f of provider?.fields ?? []) {
      const v = provider?.oneKey?.options?.includes(f.key) && settingValue(f, body.config?.[f.key]);
      if (v) options[f.key] = v;
    }
    const { row, ...result } = await connectWithKey(rt, site, {
      provider: provider?.id ?? "",
      key: optionalText(body.key, "key"),
      integrationId: optionalText(body.integration_id, "connection"),
      name: optionalText(body.name),
      options,
      base,
    }).catch(oneKeyFail);
    return c.json({ integration: await publicIntegration(rt, row, base), ...result });
  });

  /** The account's products, to pick from by name: with a key that isn't saved yet, or else with a connection's own. */
  app.post("/sites/:siteId/integrations/products", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const body = await readJson<{ provider?: unknown; key?: unknown; integration_id?: unknown; config?: Record<string, string> }>(c);
    const id = optionalText(body.integration_id, "connection");
    const row = id ? await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [id, site.id]) : null;
    if (id && !row) fail(404, "Integration not found");
    const provider = getProvider(row?.provider ?? optionalText(body.provider, "provider") ?? "");
    if (!provider?.listProducts || !provider.oneKey) fail(400, "OpenRev can't list this provider's products. Paste their ids.");
    const key = optionalText(body.key, "key");
    const config: ProviderConfig = { ...(row ? await decryptConfig(rt, row) : null) };
    // Typed in by hand and not saved yet, such as the environment next to the key.
    for (const f of provider.fields) {
      const v = body.config?.[f.key];
      if (typeof v === "string" && f.key !== "productIds" && !v.startsWith("••••")) config[f.key] = settingValue(f, v);
    }
    if (key) Object.assign(config, (await provider.oneKey.read(key).catch(oneKeyFail)).config);
    if (!config[provider.oneKey.field]) fail(400, `OpenRev needs a key to list your products. Without one, paste their ids.`);
    return c.json(await provider.listProducts(config).catch(oneKeyFail));
  });

  /** Asks the provider how the webhook that OpenRev made is doing. */
  app.post("/sites/:siteId/integrations/:integrationId/check", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const id = c.req.param("integrationId");
    if (isStale(await lastSeen(rt.db, id))) await checkWebhook(rt, id, site.id);
    const row = await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [id, site.id]);
    if (!row) fail(404, "Integration not found");
    return c.json({ integration: await publicIntegration(rt, row, publicUrl(c)) });
  });

  app.delete("/sites/:siteId/integrations/:integrationId/key", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    return c.json({ integration: await publicIntegration(rt, await removeKey(rt, site, c.req.param("integrationId")).catch(oneKeyFail), publicUrl(c)) });
  });

  app.post("/sites/:siteId/integrations", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const body = await readJson<{ provider?: string; name?: string; config?: Record<string, string>; test_mode?: boolean }>(c);
    const provider = getProvider(body.provider ?? "");
    if (!provider) fail(400, "Unknown provider");
    const config: Record<string, string> = {};
    for (const f of provider.fields) {
      const v = settingValue(f, body.config?.[f.key]);
      if (v) config[f.key] = v;
      // URL tokens are generated for the user; signing secrets can be added after the webhook is registered
      // (most providers only reveal the secret once the endpoint URL exists).
      else if (f.key === "token") config[f.key] = randomToken(24);
      else if (f.required && !f.secret) fail(400, `${f.label} is required`);
    }
    if (config.productIds) await provider.checkProducts?.(config).catch(oneKeyFail);
    const id = randomId(24);
    await rt.db.run("INSERT INTO integrations (id, site_id, provider, name, config, enabled, created_at, test_mode) VALUES (?, ?, ?, ?, ?, 1, ?, ?)", [
      id,
      site.id,
      provider.id,
      optionalText(body.name) || provider.name,
      await encryptConfig(rt, config),
      Date.now(),
      body.test_mode ? 1 : 0,
    ]);
    const row = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [id]))!;
    return c.json({ integration: await publicIntegration(rt, row, publicUrl(c)) });
  });

  app.patch("/sites/:siteId/integrations/:integrationId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const row = await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [c.req.param("integrationId"), site.id]);
    if (!row) fail(404, "Integration not found");
    const provider = getProvider(row.provider);
    const body = await readJson<{ name?: string; enabled?: boolean; config?: Record<string, string>; test_mode?: boolean; add_product?: unknown }>(c);
    // Unreadable settings (OPENREV_SECRET changed) start empty, so re-entering the keys repairs the integration.
    const decrypted = await decryptConfig(rt, row);
    const config = { ...decrypted };
    const managed = managedOf(decrypted);
    const keyFields = managed && provider?.oneKey ? [provider.oneKey.field, ...(provider.oneKey.sets ?? [])] : [];
    if (body.config && provider) {
      for (const f of provider.fields) {
        const v = body.config[f.key];
        if (v === undefined) continue;
        // masked values coming back from the UI are left unchanged
        if (typeof v === "string" && v.startsWith("••••")) continue;
        const clean = settingValue(f, v);
        // The webhook that OpenRev made belongs to this key's account.
        if (keyFields.includes(f.key) && clean !== (config[f.key] ?? "")) fail(400, `OpenRev made this connection's webhook with its key. Use Change key or Remove key.`);
        if (clean) config[f.key] = clean;
        else delete config[f.key];
      }
    }
    // Added to the list as it is now, which someone else may have changed. Without one, every product counts already.
    const added = optionalText(body.add_product, "product");
    const products = provider?.fields.find((f) => f.key === "productIds");
    if (added && products && config.productIds) config.productIds = settingValue(products, withProduct(config.productIds, added));
    const keyField = provider?.oneKey?.field ?? "";
    if (config.productIds && (config.productIds !== decrypted?.productIds || config[keyField] !== decrypted?.[keyField])) await provider?.checkProducts?.(config).catch(oneKeyFail);
    // An error belongs to the settings it happened with. Once those change, the connection waits for its next event.
    const unchanged = decrypted && Object.keys({ ...decrypted, ...config }).every((key) => decrypted[key] === config[key]);
    const fixed = row.last_error !== null && !unchanged;
    // A key for test mode only ever gets test payments.
    const testMode = managed?.test || (body.test_mode ?? !!row.test_mode);
    const name = optionalText(body.name) || row.name;
    const enabled = body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0;
    // Only over the settings that were read (decrypting may have stored those anew). A webhook made meanwhile, with its
    // secret, must not get lost, and neither must it that its key is for test mode.
    const read = await rt.db.first<{ config: string }>("SELECT config FROM integrations WHERE id = ?", [row.id]);
    const same = read && (read.config === row.config || JSON.stringify(await decryptConfig(rt, { id: row.id, config: read.config })) === JSON.stringify(decrypted));
    // Otherwise the status isn't written, so a webhook that lands during this request keeps its own.
    const next = !same || unchanged ? read?.config : await encryptConfig(rt, config);
    const saved = same
      ? await saveConnection(
          rt.db,
          {
            sql: `UPDATE integrations SET name = ?, enabled = ?, test_mode = ?, config = ?${fixed ? ", last_error = NULL, last_event_at = NULL" : ""} WHERE id = ? AND config = ?`,
            params: [name, enabled, testMode ? 1 : 0, next!, row.id, read.config],
          },
          row,
          next!,
          otherProducts(config, decrypted),
        )
      : null;
    if (!saved?.changes) fail(409, "This connection was changed meanwhile. Reload the page and try again.");
    const updated = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [row.id]))!;
    return c.json({ integration: await publicIntegration(rt, updated, publicUrl(c)) });
  });

  app.delete("/sites/:siteId/integrations/:integrationId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    // Set when OpenRev made a webhook at the provider and couldn't delete it.
    return c.json({ ok: true, webhook_left: await disconnect(c.get("rt"), site, c.req.param("integrationId")).catch(oneKeyFail) });
  });

  /** Imports one page of past payments. The dashboard calls this repeatedly until `nextCursor` is null. */
  app.post("/sites/:siteId/integrations/:integrationId/import", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const row = await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [c.req.param("integrationId"), site.id]);
    if (!row) fail(404, "Integration not found");
    const body = await readJson<{ cursor?: string | null }>(c);
    try {
      const page = await importPage(rt, row, body.cursor ?? null);
      // How many payments came in is a payment count: admins without "Can see revenue" only get the cursor.
      return c.json(canSeeRevenue ? page : { nextCursor: page.nextCursor });
    } catch (err) {
      fail(400, err instanceof Error ? err.message : String(err));
    }
  });

  // ---- funnels -------------------------------------------------------------------

  const cleanSteps = (steps: unknown) => {
    if (!Array.isArray(steps) || steps.length < 1) fail(400, "A funnel needs at least one step");
    return (steps as stats.FunnelStep[]).slice(0, 10).map((s) => {
      const type = ["page", "goal", "payment"].includes(s.type) ? s.type : "page";
      const value = type === "payment" ? undefined : String(s.value ?? "").trim().slice(0, 300);
      if (type !== "payment" && !value) fail(400, "Every funnel step needs a value");
      return {
        type,
        value,
        match: s.match && ["equals", "contains", "starts_with"].includes(s.match) ? s.match : "equals",
        label: s.label ? String(s.label).slice(0, 100) : undefined,
      } as stats.FunnelStep;
    });
  };

  app.get("/sites/:siteId/funnels", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"));
    const rows = await c.get("rt").db.all<{ id: string; name: string; steps: string; created_at: number }>(
      "SELECT * FROM funnels WHERE site_id = ? ORDER BY created_at ASC",
      [site.id],
    );
    return c.json({ funnels: rows.map((r) => ({ id: r.id, name: r.name, steps: JSON.parse(r.steps), created_at: r.created_at })) });
  });

  app.post("/sites/:siteId/funnels", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const body = await readJson<{ name?: string; steps?: unknown }>(c);
    const id = uuid();
    const steps = cleanSteps(body.steps);
    await c.get("rt").db.run("INSERT INTO funnels (id, site_id, name, steps, created_at) VALUES (?, ?, ?, ?, ?)", [
      id,
      site.id,
      optionalText(body.name)?.slice(0, 100) || "Funnel",
      JSON.stringify(steps),
      Date.now(),
    ]);
    return c.json({ funnel: { id, name: body.name || "Funnel", steps } });
  });

  app.patch("/sites/:siteId/funnels/:funnelId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const body = await readJson<{ name?: string; steps?: unknown }>(c);
    const steps = body.steps ? JSON.stringify(cleanSteps(body.steps)) : null;
    await c.get("rt").db.run("UPDATE funnels SET name = COALESCE(?, name), steps = COALESCE(?, steps) WHERE id = ? AND site_id = ?", [
      optionalText(body.name)?.slice(0, 100) || null,
      steps,
      c.req.param("funnelId"),
      site.id,
    ]);
    return c.json({ ok: true });
  });

  app.delete("/sites/:siteId/funnels/:funnelId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    await c.get("rt").db.run("DELETE FROM funnels WHERE id = ? AND site_id = ?", [c.req.param("funnelId"), site.id]);
    return c.json({ ok: true });
  });

  // ---- notes (chart annotations) ------------------------------------------------------

  app.post("/sites/:siteId/notes", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const user = requireUser(c);
    const body = await readJson<{ ts?: number; date?: string; text?: string; url?: string }>(c);
    const text = body.text?.trim();
    if (!text) fail(400, "Note text is required");
    let ts = Number(body.ts);
    if (!Number.isFinite(ts) && body.date) ts = resolveRange(site.timezone, { from: body.date, to: body.date }).from;
    if (!Number.isFinite(ts)) ts = Date.now();
    const id = uuid();
    await c.get("rt").db.run("INSERT INTO notes (id, site_id, ts, text, url, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      id,
      site.id,
      ts,
      text.slice(0, 500),
      body.url?.trim().slice(0, 500) || null,
      user.id,
      Date.now(),
    ]);
    return c.json({ note: { id, ts, text, url: body.url ?? null } });
  });

  app.get("/sites/:siteId/notes", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"));
    const notes = await c.get("rt").db.all("SELECT id, ts, text, url, created_at FROM notes WHERE site_id = ? ORDER BY ts DESC LIMIT 500", [site.id]);
    return c.json({ notes });
  });

  app.delete("/sites/:siteId/notes/:noteId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    await c.get("rt").db.run("DELETE FROM notes WHERE id = ? AND site_id = ?", [c.req.param("noteId"), site.id]);
    return c.json({ ok: true });
  });

  // ---- Site Health -------------------------------------------------------------------------

  app.post("/sites/:siteId/health/ignore", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const body = await readJson(c);
    if (typeof body.kind !== "string" || typeof body.target !== "string") fail(400, "kind and target are required");
    if (!(await ignoreProblem(c.get("rt").db, site.id, { kind: body.kind, target: body.target, ignored: body.ignored !== false, revenue: canSeeRevenue }))) fail(404, "That problem is over, or doesn't exist");
    return c.json({ ok: true });
  });

  // ---- alerts ----------------------------------------------------------------------------

  // Destination URLs and bot tokens are write-only: every admin of the website sees the alerts, and anyone who has a
  // webhook URL or bot token can post to that channel as OpenRev.
  // A listing passes one `keys` for all its alerts, so the generated key is read at most once.
  const publicAlert = async (rt: Runtime, a: AlertRow, keys = alertKeys(rt)) => ({
    ...a,
    enabled: !!a.enabled,
    config: await maskAlertConfig(rt, JSON.parse(a.config || "{}"), keys),
  });

  app.get("/sites/:siteId/alerts", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const db = c.get("rt").db;
    const [alerts, history] = await Promise.all([
      db.all<AlertRow>("SELECT * FROM alerts WHERE site_id = ? ORDER BY created_at ASC", [site.id]),
      db.all<Record<string, unknown>>("SELECT * FROM alert_history WHERE site_id = ? ORDER BY ts DESC LIMIT 50", [site.id]),
    ]);
    // Payment alerts are logged with their amount, and alerts about answers from buyers tell how many there are: without
    // revenue, the history only keeps the other alerts.
    const others = new Set(alerts.filter((a) => !PAYMENT_ALERT_TYPES.includes(a.type) && !(a.type === "answer" && needsRevenue(a.type, JSON.parse(a.config || "{}")))).map((a) => a.id));
    const keys = alertKeys(c.get("rt"));
    return c.json({
      alerts: await Promise.all(alerts.map((a) => publicAlert(c.get("rt"), a, keys))),
      history: canSeeRevenue ? history : history.filter((h) => others.has(String(h.alert_id))),
      emailEnabled: emailEnabled(c.get("rt")),
    });
  });

  /** An alert being changed, as stored: its channel, its config, and its secrets as `alertSecrets` reads them. */
  type StoredAlert = { channel: string; config: Record<string, unknown>; secrets: AlertSecrets };

  const cleanAlert = (body: Record<string, unknown>, stored?: StoredAlert) => {
    const type = String(body.type ?? "");
    const channel = String(body.channel ?? "");
    if (!(ALERT_TYPES as readonly string[]).includes(type)) fail(400, "Invalid alert type");
    if (!(ALERT_CHANNELS as readonly string[]).includes(channel)) fail(400, "Invalid channel");
    // Secrets that earlier versions took as arrays are kept as their text (see secretText).
    const existing = stored && secretsAsText(stored.config);
    const cfg = { ...(existing ?? {}), ...((body.config as Record<string, unknown>) ?? {}) } as Record<string, unknown>;
    // A secret left out, or sent back exactly as the dashboard got it (masked), keeps the stored one. Any other value
    // with the mask in it is an edited mask, not a destination: it's refused rather than saved or ignored.
    const full = (k: string) => (k === "url" ? "Enter the full URL" : "Enter the full bot token");
    const kept = new Set<string>();
    for (const k of ALERT_SECRET_FIELDS) {
      const v = cfg[k];
      // Earlier versions only checked the field the channel uses, so another one may hold anything: it's left as it is.
      if (existing && v === existing[k] && typeof v !== "string") continue;
      // Only text is encrypted and masked: anything else sent (an array would pass the URL check as its text) is
      // refused, whatever the channel.
      if (v !== undefined && v !== null && typeof v !== "string") fail(400, k === "url" ? "Enter the URL as text" : "Enter the bot token as text");
      if (typeof v !== "string") continue;
      const saved = stored?.secrets[k];
      if (existing && v === existing[k]) kept.add(k);
      else if (existing && saved && v === saved.masked) {
        cfg[k] = existing[k];
        kept.add(k);
      } else if (existing && v === MASK && existing[k] !== undefined && existing[k] !== null && typeof existing[k] !== "string") {
        // A value that isn't text, which an earlier version saved in a field the channel didn't use, is listed as the
        // bare mask. Sent back, it's left as it is.
        cfg[k] = existing[k];
        kept.add(k);
      } else if (v.includes(MASK)) fail(400, full(k));
    }
    // The secret this channel sends with. A kept one was checked when it was saved, for the channel it was saved with,
    // and a URL is checked again before every send. On another channel, its stored value is checked like a new one.
    const field = CHANNEL_SECRET[channel as AlertChannel];
    let value: unknown = field ? cfg[field] : undefined;
    let check = true;
    if (field && kept.has(field)) {
      if (stored?.channel === channel) check = false;
      else {
        value = stored?.secrets[field]?.value;
        if (!value) fail(400, full(field));
      }
    }
    if (field === "url" && check && !publicHttpsUrl(value)) fail(400, "A public https:// URL is required");
    if (channel === "telegram" && (!cfg.botToken || !cfg.chatId)) fail(400, "Telegram needs a bot token and a chat id");
    if (field === "botToken" && check && !TELEGRAM_TOKEN.test(String(value))) fail(400, "That doesn't look like a Telegram bot token");
    if (channel === "email") {
      const to = String(cfg.email ?? "").split(",").map((e) => e.trim());
      if (!to.every((e) => isEmail(e))) fail(400, "Enter valid email addresses");
      if (to.length > MAX_ALERT_RECIPIENTS) fail(400, `Up to ${MAX_ALERT_RECIPIENTS} email addresses per alert`);
    }
    if (type === "goal") {
      const g = sanitizeGoalName(cfg.goal);
      if (!g) fail(400, "Pick the goal to watch");
      cfg.goal = g;
    }
    // Whether it may have answers from buyers is decided where it's saved.
    return { type, channel, config: type === "answer" ? { ...cleanAnswerAlert(cfg), buyers: existing?.buyers === true } : cfg };
  };

  const recipientsOf = (config: Record<string, unknown>) => String(config.email ?? "").split(",").map((e) => e.trim()).filter(Boolean);

  /** With ALERT_EMAILS_MEMBERS_ONLY, new recipients must be able to see the website. Saved ones aren't refused again. */
  const checkRecipients = async (rt: Runtime, siteId: string, alert: { channel: unknown; config: Record<string, unknown> }, saved: string[] = []) => {
    if (!rt.config.alertEmailsMembersOnly || alert.channel !== "email") return;
    const before = new Set(saved.map((e) => e.toLowerCase()));
    const unknown = await notMembers(rt, siteId, recipientsOf(alert.config).filter((e) => !before.has(e.toLowerCase())));
    if (unknown.length) fail(400, `Email alerts only go to people who can see this website. Add them as members first: ${unknown.join(", ")}`);
  };

  /** An alert that only members who can see revenue may change: it sends revenue, or tells who is a customer. */
  const needsRevenue = (type: string, config: Record<string, unknown>): string | null =>
    REVENUE_ALERT_TYPES.includes(type) ? REVENUE_ALERT : type === "answer" && config.buyers === true ? "This alert also has answers from buyers. Only members who can see revenue can change or test it" : null;

  /**
   * What an alert about answers watches has to exist, when it's picked. A form can be deleted later: the alert can still
   * be paused, and changed otherwise. But not by who can't see revenue, once only buyers see the form.
   */
  const checkAnswers = async (rt: Runtime, siteId: string, a: { type: string; config: Record<string, unknown> }, canSeeRevenue: boolean, saved: Record<string, unknown> = {}, pausing = false) => {
    if (a.type !== "answer") return;
    if (saved.form && ["form", "only", "question", "option"].every((k) => a.config[k] === saved[k])) {
      const form = canSeeRevenue || pausing ? null : await getForm(rt.db, siteId, String(saved.form));
      if (form && asksBuyers(form)) fail(400, BUYERS_ONLY);
      return;
    }
    const problem = await answerAlertProblem(rt.db, siteId, a.config, canSeeRevenue);
    if (problem) fail(400, problem);
  };

  // Payment alerts and digests send revenue wherever they're sent to, so only members who can see revenue set them up,
  // change or test them. Anyone who manages alerts can still delete them.
  app.post("/sites/:siteId/alerts", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const body = await readJson(c);
    const a = cleanAlert(body);
    if (!canSeeRevenue && REVENUE_ALERT_TYPES.includes(a.type)) fail(403, REVENUE_ALERT);
    const rt = c.get("rt");
    await checkRecipients(rt, site.id, a);
    await checkAnswers(rt, site.id, a, canSeeRevenue);
    if (a.type === "answer") a.config = { ...a.config, buyers: canSeeRevenue };
    const id = uuid();
    await rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)", [
      id,
      site.id,
      a.type,
      a.channel,
      JSON.stringify(await sealAlertConfig(rt, a.config)),
      Date.now(),
    ]);
    invalidateAlerts(site.id);
    const row = (await rt.db.first<AlertRow>("SELECT * FROM alerts WHERE id = ?", [id]))!;
    return c.json({ alert: await publicAlert(rt, row) });
  });

  app.patch("/sites/:siteId/alerts/:alertId", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const db = c.get("rt").db;
    const read = () => db.first<AlertRow>("SELECT * FROM alerts WHERE id = ? AND site_id = ?", [c.req.param("alertId"), site.id]);
    let row = await read();
    if (!row) fail(404, "Alert not found");
    const body = await readJson(c);
    // An alert keeps its type: the delivery history is filtered by it for members without revenue.
    if (body.type !== undefined && body.type !== row.type) fail(400, "An alert's type can't be changed. Create a new alert instead.");
    // The change is applied to the stored alert and saved only if that hasn't changed since (a member's email change
    // moves their address in alerts meanwhile), so an old copy, with an old address, isn't written back.
    const keys = alertKeys(c.get("rt"));
    for (let attempt = 0; ; attempt++) {
      const config = JSON.parse(row.config || "{}") as Record<string, unknown>;
      const refused = canSeeRevenue ? null : needsRevenue(row.type, config);
      if (refused) fail(403, refused);
      const stored = { channel: row.channel, config, secrets: await alertSecrets(c.get("rt"), config, keys) };
      const a = cleanAlert({ channel: row.channel, ...body, type: row.type }, stored);
      await checkRecipients(c.get("rt"), site.id, a, row.channel === "email" ? recipientsOf(config) : []);
      await checkAnswers(c.get("rt"), site.id, a, canSeeRevenue, config, body.config === undefined);
      // Pausing someone's alert doesn't give it more. Saving what's in it does.
      if (a.type === "answer" && body.config !== undefined) a.config = { ...a.config, buyers: canSeeRevenue };
      const enabled = body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0;
      const res = await db.run("UPDATE alerts SET channel = ?, config = ?, enabled = ? WHERE id = ? AND channel = ? AND config = ? AND enabled = ?", [
        a.channel,
        JSON.stringify(await sealAlertConfig(c.get("rt"), a.config)),
        enabled,
        row.id,
        row.channel,
        row.config,
        row.enabled,
      ]);
      if (res.changes > 0) {
        const other = (k: "hour" | "frequency") => (config[k] ?? null) !== ((a.config as Record<string, unknown>)[k] ?? null);
        if (row.type === "digest" && (other("hour") || other("frequency") || (enabled && !row.enabled))) await alertChanged(db, row.id);
        break;
      }
      row = await read();
      if (!row) fail(404, "Alert not found");
      if (attempt === 2) fail(409, "This alert changed while saving. Reload and try again.");
    }
    invalidateAlerts(site.id);
    return c.json({ alert: await publicAlert(c.get("rt"), (await db.first<AlertRow>("SELECT * FROM alerts WHERE id = ?", [row.id]))!) });
  });

  app.delete("/sites/:siteId/alerts/:alertId", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const res = await c.get("rt").db.run("DELETE FROM alerts WHERE id = ? AND site_id = ?", [c.req.param("alertId"), site.id]);
    // The records of a digest's last scheduled send go with it.
    if (res.changes) {
      await c.get("rt").db.run("DELETE FROM jobs WHERE name IN (?, ?, ?)", ["digest", "digest-tried", "digest-changed"].map((k) => `${k}:${c.req.param("alertId")}`));
      await takeLeftOut(c.get("rt").db, leftOutJobs(c.req.param("alertId")));
    }
    invalidateAlerts(site.id);
    return c.json({ ok: true });
  });

  app.post("/sites/:siteId/alerts/:alertId/test", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rt = c.get("rt");
    const row = await rt.db.first<AlertRow>("SELECT * FROM alerts WHERE id = ? AND site_id = ?", [c.req.param("alertId"), site.id]);
    if (!row) fail(404, "Alert not found");
    const refused = canSeeRevenue ? null : needsRevenue(row.type, JSON.parse(row.config || "{}"));
    if (refused) fail(403, refused);
    // Every send, test or not, is logged: a few tests in 10 minutes is plenty, and the operator's email account and
    // the destination don't get flooded. A test takes its place in the log before it's sent.
    let sent: boolean;
    try {
      sent = await sendTestAlert(rt, row, site, TEST_ALERTS_PER_10_MIN, 600_000);
    } catch (err) {
      fail(400, err instanceof Error ? err.message : String(err));
    }
    if (!sent) fail(429, "This alert was sent several times in the last 10 minutes. Try again later.");
    return c.json({ ok: true });
  });

  // ---- data export ------------------------------------------------------------------------

  app.get("/sites/:siteId/export/:kind", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId"), "admin");
    const kind = c.req.param("kind");
    if (["payments", "failed_payments", "costs"].includes(kind) && !canSeeRevenue) fail(403, REVENUE_HIDDEN);
    if (!(EXPORT_KINDS as readonly string[]).includes(kind)) fail(404, "Unknown export");
    const range = exportRange(site, c.req.query("from"), c.req.query("to"));
    const days = `${range.fromDay ? `-from-${range.fromDay}` : ""}${range.toDay ? `-to-${range.toDay}` : ""}`;
    return sendExport(c, `openrev-${site.domain}-${kind}${days}`, (started) => tableSource(kind as ExportKind, site, range, started), kind === "sessions" || kind === "events" ? rawFromNote(site, range) : {});
  });

  return app;
}

export function deleteSiteStatements(siteId: string, includeSite: boolean): Statement[] {
  const analytics = ["events", "sessions", "visitors", "payments", "failed_payments", "failed_payment_days", "test_payments", "payment_links", "payment_refs", "customers", "checkout_refs", "imported_stats", "imports", "search_stats", "crawler_stats", "social_posts", "social_links", "replay_days", "heat_views", "heat_totals", "heat_days", "costs", "cost_versions", "ad_costs", "installs", "ad_postbacks", "form_answers", "form_responses", "form_days", "error_visits", "error_days", "uptime_days", "uptime_outages"];
  // A reset keeps the list of erased people: they stay out when payments are imported again. It keeps the forms too, and
  // deletes what was answered.
  const config = ["erased", "site_members", "invites", "api_keys", "assistant_sites", "integrations", "funnels", "notes", "alerts", "alert_history", "search_console", "social_config", "google_connections", "google_oauth_states", "seller_reports", "public_numbers", "share_links", "share_opens", "ad_accounts", "ad_names", "ad_tags", "install_settings", "forms"];
  analytics.push("speed_stats", "health_problems", "health_runs");
  const tables = includeSite ? [...analytics, ...config] : analytics;
  const out: Statement[] = [
    // First, so a day that's being added up right now isn't used (rollups.ts).
    { sql: "UPDATE sites SET rollup_version = ? WHERE id = ?", params: [randomId(), siteId] },
    lockAdAccounts(siteId),
    ...(includeSite ? deleteOneKeyStatements(siteId) : []),
    ...deleteTests(siteId, includeSite),
    { sql: "DELETE FROM import_chunks WHERE import_id IN (SELECT id FROM imports WHERE site_id = ?)", params: [siteId] },
    ...tables.map((t) => ({ sql: `DELETE FROM ${t} WHERE site_id = ?`, params: [siteId] })),
    // Their files are in object storage: the scheduled job deletes those, then the rows.
    ...deleteSiteRecordings(siteId),
    ...["rollup_days", "rollup_hours", "rollup_stats"].map((t) => ({ sql: `DELETE FROM ${t} WHERE site_id = ?`, params: [siteId] })),
    ...deleteDrafts(siteId),
    { sql: "DELETE FROM instance WHERE key IN (?, ?)", params: [`rollup-problem:${siteId}`, `delete-problem:${siteId}`] },
    { sql: "DELETE FROM sessions WHERE site_id = ?", params: [handSiteId(siteId)] },
    deleteRefusal(siteId),
  ];
  if (includeSite) out.push({ sql: "DELETE FROM sites WHERE id = ?", params: [siteId] });
  // A reset keeps the Search Console connection but syncs its history again.
  else {
    out.push({ sql: "UPDATE search_console SET oldest = NULL, newest = NULL, recent_synced_at = NULL WHERE site_id = ?", params: [siteId] });
    // Daily totals start over with the new data.
    out.push({ sql: "UPDATE sites SET rolled_until = NULL, raw_from = NULL WHERE id = ?", params: [siteId] });
    out.push(...resyncAdStatements(siteId));
    // Social monitoring stays set up and looks for posts again.
    out.push({ sql: "UPDATE social_config SET x_since_id = NULL, x_checked_at = NULL, x_users_checked_at = NULL, hn_checked_at = NULL WHERE site_id = ?", params: [siteId] });
  }
  return out;
}
