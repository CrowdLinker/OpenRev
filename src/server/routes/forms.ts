import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { DEFAULT_FORM, FORM_LIMITS, FORM_SETTINGS_MAX, FormError } from "../../shared/forms";
import type { AppEnv } from "../context";
import { changeFormSettings, createForm, deleteForm, FormChanged, formSettings, getForm, listForms, updateForm, type FormChange } from "../services/forms";
import { DatabaseBusyError } from "../db/types";
import { whileBusy } from "../db/while-busy";
import { uuid } from "../lib/ids";
import { RateLimiter } from "../lib/rate-limit";
import { clearOldText, publicForms, recordAnswer, recordShown, type IncomingAnswer } from "../services/form-answers";
import { fail, readJson, siteForUser } from "./helpers";
import { optedOut, requestMeta } from "./public";

const siteId = (c: Context<AppEnv>) => c.req.param("siteId")!;
const NOT_FOUND = "Form not found. It may have been deleted";

/** Says what's wrong with a form instead of failing. */
async function checked<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof FormError) fail(400, err.message);
    if (err instanceof FormChanged) fail(409, err.message);
    throw err;
  }
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};
const MAX_BYTES = 16 * 1024;
/** Answers per address in ten minutes, and how often forms may say they were shown. An office behind one address stays well under it. */
const ANSWERS = 60;
const SHOWN = 600;
const answers = new RateLimiter(10 * 60_000);
const shown = new RateLimiter(10 * 60_000);

/** Where visitors' browsers get the live forms and send answers. Public, like /api/events. */
export function formAnswerRoutes() {
  const app = new Hono<AppEnv>();

  app.options("/api/forms", (c) => c.body(null, 204, cors));

  app.get("/api/forms", async (c) => {
    const website = c.req.query("website") ?? "";
    const forms = website && website.length <= 64 ? await publicForms(c.get("rt").db, website) : [];
    return c.json({ forms }, 200, { ...cors, "Cache-Control": "public, max-age=60" });
  });

  app.post("/api/forms", bodyLimit({ maxSize: MAX_BYTES, onError: (c) => c.json({ ok: false, reason: "too_large" }, 413, cors) }), async (c) => {
    let body: IncomingAnswer | null = null;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      /* refused below */
    }
    if (!body || typeof body !== "object" || (body.type !== "shown" && body.type !== "answer")) return c.json({ ok: false, reason: "invalid" }, 400, cors);
    const meta = { ...(await requestMeta(c)), optedOut: optedOut(c) };
    const [limiter, max] = body.type === "answer" ? [answers, ANSWERS] : [shown, SHOWN];
    const key = meta.ip ?? "";
    if (limiter.limited(key, max)) return c.json({ ok: false, reason: "too_many" }, 429, cors);
    limiter.record(key);
    const rt = c.get("rt");
    const incoming = body;
    const id = uuid();
    const at = Date.now();
    const storing = whileBusy(() => (incoming.type === "answer" ? recordAnswer(rt, incoming, meta, id, at) : recordShown(rt, incoming, meta, at)));
    // On Workers this goes on when the visitor leaves meanwhile.
    rt.waitUntil(storing.catch(() => {}));
    try {
      return c.json(await storing, 202, cors);
    } catch (err) {
      if (!(err instanceof DatabaseBusyError)) throw err;
      return c.json({ ok: false, reason: "busy" }, 503, { ...cors, "Retry-After": String(err.retryAfter) });
    }
  });

  return app;
}

/** Forms, under /api/sites/:siteId/forms. Members see them, owners and admins change them. Never on share links. */
export function formRoutes() {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, siteId(c));
    const { live: _live, ...settings } = formSettings(site.settings);
    return c.json({ forms: await listForms(c.get("rt").db, site.id, canSeeRevenue), settings, canEdit: role !== "viewer", limits: { ...FORM_LIMITS, ...FORM_SETTINGS_MAX }, defaults: DEFAULT_FORM });
  });

  app.post("/", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    return c.json({ form: await checked(createForm(c.get("rt").db, site.id, await readJson(c))) }, 201);
  });

  app.patch("/settings", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    const saved = await checked(changeFormSettings(c.get("rt").db, site.id, await readJson(c)));
    if (!saved) fail(404, "Website not found");
    // Now, not tonight: somebody who shortens it wants it gone. The daily job does what a big website has left.
    await clearOldText(c.get("rt"), site.id, { ...site.settings, forms: saved }, Date.now(), 10);
    const { live: _live, ...settings } = saved;
    return c.json({ settings });
  });

  app.get("/:formId", async (c) => {
    const { site, role } = await siteForUser(c, siteId(c));
    const form = await getForm(c.get("rt").db, site.id, c.req.param("formId"));
    if (!form) fail(404, NOT_FOUND);
    return c.json({ form, canEdit: role !== "viewer" });
  });

  app.patch("/:formId", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    const form = await checked(updateForm(c.get("rt").db, site.id, c.req.param("formId"), await readJson<FormChange>(c)));
    if (!form) fail(404, NOT_FOUND);
    return c.json({ form });
  });

  app.delete("/:formId", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    if (!(await checked(deleteForm(c.get("rt").db, site.id, c.req.param("formId"))))) fail(404, NOT_FOUND);
    return c.json({ ok: true });
  });

  return app;
}
