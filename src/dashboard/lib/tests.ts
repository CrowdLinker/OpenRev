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
  end_reason: string | null;
  kept_at: number | null;
  updated_at: number;
}

export interface Difference {
  change: number;
  low: number;
  high: number;
}

/** services/test-results.ts */
export interface TestReport {
  state: "running" | "waiting" | "decided" | "stopped" | "harm";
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
  hidden?: true;
}

export const day = (ts: number, tz?: string) => new Date(ts).toLocaleDateString("en-US", { timeZone: tz, month: "long", day: "numeric", year: "numeric" });

export const share = (parts: number) => `${parts / 100}%`;

export function pagesText({ pages, not }: TestConfig): string {
  const on = !pages.length ? "Every page" : pages.length > 2 ? `${pages[0]} and ${pages.length - 1} more` : pages.join(" and ");
  return not.length ? `${on}, with exceptions` : on;
}
