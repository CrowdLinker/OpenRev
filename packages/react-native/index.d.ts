import type { ReactElement } from "react";

export const VERSION: string;

export interface OpenRevOptions {
  /** Your OpenRev address, like https://analytics.example.com */
  host: string;
  /** The website's id (Settings → General). */
  websiteId: string;
  /** The iOS bundle id or Android package name, listed in Settings → Tracking code → Mobile apps. */
  appId: string;
  /** Shown as the version in the Browsers report, like "1.4.0". */
  appVersion?: string;
  /** Log events to the console. */
  debug?: boolean;
  /** Read the link that opened the app, and later ones (default true). */
  deepLinks?: boolean;
  /** iOS: which of Apple's own ads led to the install (default false). It needs no tracking prompt. */
  appleAds?: boolean;
  /**
   * iOS: makes the iPhone report installs from ads in other apps, without naming anyone (default false). Leave it out if
   * your app or an ad network's SDK sets conversion values.
   */
  applePostbacks?: boolean;
  /** Where the visitor and session ids are kept (default AsyncStorage). */
  storage?: { getItem(key: string): Promise<string | null> | string | null; setItem(key: string, value: string): Promise<void> | void };
}

export interface FormOption {
  id: string;
  label: string;
}
export interface FormQuestion {
  id: string;
  /** one, many: pick from `options`. stars: 1 to 5. score: 0 to 10. short, long: text. */
  type: "one" | "many" | "stars" | "score" | "short" | "long";
  title: string;
  hint: string;
  optional: boolean;
  options: FormOption[];
  /** Offers "Other" too, with a line of text: the choice "other". */
  other: boolean;
  shuffle: boolean;
  /** What the lowest and the highest score mean. */
  low: string;
  high: string;
}
/** A form as you made it in the dashboard. */
export interface Form {
  id: string;
  version: number;
  questions: FormQuestion[];
  words: { next: string; send: string; skip: string; other: string; close: string; thanks: string };
  look: { theme: "auto" | "light" | "dark"; color: string; credit: boolean };
  /** Your color on a light and a dark card: for lines, for areas, and to write on those. */
  paint: { light: [string, string, string]; dark: [string, string, string] };
}
export interface FormAnswer {
  /** The question's id. */
  q: string;
  /** one, many: the ids of the options, or "other". */
  choices?: string[];
  /** stars, score. */
  score?: number;
  /** short, long, and beside the choice "other". */
  text?: string;
}
/**
 * answered: they got to the end. closed: they closed it. already-answered: they did before, so nothing was shown.
 * unavailable: nothing was shown, because the form isn't live, there's no network, or they opted out.
 */
export type FormResult = "answered" | "closed" | "already-answered" | "unavailable";

export interface OpenRevClient {
  ready: Promise<void>;
  screen(name: string): Promise<void>;
  track(name: string, props?: Record<string, string | number | boolean | null>): Promise<void>;
  identify(user: { user_id?: string; email?: string; name?: string; image?: string; [key: string]: unknown }): Promise<void>;
  payment(hint: { email?: string; ref?: string; transaction_id?: string; provider?: string }): Promise<void>;
  handleURL(url: string): Promise<void>;
  setInstallReferrer(referrer: string): Promise<void>;
  background(): void;
  foreground(): void;
  optOut(value?: boolean): Promise<void>;
  visitorId(): Promise<string>;
  sessionId(): Promise<string>;
  /** Whether a flag is on, or they get the new version of a test. Answers at once, from what OpenRev last said. */
  on(key: string): boolean;
  /** Their version of a test, "original" or "new". It stays the same while the app is open. */
  version(key: string): string;
  /** They see a test now, whichever version. That's how they count, once. */
  seen(key: string): void;
  /** Waits for the first answer from OpenRev, `wait` milliseconds at most (default 1000). Never rejects. */
  testsReady(wait?: number): Promise<void>;
  /** Calls back when a flag or test may have another answer. Gives a function that ends it. */
  onTestsChange(listener: () => void): () => void;
  /** For <OpenRevForm>. */
  showForm(id: string, wanted?: () => boolean): Promise<{ form?: Form; reason?: "answered" | "unavailable" }>;
  /** A live form to draw yourself, or null: it isn't live, they answered it, there's no network, or they opted out. It counts as shown. */
  getForm(id: string): Promise<Form | null>;
  /** The answers to a form from getForm. False if they weren't taken. `completed: false`: they stopped halfway. */
  sendAnswers(id: string, answers: FormAnswer[], options?: { completed?: boolean }): Promise<boolean>;
}

declare const OpenRev: {
  init(options: OpenRevOptions): OpenRevClient;
  screen(name: string): Promise<void> | void;
  track(name: string, props?: Record<string, string | number | boolean | null>): Promise<void> | void;
  identify(user: { user_id?: string; email?: string; name?: string; image?: string; [key: string]: unknown }): Promise<void> | void;
  payment(hint: { email?: string; ref?: string; transaction_id?: string; provider?: string }): Promise<void> | void;
  handleURL(url: string): Promise<void> | void;
  setInstallReferrer(referrer: string): Promise<void> | void;
  optOut(value?: boolean): Promise<void> | void;
  visitorId(): Promise<string | null>;
  sessionId(): Promise<string | null>;
  /** Whether a flag is on, or they get the new version of a test. Answers at once, from what OpenRev last said. */
  on(key: string): boolean;
  /** Their version of a test, "original" or "new". It stays the same while the app is open. */
  version(key: string): string;
  /** They see a test now, whichever version. That's how they count, once. */
  seen(key: string): void;
  /** Waits for the first answer from OpenRev, `wait` milliseconds at most (default 1000). Never rejects. */
  testsReady(wait?: number): Promise<void>;
  /** Calls back when a flag or test may have another answer. Gives a function that ends it. */
  onTestsChange(listener: () => void): () => void;
  /** A live form to draw yourself, or null: it isn't live, they answered it, there's no network, or they opted out. It counts as shown. */
  getForm(id: string): Promise<Form | null>;
  /** The answers to a form from getForm. False if they weren't taken. `completed: false`: they stopped halfway. */
  sendAnswers(id: string, answers: FormAnswer[], options?: { completed?: boolean }): Promise<boolean>;
  navigation(navigationRef: unknown): { onReady(): void; onStateChange(): void };
};

/** Whether a flag is on, in a component: it's drawn again when that changes. */
export function useFlag(key: string): boolean;
/** The version of a test for the component that shows it. Whoever gets to see the component counts. */
export function useTest(key: string): string;

/** A form of your dashboard in a sheet. Render it when you want to ask, and take it away in `onDone`. */
export function OpenRevForm(props: { id: string; onDone: (result: FormResult) => void }): ReactElement | null;

export default OpenRev;
