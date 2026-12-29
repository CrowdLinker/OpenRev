import type { FormConfig, Question, QuestionType } from "../../shared/forms";

/** What the server fills in is left out: ids, words, colours. */
type Draft = { questions: (Partial<Omit<Question, "options">> & { type: QuestionType; title: string; options?: { label: string }[] })[]; when?: Partial<FormConfig["when"]>; repeat?: FormConfig["repeat"] };

export interface FormTemplate {
  id: string;
  name: string;
  /** What it's good for, in one line. */
  about: string;
  config: Draft;
}
const options = (...labels: string[]) => labels.map((label) => ({ label }));

export const TEMPLATES: FormTemplate[] = [
  {
    id: "heard",
    name: "How did you hear about us?",
    about: "Asks buyers after a sale, and shows what each answer is worth. It finds what no click shows: a podcast, a friend.",
    config: {
      questions: [{ type: "one", title: "How did you hear about us?", options: options("A friend or colleague", "Podcast", "YouTube", "Social media", "Search engine", "AI assistant"), other: true, shuffle: true, source: true }],
      when: { on: "sale", seconds: 2 },
    },
  },
  {
    id: "stopped",
    name: "What almost stopped you?",
    about: "Tells you what to explain better, from people who bought anyway.",
    config: {
      questions: [
        { type: "many", title: "What almost stopped you from buying?", options: options("The price", "I wasn't sure it does what I need", "I couldn't find an answer to a question", "I didn't know if I can trust you", "Nothing"), other: true },
        { type: "long", title: "What would have made it easier?", optional: true },
      ],
      when: { on: "sale", seconds: 2 },
    },
  },
  {
    id: "leaving",
    name: "Why are you leaving?",
    about: "Asks when the mouse leaves the page over the top. For pages where people decide, such as pricing.",
    config: {
      questions: [{ type: "one", title: "What's missing for you to decide today?", options: options("It costs too much", "I need more information", "I'm only looking around", "It doesn't do what I need"), other: true, shuffle: true }],
      when: { on: "leave" },
    },
  },
  {
    id: "recommend",
    name: "Would you recommend us?",
    about: "A score from 0 to 10, and the reason for it.",
    config: {
      questions: [
        { type: "score", title: "How likely are you to recommend us to a friend or colleague?", low: "Not likely", high: "Very likely" },
        { type: "long", title: "What's the main reason for your score?", optional: true },
      ],
      when: { on: "seconds", seconds: 45 },
    },
  },
  {
    id: "missing",
    name: "What's missing on this page?",
    about: "A feedback button: it opens with a click, as often as people like.",
    config: { questions: [{ type: "long", title: "What's missing on this page?" }], when: { on: "click", selector: "#feedback" }, repeat: "visit" },
  },
];
