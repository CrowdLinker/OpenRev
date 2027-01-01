import { secondPageOf } from "../../shared/test-rules";
import type { Runtime } from "../context";
import { queriesLeft, UNFINISHED } from "../db/query-budget";
import type { Database, SqlValue } from "../db/types";
import { cut, say } from "../lib/plain";
import { decide, isHarm, LATE, moneyDifference, problemOf, rates, shareDifference, verdictText, type Difference, type Numbers, type Side, type Verdict } from "../lib/test-result";
import { isStopReason, STOP_REASONS } from "../lib/test-limits";
import { getSite, type Site } from "./sites";
import { tellOwners } from "./test-emails";
import { lookAtSecondPage, pageDue, type SecondPageState } from "./test-page";
import { TEST_GRACE } from "./test-recording";
import { changeTest, getTest, publishTests, repairPublished, TestChanged, testsToSettle, type Test } from "./tests";

/**
 * What came of a test. It's decided once, a day after its end, when the last sales have arrived. For 30 days its numbers
 * still move with refunds, and can take a winner away but not make one. Then the totals stay, and what's stored about
 * each visitor is deleted.
 *
 * While it runs, a daily look only asks whether the new version does harm.
 */

const DAY = 86_400_000;
/** Refunds after that don't count any more. */
const FINAL_DAYS = 30;
/** Before that, a few visitors decide. */
const HARM_FROM_DAYS = 7;
const DELETE_ROWS = 5000;

/** `tests.result`. */
export interface StoredResult extends SecondPageState {
  /** The last look for harm. */
  looked_at?: number;
  /** When the owners heard that it looks like harm, but that the visitors don't add up. */
  warned?: number;
  /** What was seen when harm stopped it. */
  harm?: Totals & { at: number };
  decided?: { at: number; verdict: Verdict };
  /** The totals, once they don't change any more. */
  final?: Totals;
  /** The visitors' rows are gone. */
  cleared?: true;
}

type Totals = Omit<Numbers, "wrong"> & {
  /** The website changed its currency, and older payments weren't converted yet: the money can't be added up. */
  converting?: true;
  currency: string;
};

const n = (v: unknown) => Number(v ?? 0) || 0;
const nobody = (): Side => ({ visitors: 0, conversions: 0, buyers: 0, money: 0, squares: 0 });

/** Until when goals and purchases count. One that was stopped has no day more: from then on everyone gets the original. */
const countsUntil = (test: Test) => (test.end_reason === "time" || !test.ended_at ? test.ends_at! + TEST_GRACE : test.ended_at);

/**
 * The visitors and conversions of each version, and what they paid since they first saw the test.
 *
 * A sale counts for whoever it's matched to now: when it's matched later, by an email or by hand, or to someone else, it
 * moves to the version that person saw. Without cookies that's the visit it came from. If one sale leads to two rows, the
 * first counts. Renewals happen by themselves, so only new sales count, and a sale that was refunded completely doesn't.
 */
export async function readTotals(db: Database, site: Site, test: Test): Promise<Totals> {
  const { goal } = test.config;
  const until = countsUntil(test);
  const [seen, paid] = await Promise.all([
    db.all<Record<string, SqlValue>>("SELECT version, COUNT(*) AS visitors, SUM(CASE WHEN goal_at < ? THEN 1 ELSE 0 END) AS reached FROM test_visitors WHERE test_id = ? GROUP BY version", [until, test.id]),
    db.all<Record<string, SqlValue>>(
      `WITH sales AS (
         SELECT id, ts, provider, transaction_id, ref, revenue, revenue_currency, visitor_id, last_session_id FROM payments
         WHERE site_id = ? AND type = 'new' AND ts >= ? AND ts < ? AND (visitor_id IS NOT NULL OR last_session_id IS NOT NULL)
       ), refunds AS (
         SELECT provider, refund_of, SUM(revenue) AS back FROM payments WHERE site_id = ? AND type = 'refund' AND ts >= ? AND refund_of IS NOT NULL GROUP BY provider, refund_of
       ), units AS (
         SELECT id, visitor_id AS unit FROM sales WHERE visitor_id IS NOT NULL
         UNION SELECT id, last_session_id FROM sales WHERE last_session_id IS NOT NULL
         UNION SELECT s.id, v.id FROM sales s JOIN sessions v ON v.site_id = ? AND v.visitor_id = s.visitor_id WHERE NOT (LENGTH(s.visitor_id) = 32 AND s.visitor_id LIKE 'h%')
       ), hits AS (
         SELECT s.*, v.unit, v.version, ROW_NUMBER() OVER (PARTITION BY s.id ORDER BY v.first_at, v.unit) AS nth
         FROM units u JOIN sales s ON s.id = u.id JOIN test_visitors v ON v.test_id = ? AND v.unit = u.unit WHERE v.first_at <= s.ts
       ), people AS (
         SELECT h.version, h.unit, SUM(h.revenue + COALESCE(a.back, 0) + COALESCE(b.back, 0)) AS money, MAX(CASE WHEN h.revenue_currency <> ? THEN 1 ELSE 0 END) AS other
         FROM hits h LEFT JOIN refunds a ON a.provider = h.provider AND a.refund_of = h.transaction_id
                     LEFT JOIN refunds b ON b.provider = h.provider AND b.refund_of = h.ref AND h.ref <> h.transaction_id
         WHERE h.nth = 1 GROUP BY h.version, h.unit
       )
       SELECT version, SUM(CASE WHEN money > 0 THEN 1 ELSE 0 END) AS buyers, SUM(money) AS money, SUM(CAST(money AS DOUBLE PRECISION) * money) AS squares, MAX(other) AS other FROM people GROUP BY version`,
      [site.id, test.started_at, until, site.id, test.started_at, site.id, test.id, site.currency],
    ),
  ]);
  const side = (version: number): Side => {
    const s = seen.find((r) => n(r.version) === version);
    const p = paid.find((r) => n(r.version) === version);
    return s ? { visitors: n(s.visitors), conversions: goal === null ? n(p?.buyers) : n(s.reached), buyers: n(p?.buyers), money: n(p?.money), squares: n(p?.squares) } : nobody();
  };
  return { original: side(0), new: side(1), currency: site.currency, ...(paid.some((r) => n(r.other)) ? { converting: true as const } : {}) };
}

const resultOf = (test: Test): StoredResult => (test.result ? (JSON.parse(test.result) as StoredResult) : {});
const numbersOf = (test: Test, totals: Totals): Numbers => ({ original: totals.original, new: totals.new, wrong: test.wrong });

export interface TestReport {
  /** running; waiting: over, and decided a day later; decided; stopped: by someone, so without a result; harm, gone: it stopped itself. */
  state: "running" | "waiting" | "decided" | "stopped" | "harm" | "gone";
  /** Only when it's decided. */
  verdict: Verdict | null;
  answer: string;
  advice: string;
  /** The goal that decides, or null for a purchase. */
  goal: string | null;
  /** Refunds can still change it, until `final_at`. */
  early: boolean;
  decides_at: number | null;
  final_at: number | null;
  /** Without cookies a visit is counted, not a visitor. */
  counts: "visitors" | "visits";
  /** While it runs, only the visitors: a good day in the middle isn't a result. */
  versions: { name: "original" | "new"; visitors: number; conversions?: number; rate?: number; money?: number; money_per_visitor?: number }[];
  /** While it runs: of both versions together, to see that they're counted. */
  conversions?: number;
  difference?: Difference | null;
  /** Per visitor in minor units. Null with too few buyers to tell. Left out for whoever doesn't see revenue. */
  money_difference?: Difference | null;
  currency?: string;
  converting?: true;
  /** Why the numbers can't be trusted, as soon as it's known. */
  problem: "split" | "wrong" | null;
  /** Visits where the versions came too late to show one. Whether that's many, only without cookies: then the versions count visits too, not visitors. */
  late: number;
  late_many: boolean;
  /** The second page, when OpenRev can't open it: then nobody notices that it's gone, but for visitors. */
  unwatched?: string;
  /** Without the right to see revenue, a test on purchases only shows its visitors. */
  hidden?: true;
}

/** `revenue`: whether the reader sees revenue. */
export async function testReport(db: Database, site: Site, test: Test, revenue: boolean, now = Date.now()): Promise<TestReport> {
  const { goal } = test.config;
  const stored = resultOf(test);
  const totals = stored.final ?? stored.harm ?? (await readTotals(db, site, test));
  const numbers = numbersOf(test, totals);
  const { original: a, new: b } = numbers;
  const running = test.status === "live";
  const state: TestReport["state"] = running ? "running" : test.end_reason === "harm" ? "harm" : test.end_reason === "page_gone" ? "gone" : test.end_reason !== "time" ? "stopped" : stored.decided ? "decided" : "waiting";
  const hidden = goal === null && !revenue;
  const seen = a.visitors + b.visitors;
  const problem = problemOf(numbers);
  const final_at = running ? null : test.ended_at! + FINAL_DAYS * DAY;
  const counts = site.settings.cookieless ? "visits" : "visitors";
  const report: TestReport = {
    state,
    verdict: null,
    answer: "",
    advice: "",
    goal,
    early: !!final_at && now < final_at && state !== "harm" && state !== "waiting",
    decides_at: test.end_reason !== null && test.end_reason !== "time" ? null : test.ends_at! + TEST_GRACE,
    final_at,
    counts,
    versions: [{ name: "original", visitors: a.visitors }, { name: "new", visitors: b.visitors }],
    problem,
    late: test.late,
    late_many: counts === "visits" && test.late / (test.late + seen || 1) > LATE,
    ...((running || test.status === "kept") && stored.page_unseen ? { unwatched: secondPageOf(test.config)! } : {}),
  };
  const say = (answer: string, advice: string) => ({ ...report, answer, advice });
  // That it stopped itself for harm would say how sales went, so it looks like any other stop.
  if (hidden) return { ...say(state === "running" ? "Still running" : "Its result is about sales", "Only members who can see revenue get the result of a test on purchases."), ...(state === "harm" ? { state: "stopped" as const } : {}), early: false, hidden: true };
  if (state === "running" || state === "waiting") {
    const words: [string, string] = running
      ? ["Still running", "There's a result a day after its end. Looking every day and stopping at the first good one often picks a winner by chance."]
      : ["Over, and not decided yet", "The last sales and goals still arrive. The result is there a day after the end."];
    return { ...say(...words), conversions: a.conversions + b.conversions };
  }

  const rate = (s: Side) => (s.visitors ? s.conversions / s.visitors : 0);
  const known = revenue && !totals.converting;
  report.versions = [a, b].map((s, i) => ({
    ...{ name: i ? ("new" as const) : ("original" as const), visitors: s.visitors, conversions: s.conversions, rate: rate(s) },
    ...(known ? { money: s.money, money_per_visitor: s.visitors ? s.money / s.visitors : 0 } : {}),
  }));
  if (known) report.currency = totals.currency;
  else if (revenue) report.converting = true;
  // No difference: next to "it has no result", it would look like one.
  if (state === "gone") return say("Stopped: the second page is gone", `The new version is the page ${secondPageOf(test.config)}, but ${stored.gone ?? "it can't be opened"}. So the test stopped by itself, and everyone gets the original again. It has no result. To go on, bring the page back and make a new test.`);
  if (state === "stopped") return say("Stopped before its end", `${isStopReason(test.end_reason) ? `${test.app?.name ?? "An assistant"} stopped it. ${STOP_REASONS[test.end_reason]}. ` : ""}So it has no result: with fewer visitors than planned, a difference is often chance. To find out, make a new test and let it run.`);
  report.difference = shareDifference(a, b);
  if (known) report.money_difference = moneyDifference(a, b);
  if (state === "harm") {
    const did = goal === null ? "bought" : `reached “${goal}”`;
    return say("Stopped as a precaution", `With the new version, far fewer visitors ${did}: ${rates(numbers)}. So the test stopped by itself, and everyone gets the original again. That's a precaution, not a result. If you want to go on, make a new test.`);
  }
  report.verdict = stored.decided!.verdict;
  // It would tell something about sales.
  if (report.verdict === "mixed" && !revenue) return { ...say("No winner", "The sales speak against it. Someone who can see revenue can tell you more."), verdict: "none" };
  return { ...report, ...verdictText(report.verdict, numbers, goal) };
}

/** What came of it in a few words, for a list. Null while there's nothing to say, or nothing for this reader. */
export function outcomeOf(test: Test, revenue: boolean): string | null {
  const code = outcomeCode(test, revenue);
  return code && OUTCOMES[code];
}

const OUTCOMES = {
  harm: "Stopped as a precaution",
  page_gone: "Stopped: the second page is gone",
  stopped: "Stopped before its end",
  waiting: "Over, and not decided yet",
  new: "The new version won",
  original: "The original won",
  none: "No winner",
  too_few: "Too few to tell",
  untrusted: "Don't trust this result",
};

/** The same for a program. */
export function outcomeCode(test: Test, revenue: boolean): keyof typeof OUTCOMES | null {
  if (test.kind !== "test" || test.status === "draft" || test.status === "live" || (test.config.goal === null && !revenue)) return null;
  if (test.end_reason === "harm" || test.end_reason === "page_gone") return test.end_reason;
  if (test.end_reason !== "time") return "stopped";
  const verdict = resultOf(test).decided?.verdict ?? "waiting";
  return verdict === "mixed" ? "none" : verdict;
}

/** What a test needs now, or null. */
export function dueFor(test: Test, now: number): "look" | "decide" | "finish" | "clear" | null {
  const { looked_at = 0, decided, final, cleared } = resultOf(test);
  if (cleared || test.status === "draft") return null;
  if (final) return "clear";
  if (test.status === "live") return now >= test.started_at! + HARM_FROM_DAYS * DAY && now >= looked_at + DAY ? "look" : null;
  if (test.end_reason === "time" && !decided) return now >= countsUntil(test) ? "decide" : null;
  return now >= test.ended_at! + FINAL_DAYS * DAY ? "finish" : null;
}

/** Does one of these. Nothing when someone changed the test meanwhile: then it's still due. */
async function settle(rt: Runtime, site: Site, test: Test, what: NonNullable<ReturnType<typeof dueFor>>, now: number): Promise<boolean> {
  const { db } = rt;
  const stored = resultOf(test);
  const write = (result: StoredResult, more: Record<string, string | number> = {}) => changeTest(db, site.id, test, { ...more, result: JSON.stringify(result) }, now);
  if (what === "clear") {
    const { changes } = await db.run(`DELETE FROM test_visitors WHERE test_id = ? AND unit IN (SELECT unit FROM test_visitors WHERE test_id = ? LIMIT ${DELETE_ROWS})`, [test.id, test.id]);
    if (changes >= DELETE_ROWS) return false;
    await write({ ...stored, cleared: true });
    return true;
  }
  const totals = await readTotals(db, site, test);
  const numbers = numbersOf(test, totals);
  if (what === "look") {
    const harm = isHarm(numbers);
    // Visitors that someone made up look like harm as well, when they're sent as visitors of the new version: it has too
    // many then. Too few of them means that it's really broken, and fails before it's counted. Purchases can't be made up,
    // but goals can, for the original too.
    const unsure = harm && problemOf(numbers) === "split" && (test.config.goal !== null || numbers.new.visitors > numbers.original.visitors);
    if (!harm || unsure) {
      const warn = unsure && !stored.warned;
      await write({ ...stored, looked_at: now, ...(warn ? { warned: now } : {}) });
      if (warn)
        await tellOwners(rt, site, {
          title: say`Please look at the test “${test.name}”`,
          lines: [
            say`The new version seems to do much worse. But one version was counted for far more visitors than the other, and chance doesn't explain that. So OpenRev can't tell whether it's true, and the test goes on.`,
            say`Open the page in the new version. If something is broken, stop the test: then everyone gets the original again. This test won't have a result you can trust.`,
          ],
          path: `/tests/${test.id}`,
        });
      return true;
    }
    await write({ ...stored, looked_at: now, harm: { ...totals, at: now } }, { status: "ended", ended_at: now, end_reason: "harm" });
    await publishTests(db, site.id, now);
    const { answer, advice } = await testReport(db, site, (await getTest(db, site.id, test.id, now))!, true, now);
    await tellOwners(rt, site, { title: say`${answer}: the test “${test.name}”`, lines: [say`${cut(advice, 1000)}`], path: `/tests/${test.id}` });
    return true;
  }
  if (what === "decide") {
    await write({ ...stored, decided: { at: now, verdict: decide(numbers, !totals.converting) } }, test.status === "kept" ? {} : { status: "ended", ended_at: test.ended_at!, end_reason: "time" });
    await publishTests(db, site.id, now);
    return true;
  }
  // The refunds are in. They can take a winner away. A second look must not make one.
  const { decided } = stored;
  const again = decide(numbers, !totals.converting);
  // The other version doesn't win now: that would be a second look that makes a winner.
  const verdict = again === "new" || again === "original" ? "none" : again;
  const lost = (decided?.verdict === "new" || decided?.verdict === "original") && again !== decided.verdict;
  await write({ ...stored, ...(decided && lost ? { decided: { ...decided, verdict } } : {}), final: stored.harm ?? totals });
  return true;
}

/** What reading, writing and an email take. */
const QUERIES = 20;

/** Every hour: looks at, decides and tidies up the tests that are due. */
export async function settleTests(rt: Runtime, now = Date.now()): Promise<typeof UNFINISHED | void> {
  const began = Date.now();
  let failed: unknown;
  await repairPublished(rt.db, now).catch((err) => void (failed = err));
  const all = await testsToSettle(rt.db, now);
  // Second pages first: visitors are being sent there, and a large test can take several rounds.
  const work = [...all.filter(({ test }) => pageDue(test, now)).map((t) => ({ ...t, page: true })), ...all.map((t) => ({ ...t, page: false }))];
  for (const { site_id, test: listed, page } of work) {
    if (!page && !dueFor(listed, now)) continue;
    if (queriesLeft(rt) < QUERIES || Date.now() - began > 20_000) return UNFINISHED;
    try {
      const site = await getSite(rt.db, site_id);
      if (page) {
        if (site) await lookAtSecondPage(rt, site, listed, null, now);
        continue;
      }
      // The look may have changed it.
      const test = pageDue(listed, now) ? await getTest(rt.db, site_id, listed.id, now) : listed;
      const what = test && dueFor(test, now);
      if (site && what && !(await settle(rt, site, test, what, now))) return UNFINISHED;
    } catch (err) {
      // One that fails doesn't hold up the others.
      if (!(err instanceof TestChanged)) failed ??= err;
    }
  }
  if (failed) throw failed;
}

