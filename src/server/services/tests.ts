import { hasCode, needsOf } from "../../shared/test-changes";
import type { LiveTests } from "../../shared/tests";
import {
  cleanTest,
  cleanTestChanges,
  cleanTestKey,
  cleanTestName,
  DEFAULT_TEST,
  keyFrom,
  secondPageOf,
  sharedPage,
  TEST_KINDS,
  TEST_LIMITS,
  TEST_WEEKS,
  TestError,
  type TestProblem,
  versionsOf,
  type TestConfig,
  type TestKind,
  type TestStatus,
 type FirstPage } from "../../shared/test-rules";
import type { Database, Statement } from "../db/types";
import { randomId, randomToken } from "../lib/ids";
import { MAX_PROGRAM_DRAFTS, MAX_STARTS, outsideLimits, STARTS_DAYS, type StopReason, type TestLimits } from "../lib/test-limits";
import { sanitizeGoalName } from "../lib/validate";
import { changeSettings, type Site, type SiteSettings, type StoredTest } from "./sites";
import { TEST_GRACE } from "./test-recording";

/**
 * Tests and flags: what the owner makes, and what websites get of it. shared/tests.ts calculates who gets which version,
 * and shared/test-rules.ts has the checks.
 *
 * The ones that are on are also in the website's settings (`settings.tests.live`). Those are cached, so neither a page
 * that asks for them nor an event costs a query.
 */

const DAY = 86_400_000;
const WEEK = 7 * DAY;

export interface Test {
  id: string;
  key: string;
  name: string;
  kind: TestKind;
  /** A test is over at its end, also before the scheduled job has written that down. */
  status: TestStatus;
  config: TestConfig;
  /** For the preview link of a draft. */
  preview: string | null;
  started_at: number | null;
  ends_at: number | null;
  ended_at: number | null;
  end_reason: string | null;
  /** Since when everyone gets the new version. */
  kept_at: number | null;
  /** How often a page said it showed another version than the calculated one. */
  wrong: number;
  /** Visits where the versions came too late to show one. */
  late: number;
  /** What was decided (services/test-results.ts). It can tell of sales, so it's only shown through a report. */
  result: string | null;
  /** The assistant that made or started it, or null: a person did. */
  app: TestApp | null;
  created_at: number;
  updated_at: number;
}

/** An assistant, and the person who connected it. It stays the same when they connect it again. */
export interface TestApp {
  client: string;
  user: string;
  name: string;
  /** It said that it looked at the changes on a phone and a computer. Nobody else did. */
  looked?: true;
}

/** An assistant that changes something, with its connection and what that allows on this website. */
export interface Program extends TestApp {
  connection: string;
  limits: TestLimits;
}
const appOf = ({ client, user, name }: Program, looked = false): string => JSON.stringify({ client, user, name, ...(looked ? { looked } : {}) } satisfies TestApp);
export const isOf = (test: Test, by: Pick<TestApp, "client" | "user">) => test.app?.client === by.client && test.app.user === by.user;

type Row = Omit<Test, "config" | "app"> & { config: string; app: string | null };

const time = (v: unknown) => (v == null ? null : Number(v));

function parseTest(row: Row, now: number): Test {
  const [ends_at, ended_at] = [time(row.ends_at), time(row.ended_at)];
  const over = row.status === "live" && ends_at !== null && ends_at <= now;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    kind: row.kind,
    status: over ? "ended" : row.status,
    config: { ...DEFAULT_TEST, ...(JSON.parse(row.config) as Partial<TestConfig>) },
    preview: row.preview,
    started_at: time(row.started_at),
    ends_at,
    ended_at: over ? ends_at : ended_at,
    end_reason: over ? "time" : row.end_reason,
    kept_at: time(row.kept_at),
    wrong: Number(row.wrong),
    late: Number(row.late),
    result: row.result,
    app: row.app ? (JSON.parse(row.app) as TestApp) : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export async function listTests(db: Database, siteId: string, now = Date.now()): Promise<Test[]> {
  return (await db.all<Row>("SELECT * FROM tests WHERE site_id = ? ORDER BY created_at DESC, id", [siteId])).map((row) => parseTest(row, now));
}

/** The ones that ran, or run, until nothing is left to do about them. While everyone is sent to a second page, that's never. */
const UNSETTLED = `FROM tests WHERE kind = 'test' AND status IN ('live', 'ended', 'kept') AND (result IS NULL OR result NOT LIKE '%"cleared":true%' OR (status = 'kept' AND config LIKE '%"changes":{"page":%'))`;
/** Websites where a test or flag is on, or that still show one. */
const PUBLISHED = `settings LIKE '%"tests":{"live":%'`;
export const testsUnsettled: Statement = { sql: `SELECT 1 WHERE EXISTS (SELECT 1 ${UNSETTLED}) OR EXISTS (SELECT 1 FROM tests WHERE status IN ('live', 'kept')) OR EXISTS (SELECT 1 FROM sites WHERE ${PUBLISHED})` };
export async function testsToSettle(db: Database, now: number): Promise<{ site_id: string; test: Test }[]> {
  return (await db.all<Row & { site_id: string }>(`SELECT * ${UNSETTLED} ORDER BY updated_at, id`)).map((row) => ({ site_id: row.site_id, test: parseTest(row, now) }));
}

/** By its id or its key. */
export async function getTest(db: Database, siteId: string, idOrKey: string, now = Date.now()): Promise<Test | null> {
  const row = await db.first<Row>("SELECT * FROM tests WHERE site_id = ? AND (id = ? OR key = ?) ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1", [siteId, idOrKey, idOrKey, idOrKey]);
  return row && parseTest(row, now);
}

/** Someone else changed it since it was read. */
export class TestChanged extends Error {
  readonly code = "changed";
  constructor(message = "It was changed meanwhile. Reload to see how it is now") {
    super(message);
  }
}

/** Who makes a change: only members who see revenue get tests on purchases, whose result is a number of buyers. */
export interface TestAccess {
  revenue: boolean;
  userId?: string | null;
  /** Set when an assistant does it. */
  by?: Program;
}
const BUYERS_ONLY = "Only members who can see revenue can test on purchases. Pick a goal instead";

/** A new test or flag is a draft: nobody sees it until it starts. */
export async function createTest(db: Database, siteId: string, input: Record<string, unknown>, access: TestAccess, now = Date.now()): Promise<Test> {
  const kind = (input.kind ?? "test") as TestKind;
  if (!TEST_KINDS.includes(kind)) throw new TestError("kind must be test or flag");
  const name = cleanTestName(input.name);
  const key = input.key === undefined ? keyFrom(name) || `${kind}-${randomId(6).toLowerCase()}` : cleanTestKey(input.key);
  const config = cleanTest(kind, input, DEFAULT_TEST, sanitizeGoalName);
  if (kind === "test" && config.goal === null && !access.revenue) throw new TestError(BUYERS_ONLY);
  if (access.by) {
    if (kind !== "test") throw new TestError("An assistant can't make flags", "not_allowed");
    if (!access.by.limits.create) throw new TestError("It may start tests, but not make them", "not_allowed");
    const outside = outsideLimits(config, access.by.limits);
    if (outside) throw outside;
    // It asks again when an answer got lost.
    const same = await getTest(db, siteId, key, now);
    if (same && same.key === key && isOf(same, access.by) && same.name === name && JSON.stringify({ ...same.config, checked: null }) === JSON.stringify({ ...config, checked: null })) return same;
    const drafts = (await listTests(db, siteId, now)).filter((t) => t.status === "draft" && isOf(t, access.by!)).length;
    if (drafts >= MAX_PROGRAM_DRAFTS) throw new TestError(`It has ${drafts} drafts here already. Start one of them, or ask someone to delete some`);
  }
  const id = randomId(12);
  const { changes } = await db.run(
    `INSERT INTO tests (id, site_id, key, name, kind, status, config, preview, app, created_by, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE (SELECT COUNT(*) FROM tests WHERE site_id = ?) < ${TEST_LIMITS.tests}
     ON CONFLICT (site_id, key) DO NOTHING`,
    [id, siteId, key, name, kind, JSON.stringify(config), randomToken(16), access.by ? appOf(access.by) : null, access.userId ?? null, now, now, siteId],
  );
  const made = changes ? await getTest(db, siteId, id, now) : null;
  if (made) return made;
  if (await getTest(db, siteId, key, now)) throw new TestError(`"${key}" is taken. Visitors get their version by the key, so each test needs its own. Pick another one`);
  throw new TestError(`A website can have at most ${TEST_LIMITS.tests} tests and flags. Delete drafts you no longer need`);
}

/** Writes a change over the version that was read. An assistant's change only counts while it still has its permission. */
export async function changeTest(db: Database, siteId: string, before: Test, set: Record<string, string | number | null>, now: number, by?: Program): Promise<Test> {
  // Two changes in the same millisecond still differ.
  const columns = Object.entries({ ...set, updated_at: Math.max(now, before.updated_at + 1) });
  const permission = "assistant_id = ? AND site_id = ? AND tests IS NOT NULL AND EXISTS (SELECT 1 FROM assistants WHERE id = ? AND ended_at IS NULL)";
  const allowed = by ? [by.connection, siteId, by.connection] : [];
  const update: Statement = {
    sql: `UPDATE tests SET ${columns.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ? AND site_id = ? AND updated_at = ?${by ? ` AND EXISTS (SELECT 1 FROM assistant_sites WHERE ${permission})` : ""}`,
    params: [...columns.map(([, value]) => value), before.id, siteId, before.updated_at, ...allowed],
  };
  // The first one changes nothing: it takes the permission's row. So whoever takes the permission away comes before this,
  // and it stops here, or after it, and finds the test running.
  const { changes } = (await db.batch([...(by ? [{ sql: `UPDATE assistant_sites SET tests = tests WHERE ${permission}`, params: allowed }] : []), update])).at(-1)!;
  const after = changes ? await getTest(db, siteId, before.id, now) : null;
  if (!after) throw new TestChanged();
  return after;
}

/**
 * Changes a draft, or the name and description of any. Of a flag also its share, while it's on. A test that visitors have
 * seen stays as it is: half of them would have seen something else. Null when there's none.
 */
export async function updateTest(db: Database, siteId: string, id: string, input: Record<string, unknown>, access: TestAccess, now = Date.now()): Promise<Test | null> {
  const before = await getTest(db, siteId, id, now);
  if (!before) return null;
  if (input.updated_at !== undefined && input.updated_at !== before.updated_at) throw new TestChanged();
  const config = cleanTest(before.kind, input, before.config, sanitizeGoalName);
  const draft = before.status === "draft";
  const seen = !draft || before.started_at !== null;
  if (input.key !== undefined && input.key !== before.key) {
    if (seen) throw new TestError("The key can't change any more: visitors got their version by it");
    cleanTestKey(input.key);
  }
  if (before.kind === "test") {
    if (!draft && JSON.stringify({ ...config, about: "" }) !== JSON.stringify({ ...before.config, about: "" })) throw new TestError("A test can't change once it has started. Stop it and make a new one");
    if (draft && config.goal === null && !access.revenue) throw new TestError(BUYERS_ONLY);
  }
  const key = (input.key as string | undefined) ?? before.key;
  if (key !== before.key && (await getTest(db, siteId, key, now))) throw new TestError(`"${key}" is taken. Pick another one`);
  const after = await changeTest(db, siteId, before, { name: input.name === undefined ? before.name : cleanTestName(input.name), key, config: JSON.stringify(config) }, now);
  if (after.status === "live") await publishTests(db, siteId, now);
  return after;
}

/**
 * Notes that someone looked at a draft's changes on the real page. `changes` are the ones they saw: if others were saved
 * meanwhile, it throws TestChanged.
 */
export async function markChecked(db: Database, siteId: string, id: string, changes: unknown, now = Date.now()): Promise<Test | null> {
  const before = await getTest(db, siteId, id, now);
  if (!before) return null;
  if (before.status !== "draft" || !before.config.changes || JSON.stringify(before.config.changes) !== JSON.stringify(cleanTestChanges(changes))) throw new TestChanged();
  return changeTest(db, siteId, before, { config: JSON.stringify({ ...before.config, checked: now }) }, now);
}

const isOn = (test: Test) => test.status === "live" || test.status === "kept";

const pagesOf = (test: Test) => test.config.pages.join(" and ") || "every page";
const stillSends = (kept: Test, to: string) => `"${kept.name}" still sends everyone from ${pagesOf(kept)} to ${to}. Build the new page in, then stop it`;

/** Why the new version can't be shown to everyone, or null. One that changes the page itself is in nobody's way: the next test can run on it. */
function notKept(test: Test, others: Test[]): string | null {
  if (others.filter(isOn).length >= TEST_LIMITS.live) return `At most ${TEST_LIMITS.live} tests and flags can be on at the same time. Stop one first`;
  const second = secondPageOf(test.config);
  for (const other of others) {
    if (other.kind !== "test" || !isOn(other) || !sharedPage(test.config, other.config)) continue;
    const moved = other.status === "kept" ? secondPageOf(other.config) : null;
    if (moved) return stillSends(other, moved);
    if (second) return other.status === "live" ? `"${other.name}" runs on ${pagesOf(other)}, and this one would send everyone to ${second}. Wait for it to end` : `"${other.name}" is shown to everyone on ${pagesOf(other)}, and this one would send them to ${second}. Build the other one in, then stop it`;
  }
  return null;
}

/** Whether no other test ran when this one started: for someone who asks again, because the first answer got lost. */
export async function startedAlone(db: Database, siteId: string, test: Test, now = Date.now()): Promise<boolean> {
  const at = test.started_at ?? now;
  return !(await listTests(db, siteId, now)).some((t) => t.id !== test.id && t.kind === "test" && t.started_at !== null && t.started_at <= at && (t.ended_at === null || t.ended_at > at));
}

/** Why a test can't start, or null. */
function notReady(test: Test, others: Test[], { retentionDays, by, alone }: StartOptions, now: number): TestError | null {
  const no = (why: string, code?: TestProblem) => new TestError(why, code);
  if (by) {
    if (test.kind !== "test") return no("An assistant can't turn on flags", "not_allowed");
    if (!isOf(test, by)) return no("It may only start tests it made itself. Someone has to start this one in OpenRev", "not_yours");
    if (!by.limits.start) return no("It may make tests, but not start them. Someone has to start this one in OpenRev", "not_allowed");
    const outside = outsideLimits(test.config, by.limits);
    if (outside) return outside;
    const running = others.filter((t) => t.kind === "test" && t.status === "live" && isOf(t, by)).length;
    if (running >= by.limits.live) return no(`It may run at most ${by.limits.live} ${by.limits.live === 1 ? "test" : "tests"} at the same time. Wait for one to end`, "too_many_live");
    // One that starts, stops and starts again would change the page all day.
    if (others.filter((t) => isOf(t, by) && t.started_at !== null && t.started_at > now - STARTS_DAYS * DAY).length >= MAX_STARTS) return no(`It started ${MAX_STARTS} tests here within ${STARTS_DAYS} days. That's the most it may, so that the page doesn't change all the time`, "too_many_live");
  }
  if (others.filter(isOn).length >= TEST_LIMITS.live) return no(`At most ${TEST_LIMITS.live} tests and flags can be on at the same time. Stop one first`, "too_many_live");
  if (test.kind === "flag") return null;
  if (hasCode(test.config.changes)) return no("It has a text or an address that some websites would read as code. Change it on the page, then start");
  if (test.config.changes && test.config.checked === null) return no("Look at the new version on your page first, on a phone and a computer", "not_checked");
  const longest = retentionDays && retentionDays > 0 ? Math.floor(retentionDays / 7) : TEST_WEEKS.max;
  if (test.config.weeks > longest) {
    const why = `This server deletes visits after ${retentionDays} days (RETENTION_DAYS)`;
    return no(longest < TEST_WEEKS.min ? `${why}, and a test needs at least ${TEST_WEEKS.min} weeks` : `${why}, so a test can run for at most ${longest} weeks`);
  }
  for (const other of others) {
    const moved = other.status === "kept" ? secondPageOf(other.config) : null;
    if (moved && sharedPage(test.config, other.config)) return no(stillSends(other, moved), "page_taken");
    if (other.kind !== "test" || other.status !== "live") continue;
    const page = sharedPage(test.config, other.config);
    if (page) return no(`"${other.name}" already runs on ${page === "*" ? "the same pages" : page}. Two tests on a page would disturb each other: wait for it to end, or pick other pages`, "page_taken");
  }
  const running = alone ? others.find((t) => t.kind === "test" && t.status === "live") : undefined;
  if (running) return no(`"${running.name}" runs on ${pagesOf(running)}, and this one should only start when no other test runs on the website. Wait for it to end, or start without alone`, "not_alone");
  return null;
}

interface LookAt {
  /** Opens the test's second page: why nobody should be sent there, and what to write down (services/test-page.ts). */
  lookAt?: (test: Test) => Promise<{ problem?: string; state?: object; first?: FirstPage }>;
}
/** What to write down about it. */
async function lookFirst(test: Test, { lookAt }: LookAt): Promise<{ result?: string; config?: string }> {
  if (!secondPageOf(test.config)) return {};
  if (!lookAt) throw new Error("Nobody can be sent to a second page without a look at it");
  const { problem, state, first } = await lookAt(test);
  if (problem) throw new TestError(problem);
  return { result: JSON.stringify({ ...(test.result ? (JSON.parse(test.result) as object) : {}), ...state }), ...(first ? { config: JSON.stringify({ ...test.config, first }) } : {}) };
}

interface StartOptions extends TestAccess, LookAt {
  retentionDays?: number;
  /** The version of the draft it means. Another one doesn't start. */
  updatedAt?: number;
  /** The assistant looked at the changes itself. */
  looked?: boolean;
  /**
   * Only when no other test runs on the website, on whatever page. Of two that start at the same moment, both may find
   * the other one and be drafts again: then the next try decides.
   */
  alone?: boolean;
}

/** Starts a draft, or turns a flag on. */
export async function startTest(db: Database, siteId: string, id: string, opts: StartOptions, now = Date.now()): Promise<Test | null> {
  let before = await getTest(db, siteId, id, now);
  if (!before) return null;
  // What websites get may be missing: then the last try failed halfway.
  if (isOn(before)) await publishTests(db, siteId, now);
  if (before.status !== "draft") throw new TestError(before.status === "live" ? "It's on already" : "A test runs once. Make a new one with another key, so that visitors are split again", "over");
  if (opts.updatedAt !== undefined && opts.updatedAt !== before.updated_at) throw new TestChanged();
  const { config } = before;
  const looked = !!opts.by && !!opts.looked && !!before.config.changes && before.config.checked === null;
  if (looked) before = { ...before, config: { ...before.config, checked: now } };
  const test = before;
  if (before.kind === "test" && before.config.goal === null && !opts.revenue) throw new TestError(BUYERS_ONLY);
  const others = async () => (await listTests(db, siteId, now)).filter((t) => t.id !== test.id);
  const problem = notReady(before, await others(), opts, now);
  if (problem) throw problem;
  const seen = await lookFirst(before, opts);
  const started = await changeTest(db, siteId, before, { ...(looked ? { config: JSON.stringify(before.config) } : {}), ...seen, status: "live", started_at: now, ends_at: before.kind === "test" ? now + before.config.weeks * WEEK : null, ended_at: null, end_reason: null, app: opts.by ? appOf(opts.by, looked) : null }, now, opts.by);
  // Another one may have started at this very moment. No visitor has seen this one yet.
  const late = notReady(before, await others(), opts, now);
  if (late) {
    await changeTest(db, siteId, started, { status: "draft", started_at: before.started_at, ends_at: null, app: before.app ? JSON.stringify(before.app) : null, config: JSON.stringify(config) }, now);
    // The other one may have told websites about both.
    await publishTests(db, siteId, now);
    throw late;
  }
  await publishTests(db, siteId, now);
  return started;
}

/** Ends a test before its time, takes back a version that was kept, or turns a flag off. */
export async function stopTest(db: Database, siteId: string, id: string, now = Date.now(), reason = "stopped", by?: Program): Promise<Test | null> {
  const before = await getTest(db, siteId, id, now);
  if (!before) return null;
  if (!isOn(before)) {
    // Websites may still have it: then the last try failed halfway.
    await publishTests(db, siteId, now);
    throw new TestError("It isn't on");
  }
  const set: Record<string, string | number> = before.kind === "flag" ? { status: "draft", ended_at: now } : before.status === "kept" ? { status: "ended" } : { status: "ended", ended_at: now, end_reason: reason };
  const after = await changeTest(db, siteId, before, set, now, by);
  await publishTests(db, siteId, now);
  return after;
}

/**
 * An assistant ends a test it started, and says why. It never gets a result: to know which version is better, the test has
 * to run until its planned end.
 */
export async function stopOwnTest(db: Database, siteId: string, id: string, by: Program, why: StopReason, now = Date.now()): Promise<Test | null> {
  const test = await getTest(db, siteId, id, now);
  if (!test) return null;
  if (!isOf(test, by)) throw new TestError("It may only stop tests it started itself", "not_yours");
  if (!by.limits.start) throw new TestError("It may make tests, but not start or stop them", "not_allowed");
  if (test.status !== "live") throw new TestError("It isn't running", "over");
  return stopTest(db, siteId, test.id, now, why, by);
}

/** Stops every running test that an assistant started, or only those of one. */
export async function stopProgramTests(db: Database, siteId: string, only?: Pick<TestApp, "client" | "user">, now = Date.now()): Promise<number> {
  const running = (await listTests(db, siteId, now)).filter((t) => t.status === "live" && t.app && (!only || isOf(t, only)));
  for (const { id } of running) {
    // One that ends or is changed at this very moment is looked at again.
    for (let attempt = 0; ; attempt++) {
      try {
        await stopTest(db, siteId, id, now);
        break;
      } catch (err) {
        if (err instanceof TestError) break;
        if (!(err instanceof TestChanged) || attempt === 5) throw err;
      }
    }
  }
  return running.length;
}

/** Shows the new version to everyone, once the test is over and until the owner has built it in. */
export async function keepTest(db: Database, siteId: string, id: string, now = Date.now(), opts: LookAt = {}): Promise<Test | null> {
  const before = await getTest(db, siteId, id, now);
  if (!before) return null;
  if (before.kind !== "test" || before.status !== "ended") throw new TestError("Only a test that's over can be kept");
  if (before.end_reason === "harm") throw new TestError("This test stopped because the new version did much worse. To go on, make a new test");
  if (before.end_reason !== "time") throw new TestError("This test was stopped before its end, so nobody knows which version is better. To find out, make a new test");
  if (leaves(before, now)) throw new TestError("It's decided a day after its end. Until then, what visitors do still counts");
  const others = async () => (await listTests(db, siteId, now)).filter((t) => t.id !== before.id);
  const problem = notKept(before, await others());
  if (problem) throw new TestError(problem);
  const looked = await lookFirst(before, opts);
  // It may be over only by the clock so far.
  const after = await changeTest(db, siteId, before, { ...looked, status: "kept", kept_at: now, ended_at: before.ended_at, end_reason: before.end_reason }, now);
  // Another one may have started at this very moment.
  const late = notKept(before, await others());
  if (late) {
    await changeTest(db, siteId, after, { status: "ended", kept_at: before.kept_at }, now);
    await publishTests(db, siteId, now);
    throw new TestError(late);
  }
  await publishTests(db, siteId, now);
  return after;
}

/** Deletes a flag that's off, or a test that never ran. One that ran stays: its key must not be used again. */
export async function deleteTest(db: Database, siteId: string, id: string, now = Date.now()): Promise<boolean> {
  const before = await getTest(db, siteId, id, now);
  if (!before) return false;
  if (before.status !== "draft") throw new TestError(isOn(before) ? "Turn it off first" : "A test that ran can't be deleted: its result stays, and its key can't be used again");
  const { changes } = await db.run("DELETE FROM tests WHERE id = ? AND site_id = ? AND updated_at = ?", [before.id, siteId, before.updated_at]);
  if (!changes) throw new TestChanged();
  return true;
}

/** How a test that's on is stored in the settings. */
function stored(test: Test): StoredTest {
  const live = test.kind === "test" && (test.status === "live" || test.status === "ended");
  const { pages, not, goal, share, changes } = test.config;
  return {
    id: test.id,
    key: test.key,
    // One that's kept isn't counted any more.
    kind: live ? "test" : "flag",
    ...versionsOf(test.kind, test.status, share),
    ...(live ? { until: test.ends_at!, goal } : {}),
    ...(test.kind === "test" ? { pages, not } : {}),
    ...(changes ? { needs: needsOf(changes), changes } : {}),
  };
}

/** Over for less than a day: websites don't get it any more, but goals still count for who saw it. */
const leaves = (t: Test, now: number) => t.kind === "test" && t.status === "ended" && t.end_reason === "time" && now < t.ends_at! + TEST_GRACE;

/**
 * What websites get is written after the test itself. When that fails, the two differ, and nobody may touch the test again:
 * visitors would be sent to a page that's gone until the planned end. So this looks for such websites once an hour.
 */
export async function repairPublished(db: Database, now = Date.now()): Promise<void> {
  const sites = await db.all<{ id: string; settings: string }>(`SELECT id, settings FROM sites WHERE ${PUBLISHED} OR id IN (SELECT site_id FROM tests WHERE status IN ('live', 'kept'))`);
  if (!sites.length) return;
  // Those that ended by themselves stay for a day.
  const rows = await db.all<Row & { site_id: string }>("SELECT * FROM tests WHERE status IN ('live', 'kept') OR (status = 'ended' AND ends_at > ?) ORDER BY created_at DESC, id", [now - TEST_GRACE]);
  for (const { id, settings } of sites) {
    const live = published(rows.filter((row) => row.site_id === id).map((row) => parseTest(row, now)), now);
    if (JSON.stringify(live) !== JSON.stringify((JSON.parse(settings || "{}") as SiteSettings).tests?.live ?? [])) await publishTests(db, id, now);
  }
}
const published = (tests: Test[], now: number): StoredTest[] => tests.filter((t) => isOn(t) || leaves(t, now)).map(stored);

/** Writes what's on into the website's settings. Then it looks once more: a change meanwhile may have found nothing to write yet. */
export async function publishTests(db: Database, siteId: string, now = Date.now()): Promise<void> {
  let written = "";
  for (let attempt = 0; attempt < 20; attempt++) {
    const live = published(await listTests(db, siteId, now), now);
    if (JSON.stringify(live) === written) return;
    const saved = await changeSettings(db, siteId, ({ tests: _before, ...rest }) => (live.length ? { ...rest, tests: { live } } : rest));
    if (saved === null) return;
    if (saved === false) throw new TestChanged("The settings changed while saving. Try again");
    written = JSON.stringify(live);
  }
}

/** What a website gets: public, so without the goal. `secret` adds the draft of a preview link. */
export async function liveTests(db: Database, site: Site | null, now: number, secret?: string): Promise<LiveTests> {
  if (!site) return { v: 1, domain: "", visits: false, tests: [] };
  const live = (site.settings.tests?.live ?? []).filter((test) => !test.until || test.until > now);
  const row = secret ? await db.first<Row>("SELECT * FROM tests WHERE site_id = ? AND preview = ? AND status = 'draft'", [site.id, secret]) : null;
  if (row) live.push(stored(parseTest(row, now)));
  // One that was saved under an older rule: everyone gets the original, and nobody counts.
  const safe = live.filter((test) => !hasCode(test.changes));
  return { v: 1, domain: site.domain, visits: !!site.settings.cookieless, tests: safe.map(({ id: _id, goal: _goal, ...test }) => test) };
}

/** Who has which flag whatever its share, of the flags that are on: for the website's own server, never for a browser. */
export async function flagPeople(db: Database, siteId: string): Promise<Record<string, string[]>> {
  const flags = (await listTests(db, siteId)).filter((t) => t.kind === "flag" && isOn(t) && t.config.people.length);
  return Object.fromEntries(flags.map((t) => [t.key, t.config.people]));
}

// ---- deleting ------------------------------------------------------------------------------

const marks = (list: unknown[]) => list.map(() => "?").join(", ");
const OF_SITE = "test_id IN (SELECT id FROM tests WHERE site_id = ?)";

/** Deletes that these visitors saw tests: at most 40 of them, for D1's limit on values. */
export const eraseFromTests = {
  /** By the ids of their visits, so while the visits are still there. */
  byVisit: (siteId: string, visitors: string[]): Statement => ({
    sql: `DELETE FROM test_visitors WHERE ${OF_SITE} AND unit IN (SELECT id FROM sessions WHERE site_id = ? AND visitor_id IN (${marks(visitors)}))`,
    params: [siteId, siteId, ...visitors],
  }),
  byVisitor: (siteId: string, visitors: string[]): Statement => ({
    sql: `DELETE FROM test_visitors WHERE ${OF_SITE} AND unit IN (${marks(visitors)})`,
    params: [siteId, ...visitors],
  }),
};

/** Someone's id, or their email where the website uses that as the id. */
const listedAs = (ids: string[]) => {
  const theirs = new Set(ids.map((id) => id.toLowerCase()));
  return (listed: string) => ids.includes(listed) || (listed.includes("@") && theirs.has(listed.toLowerCase()));
};
/** On how many flags' lists someone is. */
export async function flagsNaming(db: Database, siteId: string, ids: string[]): Promise<number> {
  return ids.length ? (await listTests(db, siteId)).filter((t) => t.config.people.some(listedAs(ids))).length : 0;
}
/** Takes someone off the lists of all flags, also when somebody changes one of them right now. */
export async function eraseFromFlags(db: Database, siteId: string, ids: string[], now = Date.now()): Promise<void> {
  const theirs = listedAs(ids);
  for (let attempt = 0; attempt < 20; attempt++) {
    const flags = (await listTests(db, siteId, now)).filter((t) => t.config.people.some(theirs));
    if (!flags.length) return;
    for (const flag of flags) {
      const config = JSON.stringify({ ...flag.config, people: flag.config.people.filter((id) => !theirs(id)) });
      await changeTest(db, siteId, flag, { config }, now).catch((err) => {
        if (!(err instanceof TestChanged)) throw err;
      });
    }
  }
  throw new TestChanged("A flag changed while someone was taken off its list. Try again");
}

/** When a website is deleted, or (`all` is false) reset: then its tests and flags stay as they are, without what was counted. */
export const deleteTests = (siteId: string, all: boolean): Statement[] => [
  { sql: `DELETE FROM test_visitors WHERE ${OF_SITE}`, params: [siteId] },
  all ? { sql: "DELETE FROM tests WHERE site_id = ?", params: [siteId] } : { sql: "UPDATE tests SET result = NULL, wrong = 0, late = 0 WHERE site_id = ?", params: [siteId] },
];
