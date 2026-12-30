import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { DEFAULT_FORM, FORM_LIMITS, FORM_SETTINGS_MAX, FormError } from "../../shared/forms";
import type { AppEnv } from "../context";
import { allForms, changeFormSettings, createForm, deleteForm, FormChanged, formSettings, getForm, listForms, updateForm, type FormChange } from "../services/forms";
import { DatabaseBusyError, unlimitedReads, type Database } from "../db/types";
import { whileBusy } from "../db/while-busy";
import { uuid } from "../lib/ids";
import { RateLimiter } from "../lib/rate-limit";
import { csvHeaders } from "../lib/csv";
import { REVENUE_HIDDEN } from "../lib/revenue";
import { ANSWERS_CLOSED, answersOf, EXPORT_MAX, exportResponses, formAccess, formReport, hidesNumbers, listResponses, whatTheySaid } from "../services/form-results";
import { clearOldText, deleteResponse, deleteResponses, publicForms, recentBuyer, recordAnswer, recordShown, type IncomingAnswer } from "../services/form-answers";
import type { Role, Site } from "../services/sites";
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
/** Ten long answers, in a language that takes three bytes a letter. Browsers send no more than this from a page that closes. */
const MAX_BYTES = 64 * 1024;
/** Answers per address in ten minutes, and how often forms may say they were shown, or ask about a sale. An office behind one address stays well under it. */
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
    if (!body || typeof body !== "object" || !["shown", "answer", "sale"].includes(body.type as string)) return c.json({ ok: false, reason: "invalid" }, 400, cors);
    const meta = { ...(await requestMeta(c)), optedOut: optedOut(c) };
    const [limiter, max] = body.type === "answer" ? [answers, ANSWERS] : [shown, SHOWN];
    const key = meta.ip ?? "";
    if (limiter.limited(key, max)) return c.json({ ok: false, reason: "too_many" }, 429, cors);
    limiter.record(key);
    const rt = c.get("rt");
    const incoming = body;
    const id = uuid();
    const at = Date.now();
    const storing = whileBusy(() => (incoming.type === "answer" ? recordAnswer(rt, incoming, meta, id, at) : incoming.type === "sale" ? recentBuyer(rt, incoming, meta, at) : recordShown(rt, incoming, meta, at)));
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

  /** The forms whose single answers this member may read. */
  const readable = async (c: Context<AppEnv>) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, siteId(c));
    const allowed = role !== "viewer" || formSettings(site.settings).viewers;
    return { site, forms: allowed ? (await allForms(c.get("rt").db, site.id)).filter((f) => !hidesNumbers(f, canSeeRevenue)) : [] };
  };

  // Next to a sale: where its buyer says they come from. `?visitors=` has up to 50 ids.
  app.get("/said", async (c) => {
    const { site, forms } = await readable(c);
    const visitors = [...new Set((c.req.query("visitors") ?? "").split(",").filter(Boolean))].slice(0, 50);
    return c.json({ said: await whatTheySaid(c.get("rt").db, forms, site.id, visitors) });
  });

  // On a visitor's page.
  app.get("/visitors/:visitorId", async (c) => {
    const { site, forms } = await readable(c);
    return c.json({ answers: forms.length ? await answersOf(c.get("rt").db, forms, site.id, c.req.param("visitorId")) : [] });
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

  /** The form of this address, with what the member may see of its answers. */
  const answered = async (c: Context<AppEnv>, min?: "admin") => {
    const { site, role, canSeeRevenue } = await siteForUser(c, siteId(c), min);
    const form = await getForm(c.get("rt").db, site.id, c.req.param("formId")!);
    if (!form) fail(404, NOT_FOUND);
    return { site, form, canEdit: role !== "viewer", canSeeRevenue, ...formAccess(site, form, role, canSeeRevenue) };
  };

  app.get("/:formId/results", async (c) => {
    const { site, form, canEdit, canSeeRevenue, canRead } = await answered(c);
    const report = await formReport(c.get("rt").db, site, form, { period: c.req.query("period"), from: c.req.query("from"), to: c.req.query("to") }, canSeeRevenue);
    return c.json({ ...report, canEdit, canRead });
  });

  app.get("/:formId/answers", async (c) => {
    const { form, hidden, canRead } = await answered(c);
    if (hidden) fail(403, REVENUE_HIDDEN);
    if (!canRead) fail(403, ANSWERS_CLOSED);
    return c.json(await listResponses(c.get("rt").db, form, { before: c.req.query("before"), written: c.req.query("written") === "1" }));
  });

  app.get("/:formId/export", async (c) => {
    const { site, form, hidden } = await answered(c, "admin");
    if (hidden) fail(403, REVENUE_HIDDEN);
    const { csv, cut } = await exportResponses(unlimitedReads(c.get("rt").db), form);
    // In the name: a line in the file would look like an answer to a program.
    return new Response(csv, { headers: csvHeaders(`openrev-${site.domain}-form-${form.id}${cut ? `-newest-${EXPORT_MAX}` : ""}.csv`) });
  });

  app.delete("/:formId/answers/:id", async (c) => {
    const { form, hidden } = await answered(c, "admin");
    if (hidden) fail(403, REVENUE_HIDDEN);
    if (!(await deleteResponse(c.get("rt").db, form, c.req.param("id")))) fail(404, "Answer not found. It may have been deleted");
    return c.json({ ok: true });
  });

  // All answers from one moment to another, for a wave of spam. Both are needed: leaving one out must not delete everything.
  app.delete("/:formId/answers", async (c) => {
    const { form, hidden } = await answered(c, "admin");
    if (hidden) fail(403, REVENUE_HIDDEN);
    const [from, to] = ["from", "to"].map((key) => (/^\d{1,15}$/.test(c.req.query(key) ?? "") ? Number(c.req.query(key)) : NaN));
    if (!(from < to)) fail(400, "Give the time to start from and the time to end at, in milliseconds: ?from=…&to=…");
    return c.json({ deleted: await deleteResponses(c.get("rt").db, form, from, to) });
  });

  app.delete("/:formId", async (c) => {
    const { site } = await siteForUser(c, siteId(c), "admin");
    if (!(await checked(deleteForm(c.get("rt").db, site.id, c.req.param("formId"))))) fail(404, NOT_FOUND);
    return c.json({ ok: true });
  });

  return app;
}

// ---- for the API and for assistants ------------------------------------------------------

/** Forms as the API lists them. One that only buyers see has no numbers for who can't see revenue, and says so. */
export async function formList(db: Database, siteId: string, revenue: boolean) {
  return (await listForms(db, siteId, revenue)).map(({ shown, responses, ...form }) => (responses === null ? { ...form, hidden: true } : { ...form, shown, responses, hidden: false }));
}

/** Forms under /api/v1. Reading, and deleting an answer: they're made in the dashboard. */
export function addV1FormRoutes(
  app: Hono<AppEnv>,
  { member, ok }: { member: (c: Context<AppEnv>, min?: Role) => Promise<{ site: Site; role: Role; canSeeRevenue: boolean }>; ok: (c: Context<AppEnv>, data: unknown, extra?: Record<string, unknown>) => Response },
) {
  app.get("/forms", async (c) => {
    const { site, canSeeRevenue } = await member(c);
    return ok(c, await formList(c.get("rt").db, site.id, canSeeRevenue));
  });

  const one = async (c: Context<AppEnv>, min?: Role) => {
    const { site, role, canSeeRevenue } = await member(c, min);
    const form = await getForm(c.get("rt").db, site.id, c.req.param("formId")!);
    if (!form) fail(404, NOT_FOUND);
    return { site, form, canSeeRevenue, ...formAccess(site, form, role, canSeeRevenue) };
  };

  app.get("/forms/:formId/results", async (c) => {
    const { site, form, canSeeRevenue } = await one(c);
    const { currency, ...report } = await formReport(c.get("rt").db, site, form, { period: c.req.query("period"), from: c.req.query("from"), to: c.req.query("to") }, canSeeRevenue);
    return ok(c, report, { currency });
  });

  app.get("/forms/:formId/answers", async (c) => {
    const { form, hidden, canRead } = await one(c);
    if (hidden) fail(403, REVENUE_HIDDEN);
    if (!canRead) fail(403, ANSWERS_CLOSED);
    const { responses, next } = await listResponses(c.get("rt").db, form, { before: c.req.query("before"), written: ["1", "true"].includes(c.req.query("written") ?? ""), limit: pageSize(c.req.query("limit")) });
    return ok(c, responses, { form: { id: form.id, name: form.name }, next });
  });

  app.delete("/forms/:formId/answers/:id", async (c) => {
    const { form, hidden } = await one(c, "admin");
    if (hidden) fail(403, REVENUE_HIDDEN);
    if (!(await deleteResponse(c.get("rt").db, form, c.req.param("id")))) fail(404, "Answer not found. It may have been deleted");
    return ok(c, { deleted: true });
  });
}

/** 1 to 50 answers, 50 unless it says. */
export const pageSize = (v: unknown) => {
  const n = Math.floor(Number(v));
  return n >= 1 ? Math.min(n, 50) : 50;
};
