import { CLICK_ID_PARAMS, hashWithoutClickIds } from "../../shared/click-ids";
import type { Runtime } from "../context";
import type { Statement } from "../db/types";
import { isBot } from "../lib/bots";
import { sha256Hex } from "../lib/crypto";
import { normalizeGeo, type GeoInfo } from "../lib/geo";
import { isValidClientId, randomToken, uuid } from "../lib/ids";
import { adIds } from "../lib/ad-ids";
import { classify } from "../lib/referrers";
import { parseUserAgent, type UserAgentInfo } from "../lib/ua";
import { clampString, ipMatches, isEmail, matchPath, sanitizeGoalName, sanitizeProps } from "../lib/validate";
import { unnameErased, wasErased } from "./erase";
import { askAboutInstall, isRecorded, readInstall, type IncomingInstall } from "./installs";
import { notifyGoal } from "./notify";
import { adoptErrors, recordErrors } from "./page-errors";
import { attachVisitorToPayments, VISIT_EXISTS } from "./payments";
import { lateGoalStatements } from "./rollups";
import { recordSpeed } from "./speed";
import { appAllowed, getSiteCached, hostAllowed, siteHosts, type Site } from "./sites";
import { goalReached, joinSeen, recordSeen } from "./test-recording";
import { errorOnPage, mayBeGone } from "./test-page";

/** Avatar URLs are shown in the dashboard, so only keep plain https:// image links. */
function imageUrl(value: unknown): string | null {
  const url = clampString(value, 250);
  if (!url) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export const SESSION_TIMEOUT = 30 * 60 * 1000;

/** Payload sent by the tracking script (and accepted by the server-side events API). */
export interface IncomingEvent {
  type?: string;
  websiteId?: string;
  href?: string;
  referrer?: string | null;
  visitorId?: string | null;
  sessionId?: string | null;
  /** The HTTP status of the page the visitor loaded, when the browser tells it (type=pageview). */
  status?: unknown;
  /** goal name (type=goal) */
  name?: string;
  props?: Record<string, unknown>;
  screenWidth?: number;
  language?: string;
  /** engaged time on the current page in ms (type=engagement) */
  engagedMs?: number;
  /** destination URL (type=outbound) */
  url?: string;
  /** What each page measured (type=speed): services/speed.ts */
  pages?: unknown;
  /** What failed on the page, and how many more there were (type=errors): services/page-errors.ts */
  errors?: unknown;
  left?: unknown;
  // identify
  userId?: string;
  email?: string;
  image?: string;
  // payment hints
  provider?: string;
  ref?: string;
  /** hash-based routing: include location.hash in the path */
  hash?: boolean;
  /** They came back to a tab that was open: whatever brought them there did so before. */
  back?: boolean;
  /** Sent by the app SDKs with app://<app id>/<screen> URLs. */
  app?: { version?: unknown; os?: unknown; osVersion?: unknown; device?: unknown };
  /** Which tests they saw, and how many milliseconds ago (type=tests, tracker/tests.ts). */
  tests?: unknown;
  ago?: unknown;
  /** 1: the versions came too late to show one. */
  late?: unknown;
  /** The event's own id, from the app SDKs: they send an event again when no answer came back, and it counts once. */
  id?: string;
  /** From the app SDKs, once per install (type=install). */
  install?: IncomingInstall;
}

export interface RequestMeta {
  ip: string | null;
  /** The nearest peer's address, for rate limits. */
  peer?: string | null;
  userAgent: string;
  geo: GeoInfo | null;
  /** True for server-side API calls (skip bot and hostname checks). */
  trusted?: boolean;
  /** Do Not Track or Global Privacy Control. Only errors ask for it here: the other optional parts have their own requests. */
  optedOut?: boolean;
}

export type IngestResult = { ok: true; visitorId: string; sessionId: string } | { ok: false; reason: string };

const VALID_TYPES = new Set(["pageview", "goal", "engagement", "identify", "payment", "outbound", "consent", "install", "speed", "errors", "tests"]);

/** `isApp`: the app SDKs encode "?", "#" and "%" in a screen's name, as they aren't part of an address there. */
export function normalizePath(url: URL, includeHash: boolean, isApp = false): string {
  let path = url.pathname || "/";
  try {
    path = isApp ? decodeURIComponent(path) : decodeURI(path);
  } catch {
    /* keep encoded */
  }
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  if (includeHash && url.hash && url.hash.length > 1) path += hashWithoutClickIds(url.hash);
  return path.slice(0, 500);
}

/** The names a page has for the lists of pages of forms and tests. */
export function pathsOf(href: string): string[] {
  if (!URL.canParse(href)) return [];
  const url = new URL(href);
  const path = normalizePath(url, true);
  // A page in the hash counts with and without what comes after its "?", as in the browser (tracker/forms.ts).
  return [path, path.replace(/(#[^?]*)\?.*/, "$1"), normalizePath(url, false)];
}

/** Daily rotating salt for cookieless visitor ids. */
async function dailySalt(rt: Runtime, now: number): Promise<string> {
  const day = new Date(now).toISOString().slice(0, 10);
  const cached = saltCache.get(day);
  if (cached) return cached;
  let row = await rt.db.first<{ salt: string }>("SELECT salt FROM salts WHERE day = ?", [day]);
  if (!row) {
    await rt.db.run("INSERT INTO salts (day, salt) VALUES (?, ?) ON CONFLICT (day) DO NOTHING", [day, randomToken(16)]);
    row = await rt.db.first<{ salt: string }>("SELECT salt FROM salts WHERE day = ?", [day]);
  }
  const salt = row?.salt ?? day;
  saltCache.clear();
  saltCache.set(day, salt);
  return salt;
}
const saltCache = new Map<string, string>();

async function cookielessVisitorId(rt: Runtime, site: Site, meta: RequestMeta, now: number) {
  const salt = await dailySalt(rt, now);
  const hash = await sha256Hex(`${salt}|${site.id}|${site.domain}|${meta.ip ?? ""}|${meta.userAgent}`);
  return "h" + hash.slice(0, 31);
}

/** Device details the app SDKs report, in the shape the user agent parser returns. The app version is the "browser" version. */
function appClient(app: IncomingEvent["app"]): UserAgentInfo {
  const str = (v: unknown, n: number) => (typeof v === "string" || typeof v === "number" ? String(v).slice(0, n) : null);
  const platform = str(app?.os, 20)?.toLowerCase();
  const device = app?.device === "tablet" || app?.device === "desktop" ? app.device : platform === "macos" ? "desktop" : "mobile";
  const os =
    platform === "ios" ? (device === "tablet" ? "iPadOS" : "iOS") : platform === "android" ? "Android" : platform === "macos" ? "macOS" : (str(app?.os, 20) ?? "Unknown");
  return { browser: "App", browserVersion: str(app?.version, 20), os, osVersion: str(app?.osVersion, 20)?.split(".")[0] ?? null, device, inApp: null };
}

/** Whether the website's exclusion rules leave a request out. */
export function isExcluded(site: Site, hostname: string, path: string, meta: RequestMeta, country: string | null): boolean {
  const s = site.settings;
  if (meta.ip && s.excludedIps?.some((rule) => ipMatches(rule, meta.ip!))) return true;
  if (s.excludedHostnames?.some((h) => h.toLowerCase().trim().replace(/^www\./, "") === hostname)) return true;
  if (s.excludedPaths?.some((p) => p.trim() && matchPath(p.trim(), path))) return true;
  if (country && s.excludedCountries?.some((c) => c.toUpperCase() === country)) return true;
  return false;
}

/**
 * Consent mode (the `script.consent.js` build): the tracker runs cookieless until the visitor consents, then sends a
 * `consent` event with its new cookie visitor id and the session it's in. That session (its events, its checkout refs
 * and the payments attributed to it) moves from the cookieless visitor to the new one, so the visit isn't split in two.
 * It only moves when the session belongs to the cookieless id of this browser (same site, IP and user agent) on the
 * day the session started, today or yesterday: a session id alone can't claim someone else's visit. Earlier cookieless
 * sessions stay as they were; consent doesn't reach back.
 */
const IDENTITY_FIELDS = ["user_id", "name", "email", "image", "props"];

/**
 * Whether `owner` is the cookieless id of the browser that sent this, on the day its visit started: today or yesterday,
 * as a visit that began before UTC midnight belongs to yesterday's id.
 */
export async function isCookielessVisitor(rt: Runtime, site: Site, meta: RequestMeta, owner: string, startedAt: number, now: number): Promise<boolean> {
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  return (
    owner === (await cookielessVisitorId(rt, site, meta, now)) ||
    (day(startedAt) === day(now - 86_400_000) && owner === (await cookielessVisitorId(rt, site, meta, startedAt)))
  );
}

async function adoptConsentedVisitor(rt: Runtime, site: Site, body: IncomingEvent, meta: RequestMeta, now: number): Promise<IngestResult> {
  const visitorId = body.visitorId;
  const sessionId = body.sessionId;
  if (site.settings.cookieless || !isValidClientId(visitorId) || !isValidClientId(sessionId)) return { ok: false, reason: "invalid_consent" };
  const session = await rt.db.first<{ visitor_id: string; started_at: number }>("SELECT visitor_id, started_at FROM sessions WHERE id = ? AND site_id = ?", [
    sessionId,
    site.id,
  ]);
  if (!session || session.visitor_id === visitorId) return { ok: true, visitorId, sessionId };
  const owner = session.visitor_id;
  const startedAt = Number(session.started_at);
  if (!(await isCookielessVisitor(rt, site, meta, owner, startedAt, now))) return { ok: true, visitorId, sessionId };
  // Every update checks the owner, so if two consent requests race for the session only the first one moves anything.
  const counts = `UPDATE visitors SET sessions = (SELECT COUNT(*) FROM sessions s WHERE s.site_id = visitors.site_id AND s.visitor_id = visitors.id)
                  WHERE site_id = ? AND id IN (?, ?)`;
  await rt.db.batch([
    {
      sql: `INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, ?, ?, 0)
            ON CONFLICT (site_id, id) DO UPDATE SET last_seen = excluded.last_seen`,
      params: [site.id, visitorId, startedAt, now],
    },
    { sql: "UPDATE sessions SET visitor_id = ? WHERE id = ? AND site_id = ? AND visitor_id = ?", params: [visitorId, sessionId, site.id, owner] },
    { sql: "UPDATE events SET visitor_id = ? WHERE session_id = ? AND site_id = ? AND visitor_id = ?", params: [visitorId, sessionId, site.id, owner] },
    {
      sql: `UPDATE payments SET visitor_id = ? WHERE site_id = ? AND visitor_id = ?
            AND (first_session_id = ? OR last_session_id = ? OR touch_session_id = ?)`,
      params: [visitorId, site.id, owner, sessionId, sessionId, sessionId],
    },
    { sql: "UPDATE checkout_refs SET visitor_id = ? WHERE site_id = ? AND visitor_id = ? AND session_id = ?", params: [visitorId, site.id, owner, sessionId] },
    { sql: "UPDATE replay_recordings SET visitor_id = ? WHERE site_id = ? AND visitor_id = ? AND session_id = ?", params: [visitorId, site.id, owner, sessionId] },
    { sql: "UPDATE heat_views SET visitor_id = ? WHERE site_id = ? AND visitor_id = ? AND session_id = ?", params: [visitorId, site.id, owner, sessionId] },
    { sql: "UPDATE heat_pictures SET visitor_id = ? WHERE site_id = ? AND visitor_id = ? AND session_id = ?", params: [visitorId, site.id, owner, sessionId] },
    adoptErrors(site.id, sessionId, owner, visitorId),
    { sql: "UPDATE form_responses SET visitor_id = ? WHERE site_id = ? AND visitor_id = ? AND session_id = ?", params: [visitorId, site.id, owner, sessionId] },
    {
      // Customers whose payments just moved: their renewals belong to the consenting visitor too.
      sql: `UPDATE customers SET visitor_id = ? WHERE site_id = ? AND visitor_id = ? AND EXISTS (
              SELECT 1 FROM payments p WHERE p.site_id = customers.site_id AND p.provider = customers.provider
              AND p.customer_id = customers.customer_id AND p.visitor_id = ?)`,
      params: [visitorId, site.id, owner, visitorId],
    },
    {
      // What identify() stored on the cookieless visitor, where the consenting visitor has nothing yet.
      sql: `UPDATE visitors SET ${IDENTITY_FIELDS.map((f) => `${f} = COALESCE(${f}, (SELECT o.${f} FROM visitors o WHERE o.site_id = ? AND o.id = ?))`).join(", ")}
            WHERE site_id = ? AND id = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND site_id = ? AND visitor_id = ?)`,
      params: [...IDENTITY_FIELDS.flatMap(() => [site.id, owner]), site.id, visitorId, sessionId, site.id, visitorId],
    },
    ...joinSeen(site, visitorId),
    { sql: counts, params: [site.id, visitorId, owner] },
    {
      sql: `DELETE FROM visitors WHERE site_id = ? AND id = ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE site_id = ? AND visitor_id = ?)`,
      params: [site.id, owner, site.id, owner],
    },
  ]);
  return { ok: true, visitorId, sessionId };
}

/** When an event came in, and the id it's stored under. The same for each try, so that no event is stored twice. */
export interface Arrival {
  id: string;
  at: number;
}

export async function ingestEvent(rt: Runtime, body: IncomingEvent, meta: RequestMeta, arrival?: Arrival): Promise<IngestResult> {
  const type = body.type ?? "pageview";
  if (!VALID_TYPES.has(type)) return { ok: false, reason: "invalid_type" };
  if (typeof body.websiteId !== "string" || body.websiteId.length > 64) return { ok: false, reason: "missing_website_id" };

  const site = await getSiteCached(rt.db, body.websiteId);
  if (!site) return { ok: false, reason: "unknown_website" };
  // The app SDKs' requests carry the HTTP client's user agent (okhttp, CFNetwork), not a browser's.
  const isApp = typeof body.href === "string" && body.href.startsWith("app://");
  if (!meta.trusted && !isApp && isBot(meta.userAgent)) return { ok: false, reason: "bot" };

  let url: URL | null = null;
  if (body.href) {
    try {
      url = new URL(body.href);
    } catch {
      url = null;
    }
  }
  if (!url && !meta.trusted) return { ok: false, reason: "invalid_url" };
  if (url && url.protocol === "file:") url = new URL("http://localhost" + url.pathname);
  const hostname = url ? url.hostname.toLowerCase().replace(/^www\./, "") : site.domain;
  // No name is longer, and it's part of a key elsewhere.
  if (hostname.length > 253) return { ok: false, reason: "hostname_not_allowed" };
  if (url && !meta.trusted && !(isApp ? appAllowed(site, hostname) : hostAllowed(site, hostname))) {
    return { ok: false, reason: isApp ? "app_not_allowed" : "hostname_not_allowed" };
  }
  const path = url ? normalizePath(url, !!body.hash, isApp) : "/";

  const geo = normalizeGeo(meta.geo);
  // Page speed names its pages itself, and counts only those with a pageview: the page it's sent from doesn't matter.
  if (isExcluded(site, hostname, type === "speed" ? "" : path, meta, geo.country)) return { ok: false, reason: "excluded" };

  const now = arrival?.at ?? Date.now();
  const db = rt.db;

  if (type === "install" && !isApp) return { ok: false, reason: "not_an_app" };
  if (type === "speed") return recordSpeed(rt, site, body, now);
  if (type === "errors") {
    if (isApp || !url) return { ok: false, reason: "invalid_url" };
    return recordErrors(rt, site, body, { url, page: hostname === site.domain ? path : hostname + path, optedOut: meta.optedOut }, now);
  }
  if (type === "tests") {
    // Someone who asks not to be tracked still gets a version, but isn't counted.
    if (meta.optedOut) return { ok: false, reason: "opted_out" };
    // `late` is about pages that the browser changes. An app shows versions in its own code.
    return recordSeen(rt, site, body, { tests: body.tests, ago: body.ago, latePaths: body.late === 1 && !isApp ? pathsOf(String(body.href)) : [], app: isApp }, now);
  }
  if (type === "consent") return adoptConsentedVisitor(rt, site, body, meta, now);

  // ---- identity ----------------------------------------------------------
  let visitorId: string;
  if (!site.settings.cookieless && isValidClientId(body.visitorId)) visitorId = body.visitorId;
  else if (meta.trusted && isValidClientId(body.visitorId)) visitorId = body.visitorId;
  else visitorId = await cookielessVisitorId(rt, site, meta, now);

  let sessionId = isValidClientId(body.sessionId) ? body.sessionId : null;
  const eventId = isApp && isValidClientId(body.id) ? body.id : (arrival?.id ?? null);

  const lookup = await db.first<{ s_site: string | null; s_visitor: string | null; v_first: number | null; recent: string | null; seen: string | null }>(
    `SELECT
      (SELECT site_id FROM sessions WHERE id = ?) AS s_site,
      (SELECT visitor_id FROM sessions WHERE id = ?) AS s_visitor,
      (SELECT first_seen FROM visitors WHERE site_id = ? AND id = ?) AS v_first,
      (SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? AND last_seen_at > ? ORDER BY last_seen_at DESC LIMIT 1) AS recent,
      (SELECT id FROM events WHERE id = ?) AS seen`,
    [sessionId ?? "", sessionId ?? "", site.id, visitorId, site.id, visitorId, now - SESSION_TIMEOUT, eventId ?? ""],
  );
  // It's recorded already: the app sent it before and didn't get the answer, or an earlier try got this far (whileBusy).
  if (eventId && lookup?.seen) return { ok: true, visitorId, sessionId: sessionId ?? lookup.recent ?? "" };

  if (sessionId && lookup?.s_site && (lookup.s_site !== site.id || lookup.s_visitor !== visitorId)) {
    // Session id belongs to someone else (forged or collided): start a fresh one.
    sessionId = null;
  }
  if (!sessionId) sessionId = lookup?.recent ?? uuid();
  const sessionExists = !!(lookup?.s_site === site.id && lookup?.s_visitor === visitorId) || sessionId === lookup?.recent;
  const isNewVisitor = lookup?.v_first === null || lookup?.v_first === undefined;

  const statements: Statement[] = [];

  let install: Extract<Awaited<ReturnType<typeof readInstall>>, { known: false }> | null = null;
  if (type === "install") {
    const read = await readInstall(rt, site, body.install, { visitorId, isNewVisitor, appId: hostname, os: appClient(body.app).os, now });
    if ("reason" in read) return { ok: false, reason: read.reason };
    if (read.known) {
      if (read.move.length) await db.batch(read.move);
      return { ok: true, visitorId, sessionId };
    }
    install = read;
  }

  // Engagement pings only extend an existing session.
  if (type === "engagement") {
    if (!sessionExists) return { ok: true, visitorId, sessionId };
    const engaged = Math.max(0, Math.min(Number(body.engagedMs) || 0, SESSION_TIMEOUT));
    // The visitor's own row isn't touched: its last_seen moves once per session (below), and readers take the latest
    // session's last_seen_at. Each write here also rewrites index entries, which is most of D1's cost per pageview.
    statements.push({
      sql: "UPDATE sessions SET duration = duration + ?, last_seen_at = ? WHERE id = ? AND site_id = ?",
      params: [engaged, now, sessionId, site.id],
    });
    await db.batch(statements);
    return { ok: true, visitorId, sessionId };
  }

  // ---- session ------------------------------------------------------------
  const isPageview = type === "pageview";
  const isGoal = type === "goal";
  if (!sessionExists) {
    const params = url?.searchParams;
    const ua = isApp ? appClient(body.app) : parseUserAgent(meta.userAgent, Number(body.screenWidth) || null);
    const utm = {
      source: clampString(params?.get("utm_source"), 200),
      medium: clampString(params?.get("utm_medium"), 200),
      campaign: clampString(params?.get("utm_campaign"), 200),
      term: clampString(params?.get("utm_term"), 200),
      content: clampString(params?.get("utm_content"), 200),
    };
    const ref = clampString(params?.get("ref") || params?.get("via") || params?.get("source"), 200);
    const ad = adIds(params);
    const clickIds = CLICK_ID_PARAMS.filter((p) => params?.has(p));
    const attr = meta.trusted && !body.referrer
      ? classify({ utm, ref })
      : classify({ referrer: body.referrer, ownHosts: siteHosts(site), utm, clickIds, inApp: body.back ? null : ua.inApp, ref });
    statements.push({
      sql: `INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, duration, pageviews, goals, is_new,
              entry_page, exit_page, hostname, referrer, referrer_domain, source, channel,
              utm_source, utm_medium, utm_campaign, utm_term, utm_content, ref,
              country, region, city, latitude, longitude, browser, browser_version, os, os_version, device, language,
              ad_platform, campaign_id, ad_group_id, ad_id)
            VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET
              last_seen_at = excluded.last_seen_at,
              pageviews = sessions.pageviews + excluded.pageviews,
              goals = sessions.goals + excluded.goals,
              exit_page = CASE WHEN excluded.pageviews > 0 THEN excluded.exit_page ELSE sessions.exit_page END
            WHERE sessions.site_id = excluded.site_id`,
      params: [
        sessionId,
        site.id,
        visitorId,
        now,
        now,
        isPageview ? 1 : 0,
        isGoal ? 1 : 0,
        isNewVisitor ? 1 : 0,
        // An app can report its install before its first screen.
        isPageview || (!meta.trusted && type !== "install") ? path : null,
        isPageview ? path : null,
        hostname,
        attr.referrer,
        attr.referrerDomain,
        attr.source,
        attr.channel,
        utm.source,
        utm.medium,
        utm.campaign,
        utm.term,
        utm.content,
        ref,
        geo.country,
        geo.region,
        geo.city,
        geo.latitude,
        geo.longitude,
        ua.browser,
        ua.browserVersion,
        ua.os,
        ua.osVersion,
        ua.device,
        clampString(body.language, 20),
        ad.ad_platform,
        ad.campaign_id,
        ad.ad_group_id,
        ad.ad_id,
      ],
    });
    statements.push({
      sql: `INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, ?, ?, 1)
            ON CONFLICT (site_id, id) DO UPDATE SET last_seen = excluded.last_seen, sessions = visitors.sessions + 1`,
      params: [site.id, visitorId, now, now],
    });
  } else {
    statements.push({
      sql: `UPDATE sessions SET last_seen_at = ?, pageviews = pageviews + ?, goals = goals + ?,
              exit_page = CASE WHEN ? = 1 THEN ? ELSE exit_page END,
              entry_page = COALESCE(entry_page, ?)
            WHERE id = ? AND site_id = ?`,
      params: [now, isPageview ? 1 : 0, isGoal ? 1 : 0, isPageview ? 1 : 0, path, isPageview ? path : null, sessionId, site.id],
    });
    // visitors.last_seen only moves when a session starts (above); see the engagement case.
  }

  // ---- event ----------------------------------------------------------------
  let afterCommit: (() => Promise<unknown>) | null = null;
  switch (type) {
    case "pageview": {
      const status = isApp ? null : pageStatus(body.status);
      statements.push(eventInsert(site.id, sessionId, visitorId, now, "pageview", null, path, hostname, null, eventId, status));
      if (mayBeGone(site, path, status)) afterCommit = async () => rt.waitUntil(errorOnPage(rt, site, path, now).catch((err) => console.error("[openrev] looking at a test's second page failed:", err)));
      break;
    }
    case "goal": {
      const name = sanitizeGoalName(body.name);
      if (!name) return { ok: false, reason: "invalid_goal_name" };
      const props = sanitizeProps(body.props);
      statements.push(eventInsert(site.id, sessionId, visitorId, now, "goal", name, path, hostname, props, eventId), ...goalReached(site, { name, visitorId, sessionId, ts: now }));
      const sid = sessionId;
      afterCommit = async () => rt.waitUntil(notifyGoal(rt, site, name, visitorId, sid).catch(() => {}));
      break;
    }
    case "install": {
      const { insert, id, appleToken } = install!;
      statements.push(eventInsert(site.id, sessionId, visitorId, now, "install", null, path, hostname, null, eventId), insert(sessionId));
      if (appleToken) afterCommit = async () => rt.waitUntil(askAboutInstall(rt, site, { id, appleToken, ts: now }, meta.peer ?? meta.ip));
      break;
    }
    case "outbound": {
      // Without what follows `?` and `#`, as our script sends it: that can tell who someone is.
      const dest = clampString(typeof body.url === "string" ? body.url.split(/[?#]/, 1)[0] : null, 500);
      if (!dest) return { ok: false, reason: "missing_url" };
      statements.push(eventInsert(site.id, sessionId, visitorId, now, "outbound", dest, path, hostname, null, eventId));
      break;
    }
    case "identify": {
      const userId = clampString(body.userId, 200);
      if (!userId && !body.email) return { ok: false, reason: "missing_user_id" };
      const email = isEmail(body.email) ? body.email.toLowerCase() : isEmail(userId) ? userId!.toLowerCase() : null;
      // The visit counts, the name stays away.
      if (await wasErased(db, site.id, { visitorId, email, userId })) break;
      const existing = await db.first<{ props: string | null }>("SELECT props FROM visitors WHERE site_id = ? AND id = ?", [
        site.id,
        visitorId,
      ]);
      let mergedProps: Record<string, string> | null = null;
      const name = clampString(body.props?.name ?? (body as { name?: string }).name, 200);
      const custom = sanitizeProps(
        Object.fromEntries(
          Object.entries(body.props ?? {}).filter(([k]) => !["user_id", "name", "image", "email"].includes(k)),
        ),
      );
      if (custom || existing?.props) {
        mergedProps = { ...(existing?.props ? JSON.parse(existing.props) : {}), ...(custom ?? {}) };
      }
      statements.push({
        sql: `UPDATE visitors SET user_id = COALESCE(?, user_id), name = COALESCE(?, name), email = COALESCE(?, email),
                image = COALESCE(?, image), props = ? WHERE site_id = ? AND id = ?`,
        params: [
          userId,
          name,
          email,
          imageUrl(body.image ?? body.props?.image),
          mergedProps ? JSON.stringify(mergedProps) : null,
          site.id,
          visitorId,
        ],
      });
      afterCommit = async () => {
        try {
          if (email) await attachVisitorToPayments(rt, site, { visitorId, sessionId, email });
        } finally {
          await unnameErased(db, site.id, { visitorId, email, userId, name });
        }
      };
      break;
    }
    case "payment": {
      // Hint from the tracker: this visitor reached a checkout success page (or called openrev("payment", {email})).
      const ref = clampString(body.ref, 200);
      const email = isEmail(body.email) ? body.email.toLowerCase() : null;
      if (!ref && !email) return { ok: false, reason: "missing_ref" };
      if (await wasErased(db, site.id, { visitorId, email })) break;
      if (ref) {
        statements.push({
          sql: `INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at)
                SELECT ?, ?, ?, ?, CAST(? AS BIGINT) WHERE ${VISIT_EXISTS}
                ON CONFLICT (site_id, ref) DO NOTHING`,
          params: [site.id, ref, visitorId, sessionId, now, sessionId, site.id],
        });
      }
      if (email) {
        statements.push({
          sql: "UPDATE visitors SET email = COALESCE(email, ?) WHERE site_id = ? AND id = ?",
          params: [email, site.id, visitorId],
        });
      }
      afterCommit = async () => {
        try {
          await attachVisitorToPayments(rt, site, { visitorId, sessionId, ref, email });
        } finally {
          if (email) await unnameErased(db, site.id, { visitorId, email });
        }
      };
      break;
    }
  }

  try {
    await db.batch(statements);
  } catch (err) {
    // The same install twice at once: the other one was first, and this one changed nothing.
    if (install && (await isRecorded(db, site.id, install.id))) return { ok: true, visitorId, sessionId };
    throw err;
  }
  if (afterCommit) await afterCommit();
  return { ok: true, visitorId, sessionId };
}

const pageStatus = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 100 && v < 600 ? v : null);

function eventInsert(
  siteId: string,
  sessionId: string,
  visitorId: string,
  ts: number,
  type: string,
  name: string | null,
  path: string,
  hostname: string,
  props: Record<string, string> | null,
  id: string | null = null,
  status: number | null = null,
): Statement {
  return {
    sql: `INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path, hostname, props, status)
          SELECT ?, ?, ?, ?, CAST(? AS BIGINT), ?, ?, ?, ?, ?, CAST(? AS INTEGER) WHERE ${VISIT_EXISTS}`,
    params: [id ?? uuid(), siteId, sessionId, visitorId, ts, type, name, path, hostname, props ? JSON.stringify(props) : null, status, sessionId, siteId],
  };
}

/**
 * Attaches identity (user id, name, email, image, custom properties) to a visitor from the server.
 * Unlike tracker events it never creates a session, so it doesn't affect traffic stats.
 */
export async function identifyVisitor(
  rt: Runtime,
  site: Site,
  input: { visitorId: string; userId?: string | null; name?: string | null; email?: string | null; image?: string | null; props?: Record<string, unknown> | null },
): Promise<void> {
  const db = rt.db;
  const now = Date.now();
  const email = isEmail(input.email) ? input.email.toLowerCase() : isEmail(input.userId) ? input.userId!.toLowerCase() : null;
  const existing = await db.first<{ props: string | null }>("SELECT props FROM visitors WHERE site_id = ? AND id = ?", [site.id, input.visitorId]);
  if (await wasErased(db, site.id, { visitorId: input.visitorId, email, userId: clampString(input.userId, 200) })) return;
  const custom = sanitizeProps(input.props);
  const merged = custom || existing?.props ? { ...(existing?.props ? JSON.parse(existing.props) : {}), ...(custom ?? {}) } : null;
  await db.batch([
    {
      sql: `INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, ?, ?, 0)
            ON CONFLICT (site_id, id) DO NOTHING`,
      params: [site.id, input.visitorId, now, now],
    },
    {
      sql: `UPDATE visitors SET user_id = COALESCE(?, user_id), name = COALESCE(?, name), email = COALESCE(?, email),
              image = COALESCE(?, image), props = ? WHERE site_id = ? AND id = ?`,
      params: [
        clampString(input.userId, 200),
        clampString(input.name, 200),
        email,
        imageUrl(input.image),
        merged ? JSON.stringify(merged) : null,
        site.id,
        input.visitorId,
      ],
    },
  ]);
  try {
    if (email) await attachVisitorToPayments(rt, site, { visitorId: input.visitorId, email, trusted: true });
  } finally {
    await unnameErased(db, site.id, { visitorId: input.visitorId, email, userId: clampString(input.userId, 200), name: clampString(input.name, 200) });
  }
}

/** Records a goal on behalf of a visitor from the server (API, payment providers). */
export async function recordServerGoal(
  rt: Runtime,
  site: Site,
  goal: { name: string; visitorId?: string | null; props?: Record<string, unknown> | null; timestamp?: number | null; eventId?: string | null },
): Promise<IngestResult> {
  const name = sanitizeGoalName(goal.name);
  if (!name) return { ok: false, reason: "invalid_goal_name" };
  if (!goal.visitorId) return { ok: false, reason: "missing_visitor_id" };
  const last = await rt.db.first<{ id: string; started_at: number; exit_page: string | null; hostname: string | null }>(
    "SELECT id, started_at, exit_page, hostname FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 1",
    [site.id, goal.visitorId],
  );
  // Goals belong to a visit: without one we'd have to invent a "Direct" session, which would distort stats.
  if (!last) return { ok: false, reason: "unknown_visitor" };
  const id = goal.eventId ? `${site.id}:${goal.eventId.slice(0, 200)}:${name}` : null;
  if (id && (await rt.db.first("SELECT id FROM events WHERE id = ?", [id]))) return { ok: true, visitorId: goal.visitorId, sessionId: last.id };
  const ts = goal.timestamp ?? Date.now();
  const props = sanitizeProps(goal.props);
  const late =
    rt.config.rawMaxGb || site.rolled_until
      ? lateGoalStatements(site, { sessionId: last.id, started: Number(last.started_at), visitorId: goal.visitorId, name, ts, props })
      : { before: [], after: [] };
  await rt.db.batch([
    ...late.before,
    // First the visit: erasing the visitor then waits for the goal, and finds it.
    { sql: "UPDATE sessions SET goals = goals + 1 WHERE id = ?", params: [last.id] },
    eventInsert(site.id, last.id, goal.visitorId, ts, "goal", name, last.exit_page ?? "/", last.hostname ?? site.domain, props, id),
    ...goalReached(site, { name, visitorId: goal.visitorId, sessionId: last.id, ts }),
    ...late.after,
  ]);
  return { ok: true, visitorId: goal.visitorId, sessionId: last.id };
}
