import { hasRoute } from "../../shared/click-ids";
import { askedFor, FORM_LIMITS, OTHER_OPTION, type FormConfig, type FormGone, type Question } from "../../shared/forms";
import { paint, type Paint } from "../../shared/form-colors";
import type { Runtime } from "../context";
import { queriesLeft, UNFINISHED } from "../db/query-budget";
import type { Database, Statement } from "../db/types";
import { isBot } from "../lib/bots";
import { sha256Hex } from "../lib/crypto";
import { normalizeGeo } from "../lib/geo";
import { isValidClientId } from "../lib/ids";
import { formatLocalDate } from "../lib/time";
import { formSettings, getForm, liveForms, type Form } from "./forms";
import { isCookielessVisitor, isExcluded, normalizePath, type RequestMeta } from "./ingest";
import { notifyAnswer } from "./notify";
import { appAllowed, getSiteCached, hostAllowed, parseSettings, type Site } from "./sites";

/**
 * What visitors answer. Anyone can send answers to the public address, so everything here is hostile: only a live form,
 * an allowed domain and a visit that exists are accepted, only questions and options the form has, once per visitor, and
 * so many a day for the whole website.
 *
 * Everything stored here can name a person. Whoever adds a place that keeps answers has to add it to: erasing
 * (erase.ts), a visitor who consents (ingest.ts), a reset and deleting a website (routes/sites.ts), deleting a form
 * (forms.ts) and the job below.
 */

const DAY = 86_400_000;
/** Nobody reads a question, picks something and sends it in less. */
export const MIN_MS = 700;
/** A form can stay open for long after the visit's last page view. */
const VISIT_MS = DAY;
/** Times a form is counted as shown per day at most: anyone can send that too. */
const MAX_SHOWN = 100_000;

// ---- the live forms, for the website ------------------------------------------------

export interface PublicForm extends FormConfig {
  id: string;
  version: number;
  /** Its colours on the light and the dark card (form-colors.ts). */
  paint: Paint;
}

const published = new Map<string, { forms: PublicForm[]; at: number }>();
const PUBLISHED_MS = 30_000;
export const forgetPublished = () => published.clear();

/**
 * The live forms of a website as its visitors' browsers get them: no name, nothing that isn't shown or needed to show it.
 * `app`: those for its apps instead, which no browser gets.
 */
export async function publicForms(db: Database, siteId: string, app = false, now = Date.now()): Promise<PublicForm[]> {
  return (await allPublicForms(db, siteId, now)).filter((form) => (form.when.on === "app") === app);
}

async function allPublicForms(db: Database, siteId: string, now: number): Promise<PublicForm[]> {
  const site = await getSiteCached(db, siteId);
  if (!site?.settings.forms?.live?.length) return [];
  const known = published.get(siteId);
  if (known && now - known.at < PUBLISHED_MS) return known.forms;
  const forms = (await liveForms(db, siteId)).map(({ id, version, config }) => ({ id, version, ...config, paint: paint(config.look.color) }));
  if (published.size > 1000) published.clear();
  published.set(siteId, { forms, at: now });
  return forms;
}

// ---- taking an answer ----------------------------------------------------------------

/** What script.forms.js and the app SDKs send. */
export interface IncomingAnswer {
  type?: unknown;
  websiteId?: unknown;
  formId?: unknown;
  version?: unknown;
  /** The page it was opened on, or the screen: app://<app id>/<screen>. */
  href?: unknown;
  visitorId?: unknown;
  sessionId?: unknown;
  /** How long the form was open, in ms. */
  ms?: unknown;
  /** A field that people don't see. Programs fill it in. */
  website?: unknown;
  /** The visitor got to the end. */
  completed?: unknown;
  answers?: unknown;
}

export type AnswerResult = { ok: true } | { ok: false; reason: string };
const no = (reason: string): AnswerResult => ({ ok: false, reason });

interface Row {
  question: string;
  n: number;
  choice: string | null;
  score: number | null;
  text: string | null;
}

/** Text as it's stored: line breaks stay, other control characters and halves of characters go. */
function cleanText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const text = v
    .slice(0, FORM_LIMITS.text)
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/\p{Surrogate}/gu, "")
    .trim();
  return text || null;
}

/** The answers that fit the form. What it doesn't ask, or didn't offer, is left out. */
export function cleanAnswers(form: { config: FormConfig; gone: FormGone }, input: unknown): Row[] {
  if (!Array.isArray(input)) return [];
  // Someone can still have the form open as it was before it changed.
  const questions = new Map<string, Question>([...form.gone.questions, ...form.config.questions].map((q) => [q.id, q]));
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const given of input.slice(0, FORM_LIMITS.questions)) {
    if (!given || typeof given !== "object") continue;
    const { q: id, choices, score, text } = given as Record<string, unknown>;
    const q = typeof id === "string" ? questions.get(id) : undefined;
    if (!q || seen.has(q.id)) continue;
    seen.add(q.id);
    const add = (row: Partial<Row>) => rows.push({ question: q.id, n: rows.filter((r) => r.question === q.id).length, choice: null, score: null, text: null, ...row });
    if (q.type === "one" || q.type === "many") {
      const offered = new Set([...q.options, ...(Object.hasOwn(form.gone.options, q.id) ? form.gone.options[q.id] : [])].map((o) => o.id));
      if (q.other) offered.add(OTHER_OPTION);
      const picked = [...new Set(Array.isArray(choices) ? choices.slice(0, FORM_LIMITS.options + 1) : [])].filter((c): c is string => typeof c === "string" && offered.has(c));
      for (const choice of q.type === "one" ? picked.slice(0, 1) : picked) add({ choice, text: choice === OTHER_OPTION ? cleanText(text) : null });
    } else if (q.type === "stars" || q.type === "score") {
      const [min, max] = q.type === "stars" ? [1, 5] : [0, 10];
      if (typeof score === "number" && Number.isInteger(score) && score >= min && score <= max) add({ score });
    } else {
      const written = cleanText(text);
      if (written) add({ text: written });
    }
  }
  return rows;
}

const fromApp = (body: IncomingAnswer) => String(body.href).startsWith("app://");

/** The website, page and visit an answer says it's from, if they may be counted. */
async function sender(rt: Runtime, body: IncomingAnswer, meta: RequestMeta & { optedOut: boolean }): Promise<{ site: Site; formId: string; path: string; sessionId: string } | { reason: string }> {
  const { websiteId, formId, sessionId } = body;
  if (typeof websiteId !== "string" || websiteId.length > 64 || typeof formId !== "string" || !/^[a-z0-9]{1,32}$/.test(formId) || !isValidClientId(sessionId)) return { reason: "invalid" };
  const site = await getSiteCached(rt.db, websiteId);
  const live = site?.settings.forms?.live?.find((f) => f.id === formId);
  if (!site || !live) return { reason: "not_live" };
  const isApp = fromApp(body);
  // A website never gets an app's forms, nor an app the website's.
  if (isApp !== !!live.app) return { reason: "not_live" };
  if (!isApp && isBot(meta.userAgent)) return { reason: "bot" };
  let url: URL;
  try {
    url = new URL(String(body.href));
  } catch {
    return { reason: "invalid" };
  }
  if (isApp && !appAllowed(site, url.hostname)) return { reason: "app_not_allowed" };
  if (!isApp && (!/^https?:$/.test(url.protocol) || !hostAllowed(site, url.hostname))) return { reason: "hostname_not_allowed" };
  const path = normalizePath(url, !isApp && hasRoute(url.hash), isApp);
  if (isExcluded(site, url.hostname.toLowerCase().replace(/^www\./, ""), path, meta, normalizeGeo(meta.geo).country)) return { reason: "excluded" };
  return { site, formId, path, sessionId };
}

/** How long after a sale its buyer is still asked. */
const JUST_BOUGHT = 30 * DAY;

/** The visit a request says it's from, when it is that visitor's. One that has just consented can still have it under the id from before. */
async function visitOf(rt: Runtime, body: IncomingAnswer, meta: RequestMeta, site: Site, sessionId: string, now: number): Promise<string | null> {
  const session = await rt.db.first<{ visitor_id: string; started_at: number }>("SELECT visitor_id, started_at FROM sessions WHERE id = ? AND site_id = ? AND last_seen_at > ?", [sessionId, site.id, now - VISIT_MS]);
  if (!session) return null;
  const owner = session.visitor_id;
  const known = !site.settings.cookieless && isValidClientId(body.visitorId) && body.visitorId === owner;
  return known || (await isCookielessVisitor(rt, site, meta, owner, Number(session.started_at), now)) ? owner : null;
}

/**
 * Whether the visitor bought something in the last weeks, for a form that asks after a sale: many checkouts don't come
 * back to a page that the tracker recognises. Renewals don't count, nobody has just bought then.
 */
export async function recentBuyer(rt: Runtime, body: IncomingAnswer, meta: RequestMeta & { optedOut: boolean }, now = Date.now()): Promise<AnswerResult> {
  const from = await sender(rt, body, meta);
  if ("reason" in from) return no(from.reason);
  if (meta.optedOut) return no("opted_out");
  const visitor = await visitOf(rt, body, meta, from.site, from.sessionId, now);
  if (!visitor) return no("no_visit");
  const sale = await rt.db.first("SELECT 1 AS yes FROM payments WHERE site_id = ? AND visitor_id = ? AND type = 'new' AND ts > ? LIMIT 1", [from.site.id, visitor, now - JUST_BOUGHT]);
  return sale ? { ok: true } : no("no_sale");
}

/** Counts that a form was shown to a visitor. The browser says so once. */
export async function recordShown(rt: Runtime, body: IncomingAnswer, meta: RequestMeta & { optedOut: boolean }, now = Date.now()): Promise<AnswerResult> {
  const from = await sender(rt, body, meta);
  if ("reason" in from) return no(from.reason);
  const visitor = await visitOf(rt, body, meta, from.site, from.sessionId, now);
  if (!visitor) return no("no_visit");
  const { changes } = await rt.db.run(
    `INSERT INTO form_days (site_id, day, form_id, shown, responses)
     SELECT f.site_id, ?, f.id, 1, 0 FROM forms f WHERE f.id = ? AND f.site_id = ? AND f.status = 'live'
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = ? AND s.site_id = f.site_id AND s.visitor_id = ?)
     ON CONFLICT (site_id, day, form_id) DO UPDATE SET shown = form_days.shown + 1 WHERE form_days.shown < ${MAX_SHOWN}`,
    [formatLocalDate(from.site.timezone, now), from.formId, from.site.id, from.sessionId, visitor],
  );
  return changes ? { ok: true } : no("no_visit");
}

/**
 * Stores an answer. `requestId` is the same for each try of one request: an answer that got through although nobody heard
 * of it isn't refused as a second one.
 */
export async function recordAnswer(rt: Runtime, body: IncomingAnswer, meta: RequestMeta & { optedOut: boolean }, requestId: string, now = Date.now()): Promise<AnswerResult> {
  if (body.website) return no("spam");
  // Not in an app: one tap can answer a form there, and the app wouldn't ask again.
  if (!fromApp(body) && (typeof body.ms !== "number" || !(body.ms >= MIN_MS))) return no("too_fast");
  const from = await sender(rt, body, meta);
  if ("reason" in from) return no(from.reason);
  const { site, formId, path, sessionId } = from;
  const { db } = rt;
  const [form, owner] = await Promise.all([getForm(db, site.id, formId), visitOf(rt, body, meta, site, sessionId, now)]);
  if (form?.status !== "live") return no("not_live");
  // With Do Not Track or Global Privacy Control, the browser doesn't open the others either.
  if (meta.optedOut && !askedFor(form.config.when.on)) return no("opted_out");
  if (!owner) return no("no_visit");

  const rows = cleanAnswers(form, body.answers);
  if (!rows.length) return no("empty");
  const version = typeof body.version === "number" && Number.isInteger(body.version) ? Math.min(Math.max(body.version, 1), form.version) : form.version;
  const answered = new Set(rows.map((r) => r.question));
  // Someone who has the form as it was before didn't see today's questions.
  const completed = body.completed === true && (version < form.version || form.config.questions.every((q) => q.optional || answered.has(q.id)));
  const often = form.config.repeat === "visit";
  // The same id for two answers at once, so one of them wins. What was begun in this visit goes on, also when the visitor
  // consented meanwhile and has another id now.
  const begun = await db.first<{ id: string }>("SELECT id FROM form_responses WHERE site_id = ? AND visitor_id = ? AND form_id = ? AND session_id = ?", [site.id, owner, form.id, sessionId]);
  const id = begun?.id ?? (await sha256Hex(`${form.id}|${often ? sessionId : owner}`)).slice(0, 32);
  const { dailyMax } = formSettings(site.settings);
  const day = formatLocalDate(site.timezone, now);
  // A new answer has this mark until it's counted. Its time wouldn't do: a second try can come in the same millisecond.
  const fresh = `new:${requestId}`;
  const mine = "EXISTS (SELECT 1 FROM form_responses r WHERE r.id = ? AND r.request_id = ?)";
  const [, stored] = await db.batch([
    // Holds the visit until this is done: erasing its visitor waits, and then finds the answer.
    { sql: "UPDATE sessions SET last_seen_at = last_seen_at WHERE id = ? AND site_id = ?", params: [sessionId, site.id] },
    {
      // Everything is checked again here: the form can be paused, and the visit deleted, since it was read. What someone
      // left halfway can still be finished in the same visit.
      sql: `INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id, path, source, channel)
            SELECT ?, s.site_id, f.id, CAST(? AS INTEGER), s.visitor_id, s.id, CAST(? AS BIGINT), CAST(? AS INTEGER), CAST(? AS INTEGER), ?, ?, s.source, s.channel
              FROM sessions s JOIN forms f ON f.site_id = s.site_id
             WHERE s.id = ? AND s.site_id = ? AND s.visitor_id = ? AND f.id = ? AND f.status = 'live'
               AND ((SELECT COALESCE(SUM(d.responses), 0) FROM form_days d WHERE d.site_id = ? AND d.day = ?) < ? OR EXISTS (SELECT 1 FROM form_responses b WHERE b.id = ?))
               AND NOT EXISTS (SELECT 1 FROM form_responses o WHERE o.site_id = ? AND o.visitor_id = ? AND o.form_id = ? AND o.id <> ?${often ? " AND o.session_id = ?" : ""})
            ON CONFLICT (id) DO UPDATE SET version = excluded.version, completed = excluded.completed, has_text = excluded.has_text, request_id = ?
             WHERE form_responses.completed = 0 AND form_responses.session_id = excluded.session_id AND form_responses.request_id <> ?`,
      params: [
        id, version, now, Number(completed), Number(rows.some((r) => r.text)), fresh, path,
        sessionId, site.id, owner, form.id,
        site.id, day, dailyMax, id,
        site.id, owner, form.id, id, ...(often ? [sessionId] : []),
        requestId, requestId,
      ],
    },
    {
      // Once: an answer that's finished later was counted when it began.
      sql: `INSERT INTO form_days (site_id, day, form_id, shown, responses) SELECT ?, ?, ?, 0, 1 WHERE ${mine}
            ON CONFLICT (site_id, day, form_id) DO UPDATE SET responses = form_days.responses + 1`,
      params: [site.id, day, form.id, id, fresh],
    },
    { sql: "UPDATE form_responses SET request_id = ? WHERE id = ? AND request_id = ?", params: [requestId, id, fresh] },
    { sql: `DELETE FROM form_answers WHERE response_id = ? AND ${mine}`, params: [id, id, requestId] },
    ...rows.map((r) => ({
      sql: `INSERT INTO form_answers (response_id, question_id, n, site_id, form_id, choice, score, text) SELECT ?, ?, CAST(? AS INTEGER), ?, ?, ?, CAST(? AS INTEGER), ? WHERE ${mine}`,
      params: [id, r.question, r.n, site.id, form.id, r.choice, r.score, r.text, id, requestId],
    })),
  ]);
  const accepted = (): AnswerResult => {
    rt.waitUntil(notifyAnswer(rt, site.id, form.id, id, rows).catch(() => {}));
    return { ok: true };
  };
  if (stored.changes) return accepted();
  const why = await db.first<{ mine: string | null; other: string | null; today: number }>(
    `SELECT (SELECT request_id FROM form_responses WHERE id = ?) AS mine,
            (SELECT id FROM form_responses WHERE site_id = ? AND visitor_id = ? AND form_id = ? LIMIT 1) AS other,
            (SELECT COALESCE(SUM(responses), 0) FROM form_days WHERE site_id = ? AND day = ?) AS today`,
    [id, site.id, owner, form.id, site.id, day],
  );
  // An earlier try stored it, and may have ended before it told anyone.
  if (why?.mine === requestId) return accepted();
  if (why?.mine || (why?.other && !often)) return no("answered");
  return no(Number(why?.today) >= dailyMax ? "daily_limit" : "no_visit");
}

// ---- keeping and deleting -------------------------------------------------------------

/** Responses per statement. D1 stops one after 30 seconds. */
const BATCH = 500;

/** Removes the written text of a batch of old answers. What was picked stays. Returns how many answers it was. */
async function dropText(db: Database, siteId: string, before: number): Promise<number> {
  const old = `SELECT id FROM form_responses WHERE site_id = ? AND has_text = 1 AND ts < ? ORDER BY ts, id LIMIT ${BATCH}`;
  const [, { changes }] = await db.batch([
    { sql: `UPDATE form_answers SET text = NULL WHERE text IS NOT NULL AND response_id IN (${old})`, params: [siteId, before] },
    { sql: `UPDATE form_responses SET has_text = 0 WHERE id IN (${old})`, params: [siteId, before] },
  ]);
  return changes;
}

/** Until when a website's written text goes. 0: none of it does. */
export function textCutoff(site: Pick<Site, "settings">, now = Date.now()): number {
  const months = formSettings(site.settings).textMonths;
  if (!months) return 0;
  const date = new Date(now);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - months, 1);
  // The 31st, a month ago, is the last day of a shorter month.
  date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
  return date.getTime();
}

const responsesWith = (which: string) => `SELECT r.id FROM form_responses r WHERE ${which} ORDER BY r.ts, r.id LIMIT ${BATCH}`;
/** Deletes a batch of answers. Returns how many. */
async function dropResponses(db: Database, which: string, params: number[]): Promise<number> {
  const [, { changes }] = await db.batch([
    { sql: `DELETE FROM form_answers WHERE response_id IN (${responsesWith(which)})`, params },
    { sql: `DELETE FROM form_responses WHERE id IN (${responsesWith(which)})`, params },
  ]);
  return changes;
}

/** Deletes the written text a website doesn't keep any longer. False when there's more than `batches`. */
export async function clearOldText(rt: Runtime, siteId: string, settings: Site["settings"], now = Date.now(), batches = Infinity): Promise<boolean> {
  const before = textCutoff({ settings }, now);
  if (!before) return true;
  for (let i = 0; i < batches && queriesLeft(rt) >= 3; i++) if ((await dropText(rt.db, siteId, before)) < BATCH) return true;
  return false;
}

/**
 * The daily job: written text goes after the months the owner chose, and whole answers with RETENTION_DAYS, like visits.
 * And what has no form any more: an answer that was being stored while its form was deleted.
 */
export async function deleteOldAnswers(rt: Runtime, now = Date.now()): Promise<typeof UNFINISHED | void> {
  const { db } = rt;
  const all = async (which: string, params: number[]) => {
    for (;;) {
      if (queriesLeft(rt) < 3) return false;
      if ((await dropResponses(db, which, params)) < BATCH) return true;
    }
  };
  const days = rt.config.retentionDays;
  if (days && days > 0) {
    const cutoff = now - days * DAY;
    if (!(await all("r.ts < ?", [cutoff]))) return UNFINISHED;
    // The day the cutoff is in goes a day later, in every timezone.
    await db.run("DELETE FROM form_days WHERE day < ?", [new Date(cutoff - DAY).toISOString().slice(0, 10)]);
  }
  if (!(await all("r.ts > ? AND NOT EXISTS (SELECT 1 FROM forms f WHERE f.id = r.form_id)", [now - 7 * DAY]))) return UNFINISHED;
  // Only websites that have old text: a run with few queries gets to all of them in the end.
  const sites = await db.all<{ id: string; settings: string; oldest: number }>(
    "SELECT o.id, o.settings, o.oldest FROM (SELECT s.id, s.settings, (SELECT MIN(r.ts) FROM form_responses r WHERE r.site_id = s.id AND r.has_text = 1) AS oldest FROM sites s) o WHERE o.oldest IS NOT NULL",
  );
  for (const site of sites) {
    const settings = parseSettings(site.settings);
    if (Number(site.oldest) < textCutoff({ settings }, now) && !(await clearOldText(rt, site.id, settings, now))) return UNFINISHED;
  }
}

/** Whether there's anything for that job. */
export const answersKept: Statement = { sql: "SELECT 1 FROM form_responses UNION ALL SELECT 1 FROM form_days" };

/** Deletes one answer. False when there's no such answer. */
export async function deleteResponse(db: Database, form: Pick<Form, "id" | "site_id">, id: string): Promise<boolean> {
  const [, { changes }] = await db.batch([
    { sql: "DELETE FROM form_answers WHERE response_id = ? AND site_id = ? AND form_id = ?", params: [id, form.site_id, form.id] },
    { sql: "DELETE FROM form_responses WHERE id = ? AND site_id = ? AND form_id = ?", params: [id, form.site_id, form.id] },
  ]);
  return changes > 0;
}

/** Deletes a form's answers from a time range, for a wave of spam. Returns how many. */
export async function deleteResponses(db: Database, form: Pick<Form, "id" | "site_id">, from: number, to: number): Promise<number> {
  const which = "site_id = ? AND form_id = ? AND ts >= ? AND ts < ?";
  const params = [form.site_id, form.id, from, to];
  const [, { changes }] = await db.batch([
    { sql: `DELETE FROM form_answers WHERE response_id IN (SELECT id FROM form_responses WHERE ${which})`, params },
    { sql: `DELETE FROM form_responses WHERE ${which}`, params },
  ]);
  return changes;
}

// ---- erasing a person ------------------------------------------------------------------

/** A written answer of someone else that has the email in it. */
export interface Mention {
  response_id: string;
  question_id: string;
  n: number;
  visitor_id: string;
}

/** Written answers with one of these emails in them. joann@example.com isn't ann@example.com. */
export async function answersNaming(db: Database, siteId: string, emails: string[]): Promise<Mention[]> {
  const found = new Map<string, Mention>();
  for (const email of emails) {
    const rows = await db.all<Mention & { text: string }>(
      // Not LIKE: D1 takes patterns of at most 50 bytes.
      `SELECT a.response_id, a.question_id, a.n, a.text, r.visitor_id FROM form_responses r JOIN form_answers a ON a.response_id = r.id
        WHERE r.site_id = ? AND r.has_text = 1 AND a.text IS NOT NULL AND REPLACE(LOWER(a.text), ?, '') <> LOWER(a.text)`,
      [siteId, email],
    );
    const whole = new RegExp(`(^|[^a-z0-9._%+-])${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9-]|\\.[a-z0-9])`, "i");
    for (const { text, ...where } of rows) if (whole.test(text)) found.set(`${where.response_id} ${where.question_id} ${where.n}`, where);
  }
  return [...found.values()];
}

/** Takes the whole text away, not only the email: what's around it can be about the same person. */
export const unsay = (siteId: string, m: Mention): Statement[] => [
  { sql: "UPDATE form_answers SET text = NULL WHERE response_id = ? AND question_id = ? AND n = ? AND site_id = ?", params: [m.response_id, m.question_id, m.n, siteId] },
  { sql: "UPDATE form_responses SET has_text = 0 WHERE id = ? AND site_id = ? AND NOT EXISTS (SELECT 1 FROM form_answers a WHERE a.response_id = form_responses.id AND a.text IS NOT NULL)", params: [m.response_id, siteId] },
];

/** Deletes what these visitors answered. After their visits: an answer that's being stored holds on to its visit. */
export function eraseAnswers(siteId: string, visitors: string[]): Statement[] {
  const theirs = `site_id = ? AND visitor_id IN (${visitors.map(() => "?").join(", ")})`;
  const params = [siteId, ...visitors];
  return [
    { sql: `DELETE FROM form_answers WHERE response_id IN (SELECT id FROM form_responses WHERE ${theirs})`, params },
    { sql: `DELETE FROM form_responses WHERE ${theirs}`, params },
  ];
}

