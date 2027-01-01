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
  navigation(navigationRef: unknown): { onReady(): void; onStateChange(): void };
};

/** Whether a flag is on, in a component: it's drawn again when that changes. */
export function useFlag(key: string): boolean;
/** The version of a test for the component that shows it. Whoever gets to see the component counts. */
export function useTest(key: string): string;

export default OpenRev;
