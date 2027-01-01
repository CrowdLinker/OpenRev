import { isOnPage } from "../../shared/tests";
import { plainPath, type TestConfig, type TestKind, type TestStatus } from "../../shared/test-rules";

/** A test or flag, as the server gives it (services/tests.ts). */
export interface TestItem {
  id: string;
  key: string;
  name: string;
  kind: TestKind;
  status: TestStatus;
  config: TestConfig;
  preview: string | null;
  started_at: number | null;
  ends_at: number | null;
  ended_at: number | null;
  kept_at: number | null;
  updated_at: number;
  /** The assistant that made or started it. `looked`: it checked the changes itself. Null: a person did. */
  app: { name: string; looked: boolean } | null;
}

export interface Difference {
  change: number;
  low: number;
  high: number;
}

/** services/test-results.ts */
export interface TestReport {
  state: "running" | "waiting" | "decided" | "stopped" | "harm" | "gone";
  verdict: "new" | "original" | "none" | "mixed" | "too_few" | "untrusted" | null;
  answer: string;
  advice: string;
  goal: string | null;
  early: boolean;
  decides_at: number | null;
  final_at: number | null;
  counts: "visitors" | "visits";
  versions: { name: "original" | "new"; visitors: number; conversions?: number; rate?: number; money?: number; money_per_visitor?: number }[];
  conversions?: number;
  difference?: Difference | null;
  money_difference?: Difference | null;
  currency?: string;
  converting?: true;
  problem: "split" | "wrong" | null;
  late: number;
  late_many: boolean;
  unwatched?: string;
  hidden?: true;
}

/** Whether everyone may get the new version: only when a result was decided that doesn't speak against it. Anything else isn't on the list. */
export const mayKeep = (test: Pick<TestItem, "kind" | "status">, report: Pick<TestReport, "state" | "verdict"> | null): boolean =>
  test.kind === "test" && test.status === "ended" && report?.state === "decided" && ["new", "none", "mixed", "too_few"].includes(report.verdict ?? "");

export const day = (ts: number, tz?: string) => new Date(ts).toLocaleDateString("en-US", { timeZone: tz, month: "long", day: "numeric", year: "numeric" });

export const share = (parts: number) => `${parts / 100}%`;

export function pagesText({ pages, not = [] }: Pick<TestConfig, "pages"> & Partial<Pick<TestConfig, "not">>): string {
  const on = !pages.length ? "Every page" : pages.length > 2 ? `${pages[0]} and ${pages.length - 1} more` : pages.join(" and ");
  return not.length ? `${on}, with exceptions` : on;
}

/** What decides a test. An empty goal is one that a share link doesn't name. */
export const decides = ({ goal }: Pick<TestConfig, "goal">) => (goal === null ? "Purchases" : goal ? `Goal: ${goal}` : "A goal");

/** What a share link gets of a test (services/test-share.ts). `pages`: null when it doesn't name them. */
export type SharedTest = Pick<TestItem, "id" | "name" | "kind" | "status" | "started_at" | "ends_at" | "ended_at" | "kept_at"> & { config: Pick<TestConfig, "goal" | "weeks" | "share"> & { pages: string[] | null } };

/** A page of a test to begin with. For a pattern, what's before its first *. */
export const startPage = (domain: string, { pages }: Pick<TestConfig, "pages">): string => {
  const page = (pages[0] ?? "/").replace(/\*.*/, "");
  return `https://${domain}${page.startsWith("/") ? page : "/"}`;
};

/** Why the editor can't open there, or null: only on the website itself, because the address gets a key, and on the test's own pages. */
export function whyNotHere(address: string, domain: string, { pages, not }: Pick<TestConfig, "pages" | "not">): string | null {
  let url: URL;
  let own: string;
  try {
    [url, own] = [new URL(address), new URL(`https://${domain}`).hostname.replace(/^www\./, "")];
  } catch {
    return "Enter the address of a page, such as https://example.com/pricing";
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) return "The address must start with https://";
  if (url.username || url.password || (url.hostname !== own && !url.hostname.endsWith(`.${own}`))) return `The page must be on ${own}`;
  const path = plainPath(url.pathname);
  return isOnPage({ pages, not }, path, ...(url.hash ? [path + url.hash.split("?")[0]] : [])) ? null : `${path} isn't one of the test's pages. Pick one that is, or change the test's pages first`;
}
