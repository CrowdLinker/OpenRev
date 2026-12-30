import { Hono } from "hono";
import type { AppEnv } from "../context";
import type { IntegrationRow } from "../services/integrations";
import { setupSteps } from "../services/setup";
import { checkoutLook, lastOpenedCheckout, simulateSale } from "../services/test-checkout";
import { fail, readJson, siteForUser } from "./helpers";

/** The dashboard's set-up checklist and test checkout, for admins. Neither says an amount. */
export function setupStepRoutes() {
  const app = new Hono<AppEnv>();
  app.get("/sites/:siteId/setup", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    return c.json(await setupSteps(c.get("rt"), site, { check: true }));
  });

  /** Whether OpenRev can ask the payment provider for the last opened checkout. */
  app.get("/sites/:siteId/test-checkout", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const rows = await c.get("rt").db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? ORDER BY created_at ASC", [site.id]);
    return c.json({ look: await checkoutLook(c.get("rt"), rows) });
  });

  app.post("/sites/:siteId/test-checkout", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    try {
      return c.json({ checkout: await lastOpenedCheckout(c.get("rt"), site) });
    } catch (err) {
      return fail(400, err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/sites/:siteId/test-checkout/simulate", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    const body = await readJson<{ visitor_id?: unknown; provider?: unknown }>(c);
    const visitorId = typeof body.visitor_id === "string" ? body.visitor_id.trim().slice(0, 200) : "";
    if (!visitorId) fail(400, "Enter the visitor id your checkout sent");
    return c.json(await simulateSale(c.get("rt"), site, typeof body.provider === "string" ? body.provider.slice(0, 40) : "custom", visitorId));
  });
  return app;
}
