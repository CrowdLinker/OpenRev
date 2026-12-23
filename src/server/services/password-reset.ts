import type { Context } from "hono";
import type { AppEnv, Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { configuredPublicUrl } from "../lib/base-path";
import { sha256Hex } from "../lib/crypto";
import { randomToken } from "../lib/ids";
import { escapeHtml, sendEmail } from "./email";

// One-time links to set a password, stored in `password_resets` (migration 11). How long each kind works:
/** Emailed after "Forgot password?". */
export const RESET_LINK_TTL = 60 * 60 * 1000;
/** Created by an admin in Account → Instance administration, to send by hand. */
export const ADMIN_LINK_TTL = 24 * 60 * 60 * 1000;
/** For the owner created by POST /api/setup/owner. */
export const OWNER_LINK_TTL = 7 * 24 * 60 * 60 * 1000;

export const INVALID_LINK = "This link is invalid or has expired. Ask for a new one.";

/** The account as a link sees it: who, at which address, with which password. */
export interface LinkAccount {
  id: string;
  email: string;
  password_hash: string;
}

/**
 * What a link is bound to: the account's address and password hash when it was made. Any change to either (a new
 * address, a password set by any means) makes every older link stop working, whatever order the writes land in.
 */
function linkStamp(account: LinkAccount): Promise<string> {
  return sha256Hex(`${account.email}\n${account.password_hash}`);
}

/**
 * A new link for `account` to set their password, valid for `ttl`. Only the token's SHA-256 is stored, with the
 * account's stamp. Each user has one link, so this replaces any older one, also when two are made at once. Run
 * `statements` in the caller's batch; they write nothing (`changes` 0) when the account no longer exists with this
 * address and password hash.
 */
export async function newPasswordLink(account: LinkAccount, ttl: number, now = Date.now()) {
  const token = randomToken(32);
  const expiresAt = now + ttl;
  const statements: Statement[] = [
    {
      // The WHERE clause is also what lets SQLite parse ON CONFLICT after INSERT ... SELECT.
      sql: `INSERT INTO password_resets (id, user_id, stamp, created_at, expires_at)
            SELECT ?, id, ?, CAST(? AS BIGINT), CAST(? AS BIGINT) FROM users WHERE id = ? AND email = ? AND password_hash = ?
            ON CONFLICT (user_id) DO UPDATE SET id = excluded.id, stamp = excluded.stamp, created_at = excluded.created_at, expires_at = excluded.expires_at`,
      params: [await sha256Hex(token), await linkStamp(account), now, expiresAt, account.id, account.email, account.password_hash],
    },
  ];
  return { token, expiresAt, statements };
}

/**
 * The dashboard page that sets the password. The token is in the fragment, which browsers send neither to the server
 * nor in Referer headers, so it stays out of access logs.
 */
export function passwordLinkUrl(base: string, token: string): string {
  return `${base.replace(/\/$/, "")}/reset-password#${token}`;
}

/**
 * The address "Forgot password?" emails link to, or null when there's no trustworthy one. Anyone can ask for an email
 * to any account, so the address can't come from headers the sender picks: with a forged Host or X-Forwarded-Host, the
 * account's owner would get a working link to the sender's site. PUBLIC_URL is used when set. Otherwise Cloudflare and
 * Vercel give the hostname they routed the request to, but on Node that's the Host header, so Node needs PUBLIC_URL.
 * The prefix (BASE_PATH, or a trusted X-Forwarded-Prefix) is only ever a path on that host.
 */
export function resetEmailBase(c: Context<AppEnv>): string | null {
  const rt = c.get("rt");
  const basePath = c.get("basePath") ?? "";
  const configured = configuredPublicUrl(rt.config.publicUrl, basePath);
  if (configured) return configured;
  if (rt.platform === "node") return null;
  return new URL(c.req.url).origin + basePath;
}

/** The email with a set-password link: after "Forgot password?" (`reset`), or for a new owner account (`owner`). */
export function passwordEmail(kind: "reset" | "owner", to: string, url: string) {
  const host = new URL(url).host;
  const [subject, intro, action, expiry] =
    kind === "reset"
      ? [
          "Reset your OpenRev password",
          `Someone asked to reset the password of the OpenRev account for ${to} on ${host}.`,
          "Choose a new password",
          "The link works once and expires in 1 hour. If you didn't ask for it, ignore this email: your password stays the same.",
        ]
      : ["Set your OpenRev password", `Your OpenRev account for ${to} on ${host} is ready.`, "Choose a password", "The link works once and expires in 7 days."];
  return {
    to,
    subject,
    html:
      `<p>${escapeHtml(intro)}</p>` +
      `<p><a href="${escapeHtml(url)}">${action} →</a></p>` +
      `<p style="color:#888;font-size:12px">${escapeHtml(expiry)}</p>`,
    text: `${intro}\n\n${action}: ${url}\n\n${expiry}`,
  };
}

/**
 * Emails a link to reset the password of the account with `email`, if there is one. It runs after the response, so
 * neither the answer nor its timing says whether the account exists. Errors are only logged, for the same reason.
 */
export async function emailPasswordReset(rt: Runtime, email: string, base: string) {
  try {
    const user = await rt.db.first<LinkAccount>("SELECT id, email, password_hash FROM users WHERE email = ?", [email]);
    if (!user) return;
    const link = await newPasswordLink(user, RESET_LINK_TTL);
    const [written] = await rt.db.batch(link.statements);
    // The address changed meanwhile: no link for the old one.
    if (!written.changes) return;
    await sendEmail(rt, passwordEmail("reset", user.email, passwordLinkUrl(base, link.token)));
  } catch (err) {
    console.error("[openrev] password reset email failed:", (err as Error).message);
  }
}

/** The unexpired, unused link for `token`, with its account, while the account's address and password are unchanged. */
async function findLink(db: Database, token: unknown): Promise<{ id: string; account: LinkAccount } | null> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  const id = await sha256Hex(token);
  const row = await db.first<LinkAccount & { stamp: string }>(
    `SELECT u.id, u.email, u.password_hash, r.stamp FROM password_resets r JOIN users u ON u.id = r.user_id
     WHERE r.id = ? AND r.expires_at > ?`,
    [id, Date.now()],
  );
  if (!row) return null;
  const account = { id: row.id, email: row.email, password_hash: row.password_hash };
  return row.stamp === (await linkStamp(account)) ? { id, account } : null;
}

/** The user an unexpired, unused link is for, while the account's address and password are what they were; or null. */
export async function passwordLinkUser(db: Database, token: unknown): Promise<string | null> {
  return (await findLink(db, token))?.account.id ?? null;
}

/**
 * Uses up the link: sets its user's password to `passwordHash` and signs them out everywhere, in one transaction.
 * False when the link was used or expired meanwhile, or the account's address or password changed since it was made.
 * The claim renames the link's row to a marker only this call knows, and only while the account is still as the link
 * was made for; on PostgreSQL a second request with the same link waits on that row and then finds nothing to claim.
 * The other statements act only with the marker and the unchanged account, so a failure rolls the claim back too, and
 * a password or address change landing at the same time either kills the link first or comes after this one.
 * It takes the account's row before the link's, as those changes do, so on PostgreSQL they queue instead of deadlocking.
 */
export async function usePasswordLink(db: Database, token: string, userId: string, passwordHash: string): Promise<boolean> {
  const link = await findLink(db, token);
  if (!link || link.account.id !== userId) return false;
  const { email, password_hash } = link.account;
  const claim = `claimed:${randomToken(16)}`;
  const unchanged = "SELECT 1 FROM users WHERE id = ? AND email = ? AND password_hash = ?";
  const [, claimed, updated] = await db.batch([
    // Changes nothing: it locks the account's row first.
    { sql: "UPDATE users SET password_hash = password_hash WHERE id = ?", params: [userId] },
    {
      sql: `UPDATE password_resets SET id = ? WHERE id = ? AND user_id = ? AND expires_at > ? AND EXISTS (${unchanged})`,
      params: [claim, link.id, userId, Date.now(), userId, email, password_hash],
    },
    {
      sql: "UPDATE users SET password_hash = ? WHERE id = ? AND email = ? AND password_hash = ? AND EXISTS (SELECT 1 FROM password_resets WHERE id = ?)",
      params: [passwordHash, userId, email, password_hash, claim],
    },
    ...["auth_sessions", "assistants"].map((table) => ({
      sql: `DELETE FROM ${table} WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)`,
      params: [userId, userId, passwordHash],
    })),
    { sql: "DELETE FROM password_resets WHERE id = ?", params: [claim] },
  ]);
  return claimed.changes > 0 && updated.changes > 0;
}
