import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { safeEqual } from "../lib/crypto";
import { verifyApiKey } from "../services/auth";
import { pageviewUsage, parseUsageMonths, USAGE_MONTHS_MAX } from "../services/usage";
import { fail } from "./helpers";
import { allNumbers } from "./public-numbers";

/**
 * Instance usage can be read by an instance admin, signed in or with one of their account tokens (`ort_`), and, when
 * PROVISIONING_SECRET is set, by a caller sending `Authorization: Bearer <PROVISIONING_SECRET>`, such as a hosting
 * control plane. Other signed-in users and keys get 403; requests without credentials get 401.
 */
async function requireUsageReader(c: Context<AppEnv>) {
  const rt = c.get("rt");
  const authorization = c.req.header("authorization") ?? "";
  const secret = rt.config.provisioningSecret;
  if (secret && safeEqual(authorization, `Bearer ${secret}`)) return;
  const user = c.get("user");
  if (user?.is_admin) return;
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  const key = token ? await verifyApiKey(rt.db, token) : null;
  // Website keys (`or_`) belong to one website; the whole instance needs an admin's account token.
  const owner = key && !key.siteId ? await rt.db.first<{ is_admin: number }>("SELECT is_admin FROM users WHERE id = ?", [key.userId]) : null;
  if (owner && Number(owner.is_admin)) return;
  if (!user && !key) fail(401, "Sign in as an instance admin, or send an admin's account token as Authorization: Bearer <token>");
  fail(403, "Admins only");
}

export function usageRoutes() {
  const app = new Hono<AppEnv>();

  // Pageviews per calendar month in UTC, for the whole instance and each website.
  app.get("/usage", async (c) => {
    await requireUsageReader(c);
    const months = parseUsageMonths(c.req.query("months"));
    if (months === null) fail(400, `\`months\` must be a whole number from 1 to ${USAGE_MONTHS_MAX}`);
    const rt = c.get("rt");
    const { problems, full, ...usage } = await pageviewUsage(rt.db, { months });
    // Without RAW_MAX_GB those jobs don't run, so what they said last isn't news.
    return c.json(rt.config.rawMaxGb ? { ...usage, ...(problems ? { problems } : {}), ...(full ? { full } : {}) } : usage);
  });

  // The public numbers of every website that shows them, for a page about several websites.
  app.get("/numbers", async (c) => {
    await requireUsageReader(c);
    return c.json({ websites: await allNumbers(c) });
  });

  return app;
}
