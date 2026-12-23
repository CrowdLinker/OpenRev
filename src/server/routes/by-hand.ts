import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { ByHandError, setByHand, undoByHand } from "../services/by-hand";
import type { PaymentRow } from "../services/payments";
import { suggestVisits } from "../services/suggest";
import { REVENUE_HIDDEN } from "../lib/revenue";
import { fail, readJson, siteForUser } from "./helpers";

/** For a sale without a source: the visits it may have come from, and saying where it did. For admins who see revenue. */
export function byHandRoutes() {
  const app = new Hono<AppEnv>();
  const siteOf = async (c: Context<AppEnv>) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, "admin");
    if (!canSeeRevenue) fail(403, REVENUE_HIDDEN);
    return site;
  };

  app.get("/sites/:siteId/payments/:paymentId/suggestions", async (c) => {
    const site = await siteOf(c);
    const db = c.get("rt").db;
    const p = await db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND id = ?", [site.id, c.req.param("paymentId")]);
    if (!p) fail(404, "Payment not found");
    return c.json({ suggestions: await suggestVisits(db, site.id, p) });
  });

  /** `{ visit }`, `{ source }` or `{ outside: true }`. */
  app.post("/sites/:siteId/payments/:paymentId/source", async (c) => {
    const site = await siteOf(c);
    const body = await readJson<{ visit?: unknown; source?: unknown; outside?: unknown }>(c);
    const source = typeof body.source === "string" ? body.source.trim().slice(0, 100) : "";
    const say = typeof body.visit === "string" && body.visit ? { visit: body.visit } : source ? { source } : body.outside === true ? { outside: true as const } : fail(400, "Say where the sale came from");
    try {
      return c.json({ followed: await setByHand(c.get("rt"), site, c.req.param("paymentId"), say) });
    } catch (err) {
      if (err instanceof ByHandError) fail(400, err.message);
      throw err;
    }
  });

  app.delete("/sites/:siteId/payments/:paymentId/source", async (c) => {
    const site = await siteOf(c);
    return c.json({ undone: await undoByHand(c.get("rt"), site, c.req.param("paymentId")) });
  });
  return app;
}
