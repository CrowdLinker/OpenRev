import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "../context";
import { isFromApple, readPostback } from "../lib/apple-postbacks";
import { installSettings, InstallSettingsError, isListedApp, recordPostback, saveInstallSettings } from "../services/installs";
import { getSiteCached } from "../services/sites";
import { fail, readJson, siteForUser } from "./helpers";

/** Settings → Tracking code → App installs. */
export function installRoutes() {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId")!, "admin");
    return c.json(await installSettings(c.get("rt"), site.id));
  });

  app.patch("/", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId")!, "admin");
    const body = await readJson<{ meta_keys?: unknown; app_store_ids?: unknown }>(c);
    try {
      await saveInstallSettings(c.get("rt"), site.id, { metaKeys: body.meta_keys, appStoreIds: body.app_store_ids });
    } catch (err) {
      if (err instanceof InstallSettingsError) fail(400, err.message);
      throw err;
    }
    return c.json(await installSettings(c.get("rt"), site.id));
  });

  return app;
}

/**
 * Where a website forwards the two addresses iPhones send ad postbacks to. Devices try again for some days when the
 * answer isn't 200, so whatever would be the same next time is answered with 200 or 400.
 */
export function postbackRoutes() {
  const app = new Hono<AppEnv>();
  app.use("/:siteId", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ ok: false, reason: "payload_too_large" }, 413) }));
  app.post("/:siteId", async (c) => {
    const { db } = c.get("rt");
    const body = await c.req.json().catch(() => null);
    const read = readPostback(body);
    if (!read) return c.json({ ok: false, reason: "invalid_postback" }, 400);
    const siteId = c.req.param("siteId");
    const site = siteId.length <= 64 ? await getSiteCached(db, siteId) : null;
    if (!site) return c.json({ ok: false, reason: "unknown_website" }, 404);
    // Apple signs postbacks for every app, so the signature alone doesn't say it's about this website's.
    if (!(await isListedApp(db, site.id, read.postback.app_store_id))) return c.json({ ok: false, reason: "app_not_listed" }, 404);
    if (!(await isFromApple(read))) return c.json({ ok: false, reason: "invalid_signature" }, 400);
    if (read.postback.test) return c.json({ ok: true, counted: false, reason: "test_postback" });
    if (!read.postback.won) return c.json({ ok: true, counted: false, reason: "did_not_win" });
    await recordPostback(db, site.id, read.postback);
    return c.json({ ok: true, counted: true });
  });
  return app;
}
