import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getPeerIp, publicUrl, VERSION, type AppEnv, type AuthUser } from "../context";
import type { Database, Statement } from "../db/types";
import { cleanBaseUrl, cookiePath } from "../lib/base-path";
import { hashPassword, sha256Hex, verifyPassword } from "../lib/crypto";
import { uuid } from "../lib/ids";
import { oauthClient } from "../lib/google";
import { RateLimiter } from "../lib/rate-limit";
import { isEmail } from "../lib/validate";
import {
  authenticate,
  createApiKey,
  createSession,
  createUser,
  deleteSession,
  SESSION_COOKIE,
  SESSION_TTL,
  signupEnabled,
  userCount,
} from "../services/auth";
import { invalidateAlerts } from "../services/alerts";
import { emailEnabled } from "../services/email";
import { setInstanceValue } from "../services/instance";
import {
  ADMIN_LINK_TTL,
  emailPasswordReset,
  INVALID_LINK,
  newPasswordLink,
  passwordLinkUrl,
  passwordLinkUser,
  resetEmailBase,
  usePasswordLink,
} from "../services/password-reset";
import { claimInvite, findInvite, INVALID_INVITE, inviteForAnotherEmail, inviteIsFor, joinStatement } from "../services/sites";
import { fail, readJson, requireUser } from "./helpers";

// Best-effort, per-isolate throttling of login and signup attempts, in 15-minute windows.
const attempts = new RateLimiter(15 * 60 * 1000);
const limited = (key: string, max: number) => attempts.limited(key, max);
const record = (key: string) => attempts.record(key);
const release = (key: string) => attempts.release(key);

/**
 * A member's email alerts follow their new sign-in address. Email alerts decide who gets the version without revenue
 * by matching members' current addresses, so an address left behind would be treated as an outsider and get revenue.
 * Returns the email alerts on the member's websites as read (`seen`), the updates that move the address, and the
 * websites whose alerts change. The updates apply only while the account has the address `marker`.
 */
async function emailAlertMoves(db: Database, userId: string, from: string, to: string, marker: string) {
  const seen = await db.all<{ id: string; site_id: string; config: string }>(
    `SELECT a.id, a.site_id, a.config FROM alerts a JOIN site_members m ON m.site_id = a.site_id AND m.user_id = ? WHERE a.channel = 'email'`,
    [userId],
  );
  const statements: Statement[] = [];
  const sites = new Set<string>();
  for (const row of seen) {
    let cfg: { email?: string };
    try {
      cfg = JSON.parse(row.config || "{}");
    } catch {
      continue;
    }
    const list = String(cfg.email ?? "").split(",").map((e) => e.trim()).filter(Boolean);
    if (!list.some((e) => e.toLowerCase() === from)) continue;
    const next = [...new Set(list.map((e) => (e.toLowerCase() === from ? to : e)))];
    // Only if this attempt is changing the address, in the same transaction.
    statements.push({
      sql: "UPDATE alerts SET config = ? WHERE id = ? AND config = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)",
      params: [JSON.stringify({ ...cfg, email: next.join(", ") }), row.id, row.config, userId, marker],
    });
    sites.add(row.site_id);
  }
  return { seen, statements, sites: [...sites] };
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function tooMany(): never {
  fail(429, "Too many attempts. Try again in a few minutes.");
}

/** Checks a signed-in user's current password, limiting failed guesses (e.g. from a stolen session). */
async function checkCurrentPassword(db: Database, userId: string, password: string | undefined): Promise<boolean> {
  const key = "account-password:" + userId;
  if (limited(key, 10)) tooMany();
  // Count the attempt before the first await so concurrent guesses can't all pass the check; give it back on success.
  record(key);
  const row = await db.first<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", [userId]);
  const ok = !!row && !!password && (await verifyPassword(password, row.password_hash));
  if (ok) release(key);
  return ok;
}

export function authRoutes() {
  const app = new Hono<AppEnv>();

  const startSession = async (c: Context<AppEnv>, userId: string) => {
    const token = await createSession(c.get("rt").db, userId);
    const secure = new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto") === "https";
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      // Under a prefix the session stays with it, so two instances on one hostname don't get each other's cookie.
      path: cookiePath(c.get("basePath")),
      maxAge: Math.floor(SESSION_TTL / 1000),
    });
  };

  app.get("/instance", async (c) => {
    const rt = c.get("rt");
    const users = await userCount(rt.db);
    return c.json({
      version: VERSION,
      platform: rt.platform,
      hasUsers: users > 0,
      signupEnabled: await signupEnabled(rt.db, rt.config),
      emailEnabled: emailEnabled(rt),
      /** "Forgot password?" can email a link: email works, and there's an address to link to (see resetEmailBase). */
      passwordReset: emailEnabled(rt) && !!resetEmailBase(c),
      /** The instance has an OAuth client, so the dashboard offers "Connect with Google". */
      googleOAuth: !!oauthClient(rt.config),
      /** A demo instance (`DEMO_MODE`): its share links can also show the Visitors tab. */
      demoMode: !!rt.config.demoMode,
      /** TRACKER_URL: the base of the tracking script in the snippet. Null: the dashboard's own address. */
      trackerUrl: cleanBaseUrl(rt.config.trackerUrl),
    });
  });

  app.post("/auth/signup", async (c) => {
    const rt = c.get("rt");
    const body = await readJson<{ email?: string; password?: string; name?: string; invite?: string }>(c);
    const signupKey = "signup:" + (getPeerIp(c) ?? "unknown");
    if (limited(signupKey, 20)) tooMany();
    record(signupKey);
    if (!isEmail(body.email)) fail(400, "Please enter a valid email address");
    if (!body.password || body.password.length < 8) fail(400, "Password must be at least 8 characters");
    const first = (await userCount(rt.db)) === 0;
    // With PROVISIONING_SECRET, the first account comes from POST /api/setup/owner (routes/setup.ts).
    if (first && rt.config.provisioningSecret) fail(403, "This OpenRev instance isn't set up yet.");
    if (!first && !body.invite && !(await signupEnabled(rt.db, rt.config))) {
      fail(403, "Sign-ups are disabled on this OpenRev instance. Ask an admin for an invitation.");
    }
    // An invitation only works for the address it was sent to. It's checked before the account check and the claim,
    // so signing up with another address says why and leaves the invitation for the person it was sent to.
    const inviteHash = body.invite ? await sha256Hex(String(body.invite)) : null;
    if (inviteHash) {
      const pending = await findInvite(rt.db, inviteHash);
      if (!pending) fail(400, INVALID_INVITE);
      if (!inviteIsFor(pending, body.email)) fail(403, inviteForAnotherEmail(pending.email));
    }
    const existing = await rt.db.first("SELECT id FROM users WHERE email = ?", [body.email.toLowerCase()]);
    if (existing) fail(409, inviteHash ? "An account with this email already exists. Sign in with it, then open the invitation link again." : "An account with this email already exists");
    const claim = inviteHash ? await claimInvite(rt.db, inviteHash, body.email) : null;
    if (claim && !claim.ok) fail(claim.reason === "wrong_email" ? 403 : 400, claim.reason === "wrong_email" ? inviteForAnotherEmail(claim.invitedEmail) : INVALID_INVITE);
    const user = await createUser(rt.db, { email: body.email, password: body.password, name: body.name, isAdmin: first });
    if (claim?.ok) {
      const join = joinStatement(claim.invite, user.id);
      await rt.db.run(join.sql, join.params);
    }
    await startSession(c, user.id);
    return c.json({ user });
  });

  app.post("/auth/login", async (c) => {
    const rt = c.get("rt");
    const body = await readJson<{ email?: string; password?: string }>(c);
    if (!body.email || !body.password) fail(400, "Email and password are required");
    // Failed attempts are limited per network peer and per account, so rotating addresses doesn't help guessing.
    const ipKey = "login-ip:" + (getPeerIp(c) ?? "unknown");
    const emailKey = "login-email:" + String(body.email).trim().toLowerCase();
    if (limited(ipKey, 20) || limited(emailKey, 10)) tooMany();
    // Count the attempt before the first await so concurrent guesses can't all pass the check; give it back on success.
    record(ipKey);
    record(emailKey);
    const user = await authenticate(rt.db, body.email, body.password);
    if (!user) fail(401, "Invalid email or password");
    release(ipKey);
    release(emailKey);
    await startSession(c, user.id);
    return c.json({ user });
  });

  app.post("/auth/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await deleteSession(c.get("rt").db, token);
    deleteCookie(c, SESSION_COOKIE, { path: cookiePath(c.get("basePath")) });
    return c.json({ ok: true });
  });

  app.get("/auth/me", (c) => c.json({ user: c.get("user") }));

  // ---- password reset ------------------------------------------------------------

  app.post("/auth/password-reset", async (c) => {
    const rt = c.get("rt");
    const body = await readJson<{ email?: string }>(c);
    const base = resetEmailBase(c);
    if (!emailEnabled(rt) || !base) fail(400, "This OpenRev instance can't send password reset emails. Ask an admin for a link to set your password.");
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!isEmail(email)) fail(400, "Please enter a valid email address");
    // Limited per network peer and per address, like login. Every request counts, as each can send an email.
    const ipKey = "reset-ip:" + (getPeerIp(c) ?? "unknown");
    const emailKey = "reset-email:" + email;
    if (limited(ipKey, 10) || limited(emailKey, 3)) tooMany();
    record(ipKey);
    record(emailKey);
    // The same answer whether or not the account exists: looking it up and emailing happen after the response.
    rt.waitUntil(emailPasswordReset(rt, email, base));
    return c.json({ ok: true });
  });

  app.post("/auth/password-reset/confirm", async (c) => {
    const rt = c.get("rt");
    const body = await readJson<{ token?: string; password?: string }>(c);
    if (typeof body.password !== "string" || body.password.length < 8) fail(400, "Password must be at least 8 characters");
    // Links can't be guessed, but each try costs a lookup: failed ones are limited per network peer.
    const ipKey = "reset-confirm:" + (getPeerIp(c) ?? "unknown");
    if (limited(ipKey, 20)) tooMany();
    record(ipKey);
    const userId = await passwordLinkUser(rt.db, body.token);
    if (!userId) fail(400, INVALID_LINK);
    // Hashed before the link is used up, so the slow step can't come between using it and setting the password.
    const hash = await hashPassword(body.password);
    if (!(await usePasswordLink(rt.db, body.token!, userId, hash))) fail(400, INVALID_LINK);
    release(ipKey);
    await startSession(c, userId);
    const user = await rt.db.first<AuthUser>("SELECT id, email, name, is_admin FROM users WHERE id = ?", [userId]);
    return c.json({ user: user && { ...user, is_admin: Number(user.is_admin) } });
  });

  // ---- account ---------------------------------------------------------------

  app.patch("/account", async (c) => {
    const user = requireUser(c);
    const body = await readJson<{ name?: string; email?: string; current?: string }>(c);
    const db = c.get("rt").db;
    if (body.email !== undefined && body.email.toLowerCase() !== user.email) {
      if (!isEmail(body.email)) fail(400, "Invalid email");
      // Changing the sign-in email needs the password, so a stolen session can't take over the account.
      if (!(await checkCurrentPassword(db, user.id, body.current))) fail(400, "Enter your current password to change your email");
      const taken = await db.first<{ id: string }>("SELECT id FROM users WHERE email = ? AND id <> ?", [body.email.toLowerCase(), user.id]);
      if (taken) fail(409, "This email is already used by another account");
    }
    const email = body.email?.toLowerCase();
    if (email === undefined || email === user.email) {
      await db.run("UPDATE users SET name = COALESCE(?, name) WHERE id = ?", [body.name?.trim() ?? null, user.id]);
      return c.json({ ok: true });
    }
    // One transaction changes the address and the alerts that follow it, and only if the account still has the address
    // this request started with and the email alerts on its websites are the ones read, unchanged (their rows are
    // locked first). Otherwise nothing changes and the move is read again. The alerts are compared in parts, as D1
    // binds at most 100 values per statement. Within the transaction the account first gets a placeholder address
    // unique to this attempt, put back if any part differs; the alert updates and the new address need it, so a batch
    // that didn't make the change (another request did) writes nothing.
    const memberAlerts = "FROM alerts a JOIN site_members m ON m.site_id = a.site_id AND m.user_id = ? WHERE a.channel = 'email'";
    for (let attempt = 0; ; attempt++) {
      const marker = `changing:${uuid()}`;
      const moves = await emailAlertMoves(db, user.id, user.email, email, marker);
      await db.batch([
        ...chunks(moves.seen, 90).map((part) => ({ sql: `UPDATE alerts SET config = config WHERE id IN (${part.map(() => "?").join(", ")})`, params: part.map((r) => r.id) })),
        {
          sql: `UPDATE users SET email = ? WHERE id = ? AND email = ? AND (SELECT COUNT(*) ${memberAlerts}) = ?`,
          params: [marker, user.id, user.email, user.id, moves.seen.length],
        },
        ...chunks(moves.seen, 40).map((part) => ({
          sql: `UPDATE users SET email = ? WHERE id = ? AND email = ?
                AND (SELECT COUNT(*) ${memberAlerts} AND (${part.map(() => "(a.id = ? AND a.config = ?)").join(" OR ")})) <> ?`,
          params: [user.email, user.id, marker, user.id, ...part.flatMap((r) => [r.id, r.config]), part.length],
        })),
        ...moves.statements,
        { sql: "UPDATE users SET email = ?, name = COALESCE(?, name) WHERE id = ? AND email = ?", params: [email, body.name?.trim() ?? null, user.id, marker] },
        // Reset links emailed to the old address stop working once the address changes.
        { sql: "DELETE FROM password_resets WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)", params: [user.id, user.id, email] },
      ]);
      const now = await db.first<{ email: string }>("SELECT email FROM users WHERE id = ?", [user.id]);
      if (now?.email === email) {
        for (const siteId of moves.sites) invalidateAlerts(siteId);
        break;
      }
      if (now?.email !== user.email || attempt === 2) fail(409, "Your account changed while saving. Reload and try again.");
    }
    return c.json({ ok: true });
  });

  app.post("/account/password", async (c) => {
    const user = requireUser(c);
    const body = await readJson<{ current?: string; password?: string }>(c);
    const db = c.get("rt").db;
    if (!(await checkCurrentPassword(db, user.id, body.current))) fail(400, "Current password is incorrect");
    if (!body.password || body.password.length < 8) fail(400, "New password must be at least 8 characters");
    // Signs out every other session: a password change is how users cut off someone who got in. Unused reset links stop
    // working too.
    await db.batch([
      { sql: "UPDATE users SET password_hash = ? WHERE id = ?", params: [await hashPassword(body.password), user.id] },
      { sql: "DELETE FROM auth_sessions WHERE user_id = ?", params: [user.id] },
      { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [user.id] },
    ]);
    await startSession(c, user.id);
    return c.json({ ok: true });
  });

  app.get("/account/tokens", async (c) => {
    const user = requireUser(c);
    const rows = await c
      .get("rt")
      .db.all("SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? AND site_id IS NULL ORDER BY created_at DESC", [user.id]);
    return c.json({ tokens: rows });
  });

  app.post("/account/tokens", async (c) => {
    const user = requireUser(c);
    const body = await readJson<{ name?: string }>(c);
    const created = await createApiKey(c.get("rt").db, { userId: user.id, siteId: null, name: body.name?.trim() || "Account token" });
    return c.json(created);
  });

  app.delete("/account/tokens/:id", async (c) => {
    const user = requireUser(c);
    await c.get("rt").db.run("DELETE FROM api_keys WHERE id = ? AND user_id = ? AND site_id IS NULL", [c.req.param("id"), user.id]);
    return c.json({ ok: true });
  });

  // ---- instance admin ------------------------------------------------------------

  app.get("/admin/users", async (c) => {
    const user = requireUser(c);
    if (!user.is_admin) fail(403, "Admins only");
    const users = await c.get("rt").db.all("SELECT id, email, name, is_admin, created_at FROM users ORDER BY created_at ASC");
    return c.json({ users });
  });

  app.patch("/admin/settings", async (c) => {
    const user = requireUser(c);
    if (!user.is_admin) fail(403, "Admins only");
    const body = await readJson<{ signupEnabled?: boolean }>(c);
    if (typeof body.signupEnabled === "boolean") await setInstanceValue(c.get("rt").db, "signup_enabled", String(body.signupEnabled));
    return c.json({ ok: true });
  });

  /** A link to set a user's password, for the admin to send them by hand (e.g. on instances without email). */
  app.post("/admin/users/:id/password-link", async (c) => {
    const user = requireUser(c);
    if (!user.is_admin) fail(403, "Admins only");
    const db = c.get("rt").db;
    const target = await db.first<{ id: string; email: string; password_hash: string }>("SELECT id, email, password_hash FROM users WHERE id = ?", [c.req.param("id")]);
    if (!target) fail(404, "User not found");
    const link = await newPasswordLink(target, ADMIN_LINK_TTL);
    const [inserted] = await db.batch(link.statements);
    if (!inserted.changes) fail(409, "This account changed meanwhile. Try again.");
    return c.json({ url: passwordLinkUrl(publicUrl(c), link.token), email: target.email, expiresAt: link.expiresAt });
  });

  app.patch("/admin/users/:id", async (c) => {
    const user = requireUser(c);
    if (!user.is_admin) fail(403, "Admins only");
    const body = await readJson<{ is_admin?: boolean }>(c);
    if (c.req.param("id") === user.id) fail(400, "You can't change your own admin status");
    if (typeof body.is_admin === "boolean") {
      await c.get("rt").db.run("UPDATE users SET is_admin = ? WHERE id = ?", [body.is_admin ? 1 : 0, c.req.param("id")]);
    }
    return c.json({ ok: true });
  });

  app.delete("/admin/users/:id", async (c) => {
    const user = requireUser(c);
    if (!user.is_admin) fail(403, "Admins only");
    const id = c.req.param("id");
    if (id === user.id) fail(400, "You can't delete your own account here");
    await c.get("rt").db.batch([
      // Changes nothing: it locks the account's row before its sessions and links, the order a password-link
      // confirmation takes them in, so on PostgreSQL the two queue instead of deadlocking.
      { sql: "UPDATE users SET password_hash = password_hash WHERE id = ?", params: [id] },
      { sql: "DELETE FROM invites WHERE created_by = ?", params: [id] },
      { sql: "DELETE FROM site_members WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM auth_sessions WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM api_keys WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM users WHERE id = ?", params: [id] },
    ]);
    return c.json({ ok: true });
  });

  return app;
}
