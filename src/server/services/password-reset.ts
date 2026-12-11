import type { Context } from "hono";
import type { AppEnv, Runtime } from "../context";
import type { Database, Statement } from "../db/types";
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

/**
 * A new link for `userId` to set their password, valid for `ttl`. Only the token's SHA-256 is stored. The user's older
 * links are deleted, so only the newest works. Run `statements` in the caller's batch: they write nothing when the user
 * doesn't exist.
 */
export async function newPasswordLink(userId: string, ttl: number, now = Date.now()) {
  const token = randomToken(32);
  const expiresAt = now + ttl;
  const statements: Statement[] = [
    { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [userId] },
    {
      sql: `INSERT INTO password_resets (id, user_id, created_at, expires_at)
            SELECT ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)`,
      params: [await sha256Hex(token), userId, now, expiresAt, userId],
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
    const user = await rt.db.first<{ id: string }>("SELECT id FROM users WHERE email = ?", [email]);
    if (!user) return;
    const link = await newPasswordLink(user.id, RESET_LINK_TTL);
    await rt.db.batch(link.statements);
    await sendEmail(rt, passwordEmail("reset", email, passwordLinkUrl(base, link.token)));
  } catch (err) {
    console.error("[openrev] password reset email failed:", (err as Error).message);
  }
}

/** The user an unexpired, unused link is for, or null. */
export async function passwordLinkUser(db: Database, token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  const row = await db.first<{ user_id: string }>("SELECT user_id FROM password_resets WHERE id = ? AND expires_at > ?", [await sha256Hex(token), Date.now()]);
  return row?.user_id ?? null;
}

/**
 * Uses up `userId`'s link: sets their password to `passwordHash` and signs them out everywhere. False when the link
 * was used or expired meanwhile. Deleting the link is the claim, so two requests with the same link can't both use it.
 */
export async function usePasswordLink(db: Database, token: string, userId: string, passwordHash: string): Promise<boolean> {
  const { changes } = await db.run("DELETE FROM password_resets WHERE id = ? AND user_id = ? AND expires_at > ?", [await sha256Hex(token), userId, Date.now()]);
  if (changes === 0) return false;
  const [updated] = await db.batch([
    { sql: "UPDATE users SET password_hash = ? WHERE id = ?", params: [passwordHash, userId] },
    { sql: "DELETE FROM auth_sessions WHERE user_id = ?", params: [userId] },
    { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [userId] },
  ]);
  return updated.changes > 0;
}
