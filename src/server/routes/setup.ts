import { Hono } from "hono";
import { publicUrl, type AppEnv } from "../context";
import { safeEqual } from "../lib/crypto";
import { uuid } from "../lib/ids";
import { isEmail } from "../lib/validate";
import { NO_PASSWORD } from "../services/auth";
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

  return app;
}
