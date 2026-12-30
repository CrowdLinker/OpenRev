import { asksBuyers, OTHER_OPTION, type FormConfig, type FormGone } from "../../shared/forms";
import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { sha256Hex } from "../lib/crypto";
import { nameText, oneLine, unlinked } from "../lib/plain";
import { ALERTS_PER_HOUR, dashboardUrl, reserveSend, siteAlerts, trigger, type AlertConfig, type Message } from "./alerts";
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

/** What's wrong with an alert's choice of form and answers, or null. */
export async function answerAlertProblem(db: Database, siteId: string, cfg: AlertConfig, revenue: boolean): Promise<string | null> {
  if (!cfg.form) return cfg.only === "option" ? "Pick the form and the answer to watch" : null;
  const form = await getForm(db, siteId, cfg.form);
  if (!form) return "Form not found. It may have been deleted";
  if (!revenue && asksBuyers(form)) return "Only buyers see this form. Only members who can see revenue can set up its alerts";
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

/** How many answers an alert left out since its last message. Counted in `jobs`, like the times of digests. */
export const leftOutJob = (alertId: string) => `answers-left-out:${alertId}`;
const countLeftOut = (db: Database, alertId: string, n: number) =>
  db.run("INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = jobs.last_run_at + excluded.last_run_at", [leftOutJob(alertId), n]);
/** Takes the number, so that one message says it. */
async function takeLeftOut(db: Database, alertId: string): Promise<number> {
  const n = Number((await db.first<{ last_run_at: number }>("SELECT last_run_at FROM jobs WHERE name = ?", [leftOutJob(alertId)]))?.last_run_at ?? 0);
  if (n <= 0) return 0;
  const { changes } = await db.run("UPDATE jobs SET last_run_at = 0 WHERE name = ? AND last_run_at = ?", [leftOutJob(alertId), n]);
  // Another message took it, or another answer was left out just now: the next one says it.
  return changes ? n : 0;
}

/**
 * Tells about an answer that was just stored. Safe to call again for the same one: an alert goes out once per answer.
 * `again`: it was stored before, and now has more in it.
 */
export async function notifyAnswer(rt: Runtime, siteId: string, form: Form, answerId: string, given: Given[], again: boolean): Promise<void> {
  const alerts = (await siteAlerts(rt, siteId)).filter((a) => a.type === "answer" && wants(JSON.parse(a.config || "{}") as AlertConfig, form, given));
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
      const slot = await reserveSend(rt, a, Date.now(), title, 3_600_000, ALERTS_PER_HOUR, id);
      if (!slot) {
        // One that's finished after it was left out was counted then.
        if (!again && !(await rt.db.first("SELECT 1 AS yes FROM alert_history WHERE id = ?", [id]))) await countLeftOut(rt.db, a.id, 1);
        return;
      }
      const missed = await takeLeftOut(rt.db, a.id).catch(() => 0);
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
        if (!sent && missed) await countLeftOut(rt.db, a.id, missed);
      }
    }),
  );
}
