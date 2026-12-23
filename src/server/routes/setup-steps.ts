import { Hono } from "hono";
import type { AppEnv } from "../context";
import { setupSteps } from "../services/setup";
import { siteForUser } from "./helpers";

/** The dashboard's set-up checklist, for admins. */
export function setupStepRoutes() {
  const app = new Hono<AppEnv>();
  app.get("/sites/:siteId/setup", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId"), "admin");
    return c.json({ steps: await setupSteps(c.get("rt"), site) });
  });
  return app;
}
