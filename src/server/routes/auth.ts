import { cleanRights, readRights } from "../../shared/phone-rights";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getPeerIp, publicUrl, VERSION, type AppEnv, type AuthUser } from "../context";
import type { Database } from "../db/types";
import { cleanBaseUrl, cookiePath } from "../lib/base-path";
import { hashPassword, sha256Hex, verifyPassword } from "../lib/crypto";
import { oauthClient } from "../lib/google";
import { proxyAuthEnabled, publicProxyAuth } from "../lib/proxy-auth";
import { RateLimiter } from "../lib/rate-limit";
import { isEmail } from "../lib/validate";
import {
  authenticate,
  createApiKey,
  createPairing,
  createSession,
  createUser,
  deleteSession,
  NOT_A_PAIRING,
  SESSION_COOKIE,
  SESSION_TTL,
  signupEnabled,
  userCount,
} from "../services/auth";
import { allAlertScope, memberAlertScope, nonMemberAlertScope, moveAccountEmail, removeWithAlerts } from "../services/account-email";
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
import { fail, optionalText, readJson, requireUser } from "./helpers";

// Best-effort, per-isolate throttling of login and signup attempts, in 15-minute windows.
const attempts = new RateLimiter(15 * 60 * 1000);
const limited = (key: string, max: number) => attempts.limited(key, max);
const record = (key: string) => attempts.record(key);
const release = (key: string) => attempts.release(key);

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
    /** With proxy sign-in: the proxy's login, logout and account links (null when unset). OpenRev's own sign-in is off. */
    const proxyAuth = publicProxyAuth(rt.config);
    return c.json({
      version: VERSION,
      platform: rt.platform,
      hasUsers: users > 0,
      signupEnabled: proxyAuth ? false : await signupEnabled(rt.db, rt.config),
      emailEnabled: emailEnabled(rt),
      /** "Forgot password?" can email a link: email works, and there's an address to link to (see resetEmailBase). */
      passwordReset: !proxyAuth && emailEnabled(rt) && !!resetEmailBase(c),
      /** The instance has an OAuth client, so the dashboard offers "Connect with Google". */
      googleOAuth: !!oauthClient(rt.config),
      googleAds: !!oauthClient(rt.config) && !!rt.config.googleAds,
      metaAds: !!rt.config.metaAds,
      /** A demo instance (`DEMO_MODE`): its share links can also show Visitors, Recordings, Heatmaps, Speed and Health. */
      demoMode: !!rt.config.demoMode,
      /** TRACKER_URL: the base of the tracking script in the snippet. Null: the dashboard's own address. */
      trackerUrl: cleanBaseUrl(rt.config.trackerUrl),
      ...(proxyAuth ? { proxyAuth } : {}),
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
    if (!body.email || !body.password || typeof body.email !== "string" || typeof body.password !== "string") fail(400, "Email and password are required");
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
    if (body.email !== undefined && typeof body.email !== "string") fail(400, "Invalid email");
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
      await db.run("UPDATE users SET name = COALESCE(?, name) WHERE id = ?", [optionalText(body.name) ?? null, user.id]);
      return c.json({ ok: true });
    }
    // The address moves in the email alerts on the member's websites too (see moveAccountEmail).
    if (!(await moveAccountEmail(db, user, email, { name: optionalText(body.name) ?? null, scope: memberAlertScope(user.id) }))) {
      fail(409, "Your account changed while saving. Reload and try again.");
    }
    return c.json({ ok: true });
  });

  app.post("/account/password", async (c) => {
    const user = requireUser(c);
    const body = await readJson<{ current?: string; password?: string }>(c);
    const db = c.get("rt").db;
    if (!(await checkCurrentPassword(db, user.id, body.current))) fail(400, "Current password is incorrect");
    if (typeof body.password !== "string" || body.password.length < 8) fail(400, "New password must be at least 8 characters");
    // Signs out every other session: a password change is how users cut off someone who got in. Unused reset links stop
    // working too, and assistants connected by signing in are disconnected. API keys stay: they may run in other systems.
    await db.batch([
      { sql: "UPDATE users SET password_hash = ? WHERE id = ?", params: [await hashPassword(body.password), user.id] },
      { sql: "DELETE FROM auth_sessions WHERE user_id = ?", params: [user.id] },
      { sql: "DELETE FROM assistants WHERE user_id = ?", params: [user.id] },
      { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [user.id] },
    ]);
    await startSession(c, user.id);
    return c.json({ ok: true });
  });

  app.get("/account/tokens", async (c) => {
    const user = requireUser(c);
    const rows = await c
      .get("rt")
      .db.all(`SELECT id, name, prefix, created_at, last_used_at, rights FROM api_keys WHERE user_id = ? AND site_id IS NULL AND ${NOT_A_PAIRING} ORDER BY created_at DESC`, [user.id]);
    return c.json({ tokens: rows.map((row) => ({ ...row, rights: readRights(row.rights) })) });
  });

  app.post("/account/tokens", async (c) => {
    const user = requireUser(c);
    const body = await readJson<{ name?: string }>(c);
    const created = await createApiKey(c.get("rt").db, { userId: user.id, siteId: null, name: optionalText(body.name) || "Account token" });
    return c.json(created);
  });

  app.delete("/account/tokens/:id", async (c) => {
    const user = requireUser(c);
    await c.get("rt").db.run("DELETE FROM api_keys WHERE id = ? AND user_id = ? AND site_id IS NULL", [c.req.param("id"), user.id]);
    return c.json({ ok: true });
  });

  /** A one-time code for the phone app, which exchanges it at POST /api/v1/pair for its own account token. */
  app.post("/account/pairing", async (c) => {
    const user = requireUser(c);
    const { rights } = await readJson<{ rights?: unknown }>(c);
    return c.json(await createPairing(c.get("rt").db, user.id, cleanRights(rights)));
  });

  // ---- instance admin ------------------------------------------------------------

  app.get("/admin/users", async (c) => {
    const user = requireUser(c);
    if (!user.is_admin) fail(403, "Admins only");
    const rt = c.get("rt");
    if (proxyAuthEnabled(rt.config)) {
      // `proxy_role`: the person's role in the sign-in proxy (null for accounts it never signed in).
      const rows = await rt.db.all<Record<string, unknown>>("SELECT id, email, name, is_admin, created_at, proxy_role FROM users ORDER BY created_at ASC");
      return c.json({ users: rows });
    }
    const users = await rt.db.all("SELECT id, email, name, is_admin, created_at FROM users ORDER BY created_at ASC");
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
      const rt = c.get("rt");
      // With proxy sign-in, the proxy decides who its people's admins are: every sign-in would undo the change.
      if (proxyAuthEnabled(rt.config)) {
        const target = await rt.db.first<{ external_id: string | null }>("SELECT external_id FROM users WHERE id = ?", [c.req.param("id")]);
        if (target?.external_id) fail(400, "This person's role comes from the sign-in proxy. Change it there.");
      }
      const id = c.req.param("id");
      if (body.is_admin) await rt.db.run("UPDATE users SET is_admin = 1 WHERE id = ?", [id]);
      else {
        // Someone who stops being an instance admin no longer sees the websites they aren't a member of: their address
        // leaves those websites' email alerts in the same transaction, as it does when a member is removed.
        const changed = await removeWithAlerts(rt.db, id, nonMemberAlertScope(id), [{ sql: "UPDATE users SET is_admin = 0 WHERE id = ?", params: [id] }]);
        if (!changed) fail(409, "The email alerts kept changing, so the role wasn't changed. Try again.");
      }
    }
    return c.json({ ok: true });
  });

  app.delete("/admin/users/:id", async (c) => {
    const user = requireUser(c);
    if (!user.is_admin) fail(403, "Admins only");
    const id = c.req.param("id");
    if (id === user.id) fail(400, "You can't delete your own account here");
    const db = c.get("rt").db;
    // Their address leaves every website's email alerts in the same transaction. That takes the alerts' rows, then the
    // account's, then its sessions and links: the order an email change and a password-link confirmation take them in,
    // so on PostgreSQL they queue instead of deadlocking.
    const deleted = await removeWithAlerts(db, id, allAlertScope, [
      { sql: "DELETE FROM invites WHERE created_by = ?", params: [id] },
      { sql: "DELETE FROM site_members WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM auth_sessions WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM api_keys WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM assistants WHERE user_id = ?", params: [id] },
      { sql: "DELETE FROM users WHERE id = ?", params: [id] },
    ]);
    if (!deleted) fail(409, "The email alerts kept changing, so the account wasn't deleted. Try again.");
    return c.json({ ok: true });
  });

  return app;
}
