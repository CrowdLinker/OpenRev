import type { Database } from "../db/types";
import { hmacHex, safeEqual } from "../lib/crypto";
import { parseSite, sharedSections, type ShareSection, type Site } from "./sites";

/**
 * Share links. A website has one of its own (`sites.share_token`, with its choices in the website's settings), and any
 * number for clients (`share_links`), each with its own address, tabs, revenue choice, end date and password.
 */

export interface ShareLinkRow {
  id: string;
  site_id: string;
  token: string;
  name: string;
  sections: string;
  show_revenue: number;
  show_costs: number;
  active: number;
  password_hash: string | null;
  expires_at: number | null;
  created_by: string | null;
  created_at: number;
}

export const isShareToken = (token: string) => /^[a-z0-9]{10,40}$/.test(token);

/** What an open link stands for. */
export interface OpenLink {
  /** The website, with the choices of this link in place of its own: everything that reads `site.settings` follows them. */
  site: Site;
  /** The link's id, or "" for the website's own link. */
  linkId: string;
  passwordHash: string | null;
  expiresAt: number | null;
  /** The rows as stored: cached answers are only good while these stay the same. */
  stored: unknown;
}

/** The website as a link for a client shows it. */
export function siteThroughLink(site: Site, link: Pick<ShareLinkRow, "sections" | "show_revenue" | "show_costs">): Site {
  const revenue = !!Number(link.show_revenue);
  return {
    ...site,
    settings: { ...site.settings, shareSections: JSON.parse(link.sections) as ShareSection[], hideRevenue: !revenue, shareCosts: revenue && !!Number(link.show_costs) },
  };
}

/** The link with this address. Null when there's none, and just the same when it was switched off or has ended. */
export async function openLink(db: Database, token: string, now = Date.now()): Promise<OpenLink | null> {
  if (!isShareToken(token)) return null;
  const own = await db.first("SELECT * FROM sites WHERE share_token = ?", [token]);
  if (own) return { site: parseSite(own as never), linkId: "", passwordHash: null, expiresAt: null, stored: own };
  const link = await db.first<ShareLinkRow>("SELECT * FROM share_links WHERE token = ?", [token]);
  if (!link || !Number(link.active) || (link.expires_at !== null && Number(link.expires_at) <= now)) return null;
  const row = await db.first("SELECT * FROM sites WHERE id = ?", [link.site_id]);
  if (!row) return null;
  return {
    site: siteThroughLink(parseSite(row as never), link),
    linkId: link.id,
    passwordHash: link.password_hash,
    expiresAt: link.expires_at === null ? null : Number(link.expires_at),
    stored: [row, link],
  };
}

/** Whether the link has a tab with visitor counts: only then does it have a live badge. */
export const showsCounts = (site: Site) => sharedSections(site.settings, false).some((s) => s === "dashboard" || s === "realtime");

/** Counts an opening. Nothing about who opened it. */
export async function countOpen(db: Database, siteId: string, linkId: string, now = Date.now()) {
  await db.run(
    `INSERT INTO share_opens (site_id, link_id, opens, last_opened_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (site_id, link_id) DO UPDATE SET opens = share_opens.opens + 1, last_opened_at = excluded.last_opened_at`,
    [siteId, linkId, now],
  );
}

/** What a browser sends with each request to a link with a password, once the password was right. */
export const SHARE_KEY_HEADER = "X-Share-Key";
const KEY_LASTS = 7 * 86_400_000;

/**
 * The key is signed with the stored hash of the password, which never leaves the server. So nothing about it is kept,
 * and with another password, or none, it stops working.
 */
const sign = (link: OpenLink, until: number) => hmacHex("SHA-256", link.passwordHash!, `share:${link.linkId}:${until}`);

export async function shareKey(link: OpenLink, now = Date.now()): Promise<string> {
  const until = now + KEY_LASTS;
  return `${until}.${await sign(link, until)}`;
}

export async function shareKeyFits(link: OpenLink, key: string | undefined, now = Date.now()): Promise<boolean> {
  if (!link.passwordHash) return true;
  const m = /^(\d{13,15})\.([0-9a-f]{64})$/.exec(key ?? "");
  return !!m && Number(m[1]) > now && safeEqual(m[2], await sign(link, Number(m[1])));
}
