import { NEW, previewLink, TEST_LIMITS, TEST_WEEKS, TestError } from "../../shared/test-rules";
import type { ApiKeyAuth, Runtime } from "../context";
import { TESTS, TESTS_NAME } from "../lib/assistants";
import { isStopReason, STOP_REASONS } from "../lib/test-limits";
import type { Site } from "../services/sites";
import { tellStarted, tellStopped } from "../services/test-emails";
import { lookBefore } from "../services/test-page";
import { outcomeOf, testReport } from "../services/test-results";
import { createTest, getTest, isOf, listTests, publishTests, startedAlone, startTest, stopOwnTest, type Program, type Test } from "../services/tests";

/**
 * A/B tests for assistants (routes/mcp.ts). Anyone who may read the website reads them. Only an assistant whose person
 * ticked the box for tests changes something, within the limits they set there: services/tests.ts checks them.
 */

/** The tools that change something. API keys have no limits of their own, so they can't use them. */
export const TEST_WRITES = new Set(["create_test", "start_test", "stop_test"]);
export const TEST_READS = ["list_tests", "get_test"];

/** Where a change has to be looked at before it starts. */
const LOOKED = ["phone", "laptop"];

const testProp = { test: { type: "string", description: "The test's id or key, from list_tests" } };
const patterns = (description: string) => ({ type: "array", items: { type: "string" }, description });

export const TEST_TOOLS = (websiteProp: object) => [
  {
    name: "list_tests",
    description:
      "A/B tests and feature flags of a website: on which pages, from when until when, whether one ended early, and what came of each. Look here too when you explain a change in the numbers: a test may have begun or ended that day. your_limits says what you may do with tests here. Without it, you can only read them.",
    inputSchema: { type: "object", properties: { ...websiteProp } },
  },
  {
    name: "get_test",
    description:
      "One A/B test with its numbers. Say what `answer` and `advice` say. While it runs, there are only the visitors of each version and the conversions of both together: a version that looks better early often isn't in the end. Don't guess a winner. `difference` is the change in the share of people who bought or reached the goal, with the range where it likely is (0.25 is 25% more).",
    inputSchema: { type: "object", required: ["test"], properties: { ...websiteProp, ...testProp } },
  },
  {
    name: "create_test",
    description:
      "Makes a draft of an A/B test: half of the visitors on its pages will see a new version. Nobody sees it before start_test. With `changes`, OpenRev changes the page in the visitor's browser, if the website has its line for tests. Without, the website's own code shows the new version, by the test's key. Call get_test_size before, for how many weeks it needs. A goal that people reach within a week, such as a signup, gives a clearer answer than a purchase that takes longer. Asking again with the same key and content returns the test that's there.",
    inputSchema: {
      type: "object",
      required: ["name", "pages", "weeks"],
      properties: {
        ...websiteProp,
        name: { type: "string", description: `At most ${TEST_LIMITS.name} characters` },
        key: { type: "string", description: "Small letters, digits and dashes. Made from the name when it's left out. Everyone can read it on the website." },
        about: { type: "string", description: "What's different in the new version, and why it should be better" },
        pages: patterns("Where it runs, such as /landing. Two tests can't run on the same page."),
        not: patterns("Pages without the test, among those"),
        goal: { type: ["string", "null"], description: "The goal that decides. Leave it out for a purchase." },
        weeks: { type: "integer", minimum: TEST_WEEKS.min, maximum: TEST_WEEKS.max, description: "Whole weeks. It can't change once the test has started." },
        improvement: { type: "integer", minimum: 1, maximum: 100, description: "Percent more conversions to look for (default 20)" },
        changes: {
          type: "object",
          description:
            'What the browser changes: {"parts":[…]}, up to 20. Each part has `is` (text, picture, hide or show), `at` (its places: an id or body, then steps such as "#hero>h1:nth-of-type(1)"), `was` (what is there now: the text, the picture\'s address, or how the part\'s text begins) and, for a text or picture, `to`. Where `was` doesn\'t match, nothing changes and nobody counts. `to` is text, and can\'t have characters that a website could read as code, such as { or }.',
        },
      },
    },
  },
  {
    name: "start_test",
    description:
      "Starts a draft that you made. From then on real visitors see the new version, and the website's owners get an email. It can't change any more, and runs until its planned end. Then OpenRev decides. You can start at most 10 tests on a website within 7 days. Only start it when the new version is right on a phone and on a computer.",
    inputSchema: {
      type: "object",
      required: ["test", "updated_at"],
      properties: {
        ...websiteProp,
        ...testProp,
        updated_at: { type: "integer", description: "From the draft you looked at. If it changed since, it doesn't start." },
        looked_at: { type: "array", items: { type: "string", enum: LOOKED }, description: "For a test with changes: where you opened preview_link and saw that the page is right. Both are needed, unless a person has looked. The owner sees that it was you." },
        alone: { type: "boolean", description: "true: only start when no other test runs on the website, on whatever page and whoever started it. Two tests at once can disturb each other when the same people see both. Flags don't count. Otherwise it stays a draft, with the error not_alone, and nobody has seen it. The answer then also has alone." },
      },
    },
  },
  {
    name: "stop_test",
    description:
      "Ends a test you started before its planned end. It then never has a result and can't go on. Numbers that look good or bad aren't a reason: early ones are often chance, and a test that does clear harm stops by itself.",
    inputSchema: {
      type: "object",
      required: ["test", "why"],
      properties: { ...websiteProp, ...testProp, why: { type: "string", enum: Object.keys(STOP_REASONS), description: Object.entries(STOP_REASONS).map(([k, v]) => `${k}: ${v}`).join(". ") } },
    },
  },
];

const iso = (ts: number | null) => (ts === null ? null : new Date(ts).toISOString());

function shown(test: Test, caller: ApiKeyAuth) {
  const { id, key, name, kind, status, config } = test;
  const { about, pages, not, goal, weeks, share, people } = config;
  return {
    ...{ id, key, name, kind, status },
    ...(kind === "flag" ? { about, share_percent: share / 100, people: people.length } : { about, pages: pages.length ? pages : ["*"], not, decides: goal === null ? "purchases" : `goal: ${goal}`, weeks }),
    ...{ started_at: iso(test.started_at), ends_at: iso(test.ends_at), ended_at: iso(test.ended_at), ...(kind === "test" ? { ended_early: test.end_reason !== null && test.end_reason !== "time" } : {}), updated_at: test.updated_at },
    ...(test.config.changes ? { changes: test.config.changes } : {}),
    // Which assistant made it, or started it. Null: a person did.
    assistant: test.app?.name ?? null,
    made_by_you: !!caller.connection && isOf(test, { client: caller.connection.app.client, user: caller.userId }),
  };
}

const linkTo = (site: Site, test: Test) => previewLink(site.domain, test, NEW, test.status === "draft" ? test.preview : null);

/** The assistant that calls and its limits on this website, or why it may not change tests here. */
function program(key: ApiKeyAuth, site: Site, admin: boolean): Program {
  const { connection } = key;
  const no = (why: string) => new TestError(why, "not_allowed");
  if (!connection) throw no("API keys can't start or stop tests. Connect by signing in instead: then the person sets on which pages, and how many at a time.");
  const limits = connection.tests.get(site.id);
  if (!limits) {
    const again = `To allow it, the person who connected this assistant disconnects it in OpenRev under Account → Assistants, connects it again and ticks "${TESTS_NAME}".`;
    throw no(connection.scopes.includes(TESTS) ? `This assistant isn't allowed to start or stop tests on this website, or not any more. ${again}` : `This assistant can only read tests. ${again}`);
  }
  if (!admin) throw no("Only owners and admins of the website can change tests, and the person who connected this assistant isn't one any more");
  return { connection: key.id, client: connection.app.client, user: key.userId, name: connection.app.name, limits };
}

/** The tools about tests, or undefined for another one. */
export async function testTool(rt: Runtime, key: ApiKeyAuth, name: string, args: Record<string, unknown>, site: Site, admin: boolean, canSeeRevenue: boolean): Promise<unknown> {
  const { db } = rt;
  if (name === "list_tests") {
    const limits = admin ? key.connection?.tests.get(site.id) : undefined;
    return { tests: (await listTests(db, site.id)).map((test) => ({ ...shown(test, key), outcome: outcomeOf(test, canSeeRevenue) })), ...(limits ? { your_limits: limitsShown(limits) } : {}) };
  }
  const id = String(args.test ?? "");
  const found = <T>(test: T | null): T => {
    if (!test) throw new Error("Test not found. Call list_tests first.");
    return test;
  };
  if (name === "get_test") {
    const test = found(await getTest(db, site.id, id));
    const report = test.kind === "test" && test.status !== "draft" ? await testReport(db, site, test, canSeeRevenue) : null;
    return { test: shown(test, key), report };
  }
  if (!TEST_WRITES.has(name)) return undefined;

  const by = program(key, site, admin);
  const access = { revenue: canSeeRevenue, userId: key.userId, by };
  if (name === "create_test") {
    const { name: title, key: asked, about, pages, not, goal, weeks, improvement, changes } = args;
    const test = await createTest(db, site.id, { kind: "test", name: title, key: asked, about, pages, not, goal: goal ?? null, weeks, improvement, changes }, access);
    // It asked for the same test before, and maybe started it since.
    if (test.status !== "draft") return { already: true, test: shown(test, key), next: "You made this test before, and it was started. To test something else, use another name." };
    return { test: shown(test, key), preview_link: linkTo(site, test), next: "Nobody sees it yet. Open preview_link, on a phone and on a computer. If the new version is right, call start_test with this updated_at." };
  }
  if (name === "start_test") {
    const { alone } = args;
    if (alone !== undefined && typeof alone !== "boolean") throw new TestError("alone must be true or false");
    const now = found(await getTest(db, site.id, id));
    if (now.status === "live" && isOf(now, by)) {
      // The last try may have failed between the test and what websites get.
      await publishTests(db, site.id);
      return { already: true, ...(alone ? { alone: await startedAlone(db, site.id, now) } : {}), test: shown(now, key) };
    }
    if (typeof args.updated_at !== "number") throw new TestError("updated_at is missing. Take it from the draft you looked at");
    const looked = Array.isArray(args.looked_at) && LOOKED.every((where) => (args.looked_at as unknown[]).includes(where));
    if (now.config.changes && now.config.checked === null && looked && site.settings.personLooks) throw new TestError("On this website, a person has to look at the changes before a test starts. Ask someone to do that on the test's page in OpenRev", "not_checked");
    const lookAt = (test: Test) => lookBefore(rt, site, test);
    const test = found(await startTest(db, site.id, id, { ...access, retentionDays: rt.config.retentionDays, updatedAt: args.updated_at, looked, lookAt, alone }));
    tellStarted(rt, site, test, by.name);
    return { ...(alone ? { alone } : {}), test: shown(test, key) };
  }
  if (!isStopReason(args.why)) throw new TestError(`why must be one of ${Object.keys(STOP_REASONS).join(", ")}. A test that looks like it's winning or losing has to run until its end`);
  const before = found(await getTest(db, site.id, id));
  if (isOf(before, by) && (before.status === "ended" || before.status === "kept")) {
    await publishTests(db, site.id);
    return { already: true, test: shown(before, key) };
  }
  const test = found(await stopOwnTest(db, site.id, id, by, args.why));
  tellStopped(rt, site, test, by.name, STOP_REASONS[args.why]);
  return { test: shown(test, key) };
}

const limitsShown = ({ pages, not, create, start, live, weeks }: Program["limits"]) => ({ only_on: pages, never_on: not, may_make_drafts: create, may_start_and_stop: start, at_the_same_time: live, weeks_at_most: weeks });
