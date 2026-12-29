import { Hono, type Context } from "hono";
import { DEFAULT_FORM, FORM_LIMITS, FORM_SETTINGS_MAX, FormError } from "../../shared/forms";
import type { AppEnv } from "../context";
import { changeFormSettings, createForm, deleteForm, FormChanged, formSettings, getForm, listForms, updateForm, type FormChange } from "../services/forms";
import { fail, readJson, siteForUser } from "./helpers";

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
