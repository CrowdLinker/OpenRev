import {
  asksBuyers,
  changeForm,
  cleanForm,
  FORM_LIMITS,
  FORM_SETTINGS,
  FORM_SETTINGS_MAX,
  FormError,
  notReady,
  type FormConfig,
  type FormGone,
  type FormSettings,
  type FormStatus,
  type LiveForm,
} from "../../shared/forms";
import type { Database } from "../db/types";
import { randomId } from "../lib/ids";
import { invalidateSite, parseSettings, type SiteSettings } from "./sites";

/**
 * Forms: questions that a website asks its visitors. Here is what the owner makes: the questions, how the form looks,
 * and when, where and how often it opens. The checks on it are in shared/forms.ts.
 *
 * The live forms and their pages are also in the website's settings (`settings.forms.live`). Those are cached, so a page
 * view knows without a query whether a form could open there.
 */

export interface Form {
  id: string;
  site_id: string;
  name: string;
  status: FormStatus;
  /** Goes up when the questions change. */
  version: number;
  config: FormConfig;
  gone: FormGone;
  created_at: number;
  updated_at: number;
}

interface FormRow extends Omit<Form, "config" | "gone"> {
  config: string;
  gone: string;
}

const parseForm = (row: FormRow): Form => ({
  ...row,
  version: Number(row.version),
  created_at: Number(row.created_at),
  updated_at: Number(row.updated_at),
  config: JSON.parse(row.config) as FormConfig,
  gone: JSON.parse(row.gone) as FormGone,
});

/** Ids of questions and options. They only have to differ within a form. */
export const partId = () => randomId(6);

export const formSettings = (settings: SiteSettings): Required<Omit<FormSettings, "live">> & { live: LiveForm[] } => ({ live: [], ...FORM_SETTINGS, ...settings.forms });

export async function getForm(db: Database, siteId: string, id: string): Promise<Form | null> {
  const row = await db.first<FormRow>("SELECT * FROM forms WHERE id = ? AND site_id = ?", [id, siteId]);
  return row && parseForm(row);
}

export async function allForms(db: Database, siteId: string): Promise<Form[]> {
  return (await db.all<FormRow>("SELECT * FROM forms WHERE site_id = ? ORDER BY created_at, id", [siteId])).map(parseForm);
}

export async function liveForms(db: Database, siteId: string): Promise<Form[]> {
  return (await db.all<FormRow>("SELECT * FROM forms WHERE site_id = ? AND status = 'live' ORDER BY created_at, id", [siteId])).map(parseForm);
}

export interface FormSummary extends Pick<Form, "id" | "name" | "status" | "version" | "created_at" | "updated_at"> {
  questions: number;
  /** What opens it. */
  on: string;
  /** How often it was shown, and the answers there are. Null for who can't see revenue, when it's about buyers. */
  shown: number | null;
  responses: number | null;
}

export async function listForms(db: Database, siteId: string, revenue: boolean): Promise<FormSummary[]> {
  const [rows, days, answers] = await Promise.all([
    db.all<FormRow>("SELECT * FROM forms WHERE site_id = ? ORDER BY created_at DESC, id", [siteId]),
    db.all<{ form_id: string; shown: number }>("SELECT form_id, SUM(shown) AS shown FROM form_days WHERE site_id = ? GROUP BY form_id", [siteId]),
    // Not from form_days: that also counts answers that were deleted since.
    db.all<{ form_id: string; responses: number }>("SELECT form_id, COUNT(*) AS responses FROM form_responses WHERE site_id = ? GROUP BY form_id", [siteId]),
  ]);
  const totals = new Map<string, { shown?: number; responses?: number }>();
  for (const row of [...days, ...answers]) totals.set(row.form_id, { ...totals.get(row.form_id), ...row });
  return rows.map(parseForm).map((form) => {
    const { config, gone, site_id: _site, ...rest } = form;
    const hidden = !revenue && asksBuyers({ config, gone });
    const total = (key: "shown" | "responses") => (hidden ? null : Number(totals.get(form.id)?.[key] ?? 0));
    return { ...rest, questions: config.questions.length, on: config.when.on, shown: total("shown"), responses: total("responses") };
  });
}

const nameOf = (name: unknown): string => {
  if (typeof name !== "string" || !name.trim()) throw new FormError("Give the form a name");
  return name.trim().slice(0, FORM_LIMITS.name);
};

/** A new form is a draft: nobody sees it until it goes live. */
export async function createForm(db: Database, siteId: string, input: { name?: unknown; config?: unknown }, now = Date.now()): Promise<Form> {
  const id = randomId(12);
  const config = cleanForm(input.config ?? {}, partId);
  const { changes } = await db.run(
    `INSERT INTO forms (id, site_id, name, status, version, config, gone, created_at, updated_at)
     SELECT ?, ?, ?, 'draft', 1, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE (SELECT COUNT(*) FROM forms WHERE site_id = ?) < ${FORM_LIMITS.forms}`,
    [id, siteId, nameOf(input.name), JSON.stringify(config), JSON.stringify({ questions: [], options: {} } satisfies FormGone), now, now, siteId],
  );
  if (!changes) throw new FormError(`A website can have at most ${FORM_LIMITS.forms} forms. Delete one you no longer need`);
  return (await getForm(db, siteId, id))!;
}

/** Someone else changed the form since it was opened. */
export class FormChanged extends Error {}

export interface FormChange {
  name?: unknown;
  config?: unknown;
  status?: unknown;
  /** `updated_at` of the form that was edited, so that nobody writes over a change they didn't see. */
  updated_at?: unknown;
}

/** Changes a form's name, questions and rules, or takes it live and back. Null when there's no such form. */
export async function updateForm(db: Database, siteId: string, id: string, input: FormChange, now = Date.now()): Promise<Form | null> {
  const before = await getForm(db, siteId, id);
  if (!before) return null;
  if (input.updated_at !== undefined && input.updated_at !== before.updated_at) throw new FormChanged("Someone else changed this form. Reload it to see their version");
  const status = input.status === undefined ? before.status : input.status;
  // It was live already, so it can't become a draft again: "paused" says that it has a past.
  if (status !== before.status && status !== "live" && !(status === "paused" && before.status === "live")) throw new FormError("status must be live or paused");
  const next = input.config === undefined ? { form: before.config, gone: before.gone, changed: false } : changeForm(before.config, before.gone, cleanForm(input.config, partId), partId);
  if (status === "live") {
    const problem = notReady(next.form);
    if (problem) throw new FormError(problem);
  }
  const starts = status === "live" && before.status !== "live";
  const { changes } = await db.run(
    `UPDATE forms SET name = ?, status = ?, version = ?, config = ?, gone = ?, updated_at = ? WHERE id = ? AND site_id = ? AND updated_at = ? AND status = ?
       ${starts ? `AND (SELECT COUNT(*) FROM forms o WHERE o.site_id = forms.site_id AND o.status = 'live') < ${FORM_LIMITS.live}` : ""}`,
    [
      input.name === undefined ? before.name : nameOf(input.name),
      status as string,
      before.version + Number(next.changed),
      JSON.stringify(next.form),
      JSON.stringify(next.gone),
      // Two changes in the same millisecond still differ.
      Math.max(now, before.updated_at + 1),
      id,
      siteId,
      before.updated_at,
      before.status,
    ],
  );
  if (!changes) {
    const current = await getForm(db, siteId, id);
    if (!current) return null;
    if (starts && current.updated_at === before.updated_at) throw new FormError(`At most ${FORM_LIMITS.live} forms can be live at the same time. Pause one first`);
    throw new FormChanged("Someone else changed this form. Reload it to see their version");
  }
  await publishForms(db, siteId);
  return getForm(db, siteId, id);
}

/** Deletes a form and everything that was answered. */
export async function deleteForm(db: Database, siteId: string, id: string): Promise<boolean> {
  const [gone] = await db.batch([
    // First, so that no answer is stored after this.
    { sql: "DELETE FROM forms WHERE id = ? AND site_id = ?", params: [id, siteId] },
    ...["form_answers", "form_responses", "form_days"].map((table) => ({ sql: `DELETE FROM ${table} WHERE site_id = ? AND form_id = ?`, params: [siteId, id] })),
  ]);
  await publishForms(db, siteId);
  return gone.changes > 0;
}

/** Changes the website's settings, over what's stored at that moment. */
async function changeSettings(db: Database, siteId: string, change: (forms: FormSettings) => FormSettings | Promise<FormSettings>): Promise<SiteSettings | null> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const stored = await db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = ?", [siteId]);
    if (!stored) return null;
    const current = parseSettings(stored.settings);
    const next = { ...current, forms: await change(current.forms ?? {}) };
    const settings = JSON.stringify(next);
    if (settings === stored.settings || (await db.run("UPDATE sites SET settings = ? WHERE id = ? AND settings = ?", [settings, siteId, stored.settings])).changes) {
      invalidateSite(siteId);
      return next;
    }
  }
  throw new FormChanged("The settings changed while saving. Try again");
}

/**
 * Writes the live forms and their pages into the website's settings. Then it looks at the forms once more: one that
 * changed meanwhile may have found nothing to write yet.
 */
export async function publishForms(db: Database, siteId: string): Promise<void> {
  const read = async () => (await liveForms(db, siteId)).map(({ id, config }): LiveForm => ({ id, include: config.include, exclude: config.exclude }));
  let written = "";
  for (let attempt = 0; attempt < 20; attempt++) {
    const live = await read();
    if (JSON.stringify(live) === written) return;
    if (!(await changeSettings(db, siteId, ({ live: _before, ...rest }) => (live.length ? { ...rest, live } : rest)))) return;
    written = JSON.stringify(live);
  }
}

/** Changes what holds for all forms of a website. Throws FormError for a value that isn't allowed. */
export async function changeFormSettings(db: Database, siteId: string, input: Record<string, unknown>): Promise<ReturnType<typeof formSettings> | null> {
  const next: FormSettings = {};
  if (input.viewers !== undefined) {
    if (typeof input.viewers !== "boolean") throw new FormError("viewers must be true or false");
    next.viewers = input.viewers;
  }
  for (const [key, min, label] of [
    ["textMonths", 0, "The number of months"],
    ["dailyMax", 10, "The daily limit"],
  ] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > FORM_SETTINGS_MAX[key]) throw new FormError(`${label} must be a whole number from ${min} to ${FORM_SETTINGS_MAX[key]}`);
    next[key] = value;
  }
  const saved = await changeSettings(db, siteId, (forms) => ({ ...forms, ...next }));
  return saved && formSettings(saved);
}
