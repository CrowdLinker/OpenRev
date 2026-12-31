import type { TestConfig, TestKind, TestStatus } from "../../shared/test-rules";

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

/** Who has a flag: "25% of visitors and 3 people". */
export function whoHas({ share: parts, people }: Pick<TestConfig, "share" | "people">, visitors = "visitors"): string {
  const listed = people.length ? `${people.length} ${people.length === 1 ? "person" : "people"}` : "";
  return listed && !parts ? listed : `${share(parts)} of ${visitors}${listed && ` and ${listed}`}`;
}

export function pagesText({ pages, not }: TestConfig): string {
  const on = !pages.length ? "Every page" : pages.length > 2 ? `${pages[0]} and ${pages.length - 1} more` : pages.join(" and ");
  return not.length ? `${on}, with exceptions` : on;
}
