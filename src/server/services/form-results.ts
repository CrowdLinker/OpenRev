import { asksBuyers, OTHER_OPTION, type Question, type QuestionType } from "../../shared/forms";
import type { Database } from "../db/types";
import { csvRow } from "../lib/csv";
import type { ResolvedRange } from "../lib/time";
import type { Form } from "./forms";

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
  /** For scores: percent of 9 and 10, less percent of 0 to 6. */
  nps?: number;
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

/**
 * The report. `revenue: false` is for a member who can't see revenue: no money and no customers. For a form that only
 * buyers see, each count would be one of customers, so there are only whole percentages, of all time: a range would tell
 * on which day somebody bought.
 */
export async function formResults(db: Database, form: Form, range: Pick<ResolvedRange, "from" | "to" | "fromDate" | "toDate">, opts: { revenue: boolean }): Promise<FormResults> {
  const hidden = hidesNumbers(form, opts.revenue);
  const [from, to] = hidden ? [0, Number.MAX_SAFE_INTEGER] : [range.from, range.to];
  const latest = [form.site_id, form.id, from, to, from, to, form.site_id];
  const [rows, all, count, shown] = await Promise.all([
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
    const base = { id: q.id, type: q.type, title: q.title, gone: q.gone, ...(!hidden && { people, written: mine.reduce((sum, r) => sum + Number(r.written), 0) }) };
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
        ...(people > 0 && { average: Math.round((mine.reduce((sum, r) => sum + Number(r.score) * Number(r.people), 0) / people) * 10) / 10 }),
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
export async function listResponses(db: Database, form: Form, opts: { before?: string; written?: boolean; limit?: number } = {}): Promise<{ responses: GivenResponse[]; next: string | null }> {
  const limit = Math.min(opts.limit ?? PAGE, PAGE);
  const at = opts.before?.match(/^(\d{1,15})\.([0-9a-f]{1,64})$/);
  const rows = await db.all<Omit<GivenResponse, "answers" | "completed"> & { completed: number }>(
    `SELECT id, ts, completed, path, source, channel, visitor_id FROM form_responses
      WHERE site_id = ? AND form_id = ?${opts.written ? " AND has_text = 1" : ""}${at ? " AND (ts < ? OR (ts = ? AND id < ?))" : ""}
      ORDER BY ts DESC, id DESC LIMIT ${limit + 1}`,
    [form.site_id, form.id, ...(at ? [Number(at[1]), Number(at[1]), at[2]] : [])],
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

/** As many answers as an export has. */
const EXPORT_MAX = 100_000;
const EXPORT_PAGE = 1000;

/** The answers as a CSV file, one column per question. */
export async function exportResponses(db: Database, form: Form): Promise<string> {
  const questions = allQuestions(form);
  const names = new Map(questions.map((q) => [q.id, labels(form, q)]));
  const out = [csvRow(["answered_at", "finished", "page", "source", "channel", "visitor_id", ...questions.map((q) => q.title)])];
  let at: [number, string] | null = null;
  while (out.length <= EXPORT_MAX) {
    // Both have the same range of answers, so the second needs no list of ids.
    const which: string = `r.site_id = ? AND r.form_id = ?${at ? " AND (r.ts < ? OR (r.ts = ? AND r.id < ?))" : ""}`;
    const params: (string | number)[] = [form.site_id, form.id, ...(at ? [at[0], at[0], at[1]] : [])];
    const rows: { id: string; ts: number; completed: number; path: string | null; source: string | null; channel: string | null; visitor_id: string }[] = await db.all(
      `SELECT r.id, r.ts, r.completed, r.path, r.source, r.channel, r.visitor_id FROM form_responses r WHERE ${which} ORDER BY r.ts DESC, r.id DESC LIMIT ${EXPORT_PAGE}`,
      params,
    );
    const last = rows.at(-1);
    if (!last) break;
    const answers = await db.all<{ response_id: string; question_id: string; choice: string | null; score: number | null; text: string | null }>(
      `SELECT a.response_id, a.question_id, a.choice, a.score, a.text FROM form_responses r JOIN form_answers a ON a.response_id = r.id
        WHERE ${which} AND r.ts >= ? ORDER BY a.response_id, a.question_id, a.n`,
      [...params, Number(last.ts)],
    );
    const cells = new Map<string, string | number>();
    for (const a of answers) {
      const key = `${a.response_id} ${a.question_id}`;
      const label = a.choice && (names.get(a.question_id)?.get(a.choice)?.label ?? a.choice);
      const value = a.score !== null ? Number(a.score) : [label, a.text].filter(Boolean).join(": ");
      const before = cells.get(key);
      cells.set(key, before === undefined ? value : `${before}; ${value}`);
    }
    for (const r of rows) out.push(csvRow([new Date(Number(r.ts)).toISOString(), Number(r.completed) ? "yes" : "no", r.path, r.source, r.channel, r.visitor_id, ...questions.map((q) => cells.get(`${r.id} ${q.id}`))]));
    if (rows.length < EXPORT_PAGE) break;
    at = [Number(last.ts), last.id];
  }
  return out.slice(0, EXPORT_MAX + 1).join("\n");
}
