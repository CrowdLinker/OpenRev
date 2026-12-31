import { TEST_WEEKS } from "../../shared/test-rules";

/** What an assistant may do with tests on a website: src/server/lib/test-limits.ts. */
export interface TestLimits {
  pages: string[];
  not: string[];
  create: boolean;
  start: boolean;
  live: number;
  weeks: number;
}

/** Nothing about where: the person says that. The closed pages are a suggestion, for where a mistake costs most. */
export const SUGGESTED: TestLimits = { pages: [], not: ["/checkout*", "/cart*", "/login*", "/signin*", "/pricing*"], create: true, start: false, live: 1, weeks: TEST_WEEKS.max };

/** The limits in one line, such as for the list of assistants. */
export function limitsText({ pages, not, create, start, live, weeks }: TestLimits): string {
  const may = create && start ? "Makes and starts tests" : create ? "Makes drafts of tests" : "Starts tests";
  return `${may} on ${pages.includes("*") ? "every page" : pages.join(", ")}${not.length ? `, never on ${not.join(", ")}` : ""}${start ? `. At most ${live} at a time, for up to ${weeks} weeks each` : ""}.`;
}
