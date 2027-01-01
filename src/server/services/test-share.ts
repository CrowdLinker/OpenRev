import type { Database } from "../db/types";
import type { Site } from "./sites";
import { SHOW_EVERYONE } from "../lib/test-result";
import { outcomeOf, testReport, type TestReport } from "./test-results";
import { getTest, listTests, type Test } from "./tests";

/**
 * Tests on a share link: what a visitor of the link may know of them. What's sent is picked here, field by field, so that
 * something new in a test isn't public by itself. Never a draft, what the team wrote about a test, its key, its links,
 * what it changes, or who started it.
 */

/** What the link shows otherwise: `revenue` for tests on purchases and all money, `dashboard` for tests on a goal and for pages. */
export interface TestViewer {
  revenue: boolean;
  dashboard: boolean;
}

/** A goal that the link doesn't show. Null is a purchase. */
const SOME_GOAL = "";

const isShown = (test: Test) => test.status !== "draft";
const hides = ({ config }: Test, sees: TestViewer) => (config.goal === null ? !sees.revenue : !sees.dashboard);

const shown = (test: Test, sees: TestViewer) => ({
  id: test.id,
  name: test.name,
  kind: test.kind,
  status: test.status,
  config: { pages: sees.dashboard ? test.config.pages : null, goal: test.config.goal !== null && !sees.dashboard ? SOME_GOAL : test.config.goal, weeks: test.config.weeks, share: test.config.share },
  started_at: test.started_at,
  ends_at: test.ends_at,
  ended_at: test.ended_at,
  kept_at: test.kept_at,
});

export async function sharedTests(db: Database, site: Site, sees: TestViewer) {
  return (await listTests(db, site.id)).filter(isShown).map((test) => ({ ...shown(test, sees), outcome: hides(test, sees) ? null : outcomeOf(test, sees.revenue) }));
}

/** Null for a draft too, as if there were none. */
export async function sharedTest(db: Database, site: Site, id: string, sees: TestViewer) {
  const test = await getTest(db, site.id, id);
  // Not by its key: whoever knows one could ask whether there's a test.
  if (!test || test.id !== id || !isShown(test)) return null;
  // Without the assistant's name, which the report would say.
  return { test: shown(test, sees), report: test.kind === "test" ? reportFor(test, await testReport(db, site, { ...test, app: null }, sees.revenue), sees) : null };
}

function reportFor(test: Test, report: TestReport, sees: TestViewer): TestReport {
  // Which page OpenRev can't open is for the team.
  const { unwatched: _team, ...rest } = report;
  // There's no button for it on a share link.
  if (!hides(test, sees)) return { ...rest, advice: rest.advice.replace(SHOW_EVERYONE, "") };
  const running = report.state === "running";
  const what = test.config.goal === null ? "sales" : "a goal";
  return {
    // That it stopped itself for harm would say how it went, so it looks like any other stop.
    state: report.state === "harm" ? "stopped" : report.state,
    verdict: null,
    answer: running ? "Still running" : `Its result is about ${what}`,
    advice: `This dashboard doesn't share ${test.config.goal === null ? "revenue" : "goals"}, so it only shows how many visitors saw each version.`,
    goal: test.config.goal === null ? null : SOME_GOAL,
    early: false,
    decides_at: report.decides_at,
    final_at: report.final_at,
    counts: report.counts,
    versions: report.versions.map(({ name, visitors }) => ({ name, visitors })),
    problem: report.problem,
    late: report.late,
    late_many: report.late_many,
    hidden: true,
  };
}
