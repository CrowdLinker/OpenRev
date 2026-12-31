import { asksBuyers, OTHER_OPTION, type Question, type QuestionType } from "../../shared/forms";
import type { Database } from "../db/types";
import { pageOf, type ExportSource } from "./export";
import { resolveRange, type ResolvedRange } from "../lib/time";
import { formSettings, type Form } from "./forms";
import { SET_BY_HAND } from "./match";
import type { Role, Site } from "./sites";
import { attributionColumn } from "./stats";

/**
 * What the owner sees of the answers. Everyone counts once, with their latest answer. The money is what the payments of
 * these visitors add up to, less refunds, in the website's currency (payments.revenue, as in every report). It doesn't
 * need the visits: those can be gone, or be daily totals.
 */

/** Under this many people, the difference between two answers is mostly chance. */
export const ENOUGH = 30;

/** Numbers of the people who gave an answer. Which of them a viewer gets: see `formResults`. */
interface Numbers {
  people: number;
  customers: number;
  /** Net, in minor units. */
  revenue: number;
  /** Customers whose first purchase or another one came after they answered. Renewals don't count. */
  bought_after: number;
}

export interface ResultRow extends Partial<Numbers> {
  id: string;
  label: string;
  /** Of the people who answered the question, 0 to 1. */
  share: number;
  /** The option isn't offered any more. */
  gone: boolean;
}

export interface QuestionResult {
  id: string;
  type: QuestionType;
  title: string;
  gone: boolean;
  people?: number;
  /** How many of them wrote something that's still there. */
  written?: number;
  /** One per option or score. */
  rows: ResultRow[];
  /** For stars and scores. */
  average?: number;
  /** For a question about where people come from: next to it, where OpenRev says their sales came from. */
  tracked?: Tracked[];
  /** For scores: percent of 9 and 10, less percent of 0 to 6. */
  nps?: number;
}

/** Sales of people who gave one answer, by the source they're credited to in the reports. */
export interface Tracked {
  /** The option. */
  id: string;
  /** "traced": to `source`, null is Direct. "by_hand": someone on the team said so, so nothing was measured. */
  state: "traced" | "by_hand" | "none";
  source: string | null;
  customers: number;
  revenue: number;
}

export interface FormResults {
  questions: QuestionResult[];
  totals: (Partial<Numbers> & { shown: number; responses: number; completed: number }) | null;
  /** Too few people to compare the answers. Null for who only gets percentages. */
  early: boolean | null;
}

/** The latest answer of each visitor. */
const LATEST = `latest AS (
  SELECT r.id, r.visitor_id, r.ts FROM form_responses r
   WHERE r.site_id = ? AND r.form_id = ? AND r.ts >= ? AND r.ts < ?
     AND NOT EXISTS (SELECT 1 FROM form_responses n WHERE n.site_id = r.site_id AND n.visitor_id = r.visitor_id AND n.form_id = r.form_id
                        AND n.ts >= ? AND n.ts < ? AND (n.ts > r.ts OR (n.ts = r.ts AND n.id > r.id)))
), paid AS (
  SELECT l.id, SUM(p.revenue) AS revenue,
         MAX(CASE WHEN p.type <> 'refund' THEN 1 ELSE 0 END) AS customer,
         MAX(CASE WHEN p.type = 'new' AND p.ts > l.ts THEN 1 ELSE 0 END) AS bought_after
    FROM latest l JOIN payments p ON p.site_id = ? AND p.visitor_id = l.visitor_id GROUP BY l.id
)`;
const NUMBERS = "COUNT(*) AS people, COALESCE(SUM(paid.customer), 0) AS customers, COALESCE(SUM(paid.revenue), 0) AS revenue, COALESCE(SUM(paid.bought_after), 0) AS bought_after";
const numbers = (row: Numbers): Numbers => ({ people: Number(row.people), customers: Number(row.customers), revenue: Number(row.revenue), bought_after: Number(row.bought_after) });

/** Every question that has, or can get, answers: today's, then those that were removed. */
const allQuestions = (form: Form): (Question & { gone: boolean })[] => [
  ...form.config.questions.map((q) => ({ ...q, gone: false })),
  ...form.gone.questions.map((q) => ({ ...q, gone: true })),
];

const removedOptions = (form: Form, question: string) => (Object.hasOwn(form.gone.options, question) ? form.gone.options[question] : []);

/** What an option is called, also one that was removed. */
function labels(form: Form, q: Question): Map<string, { label: string; gone: boolean }> {
  const out = new Map<string, { label: string; gone: boolean }>();
  for (const o of q.options) out.set(o.id, { label: o.label, gone: false });
  for (const o of removedOptions(form, q.id)) if (!out.has(o.id)) out.set(o.id, { label: o.label, gone: true });
  out.set(OTHER_OPTION, { label: form.config.words.other, gone: !q.other });
  return out;
}

/** Whether a form's numbers are numbers of customers that this member may not have. */
export const hidesNumbers = (form: Form, revenue: boolean) => !revenue && asksBuyers(form);

/** Why a member can't read single answers and what's written in them. */
export const ANSWERS_CLOSED = "Only owners and admins can read single answers. They can change that in the settings of forms";

/** What a member, or their key or assistant, may see of a form's answers. `hidden`: only percentages. */
export function formAccess(site: Pick<Site, "settings">, form: Form, role: Role, revenue: boolean): { hidden: boolean; canRead: boolean } {
  const hidden = hidesNumbers(form, revenue);
  return { hidden, canRead: !hidden && (role !== "viewer" || formSettings(site.settings).viewers) };
}

/** A form's results for a period, as the dashboard, the API and assistants get them. All of the time unless they say. */
export async function formReport(db: Database, site: Site, form: Form, given: { period?: string; from?: string; to?: string }, revenue: boolean, now = Date.now()) {
  const hidden = hidesNumbers(form, revenue);
  const range = resolveRange(site.timezone, hidden ? { period: "all" } : { ...given, period: given.period ?? "all" }, now, form.created_at);
  const { config, gone: _gone, site_id: _site, ...rest } = form;
  return { form: { ...rest, on: config.when.on }, currency: site.currency, period: range.period, ...(await formResults(db, site, form, range, { revenue })), hidden };
}

/**
 * The report. `revenue: false` is for a member who can't see revenue: no money and no customers. For a form that only
 * buyers see, each count would be one of customers, so there are only whole percentages, of all time: a range would tell
 * on which day somebody bought.
 */
export async function formResults(db: Database, site: Site, form: Form, range: Pick<ResolvedRange, "from" | "to" | "fromDate" | "toDate">, opts: { revenue: boolean }): Promise<FormResults> {
  const hidden = hidesNumbers(form, opts.revenue);
  const [from, to] = hidden ? [0, Number.MAX_SAFE_INTEGER] : [range.from, range.to];
  const latest = [form.site_id, form.id, from, to, from, to, form.site_id];
  const asks = opts.revenue ? allQuestions(form).filter((q) => q.source) : [];
  const [rows, all, count, shown, tracked] = await Promise.all([
    db.all<Numbers & { question_id: string; choice: string | null; score: number | null; answered: number; written: number }>(
      `WITH ${LATEST}
       SELECT a.question_id, a.choice, a.score, ${NUMBERS}, SUM(CASE WHEN a.n = 0 THEN 1 ELSE 0 END) AS answered, SUM(CASE WHEN a.text IS NOT NULL THEN 1 ELSE 0 END) AS written
         FROM latest l JOIN form_answers a ON a.response_id = l.id LEFT JOIN paid ON paid.id = l.id
        GROUP BY a.question_id, a.choice, a.score`,
      latest,
    ),
    db.first<Numbers>(`WITH ${LATEST} SELECT ${NUMBERS} FROM latest l LEFT JOIN paid ON paid.id = l.id`, latest),
    db.first<{ responses: number; completed: number }>("SELECT COUNT(*) AS responses, COALESCE(SUM(completed), 0) AS completed FROM form_responses WHERE site_id = ? AND form_id = ? AND ts >= ? AND ts < ?", [form.site_id, form.id, from, to]),
    db.first<{ shown: number }>("SELECT COALESCE(SUM(shown), 0) AS shown FROM form_days WHERE site_id = ? AND form_id = ? AND day >= ? AND day <= ?", [form.site_id, form.id, range.fromDate, range.toDate]),
    asks.length
      ? // A payment is credited to one visit, which stays as long as the payment does. The payment's credit counts, not the
        // visit in which someone answered: that one can be the way back from the checkout.
        db.all<{ question_id: string } & Tracked>(
          `WITH ${LATEST}
           SELECT t.question_id, t.id, t.state, t.source, COUNT(DISTINCT t.customer) AS customers, SUM(t.revenue) AS revenue FROM (
             SELECT a.question_id, a.choice AS id, p.revenue, CASE WHEN p.type <> 'refund' THEN p.visitor_id END AS customer,
                    CASE WHEN ${SET_BY_HAND} THEN 'by_hand' WHEN s.id IS NOT NULL THEN 'traced' ELSE 'none' END AS state,
                    CASE WHEN ${SET_BY_HAND} THEN NULL ELSE s.source END AS source
               FROM latest l JOIN form_answers a ON a.response_id = l.id AND a.question_id IN (${asks.map(() => "?").join(", ")}) AND a.choice IS NOT NULL
               JOIN payments p ON p.site_id = ? AND p.visitor_id = l.visitor_id
               LEFT JOIN sessions s ON s.id = p.${attributionColumn(site)}
           ) t GROUP BY t.question_id, t.id, t.state, t.source ORDER BY SUM(t.revenue) DESC, COUNT(DISTINCT t.customer) DESC`,
          [...latest, ...asks.map((q) => q.id), form.site_id],
        )
      : [],
  ]);

  const questions = allQuestions(form).map((q): QuestionResult => {
    const mine = rows.filter((r) => r.question_id === q.id);
    const people = mine.reduce((sum, r) => sum + Number(r.answered), 0);
    const row = (id: string, label: string, gone: boolean, of: typeof mine): ResultRow => {
      const n = of.reduce((all, r) => {
        const m = numbers(r);
        return { people: all.people + m.people, customers: all.customers + m.customers, revenue: all.revenue + m.revenue, bought_after: all.bought_after + m.bought_after };
      }, { people: 0, customers: 0, revenue: 0, bought_after: 0 });
      const share = people ? n.people / people : 0;
      if (hidden) return { id, label, gone, share: Math.round(share * 100) / 100 };
      return { id, label, gone, share, people: n.people, ...(opts.revenue && { customers: n.customers, revenue: n.revenue, bought_after: n.bought_after }) };
    };
    const base = { id: q.id, type: q.type, title: q.title, gone: q.gone, ...(!hidden && { people, written: mine.reduce((sum, r) => sum + Number(r.written), 0) }), ...(asks.some((a) => a.id === q.id) && { tracked: tracked.filter((t) => t.question_id === q.id).map(({ id, state, source, customers, revenue }) => ({ id, state, source, customers: Number(customers), revenue: Number(revenue) })) }) };
    if (q.type === "one" || q.type === "many") {
      const options = [...labels(form, q)].map(([id, o]) => row(id, o.label, o.gone, mine.filter((r) => r.choice === id)));
      // An option that was removed only shows when somebody picked it.
      return { ...base, rows: options.filter((o) => !o.gone || o.share > 0 || !!o.people).sort((a, b) => b.share - a.share) };
    }
    if (q.type === "stars" || q.type === "score") {
      const [low, high] = q.type === "stars" ? [1, 5] : [0, 10];
      const scores = Array.from({ length: high - low + 1 }, (_, i) => low + i);
      const of = (test: (score: number) => boolean) => mine.reduce((sum, r) => sum + (test(Number(r.score)) ? Number(r.people) : 0), 0);
      return {
        ...base,
        rows: scores.map((s) => row(String(s), String(s), false, mine.filter((r) => Number(r.score) === s))),
        // Whole percentages only, when it would tell of customers.
        ...(people > 0 && !hidden && { average: Math.round((mine.reduce((sum, r) => sum + Number(r.score) * Number(r.people), 0) / people) * 10) / 10 }),
        ...(people > 0 && q.type === "score" && { nps: Math.round(((of((s) => s >= 9) - of((s) => s <= 6)) / people) * 100) }),
      };
    }
    return { ...base, rows: [] };
  });
  const answered = new Set(rows.map((r) => r.question_id));
  const sum = numbers(all!);
  const totals = { ...(opts.revenue ? sum : { people: sum.people }), shown: Number(shown?.shown ?? 0), responses: Number(count?.responses ?? 0), completed: Number(count?.completed ?? 0) };
  return { questions: questions.filter((q) => !q.gone || answered.has(q.id)), totals: hidden ? null : totals, early: hidden ? null : sum.people < ENOUGH };
}

// ---- where someone says they come from ------------------------------------------------

export interface Said {
  form_id: string;
  question: string;
  /** The option, or what was written with "Other". */
  answer: string;
  ts: number;
}

/** What these visitors last said about where they come from. It changes nothing: a person can take it over for a sale. */
export async function whatTheySaid(db: Database, forms: Form[], siteId: string, visitors: string[]): Promise<Record<string, Said>> {
  const asked = new Map(forms.map((form) => [form.id, { form, questions: new Map(allQuestions(form).filter((q) => q.source).map((q) => [q.id, { title: q.title, names: labels(form, q) }])) }]));
  if (!visitors.length || ![...asked.values()].some((f) => f.questions.size)) return {};
  const rows = await db.all<{ visitor_id: string; form_id: string; ts: number; question_id: string; choice: string; text: string | null }>(
    `SELECT r.visitor_id, r.form_id, r.ts, a.question_id, a.choice, a.text FROM form_responses r JOIN form_answers a ON a.response_id = r.id
      WHERE r.site_id = ? AND r.visitor_id IN (${visitors.map(() => "?").join(", ")}) AND a.choice IS NOT NULL ORDER BY r.ts, r.id`,
    [siteId, ...visitors],
  );
  const said: Record<string, Said> = Object.create(null);
  for (const row of rows) {
    const q = asked.get(row.form_id)?.questions.get(row.question_id);
    // "Other" alone names no source.
    const answer = row.choice === OTHER_OPTION ? row.text : q?.names.get(row.choice)?.label;
    if (q && answer) said[row.visitor_id] = { form_id: row.form_id, question: q.title, answer, ts: Number(row.ts) };
  }
  return said;
}

/** Everything one visitor answered, for their page. */
export async function answersOf(db: Database, forms: Form[], siteId: string, visitor: string): Promise<(GivenResponse & { form_id: string; form: string })[]> {
  const mine = await db.all<{ form_id: string }>("SELECT DISTINCT form_id FROM form_responses WHERE site_id = ? AND visitor_id = ?", [siteId, visitor]);
  const lists = await Promise.all(
    forms.filter((f) => mine.some((m) => m.form_id === f.id)).map(async (f) => (await listResponses(db, f, { visitor })).responses.map((r) => ({ ...r, form_id: f.id, form: f.name }))),
  );
  return lists.flat().sort((a, b) => b.ts - a.ts);
}

// ---- answers one by one ----------------------------------------------------------------

export interface GivenAnswer {
  question: string;
  /** The words of the options that were picked. */
  picked: string[];
  score: number | null;
  text: string | null;
}
export interface GivenResponse {
  id: string;
  ts: number;
  completed: boolean;
  path: string | null;
  source: string | null;
  channel: string | null;
  visitor_id: string;
  answers: GivenAnswer[];
}

const PAGE = 50;

/** One page of answers, the newest first. `before` is `next` of the page before it. */
export async function listResponses(db: Database, form: Form, opts: { before?: string; written?: boolean; limit?: number; visitor?: string; id?: string } = {}): Promise<{ responses: GivenResponse[]; next: string | null }> {
  const limit = Math.min(opts.limit ?? PAGE, PAGE);
  const at = opts.before?.match(/^(\d{1,15})\.([0-9a-f]{1,64})$/);
  const rows = await db.all<Omit<GivenResponse, "answers" | "completed"> & { completed: number }>(
    `SELECT id, ts, completed, path, source, channel, visitor_id FROM form_responses
      WHERE site_id = ? AND form_id = ?${opts.written ? " AND has_text = 1" : ""}${opts.visitor ? " AND visitor_id = ?" : ""}${opts.id ? " AND id = ?" : ""}${at ? " AND (ts < ? OR (ts = ? AND id < ?))" : ""}
      ORDER BY ts DESC, id DESC LIMIT ${limit + 1}`,
    [form.site_id, form.id, ...(opts.visitor ? [opts.visitor] : []), ...(opts.id ? [opts.id] : []), ...(at ? [Number(at[1]), Number(at[1]), at[2]] : [])],
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const questions = allQuestions(form).map((q) => ({ ...q, names: labels(form, q) }));
  const answers = page.length
    ? await db.all<{ response_id: string; question_id: string; choice: string | null; score: number | null; text: string | null }>(
        `SELECT response_id, question_id, choice, score, text FROM form_answers WHERE response_id IN (${page.map(() => "?").join(", ")}) ORDER BY response_id, question_id, n`,
        page.map((r) => r.id),
      )
    : [];
  const by = new Map<string, typeof answers>();
  for (const a of answers) by.set(a.response_id, [...(by.get(a.response_id) ?? []), a]);
  return {
    responses: page.map((r) => ({
      ...r,
      ts: Number(r.ts),
      completed: !!Number(r.completed),
      answers: questions.flatMap((q) => {
        const mine = (by.get(r.id) ?? []).filter((a) => a.question_id === q.id);
        if (!mine.length) return [];
        const score = mine[0].score;
        return [{ question: q.title, picked: mine.flatMap((a) => (a.choice ? [q.names.get(a.choice)?.label ?? a.choice] : [])), score: score === null ? null : Number(score), text: mine.find((a) => a.text !== null)?.text ?? null }];
      }),
    })),
    next: rows.length > limit && last ? `${Number(last.ts)}.${last.id}` : null,
  };
}

/** A form can have many questions, and each answer has a row per question. */
const EXPORT_PAGE = 500;
/** Where a request may only compute for 10 ms (services/export.ts). */
const SHORT_EXPORT_PAGE = 50;

/** The answers of a form for a download, the newest first: one column per question. */
export function responsesSource(form: Form, range: { from: number; to: number }): ExportSource {
  const questions = allQuestions(form);
  const names = new Map(questions.map((q) => [q.id, labels(form, q)]));
  const which = "r.site_id = ? AND r.form_id = ? AND r.ts >= ? AND r.ts < ?";
  const params = [form.site_id, form.id, range.from, range.to];
  return {
    columns: questions.map((q) => q.id).join(" "),
    count: async (db) => Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM form_responses r WHERE ${which}`, params))?.n ?? 0),
    page: async (db, at, short) => {
      const size = short ? SHORT_EXPORT_PAGE : EXPORT_PAGE;
      // Both have the same range of answers, so the second needs no list of ids.
      const here = `${which}${at ? " AND r.ts <= ? AND (r.ts < ? OR r.id < ?)" : ""}`;
      const values = [...params, ...(at ? [at[0], at[0], at[1]] : [])];
      const read = await db.all<{ id: string; ts: number; completed: number; path: string | null; source: string | null; channel: string | null; visitor_id: string }>(
        `SELECT r.id, r.ts, r.completed, r.path, r.source, r.channel, r.visitor_id FROM form_responses r WHERE ${here} ORDER BY r.ts DESC, r.id DESC LIMIT ${size + 1}`,
        values,
      );
      const { rows, last } = pageOf(read, size);
      const oldest = rows.at(-1);
      const answers = oldest
        ? await db.all<{ response_id: string; question_id: string; choice: string | null; score: number | null; text: string | null }>(
            `SELECT a.response_id, a.question_id, a.choice, a.score, a.text FROM form_responses r JOIN form_answers a ON a.response_id = r.id
              WHERE ${here} AND r.ts >= ? ORDER BY a.response_id, a.question_id, a.n`,
            [...values, Number(oldest.ts)],
          )
        : [];
      const cells = new Map<string, string | number>();
      for (const a of answers) {
        const key = `${a.response_id} ${a.question_id}`;
        const label = a.choice && (names.get(a.question_id)?.get(a.choice)?.label ?? a.choice);
        const value = a.score !== null ? Number(a.score) : [label, a.text].filter(Boolean).join(": ");
        const before = cells.get(key);
        cells.set(key, before === undefined ? value : `${before}; ${value}`);
      }
      const facts = rows.map((r) => ({ answered_at: new Date(Number(r.ts)).toISOString(), finished: !!Number(r.completed), page: r.path, source: r.source, channel: r.channel, visitor_id: r.visitor_id }));
      const answer = (r: number, q: (typeof questions)[number]) => cells.get(`${rows[r].id} ${q.id}`);
      return {
        cols: ["answered_at", "finished", "page", "source", "channel", "visitor_id", ...questions.map((q) => q.title)],
        rows: facts.map((f, i) => [...Object.values({ ...f, finished: f.finished ? "yes" : "no" }), ...questions.map((q) => answer(i, q))]),
        // Two questions can have the same title, so they aren't names here.
        json: facts.map((f, i) => ({ ...f, answers: questions.flatMap((q) => (answer(i, q) === undefined ? [] : [{ question: q.title, answer: answer(i, q) }])) })),
        next: last ? [Number(last.ts), last.id] : null,
      };
    },
  };
}
