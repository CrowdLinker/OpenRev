/**
 * What a form is made of, and the checks on it. Used by the server, the dashboard's editor and the file that shows the
 * form on a website, so: no imports, and nothing that only one of them has.
 */

/** Pick one, pick several, 1 to 5 stars, a score from 0 to 10, a line of text, more text. */
export const QUESTION_TYPES = ["one", "many", "stars", "score", "short", "long"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/** What opens a form: a sale, seconds on the page, how far down it, a click, leaving, the website's own code, or an app's. */
export const TRIGGERS = ["sale", "seconds", "scroll", "click", "leave", "code", "app"] as const;
export type Trigger = (typeof TRIGGERS)[number];

/** Shown one time; until it's answered or closed; or again on every visit, for a feedback button. */
export const REPEATS = ["once", "until", "visit"] as const;
export type Repeat = (typeof REPEATS)[number];

export const FORM_STATUS = ["draft", "live", "paused"] as const;
export type FormStatus = (typeof FORM_STATUS)[number];

export interface FormOption {
  /** Answers keep this, so an option can be renamed. */
  id: string;
  label: string;
}

export interface Question {
  id: string;
  type: QuestionType;
  title: string;
  /** A smaller line under the question. */
  hint: string;
  /** Can be skipped. */
  optional: boolean;
  /** For "one" and "many". */
  options: FormOption[];
  /** Adds "Other" with a line of text, for "one" and "many". */
  other: boolean;
  /** Options in a new order for each visitor, so that the first one isn't picked more often. "Other" stays last. */
  shuffle: boolean;
  /** What the lowest and highest score mean, for "stars" and "score". */
  low: string;
  high: string;
  /** For "one": the answer says where someone comes from. It's compared with the source that was measured. */
  source: boolean;
}

/** The form's own words, so that it can be in any language. */
export interface FormWords {
  next: string;
  send: string;
  skip: string;
  close: string;
  other: string;
  thanks: string;
}

export interface FormConfig {
  questions: Question[];
  words: FormWords;
  look: {
    /** A card in the corner, or over the whole page. On a phone the card is a sheet at the bottom. */
    shape: "card" | "full";
    side: "left" | "right";
    /** "auto" follows the visitor's device. */
    theme: "light" | "dark" | "auto";
    /** #rrggbb. */
    color: string;
    /** "Made with OpenRev" under the form. */
    credit: boolean;
  };
  when: {
    on: Trigger;
    /** For "seconds", and how long to wait after a sale. */
    seconds: number;
    /** For "scroll": percent of the page. */
    percent: number;
    /** For "click": a CSS selector. */
    selector: string;
    /** For "sale": pages that buyers see after paying, for checkouts that OpenRev doesn't recognise by the address. */
    pages: string[];
  };
  /** Pages it may open on (`*` is anything). None: all pages. */
  include: string[];
  exclude: string[];
  repeat: Repeat;
}

/** Questions and options that answers may still have, but nobody is asked any more. */
export interface FormGone {
  questions: Question[];
  /** By question. */
  options: Record<string, FormOption[]>;
  /** It was asked after a sale once: some of its answers are from buyers, whatever opens it now. */
  sale?: boolean;
}

export const FORM_LIMITS = {
  /** Per website. */
  forms: 50,
  live: 10,
  questions: 10,
  options: 20,
  name: 100,
  title: 200,
  hint: 300,
  label: 100,
  word: 60,
  thanks: 200,
  pages: 20,
  page: 200,
  selector: 200,
  seconds: 600,
  /** Characters in one written answer. */
  text: 2000,
} as const;

/** The option "Other". No other option can have this id. */
export const OTHER_OPTION = "other";

export const DEFAULT_WORDS: FormWords = { next: "Next", send: "Send", skip: "Skip", close: "Close", other: "Other", thanks: "Thank you!" };

export const DEFAULT_FORM: FormConfig = {
  questions: [],
  words: DEFAULT_WORDS,
  look: { shape: "card", side: "right", theme: "auto", color: "#4f46e5", credit: false },
  when: { on: "seconds", seconds: 10, percent: 50, selector: "", pages: [] },
  include: [],
  exclude: [],
  repeat: "until",
};

/** Website-wide settings for forms, in the website's settings. */
export interface FormSettings {
  /** The live forms and their pages. Kept here so that a page view needs no query of its own to know about them. */
  live?: LiveForm[];
  /** Months until written text is deleted. 0: as long as the rest of the answer. */
  textMonths?: number;
  /** Whether viewers can read written answers, not only owners and admins. */
  viewers?: boolean;
  /** Answers a day, of all forms together. Anyone can send answers, so a flood has to stop somewhere. */
  dailyMax?: number;
}
export type LiveForm = Pick<FormConfig, "include" | "exclude"> & {
  id: string;
  /** Only for the app: no page of the website needs to know about it. */
  app?: true;
};

export const FORM_SETTINGS = { textMonths: 12, viewers: false, dailyMax: 2000 };
export const FORM_SETTINGS_MAX = { textMonths: 120, dailyMax: 100_000 };

/** Not "constructor": what's kept by id would find that in every object. */
const isId = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9]{1,16}$/.test(v) && !(v in {});
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Something in a form that can't be stored. The message is for the person who made it. */
export class FormError extends Error {}

/** Text without control characters. Too long is refused, not cut: a question must not lose its end without a word. */
function text(v: unknown, max: number, what: string, fallback = ""): string {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "string") throw new FormError(`${what} must be text`);
  // eslint-disable-next-line no-control-regex
  const clean = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (clean.length > max) throw new FormError(`${what} can have at most ${max} characters`);
  return clean;
}

function yes(v: unknown, what: string, fallback: boolean): boolean {
  if (v === undefined) return fallback;
  if (typeof v !== "boolean") throw new FormError(`${what} must be true or false`);
  return v;
}

function whole(v: unknown, min: number, max: number, what: string, fallback: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new FormError(`${what} must be a whole number from ${min} to ${max}`);
  return v;
}

function pick<T extends string>(v: unknown, list: readonly T[], what: string, fallback: T): T {
  if (v === undefined) return fallback;
  if (!list.includes(v as T)) throw new FormError(`${what} must be one of: ${list.join(", ")}`);
  return v as T;
}

export function cleanPages(v: unknown, what: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new FormError(`${what} must be a list of pages`);
  const clean = [...new Set(v.map((p) => text(p, FORM_LIMITS.page, what)).filter(Boolean))];
  if (clean.length > FORM_LIMITS.pages) throw new FormError(`${what} can have at most ${FORM_LIMITS.pages} entries`);
  const bad = clean.find((p) => !/^[/*]/.test(p));
  if (bad) throw new FormError(`The page "${bad}" must start with a slash, like /pricing or /blog/*`);
  return clean;
}

/** `newId` makes ids for questions and options that have none yet. */
function question(v: unknown, newId: () => string, used: Set<string>): Question {
  if (!isObject(v)) throw new FormError("A question must be an object");
  const idOf = (given: unknown, taken: Set<string>) => {
    let id = isId(given) && !taken.has(given) ? given : newId();
    while (taken.has(id)) id = newId();
    taken.add(id);
    return id;
  };
  const type = pick(v.type, QUESTION_TYPES, "The kind of question", "one");
  const choices = type === "one" || type === "many";
  if (v.options !== undefined && !Array.isArray(v.options)) throw new FormError("Options must be a list");
  const list = choices ? ((v.options as unknown[] | undefined) ?? []) : [];
  if (list.length > FORM_LIMITS.options) throw new FormError(`A question can have at most ${FORM_LIMITS.options} options`);
  const id = idOf(v.id, used);
  const taken = new Set<string>([OTHER_OPTION]);
  const scale = type === "stars" || type === "score";
  return {
    id,
    type,
    title: text(v.title, FORM_LIMITS.title, "A question"),
    hint: text(v.hint, FORM_LIMITS.hint, "The line under a question"),
    optional: yes(v.optional, "optional", false),
    options: list.map((o) => {
      if (!isObject(o)) throw new FormError("An option must be an object");
      return { id: idOf(o.id, taken), label: text(o.label, FORM_LIMITS.label, "An option") };
    }),
    other: choices && yes(v.other, "other", false),
    shuffle: choices && yes(v.shuffle, "shuffle", false),
    low: scale ? text(v.low, FORM_LIMITS.label, "What the lowest score means") : "",
    high: scale ? text(v.high, FORM_LIMITS.label, "What the highest score means") : "",
    source: type === "one" && yes(v.source, "source", false),
  };
}

/** A form as it's stored: every field there, and nothing else. What it doesn't know is left out. Throws FormError. */
export function cleanForm(input: unknown, newId: () => string): FormConfig {
  if (!isObject(input)) throw new FormError("The form must be an object");
  const part = (key: string) => {
    const v = input[key];
    if (v !== undefined && !isObject(v)) throw new FormError(`${key} must be an object`);
    return (v ?? {}) as Record<string, unknown>;
  };
  const [words, look, when] = [part("words"), part("look"), part("when")];
  if (input.questions !== undefined && !Array.isArray(input.questions)) throw new FormError("Questions must be a list");
  const list = (input.questions as unknown[] | undefined) ?? [];
  if (list.length > FORM_LIMITS.questions) throw new FormError(`A form can have at most ${FORM_LIMITS.questions} questions`);
  const color = text(look.color, 7, "The color", DEFAULT_FORM.look.color).toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(color)) throw new FormError("The color must be like #4f46e5");
  const used = new Set<string>();
  const on = pick(when.on, TRIGGERS, "What opens the form", DEFAULT_FORM.when.on);
  const repeat = pick(input.repeat, REPEATS, "How often", DEFAULT_FORM.repeat);
  return {
    questions: list.map((q) => question(q, newId, used)),
    // Buttons need a name: an empty one gets the usual one.
    words: Object.fromEntries(
      (Object.keys(DEFAULT_WORDS) as (keyof FormWords)[]).map((k) => [k, text(words[k], k === "thanks" ? FORM_LIMITS.thanks : FORM_LIMITS.word, "A button or label") || DEFAULT_WORDS[k]]),
    ) as unknown as FormWords,
    look: {
      shape: pick(look.shape, ["card", "full"], "The shape", DEFAULT_FORM.look.shape),
      side: pick(look.side, ["left", "right"], "The side", DEFAULT_FORM.look.side),
      theme: pick(look.theme, ["light", "dark", "auto"], "The theme", DEFAULT_FORM.look.theme),
      color,
      credit: yes(look.credit, "credit", false),
    },
    when: {
      on,
      seconds: whole(when.seconds, 0, FORM_LIMITS.seconds, "The seconds to wait", DEFAULT_FORM.when.seconds),
      percent: whole(when.percent, 1, 100, "How far down the page", DEFAULT_FORM.when.percent),
      selector: text(when.selector, FORM_LIMITS.selector, "The selector"),
      pages: cleanPages(when.pages, "The pages after a sale"),
    },
    // An app's code says where: pages of the website mean nothing there.
    include: on === "app" ? [] : cleanPages(input.include, "The form's pages"),
    exclude: on === "app" ? [] : cleanPages(input.exclude, "The pages without the form"),
    // A buyer counts as one for weeks: they aren't asked in each visit.
    repeat: on === "sale" && repeat === "visit" ? "until" : repeat,
  };
}

/** Someone who asked not to be tracked only gets these: the visitor has to click for them. The browser and the server go by it. */
export const askedFor = (on: Trigger) => on === "click" || on === "code" || on === "app";

/** Why a form can't go live yet, or null when it can. */
export function notReady(form: FormConfig): string | null {
  if (!form.questions.length) return "Add a question first";
  for (const [i, q] of form.questions.entries()) {
    if (!q.title) return `Question ${i + 1} has no text`;
    if (q.type !== "one" && q.type !== "many") continue;
    if (q.options.some((o) => !o.label)) return `Question ${i + 1} has an option without text`;
    if (q.options.length + Number(q.other) < 2) return `Question ${i + 1} needs at least two options`;
    if (new Set(q.options.map((o) => o.label.toLowerCase())).size < q.options.length) return `Question ${i + 1} has the same option twice`;
  }
  if (form.when.on === "click" && !form.when.selector) return "Say which button or link opens the form";
  return null;
}

const sameQuestions = (a: FormConfig, b: FormConfig) => JSON.stringify(a.questions) === JSON.stringify(b.questions);

/**
 * A changed form over the stored one. Questions and options that were removed go to `gone`, so that their answers keep
 * their names. A question whose kind changed is another question: old answers wouldn't fit it.
 */
export function changeForm(before: FormConfig, gone: FormGone, next: FormConfig, newId: () => string): { form: FormConfig; gone: FormGone; changed: boolean } {
  const kinds = new Map([...gone.questions, ...before.questions].map((q) => [q.id, q.type]));
  /** Picking one and picking several store the same, and so do short and long text. */
  const family = (t: QuestionType) => (t === "one" || t === "many" ? "choice" : t === "short" || t === "long" ? "text" : t);
  const taken = new Set([...kinds.keys(), ...next.questions.map((q) => q.id)]);
  const questions = next.questions.map((q) => {
    const was = kinds.get(q.id);
    if (!was || family(was) === family(q.type)) return q;
    let id = newId();
    while (taken.has(id)) id = newId();
    taken.add(id);
    return { ...q, id };
  });
  const form = { ...next, questions };
  const asked = new Map(questions.map((q) => [q.id, q]));
  const options: FormGone["options"] = {};
  const byId = new Map([...gone.questions, ...before.questions].map((q) => [q.id, q]));
  for (const id of new Set([...byId.keys(), ...Object.keys(gone.options)])) {
    const now = new Set(asked.get(id)?.options.map((o) => o.id) ?? []);
    // For a question that's gone as a whole, its own options are kept with it.
    const own = asked.has(id) ? (byId.get(id)?.options ?? []) : [];
    const left = new Map([...(gone.options[id] ?? []), ...own].filter((o) => !now.has(o.id) && o.label).map((o) => [o.id, o]));
    // Far more than anyone removes. Beyond it, the oldest lose their name in the report.
    if (left.size) options[id] = [...left.values()].slice(-100);
  }
  return {
    form,
    gone: {
      questions: [...byId.values()].filter((q) => !asked.has(q.id) && q.title).slice(-50),
      options,
      ...(gone.sale || (before.when.on === "sale" && form.when.on !== "sale") ? { sale: true } : {}),
    },
    changed: !sameQuestions(before, form),
  };
}

/**
 * Whether only buyers see a form, or did once. How many people saw or answered it is then a number of customers, which
 * members who can't see revenue don't get.
 */
export const asksBuyers = (form: { config: FormConfig; gone: FormGone }): boolean => form.config.when.on === "sale" || !!form.gone.sale;

/** Whether a page matches a pattern. `*` is anything, also a slash. */
export function matchesPage(pattern: string, path: string): boolean {
  const parts = pattern.split("*");
  if (parts.length < 2) return pattern === path;
  const last = parts.pop()!;
  let at = parts[0].length;
  if (path.slice(0, at) !== parts[0]) return false;
  // The first place each part fits leaves the most room for the next one.
  for (let i = 1; i < parts.length; i++) {
    const found = path.indexOf(parts[i], at);
    if (found < 0) return false;
    at = found + parts[i].length;
  }
  return path.length - last.length >= at && path.slice(path.length - last.length) === last;
}

/** Whether a form may open on a page. A page with its address after a # has two paths: with it, and without. */
export const onPage = (form: Pick<FormConfig, "include" | "exclude">, ...paths: string[]): boolean => {
  const on = (patterns: string[]) => patterns.some((p) => paths.some((path) => matchesPage(p, path)));
  return (!form.include.length || on(form.include)) && !on(form.exclude);
};
