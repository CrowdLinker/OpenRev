import { asksBuyers, OTHER_OPTION, type FormConfig, type FormGone } from "../../shared/forms";
import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { sha256Hex } from "../lib/crypto";
import { nameText, oneLine, unlinked } from "../lib/plain";
import { ALERTS_PER_HOUR, dashboardUrl, reserveSend, siteAlerts, trigger, type AlertConfig, type AlertRow, type Message } from "./alerts";
import { listResponses, type GivenAnswer } from "./form-results";
import { formSettings, getForm, type Form } from "./forms";
import { getSite, seesRevenue } from "./sites";

/**
 * "New answer" alerts. An answer is about one person, so an alert follows the rules of single answers (routes/forms.ts):
 * viewers don't get what was answered unless the owner lets them read it, and nobody who can't see revenue gets answers
 * to a form that only buyers see.
 */

/** 0 to 6 on a scale to 10, or 1 or 2 stars. */
export const LOW_SCORE = { score: 6, stars: 2 } as const;

/** What's stored of an answer, as far as an alert's choice needs it. */
type Given = { question: string; choice: string | null; score: number | null };

/** Whether an alert is for this answer. */
export function wants(cfg: AlertConfig, form: Pick<Form, "id" | "config" | "gone">, given: Given[]): boolean {
  if (cfg.form && cfg.form !== form.id) return false;
  // Made by someone who can't see revenue: who answers a form for buyers is a customer.
  if (!cfg.buyers && asksBuyers(form)) return false;
  if (cfg.only === "option") return given.some((g) => g.question === cfg.question && g.choice === cfg.option);
  if (cfg.only !== "low") return true;
  const types = new Map([...form.gone.questions, ...form.config.questions].map((q) => [q.id, q.type]));
  return given.some((g) => g.score !== null && g.score <= (types.get(g.question) === "stars" ? LOW_SCORE.stars : LOW_SCORE.score));
}

/** The fields an alert about answers has, from what was sent. `buyers` is for the server to say, never for the browser. */
export function cleanAnswerAlert(cfg: Record<string, unknown>): Record<string, unknown> {
  const { form, only, question, option, includeText, buyers: _, ...rest } = cfg;
  const text = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 64) : undefined);
  const which = only === "low" || only === "option" ? only : undefined;
  return { ...rest, form: text(form), only: which, ...(which === "option" ? { question: text(question), option: text(option) } : {}), includeText: includeText === true };
}

export const BUYERS_ONLY = "Only buyers see this form. Only members who can see revenue can set up its alerts";

/** What's wrong with an alert's choice of form and answers, or null. */
export async function answerAlertProblem(db: Database, siteId: string, cfg: AlertConfig, revenue: boolean): Promise<string | null> {
  if (!cfg.form) return cfg.only === "option" ? "Pick the form and the answer to watch" : null;
  const form = await getForm(db, siteId, cfg.form);
  if (!form) return "Form not found. It may have been deleted";
  if (!revenue && asksBuyers(form)) return BUYERS_ONLY;
  if (cfg.only === "low" && !form.config.questions.some((q) => q.type === "score" || q.type === "stars")) return "This form has no question with stars or a score";
  if (cfg.only === "option" && !offers(form, cfg.question, cfg.option)) return "Pick the answer to watch";
  return null;
}

const offers = (form: { config: FormConfig; gone: FormGone }, question?: string, option?: string) =>
  form.config.questions.some((q) => q.id === question && (q.type === "one" || q.type === "many") && (q.options.some((o) => o.id === option) || (q.other && option === OTHER_OPTION)));

// ---- the message ------------------------------------------------------------------------

/** Discord takes 2,000 characters, and the link comes last. */
const MAX_CHARS = 1100;

const line = (a: GivenAnswer, withText: boolean) => {
  const parts = [a.picked.map((p) => oneLine(p, 100)).join(", "), a.score === null ? "" : String(a.score)].filter(Boolean);
  // Chat and mail apps make links of addresses: here they can be anyone's.
  if (a.text !== null) parts.push(withText ? `“${unlinked(oneLine(a.text, 300))}”` : "(with text)");
  return `${oneLine(a.question, 150)} ${parts.join(" ")}`;
};

/**
 * The answers an alert left out since its last message, one row each in `jobs`, so that none counts twice. Those from
 * buyers are apart: not everyone who gets the alert may know that there were some.
 */
export const leftOutJobs = (alertId: string) => `answers-left-out:${alertId}:`;
const leaveOut = (db: Database, names: string[]) =>
  Promise.all(
    Array.from({ length: Math.ceil(names.length / 45) }, (_, i) => names.slice(i * 45, i * 45 + 45)).map((some) =>
      db.run(`INSERT INTO jobs (name, last_run_at) VALUES ${some.map(() => "(?, ?)").join(", ")} ON CONFLICT (name) DO NOTHING`, some.flatMap((name) => [name, Date.now()])),
    ),
  );
/** Takes them, so that one message says how many. Without LIKE: D1 refuses patterns of more than 50 characters. */
export const takeLeftOut = async (db: Database, names: string) => (await db.all<{ name: string }>("DELETE FROM jobs WHERE SUBSTR(name, 1, CAST(? AS INTEGER)) = ? RETURNING name", [names.length, names])).map((r) => r.name);

/** Tells about an answer that was just stored. Safe to call again for the same one: an alert goes out once per answer. */
export async function notifyAnswer(rt: Runtime, siteId: string, formId: string, answerId: string, given: Given[]): Promise<void> {
  if (!(await siteAlerts(rt, siteId)).some((a) => a.type === "answer")) return;
  // What decides who gets what is read now, not from a cache or from before the answer was stored: the text can have been
  // turned off, or the form made one for buyers.
  const [rows, form] = await Promise.all([
    rt.db.all<AlertRow>("SELECT * FROM alerts WHERE site_id = ? AND enabled = 1 AND type = 'answer'", [siteId]),
    getForm(rt.db, siteId, formId),
  ]);
  if (!form) return;
  const alerts = rows.filter((a) => wants(JSON.parse(a.config || "{}") as AlertConfig, form, given));
  if (!alerts.length) return;
  // Read now: who may read answers can have changed, and the visitor can be erased.
  const [site, { responses }] = await Promise.all([getSite(rt.db, siteId), listResponses(rt.db, form, { id: answerId })]);
  const answer = responses[0];
  if (!site || !answer) return;

  const title = `📝 New answer: ${nameText(form.name, 100)}`;
  const url = dashboardUrl(rt, site, `/forms/${form.id}`);
  const about = { form: { id: form.id, name: form.name }, answer_id: answer.id };
  const message = (withText: boolean): Message => {
    const lines: string[] = [];
    let left = MAX_CHARS;
    for (const a of answer.answers) {
      const text = line(a, withText);
      if (text.length > left) {
        lines.push("… and more in the dashboard.");
        break;
      }
      left -= text.length;
      lines.push(text);
    }
    if (!answer.completed) lines.push("Stopped before the end.");
    lines.push(`📣 Source: ${nameText(answer.source) || "Direct"} (${answer.channel ?? "Direct"})`);
    if (answer.path) lines.push(`📄 Page: ${nameText(answer.path, 100)}`);
    return {
      title,
      lines,
      url,
      event: "form.answered",
      data: {
        ...about,
        finished: answer.completed,
        page: answer.path,
        source: answer.source,
        channel: answer.channel,
        visitor_id: answer.visitor_id,
        answers: answer.answers.map(({ text, ...a }) => ({ ...a, has_text: text !== null, ...(withText ? { text } : {}) })),
      },
    };
  };
  const closed: Message = { title, lines: ["Only owners and admins can read single answers."], url, event: "form.answered", data: about };
  const viewers = formSettings(site.settings).viewers;
  const buyers = asksBuyers(form);

  await Promise.allSettled(
    alerts.map(async (a) => {
      const id = (await sha256Hex(`${a.id}|${answer.id}`)).slice(0, 32);
      const jobs = leftOutJobs(a.id);
      const mine = `${jobs}${buyers ? "buyer" : "any"}:${id}`;
      const slot = await reserveSend(rt, a, Date.now(), title, 3_600_000, ALERTS_PER_HOUR, id);
      if (!slot) {
        // Without a slot because it had one before: it wasn't left out.
        if (!(await rt.db.first("SELECT 1 AS yes FROM alert_history WHERE id = ?", [id]))) await leaveOut(rt.db, [mine]);
        return;
      }
      // Some readers of an email may not know of buyers. An answer from a buyer doesn't go to them.
      const taken = (await takeLeftOut(rt.db, buyers || a.channel !== "email" ? jobs : `${jobs}any:`).catch(() => [])).filter((name) => name !== mine);
      const missed = taken.length;
      const more = [
        ...(missed ? [`⏸ ${missed} ${missed === 1 ? "answer" : "answers"} before this one came without an alert.`] : []),
        ...(slot.last ? [`⏸ ${ALERTS_PER_HOUR} alerts in the last hour: more are paused until the hour is up. The next one says how many were left out. All answers are in the dashboard.`] : []),
      ];
      const add = (msg: Message): Message => ({ ...msg, lines: [...msg.lines, ...more], data: { ...msg.data, left_out: missed } });
      let sent = false;
      try {
        sent = await trigger(rt, a, site, add(message((JSON.parse(a.config || "{}") as AlertConfig).includeText === true)), async () => add(closed), slot.id, undefined, (m) =>
          buyers && !seesRevenue(m.role ?? "", m.can_see_revenue) ? "none" : m.role === "viewer" && !viewers ? "restricted" : "full",
        );
      } finally {
        if (!sent) await leaveOut(rt.db, taken);
      }
    }),
  );
}
