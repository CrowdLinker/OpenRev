import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { emailEnabled } from "../services/email";
import { isEmail } from "../lib/validate";
import { getsWeekly, previewWeekly, startWeekly, stopWeekly, testWeekly } from "../services/weekly-email";
import { fail, requireUser, siteForUser } from "./helpers";

/**
 * The weekly digest for yourself, in one click. For owners and admins, like every alert. Unlike other digests, also for
 * those who can't see revenue: it only goes to their own address, which gets the version without it.
 */
export function weeklyEmailRoutes() {
  const app = new Hono<AppEnv>();
  const ask = async (c: Context<AppEnv>) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, "admin");
    const { id, email } = requireUser(c);
    return { rt: c.get("rt"), site, canSeeRevenue, person: { id, email } };
  };
  const canSend = (c: Context<AppEnv>, email: string) => {
    if (!emailEnabled(c.get("rt"))) fail(400, "Email isn't set up on this instance");
    if (!isEmail(email)) fail(400, "Your account has no email address OpenRev can send to");
  };

  app.get("/sites/:siteId/weekly-email", async (c) => {
    const { rt, site, person } = await ask(c);
    return c.json({ on: await getsWeekly(rt, site, person), email: person.email, emailEnabled: emailEnabled(rt) && isEmail(person.email), stopLink: !!rt.config.publicUrl });
  });
  app.post("/sites/:siteId/weekly-email", async (c) => {
    const { rt, site, person } = await ask(c);
    canSend(c, person.email);
    await startWeekly(rt, site, person);
    return c.json({ on: true });
  });
  app.delete("/sites/:siteId/weekly-email", async (c) => {
    const { rt, site, person } = await ask(c);
    await stopWeekly(rt, site, person);
    return c.json({ on: false });
  });
  app.get("/sites/:siteId/weekly-email/preview", async (c) => {
    const { rt, site, canSeeRevenue } = await ask(c);
    return c.json(await previewWeekly(rt, site, canSeeRevenue));
  });
  app.post("/sites/:siteId/weekly-email/test", async (c) => {
    const { rt, site, canSeeRevenue, person } = await ask(c);
    canSend(c, person.email);
    let sent: boolean;
    try {
      sent = await testWeekly(rt, site, person, canSeeRevenue, 5, 600_000);
    } catch (err) {
      return fail(400, err instanceof Error ? err.message : String(err));
    }
    if (!sent) fail(429, "You were sent several of these in the last 10 minutes. Try again later.");
    return c.json({ ok: true });
  });
  return app;
}
