import type { FormSettings } from "../../shared/forms";
import type { LiveTest } from "../../shared/tests";
import type { Database } from "../db/types";
import type { ReplaySettings } from "./replay";

export type AttributionModel = "last_non_direct" | "last_touch" | "first_touch";

/** The tabs a public share link can show, in the dashboard's order. */
export const SHARE_SECTIONS = ["dashboard", "realtime", "visitors", "recordings", "heatmaps", "revenue", "mrr", "funnels", "tests", "social", "crawlers", "speed", "health"] as const;
export type ShareSection = (typeof SHARE_SECTIONS)[number];

/**
 * Tabs about real people's visits, or about what's wrong with the website. Share links have them on a demo instance only
 * (`DEMO_MODE`, made-up data), whatever a website's settings say.
 */
export const DEMO_ONLY: readonly ShareSection[] = ["visitors", "recordings", "heatmaps", "speed", "health"];

/** The tabs that the public dashboard shows until someone picks. Not the ones that came later: a link that exists mustn't show more by itself. */
export const DEFAULT_SECTIONS: readonly ShareSection[] = SHARE_SECTIONS.filter((s) => s !== "tests");

/**
 * The tabs a share link shows: the ones picked for it (DEFAULT_SECTIONS until then), without Revenue and MRR while it hides revenue, and without the ones in DEMO_ONLY except on a demo instance (`DEMO_MODE`).
 */
export function sharedSections(settings: SiteSettings, demoMode: boolean): ShareSection[] {
  const picked: readonly string[] = settings.shareSections ?? DEFAULT_SECTIONS;
  return SHARE_SECTIONS.filter(
    (s) => picked.includes(s) && (demoMode || !DEMO_ONLY.includes(s)) && !(settings.hideRevenue && (s === "revenue" || s === "mrr")),
  );
}

/** A test or flag that's on, with what only the server needs. `goal`: null for a purchase. */
export type StoredTest = LiveTest & { id: string; goal?: string | null };

export interface SiteSettings {
  /** Extra root domains tracked as part of this website (cross-domain tracking). */
  allowedHostnames?: string[];
  excludedIps?: string[];
  excludedPaths?: string[];
  excludedCountries?: string[];
  excludedHostnames?: string[];
  /** Cookieless mode: visitors are identified by a daily-rotating hash instead of a cookie. */
  cookieless?: boolean;
  /** Measure how fast pages load for visitors (services/speed.ts). Off unless turned on. */
  speed?: boolean;
  /** Open a few of the website's own pages each day (services/health-check.ts). Off unless turned on. */
  siteCheck?: boolean;
  /** Ask the website every few minutes whether it's up (services/uptime.ts), at `uptimePath` or its home page. Off unless turned on. */
  uptime?: boolean;
  uptimePath?: string;
  /** Collect errors on the website's pages (services/page-errors.ts). Off unless turned on. */
  errors?: boolean;
  /** Accept events from localhost (useful for testing). */
  allowLocalhost?: boolean;
  /** Count payments made in a payment provider's test mode as revenue (for a staging website). */
  countTestPayments?: boolean;
  /** The dashboard's set-up checklist was closed. */
  hideSetup?: boolean;
  /** Reject events whose hostname isn't the site's domain, a subdomain, or an allowed hostname. */
  strictHostnames?: boolean;
  /** "#1 KPI": a goal shown as the main conversion metric next to revenue. */
  kpiGoal?: string | null;
  attribution?: AttributionModel;
  /** "Hide revenue on the public dashboard": its link leaves revenue out. Members follow their own "Can see revenue", and links for clients have a choice of their own (services/share-links.ts). */
  hideRevenue?: boolean;
  /** "Show costs and profit" on the public dashboard: off unless someone who sees revenue turns it on. Never without revenue. */
  shareCosts?: boolean;
  /** Apps allowed to send events with an SDK: iOS and Mac bundle ids and Android package names, lowercase. */
  appIds?: string[];
  /** The tabs the share link shows (Settings → Public dashboard). Unset: DEFAULT_SECTIONS. See `sharedSections`. */
  shareSections?: ShareSection[];
  /** Session replay (services/replay.ts). Unset until someone saves its settings. */
  replay?: Partial<ReplaySettings>;
  /** Forms (services/forms.ts): which are live on which pages, and what holds for all of them. */
  forms?: FormSettings;
  /** The tests and flags that are on (services/tests.ts). */
  tests?: { live: StoredTest[] };
  /** Before an assistant starts a test that changes the page, a person has to look at it. Otherwise the assistant may do that itself. */
  personLooks?: boolean;
}

export interface Site {
  id: string;
  domain: string;
  name: string;
  timezone: string;
  currency: string;
  settings: SiteSettings;
  share_token: string | null;
  created_by: string | null;
  created_at: number;
  /** Every day before this has daily totals (services/rollups.ts). Absent when the website has none. */
  rolled_until?: number;
  /** Raw visits before this may be gone: their days are known by their totals only. Absent when every visit is kept. */
  raw_from?: number;
  /** On D1: reports over more days than this read the daily totals, since that many visits would overload the database. */
  raw_days?: number | null;
  /** The share of visits whose page speed is measured (services/speed.ts). Null: all. */
  speed_rate?: number | null;
}

interface SiteRow extends Omit<Site, "settings" | "rolled_until" | "raw_from"> {
  settings: string;
  rolled_until?: number | null;
  raw_from?: number | null;
}

/** A website's stored settings (JSON); empty if they can't be read. */
export function parseSettings(raw: string | null | undefined): SiteSettings {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

export function parseSite(row: SiteRow): Site {
  const { rolled_until, raw_from, ...rest } = row;
  return {
    ...rest,
    created_at: Number(row.created_at),
    settings: parseSettings(row.settings),
    ...(rolled_until ? { rolled_until: Number(rolled_until) } : {}),
    ...(raw_from ? { raw_from: Number(raw_from) } : {}),
  };
}

const cache = new Map<string, { site: Site | null; at: number }>();
const TTL = 30_000;

export async function getSite(db: Database, id: string): Promise<Site | null> {
  const row = await db.first<SiteRow>("SELECT * FROM sites WHERE id = ?", [id]);
  return row ? parseSite(row) : null;
}

/** Cached lookup used on the hot ingestion path. */
export async function getSiteCached(db: Database, id: string): Promise<Site | null> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL) return hit.site;
  const site = await getSite(db, id);
  cache.set(id, { site, at: Date.now() });
  if (cache.size > 5000) cache.clear();
  return site;
}

export function invalidateSite(id: string) {
  cache.delete(id);
}

/** Changes a website's settings, over what's stored at that moment. Null when there's no such website; `false` when others kept changing them. */
export async function changeSettings(db: Database, siteId: string, change: (settings: SiteSettings) => SiteSettings | Promise<SiteSettings>): Promise<SiteSettings | null | false> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const stored = await db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = ?", [siteId]);
    if (!stored) return null;
    const next = await change(parseSettings(stored.settings));
    const settings = JSON.stringify(next);
    if (settings === stored.settings || (await db.run("UPDATE sites SET settings = ? WHERE id = ? AND settings = ?", [settings, siteId, stored.settings])).changes) {
      invalidateSite(siteId);
      return next;
    }
  }
  return false;
}

export function normalizeDomain(input: string): string {
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/^www\./, "");
  return d;
}

export function isValidDomain(d: string): boolean {
  return /^(?=.{1,253}$)(?!-)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(d) || d === "localhost";
}

/** Hostnames that belong to the website (used for self-referral detection and hostname checks). */
export function siteHosts(site: Site): string[] {
  return [site.domain, ...(site.settings.allowedHostnames ?? [])].map(normalizeDomain).filter(Boolean);
}

/** An app id (bundle id or package name) as stored: lowercase, reverse-DNS. Null if it isn't one. */
export function normalizeAppId(input: string): string | null {
  const id = input.trim().toLowerCase();
  return /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/.test(id) && id.length <= 150 ? id : null;
}

/** Events from a mobile app (app://<app id>/<screen>) only count for the app ids listed in the settings. */
export function appAllowed(site: Site, appId: string): boolean {
  return (site.settings.appIds ?? []).includes(appId.toLowerCase());
}

export function hostAllowed(site: Site, hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^www\./, "");
  if (h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h.endsWith(".localhost")) return !!site.settings.allowLocalhost || site.domain === "localhost";
  if (site.settings.strictHostnames === false) return true;
  return siteHosts(site).some((d) => h === d || h.endsWith("." + d));
}

/** Whether the website's exclusion rules leave a hostname out. */
export const hostExcluded = (site: Site, hostname: string): boolean => {
  const bare = (h: string) => h.toLowerCase().trim().replace(/^www\./, "");
  return !!site.settings.excludedHostnames?.some((h) => bare(h) === bare(hostname));
};

export type Role = "owner" | "admin" | "viewer";
const RANK: Record<Role, number> = { viewer: 1, admin: 2, owner: 3 };

export function roleAtLeast(role: string | null | undefined, min: Role): boolean {
  if (!role) return false;
  return (RANK[role as Role] ?? 0) >= RANK[min];
}

export async function getMemberRole(db: Database, siteId: string, userId: string): Promise<Role | null> {
  const row = await db.first<{ role: Role }>("SELECT role FROM site_members WHERE site_id = ? AND user_id = ?", [siteId, userId]);
  return row?.role ?? null;
}

/** Owners always see revenue; other members when someone who sees it turned on "Can see revenue" for them. */
export function seesRevenue(role: string | null | undefined, canSeeRevenue: unknown): boolean {
  return role === "owner" || Number(canSeeRevenue) === 1;
}

/** A member's role, and whether they see revenue. Null if they aren't a member. */
export async function getMembership(db: Database, siteId: string, userId: string): Promise<{ role: Role; canSeeRevenue: boolean } | null> {
  const row = await db.first<{ role: Role; can_see_revenue: number }>("SELECT role, can_see_revenue FROM site_members WHERE site_id = ? AND user_id = ?", [
    siteId,
    userId,
  ]);
  return row ? { role: row.role, canSeeRevenue: seesRevenue(row.role, row.can_see_revenue) } : null;
}

/** A role on a website, and whether it comes with revenue. */
export interface Access {
  role: Role;
  canSeeRevenue: boolean;
}

/** What decides someone's access to websites they have no site_members row for. */
export interface AccessProfile {
  is_admin: unknown;
  proxy_role?: string | null;
  proxy_revenue?: unknown;
}

/**
 * Access from a site_members row (`role`, `can_see_revenue`) when there is one. Otherwise instance admins are owners
 * and, with proxy sign-in (`proxyAuth`), members of the proxy are viewers who see revenue when the proxy says so.
 */
export function effectiveAccess(row: { role?: string | null; can_see_revenue?: unknown } | null, who: AccessProfile | null, proxyAuth: boolean): Access | null {
  if (row?.role) return { role: row.role as Role, canSeeRevenue: seesRevenue(row.role, row.can_see_revenue) };
  if (!who) return null;
  if (Number(who.is_admin)) return { role: "owner", canSeeRevenue: true };
  if (proxyAuth && who.proxy_role === "member") return { role: "viewer", canSeeRevenue: Number(who.proxy_revenue) === 1 };
  return null;
}

/** With proxy sign-in: a user's access to a website (effectiveAccess), or null. One read. */
export async function proxySiteAccess(db: Database, siteId: string, userId: string): Promise<Access | null> {
  const row = await db.first<AccessProfile & { role: string | null; can_see_revenue: number | null }>(
    `SELECT u.is_admin, u.proxy_role, u.proxy_revenue, m.role, m.can_see_revenue FROM users u
     LEFT JOIN site_members m ON m.site_id = ? AND m.user_id = u.id WHERE u.id = ?`,
    [siteId, userId],
  );
  return row ? effectiveAccess(row, row, true) : null;
}

/**
 * With proxy sign-in: every website a user can see, oldest first, with `columns` of `sites s` and their access
 * (effectiveAccess). One read.
 */
export async function proxySitesFor(db: Database, userId: string, columns: string): Promise<{ row: Record<string, unknown>; access: Access }[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${columns}, m.role AS member_role, m.can_see_revenue AS member_revenue,
            u.is_admin AS user_is_admin, u.proxy_role AS user_proxy_role, u.proxy_revenue AS user_proxy_revenue
     FROM sites s JOIN users u ON u.id = ? LEFT JOIN site_members m ON m.site_id = s.id AND m.user_id = u.id ORDER BY s.created_at ASC`,
    [userId],
  );
  const out: { row: Record<string, unknown>; access: Access }[] = [];
  for (const r of rows) {
    const { member_role, member_revenue, user_is_admin, user_proxy_role, user_proxy_revenue, ...row } = r;
    const access = effectiveAccess(
      { role: member_role as string | null, can_see_revenue: member_revenue },
      { is_admin: user_is_admin, proxy_role: user_proxy_role as string | null, proxy_revenue: user_proxy_revenue },
      true,
    );
    if (access) out.push({ row, access });
  }
  return out;
}

export const INVALID_INVITE = "This invitation is invalid or has expired";

/** Whether an invitation was sent to `email` (addresses compare case-insensitively). */
export function inviteIsFor(invite: { email: string }, email: string): boolean {
  return invite.email.trim().toLowerCase() === email.trim().toLowerCase();
}

/** Why someone can't use an invitation sent to another address, and what to do instead. */
export function inviteForAnotherEmail(invitedEmail: string, signedInAs?: string): string {
  return signedInAs
    ? `This invitation was sent to ${invitedEmail}, but you're signed in as ${signedInAs}. Sign out, then sign in or sign up with ${invitedEmail} to accept it.`
    : `This invitation was sent to ${invitedEmail}. Sign up with that address to accept it.`;
}

export type InviteClaim =
  | { ok: true; invite: { site_id: string; role: Role; can_see_revenue: number } }
  | { ok: false; reason: "invalid" }
  | { ok: false; reason: "wrong_email"; invitedEmail: string };

/**
 * Consumes an invitation for `email` if it is still valid: unexpired, its creator still exists and can invite (admin
 * or owner of the site, or an instance admin), and it was sent to `email`. Removing or demoting the creator voids their
 * links. The address is checked before anything is deleted, so someone else's attempt leaves the invitation usable by
 * the person it was sent to. The delete is the claim, so a token can't be redeemed twice concurrently.
 */
export async function claimInvite(db: Database, tokenHash: string, email: string): Promise<InviteClaim> {
  const invite = await findInvite(db, tokenHash);
  if (!invite) return { ok: false, reason: "invalid" };
  if (!inviteIsFor(invite, email)) return { ok: false, reason: "wrong_email", invitedEmail: invite.email };
  const { changes } = await db.run("DELETE FROM invites WHERE id = ?", [tokenHash]);
  if (changes === 0) return { ok: false, reason: "invalid" };
  return { ok: true, invite: { site_id: invite.site_id, role: invite.role, can_see_revenue: invite.can_see_revenue } };
}

/** Adds the member an invitation was for, with the role and "Can see revenue" chosen when inviting. */
export function joinStatement(invite: { site_id: string; role: Role; can_see_revenue: number }, userId: string) {
  return {
    sql: "INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (site_id, user_id) DO NOTHING",
    params: [invite.site_id, userId, invite.role, Number(invite.can_see_revenue) === 1 ? 1 : 0, Date.now()],
  };
}

/**
 * Looks up an unexpired invite whose creator can still grant it (an instance admin, or an admin/owner of the
 * site). Invites from someone who has since lost that authority are deleted and treated as invalid, and so are invites
 * without an email: every invitation is for one address (migration 10 removed the older ones). "Can see revenue" only
 * comes with the invite while its creator can still see revenue.
 */
export async function findInvite(
  db: Database,
  tokenHash: string,
): Promise<{ site_id: string; role: Role; email: string; can_see_revenue: number } | null> {
  const invite = await db.first<{ site_id: string; role: Role; email: string | null; can_see_revenue: number; created_by: string | null }>(
    "SELECT site_id, role, email, can_see_revenue, created_by FROM invites WHERE id = ? AND expires_at > ?",
    [tokenHash, Date.now()],
  );
  if (!invite) return null;
  const creator = invite.created_by ? await db.first<{ is_admin: number }>("SELECT is_admin FROM users WHERE id = ?", [invite.created_by]) : null;
  const membership = invite.created_by ? await getMembership(db, invite.site_id, invite.created_by) : null;
  if (!invite.email?.trim() || !creator || (!creator.is_admin && !roleAtLeast(membership?.role, "admin"))) {
    await db.run("DELETE FROM invites WHERE id = ?", [tokenHash]);
    return null;
  }
  const revenue = Number(invite.can_see_revenue) === 1 && (!!creator.is_admin || !!membership?.canSeeRevenue);
  return { site_id: invite.site_id, role: invite.role, email: invite.email, can_see_revenue: revenue ? 1 : 0 };
}
