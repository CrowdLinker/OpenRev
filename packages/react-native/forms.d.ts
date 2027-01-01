// For core.js, form.js and the tests of this package.
import type { Form, FormAnswer, FormOption, FormQuestion } from "./index.js";
export const OTHER: string;
export function optionsOf(question: FormQuestion, other: string, random?: () => number): (FormOption | number)[];
export function answerOf(question: FormQuestion, picked: (string | number)[], text: string): FormAnswer | null;
export type ShownForm = { form: Form; reason?: undefined } | { form?: undefined; reason: "answered" | "unavailable" };
export function createForms(app: {
  ask(): Promise<unknown[] | null | undefined>;
  visit(): string | null;
  send(event: Record<string, unknown>): void;
  ready: Promise<unknown>;
  load(): unknown;
  save(answered: unknown): unknown;
  now(): number;
}): {
  show(id: string, wanted?: () => boolean): Promise<ShownForm>;
  answer(id: string, answers: FormAnswer[], completed?: boolean): Promise<boolean>;
  refused(id: string, completed: boolean): void;
  forget(): Promise<void>;
};
