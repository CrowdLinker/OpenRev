import { Hono } from "hono";
import { publicUrl, type AppEnv } from "../context";
import { safeEqual } from "../lib/crypto";
import { uuid } from "../lib/ids";
import { isProxyVersion, PROXY_ROLES, proxyAuthEnabled, type ProxyRole } from "../lib/proxy-auth";
import { isEmail } from "../lib/validate";
import { NO_PASSWORD } from "../services/auth";
import { applyProxyUser, forgetProxyUser } from "../services/proxy-users";
import { emailEnabled, sendEmail } from "../services/email";
import { newPasswordLink, OWNER_LINK_TTL, passwordEmail, passwordLinkUrl } from "../services/password-reset";
import { fail, readJson } from "./helpers";

const TAKEN = "This instance already has an account";

/**
 * One-time set-up of the first account, for instances created by a script or a hosting control plane that holds
 * PROVISIONING_SECRET. Without it the route doesn't exist, and the first person to sign up becomes the admin as usual.
 */
export function setupRoutes() {
  const app = new Hono<AppEnv>();

  /**
   * POST /api/setup/owner `{ email, name?, sendEmail? }` with `Authorization: Bearer <PROVISIONING_SECRET>`: creates
   * the owner as an instance admin without a password, turns open sign-up off, and returns a link to set the password
   * (valid 7 days). Only while the instance has no users, with one exception: called again with the same address while
   * that owner is still the only account and has no password, it returns a new link. So a caller can retry when the
   * answer was lost, or replace a link that expired before it was used.
   */
  app.all("/setup/owner", async (c) => {
    const rt = c.get("rt");
    const secret = rt.config.provisioningSecret;
    if (!secret) return c.json({ error: "Not found" }, 404);
    if (c.req.method !== "POST") return c.json({ error: "Use POST" }, 405, { Allow: "POST" });
    if (!safeEqual(c.req.header("authorization") ?? "", `Bearer ${secret}`)) return c.json({ error: "Unauthorized" }, 401);

    const body = await readJson<{ email?: string; name?: string; sendEmail?: boolean }>(c);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!isEmail(email)) fail(400, "Enter the owner's email address");

    const respond = async (user: { id: string; email: string; name: string | null }, link: { token: string; expiresAt: number }) => {
      const setPasswordUrl = passwordLinkUrl(publicUrl(c), link.token);
      let emailed = false;
      let emailError: string | undefined;
      if (body.sendEmail === true && emailEnabled(rt)) {
        try {
          await sendEmail(rt, passwordEmail("owner", user.email, setPasswordUrl));
          emailed = true;
        } catch (err) {
          // The account exists either way: the caller still has the link to send.
          emailError = (err as Error).message;
          console.error("[openrev] owner set-up email failed:", emailError);
        }
      }
      return c.json({
        user: { ...user, is_admin: 1 },
        setPasswordUrl,
        expiresAt: link.expiresAt,
        emailed,
        ...(emailError ? { emailError } : {}),
      });
    };

    const existing = await rt.db.all<{ id: string; email: string; name: string | null; password_hash: string }>(
      "SELECT id, email, name, password_hash FROM users LIMIT 2",
    );
    if (existing.length) {
      const [owner] = existing;
      if (existing.length > 1 || owner.email !== email || owner.password_hash !== NO_PASSWORD) fail(409, TAKEN);
      // The same owner, still without a password: a new link replaces the old one. The link is bound to "no
      // password": if the owner sets one meanwhile, it isn't written, or, written in the same moment, never works.
      const link = await newPasswordLink(owner, OWNER_LINK_TTL);
      const [written] = await rt.db.batch(link.statements);
      if (!written.changes) fail(409, TAKEN);
      return respond(owner, link);
    }

    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
    const id = uuid();
    const now = Date.now();
    const link = await newPasswordLink({ id, email, password_hash: NO_PASSWORD }, OWNER_LINK_TTL, now);
    const [, created] = await rt.db.batch([
      // A claim, so concurrent set-ups take turns: on PostgreSQL the second waits here for the first to finish, then
      // finds its account below and creates nothing. It's removed again before the end.
      { sql: "INSERT INTO instance (key, value) VALUES ('owner_setup', ?) ON CONFLICT (key) DO NOTHING", params: [id] },
      {
        sql: `INSERT INTO users (id, email, name, password_hash, is_admin, created_at)
              SELECT ?, ?, ?, ?, 1, CAST(? AS BIGINT) WHERE NOT EXISTS (SELECT 1 FROM users)`,
        params: [id, email, name, NO_PASSWORD, now],
      },
      { sql: "DELETE FROM instance WHERE key = 'owner_setup' AND value = ?", params: [id] },
      // Others join with an invitation, unless the owner opens sign-up in Account → Instance administration.
      { sql: "INSERT INTO instance (key, value) VALUES ('signup_enabled', 'false') ON CONFLICT (key) DO UPDATE SET value = excluded.value" },
      ...link.statements,
    ]);
    if (!created.changes) fail(409, TAKEN);
    return respond({ id, email, name }, link);
  });

  /**
   * POST /api/setup/proxy-users `{ sub, email, name?, role, revenue?, version? }` with `Authorization: Bearer
   * <PROVISIONING_SECRET>`: tells OpenRev about a person of the sign-in proxy before or after they sign in (proxy
   * sign-in, lib/proxy-auth.ts). `role` is owner, admin, member, or "removed" when they left: then their account loses
   * its API keys, sessions and memberships, and only a later call with a role lets them in again (`email` can be left
   * out). Calling it again with the same values changes nothing. Exists only with both PROVISIONING_SECRET and proxy
   * sign-in. Answers `{ ok, user, changed }`; `user` is null for a removal of someone OpenRev never knew.
   *
   * With "removed", `forget: true` also erases the person: their name and address, their address in email alerts, and
   * the Google connections they made. For someone who deleted their account with the proxy. See forgetProxyUser.
   *
   * `version` (optional) puts calls for one person in order when they arrive late or out of order: a whole number from
   * 1 to 2^53 - 1 that the proxy raises every time it changes the person (a counter on the person, or a timestamp of
   * the change only if it strictly increases for each person). OpenRev keeps the highest version it applied for each
   * `sub`, removals included. A call with a lower version is stale: it changes nothing and answers 200 with
   * `stale: true`, and `user` as the account is now. A call with the same version applies again, so a resend of the
   * same change changes nothing, and a resend puts back values that a call without a version changed since. Calls
   * without `version` work as before and leave the stored version alone. With `version`, the answer also has `stale`
   * and `version` (the highest version OpenRev has now). See services/proxy-users.ts for how it stays in order when
   * calls run at the same time.
   */
  app.all("/setup/proxy-users", async (c) => {
    const rt = c.get("rt");
    const secret = rt.config.provisioningSecret;
    if (!secret || !proxyAuthEnabled(rt.config)) return c.json({ error: "Not found" }, 404);
    if (c.req.method !== "POST") return c.json({ error: "Use POST" }, 405, { Allow: "POST" });
    if (!safeEqual(c.req.header("authorization") ?? "", `Bearer ${secret}`)) return c.json({ error: "Unauthorized" }, 401);

    const body = await readJson<{ sub?: unknown; email?: unknown; name?: unknown; role?: unknown; revenue?: unknown; version?: unknown; forget?: unknown }>(c);
    const sub = typeof body.sub === "string" ? body.sub : "";
    if (!sub || sub.length > 255 || /[\u0000-\u001f\u007f]/.test(sub)) fail(400, "`sub` must be the person's id in the proxy");
    const role = body.role;
    if (role !== "removed" && !(typeof role === "string" && (PROXY_ROLES as readonly string[]).includes(role))) {
      fail(400, "`role` must be owner, admin, member or removed");
    }
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (email ? !isEmail(email) : role !== "removed") fail(400, "`email` must be the person's email address");
    if (body.revenue !== undefined && typeof body.revenue !== "boolean") fail(400, "`revenue` must be true or false");
    if (body.name !== undefined && body.name !== null && typeof body.name !== "string") fail(400, "`name` must be a string");
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 200) : null;
    const version = body.version ?? undefined;
    if (version !== undefined && !isProxyVersion(version)) fail(400, "`version` must be a whole number from 1 to 9007199254740991");

    if (body.forget !== undefined && typeof body.forget !== "boolean") fail(400, "`forget` must be true or false");
    if (body.forget === true && role !== "removed") fail(400, "`forget` needs the role removed");

    const result = await applyProxyUser(
      rt.db,
      { sub, email: email || undefined, name, role: role as ProxyRole | "removed", revenue: body.revenue === true, ...(version !== undefined ? { version } : {}) },
      "sync",
    );
    if (!result.ok) fail(409, "This email belongs to another account in OpenRev");
    // A stale call changes nothing: a newer one decides whether they're here. Also without an account in the answer: one
    // can be made and removed while this call runs.
    const forgotten = body.forget === true && !result.stale ? await forgetProxyUser(rt, sub) : null;
    const account = forgotten?.user ?? result.user;
    const user = account && {
      id: account.id,
      email: account.email,
      name: account.name,
      is_admin: account.is_admin,
      role: account.proxy_role,
      revenue: account.proxy_revenue === 1,
    };
    // A stale call answers the version OpenRev has; any other call, once applied, leaves its own version stored.
    const order = version === undefined ? {} : { stale: result.stale === true, version: result.stale ? result.stored : version };
    return c.json({ ok: true, user, changed: result.changed || forgotten?.changed === true, ...order });
  });

  return app;
}
