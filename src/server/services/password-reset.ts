import type { Context } from "hono";
import type { AppEnv, Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { sha256Hex } from "../lib/crypto";
import { randomToken } from "../lib/ids";
import { NO_PASSWORD } from "./auth";
import { escapeHtml, sendEmail } from "./email";

// One-time links to set a password, stored in `password_resets` (migration 11). How long each kind works:
/** Emailed after "Forgot password?". */
export const RESET_LINK_TTL = 60 * 60 * 1000;
/** Created by an admin in Account → Instance administration, to send by hand. */
export const ADMIN_LINK_TTL = 24 * 60 * 60 * 1000;
/** For the owner created by POST /api/setup/owner. */
export const OWNER_LINK_TTL = 7 * 24 * 60 * 60 * 1000;

export const INVALID_LINK = "This link is invalid or has expired. Ask for a new one.";

/**
 * A new link for `user` to set their password, valid for `ttl`. Only the token's SHA-256 is stored, with the address
 * the account has now: the link works only while the account keeps that address. Each user has one link, so this
 * replaces any older one, also when two are made at once. Run `statements` in the caller's batch; they write nothing
 * (`changes` 0) when the user doesn't exist, no longer has `user.email`, or, with `withoutPassword`, has a password.
 */
export async function newPasswordLink(user: { id: string; email: string }, ttl: number, opts: { now?: number; withoutPassword?: boolean } = {}) {
  const now = opts.now ?? Date.now();
  const token = randomToken(32);
  const expiresAt = now + ttl;
  const statements: Statement[] = [
    {
      // The WHERE clause is also what lets SQLite parse ON CONFLICT after INSERT ... SELECT.
      sql: `INSERT INTO password_resets (id, user_id, email, created_at, expires_at)
            SELECT ?, id, email, CAST(? AS BIGINT), CAST(? AS BIGINT) FROM users
            WHERE id = ? AND email = ?${opts.withoutPassword ? " AND password_hash = ?" : ""}
            ON CONFLICT (user_id) DO UPDATE SET id = excluded.id, email = excluded.email, created_at = excluded.created_at, expires_at = excluded.expires_at`,
      params: [await sha256Hex(token), now, expiresAt, user.id, user.email, ...(opts.withoutPassword ? [NO_PASSWORD] : [])],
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
 */
export function resetEmailBase(c: Context<AppEnv>): string | null {
  const rt = c.get("rt");
  if (rt.config.publicUrl) return rt.config.publicUrl.replace(/\/$/, "");
  if (rt.platform === "node") return null;
  return new URL(c.req.url).origin;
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
    const user = await rt.db.first<{ id: string; email: string }>("SELECT id, email FROM users WHERE email = ?", [email]);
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

/** The user an unexpired, unused link is for, while the account still has the address the link was made for; or null. */
export async function passwordLinkUser(db: Database, token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  const row = await db.first<{ user_id: string }>(
    "SELECT r.user_id FROM password_resets r JOIN users u ON u.id = r.user_id AND u.email = r.email WHERE r.id = ? AND r.expires_at > ?",
    [await sha256Hex(token), Date.now()],
  );
  return row?.user_id ?? null;
}

/**
 * Uses up `userId`'s link: sets their password to `passwordHash` and signs them out everywhere, in one transaction.
 * False when the link was used or expired meanwhile, or the account's address changed since it was made. The claim
 * renames the link's row to a marker only this call knows; on PostgreSQL a second request with the same link waits on
 * that row and then finds nothing to claim. The other statements act only while the marker exists, so nothing changes
 * without the claim, and a failure rolls back the claim too. A password change or reset that commits first deletes the
 * link, so this finds nothing; one that comes after waits for this to commit.
 */
export async function usePasswordLink(db: Database, token: string, userId: string, passwordHash: string): Promise<boolean> {
  const claim = `claimed:${randomToken(16)}`;
  const [claimed, updated] = await db.batch([
    {
      sql: `UPDATE password_resets SET id = ? WHERE id = ? AND user_id = ? AND expires_at > ?
            AND email = (SELECT email FROM users WHERE id = ?)`,
      params: [claim, await sha256Hex(token), userId, Date.now(), userId],
    },
    { sql: "UPDATE users SET password_hash = ? WHERE id = ? AND email = (SELECT email FROM password_resets WHERE id = ?)", params: [passwordHash, userId, claim] },
    { sql: "DELETE FROM auth_sessions WHERE user_id = ? AND EXISTS (SELECT 1 FROM password_resets WHERE id = ?)", params: [userId, claim] },
    { sql: "DELETE FROM password_resets WHERE id = ?", params: [claim] },
  ]);
  return claimed.changes > 0 && updated.changes > 0;
}
