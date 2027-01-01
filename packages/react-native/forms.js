// Forms in the app: which one may be shown, what's sent, and what an answer looks like. form.js draws them.

/** The id of the option "Other", which has a line of text. */
export const OTHER = "other";
/** What form.js can draw. A kind that came later needs a newer SDK. */
const KINDS = ["one", "many", "stars", "score", "short", "long"];
/** OpenRev takes nothing faster, as programs fill in forms at once. One tap can be faster too, so that answer waits. */
const MIN_MS = 700;
const OFTEN = "visit"; // one answer in every visit, instead of one per person

/**
 * - ask: the app's live forms, or null without an answer.
 * - visit: the id of this visit, or null when nothing may be counted (opted out).
 * - send: puts { type: "shown" | "answer", … } in the queue.
 * - load, save: which forms were answered, and in which visit: { [id]: { visit, done } }. Nothing that was written.
 */
export function createForms({ ask, visit, send, ready, load, save, now }) {
  let answered = {};
  const open = new Map(); // id → the form as it was shown, and since when

  const loaded = ready.then(load).then(
    (kept) => void (answered = kept && typeof kept === "object" ? kept : {}),
    () => {},
  );

  /** Whether OpenRev would refuse another answer. What was left halfway can be finished in the same visit. */
  function over(form) {
    const last = answered[form.id];
    if (!last) return false;
    const same = last.visit === visit();
    return form.repeat === OFTEN ? same && last.done : !same || last.done;
  }

  return {
    /**
     * { form }, which counts as shown, or { reason }: "answered" or "unavailable". `wanted` says whether anyone still
     * waits for it: React may take a component away meanwhile, and in strict mode it starts each one twice.
     */
    async show(id, wanted = () => true) {
      await loaded;
      if (!visit()) return { reason: "unavailable" };
      // OpenRev before 0.7.0 doesn't know forms for apps, and gives the website's.
      const live = ((await ask()) ?? []).find((f) => f?.id === id && f.when?.on === "app");
      const form = live?.questions.every((q) => KINDS.includes(q.type)) ? live : null;
      if (!form || !visit() || !wanted()) return { reason: "unavailable" };
      if (over(form)) return { reason: "answered" };
      open.set(id, { form, at: now() });
      send({ type: "shown", formId: id, version: form.version });
      return { form };
    },
    /** Whether the answers are on their way. Without any, or for a form that wasn't shown, they aren't. */
    async answer(id, answers, completed = true) {
      await loaded;
      const shown = open.get(id); // now: the app may show a newer one while this waits
      const early = MIN_MS - Math.max(0, now() - (shown?.at ?? 0));
      const kept = Array.isArray(answers) ? answers.map((a) => ({ ...a, ...(Array.isArray(a?.choices) && { choices: [...a.choices] }) })) : []; // the app may change its own
      if (early > 0 && kept.length) await new Promise((done) => setTimeout(done, early));
      const at = visit();
      if (!shown || !at || !kept.length || over(shown.form)) return false;
      answered = { ...answered, [id]: { visit: at, done: !!completed } };
      send({ type: "answer", formId: id, version: shown.form.version, ms: Math.max(MIN_MS, now() - shown.at), completed: !!completed, answers: kept });
      // Kept by now, in this order: the app may be closed right after.
      await save(answered);
      return true;
    },
    /** OpenRev didn't take it and never will, so it doesn't count: they can be asked again. Unless they answered more since. */
    refused(id, completed) {
      if (!answered[id] || (answered[id].done && !completed)) return;
      const { [id]: _, ...rest } = answered;
      answered = rest;
      save(answered);
    },
    /** Opted out. */
    async forget() {
      open.clear();
      await loaded;
      if (!Object.keys(answered).length) return;
      answered = {};
      save(answered);
    },
  };
}

/** What can be picked: the form's options, mixed if it says so, then "Other"; or the numbers of a scale. */
export function optionsOf(question, other, random = Math.random) {
  if (question.type === "stars") return [1, 2, 3, 4, 5];
  if (question.type === "score") return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  if (question.type !== "one" && question.type !== "many") return [];
  let options = question.options;
  if (question.shuffle) options = options.map((o) => [random(), o]).sort((a, b) => a[0] - b[0]).map((pair) => pair[1]);
  return question.other ? [...options, { id: OTHER, label: other }] : options;
}

/** What someone picked (ids, or a number) and wrote, as an answer. Null while there is none. */
export function answerOf(question, picked, text) {
  const written = text.trim() ? text : undefined;
  if (question.type === "short" || question.type === "long") return written ? { q: question.id, text } : null;
  if (!picked.length) return null;
  if (question.type === "stars" || question.type === "score") return { q: question.id, score: picked[0] };
  return { q: question.id, choices: picked, ...(written && picked.includes(OTHER) && { text }) };
}
