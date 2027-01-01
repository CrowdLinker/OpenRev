// For core.js, form.js and the tests of this package.
import type { Form, FormAnswer, FormOption, FormQuestion } from "./index.js";
export const OTHER: string;
export function optionsOf(question: FormQuestion, other: string, random?: () => number): (FormOption | number)[];
export function answerOf(question: FormQuestion, picked: (string | number)[], text: string): FormAnswer | null;
export type ShownForm = { form: Form; reason?: undefined } | { form?: undefined; reason: "answered" | "unavailable" };
