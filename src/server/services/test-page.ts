import type { Runtime } from "../context";
import { samePath, secondPageOf } from "../../shared/test-rules";
import { checker, isChallenge, TURNED_AWAY } from "./health-check";
import { oneLine, unlinked } from "../lib/plain";
import type { Site } from "./sites";
import { tellOwners } from "./test-emails";
import { changeTest, getTest, stopTest, TestChanged, type Test } from "./tests";

/**
 * The second page of a test: the new version, as a page of its own. When it's deleted, or leads back to the first one,
 * half of the visitors get an error. So it's opened before the test starts and once an hour after that, and when several
 * visitors get an error there. If it's gone, the test stops, and everyone gets the original.
 *
 * OpenRev opens it the way Site Health opens pages (health-check.ts): only on the website's own domain, at a public address.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** So many visitors with an error within an hour are no accident. */
const VISITORS = 3;
/** Anyone can send pageviews, so they don't make OpenRev open a page more often than this. */
const LOOK_APART = 5 * MINUTE;
/** Without visitors who say so, it has to be gone twice, this far apart: a deploy is over by then. */
const TWICE_APART = 20 * MINUTE;
const RUN_MS = 15_000;
const MAX_BYTES = 32 * 1024;

/** `unsure`: OpenRev gets no answer that says something, such as from behind a firewall. Visitors may well get one. */
export type PageLook = "there" | "unsure" | { gone: string };

const GONE = (status: number) => status === 404 || status === 410 || status >= 500;
const HTTP: Record<number, string> = { 404: "it doesn't exist (404)", 410: "it was removed (410)" };

/** Opens a page of the website once, as a visitor would come to it. */
export async function lookAtPage(rt: Pick<Runtime, "openPage" | "platform">, site: Site, path: string, opts: { deadline?: number; pauseMs?: number } = {}): Promise<PageLook> {
  const http = checker(rt, site, { deadline: opts.deadline ?? Date.now() + RUN_MS, pauseMs: opts.pauseMs, maxBytes: MAX_BYTES });
  let at = new URL(path, `https://${site.domain}`);
  // The same page with "www.", or with a slash at its end, isn't another one.
  for (let hops = 0; hops < 4; hops++) {
    const res = await http.get(at);
    if ("failed" in res) return res.failed === "unreachable" || res.failed === "certificate" ? { gone: "it can't be opened" } : "unsure";
    const { status, headers } = res.response;
    if (isChallenge(res.response) || TURNED_AWAY.includes(status)) return "unsure";
    if (GONE(status)) return { gone: HTTP[status] ?? `it answers with an error (${status})` };
    if (status < 300) return "there";
    if (status >= 400) return "unsure";
    let next: URL;
    try {
      next = new URL(headers.location ?? "", at);
    } catch {
      return "unsure";
    }
    if (!headers.location) return "unsure";
    const here = next.host.replace(/^www\./, "") === at.host.replace(/^www\./, "");
    if (!here || !samePath(next.pathname, path)) return { gone: `it leads to ${oneLine(here ? next.pathname : next.host, 100)}` };
    at = next;
  }
  return "unsure";
}

/** Before anyone is sent there. `unseen`: OpenRev can't tell, so it can't watch the page either. */
export async function lookBefore(rt: Runtime, site: Site, path: string): Promise<{ problem?: string; unseen?: boolean }> {
  const look = await lookAtPage(rt, site, path);
  if (typeof look === "object") return { problem: `Visitors with the new version would be sent to ${path}, but ${look.gone}. Fix that first` };
  return { unseen: look === "unsure" };
}

/** `tests.result`, the part about the second page. */
export interface SecondPageState {
  /** When OpenRev last opened it, and since when it was gone, if it was. */
  page_at?: number;
  page_gone?: number;
  /** The last look didn't say anything, such as behind a firewall. The owner should know that nobody watches. */
  page_unseen?: boolean;
  /** What was wrong when that stopped the test. */
  gone?: string;
}
const stateOf = (test: Test): SecondPageState => (test.result ? (JSON.parse(test.result) as SecondPageState) : {});
const save = (rt: Runtime, site: Site, test: Test, state: SecondPageState, now: number) => changeTest(rt.db, site.id, test, { result: JSON.stringify({ ...stateOf(test), ...state }) }, now);

export const pageDue = (test: Test, now: number): boolean => !!secondPageOf(test.config) && (test.status === "live" || test.status === "kept") && now >= (stateOf(test).page_at ?? test.started_at!) + HOUR;

/**
 * Opens it, and stops the test when it's gone. `visitors`: several of them just got an error there. When the first page
 * can't be opened either, it's the website that is down, and both versions are.
 */
export async function lookAtSecondPage(rt: Runtime, site: Site, test: Test, visitors: boolean, now = Date.now(), opts: { pauseMs?: number } = {}): Promise<void> {
  const path = secondPageOf(test.config)!;
  // Whoever writes this first does the look.
  const mine = await save(rt, site, test, { page_at: now }, now);
  const deadline = Date.now() + RUN_MS;
  const look = await lookAtPage(rt, site, path, { ...opts, deadline });
  const { page_gone, page_unseen } = stateOf(mine);
  const unseen = look === "unsure";
  if (look === "there" || (unseen && !visitors)) {
    if ((look === "there" && page_gone) || unseen !== !!page_unseen) await save(rt, site, mine, { page_unseen: unseen, ...(unseen ? {} : { page_gone: undefined }) }, now);
    return;
  }
  const first = mine.config.pages.find((page) => !page.includes("*")) ?? "/";
  if (typeof look === "object" && typeof (await lookAtPage(rt, site, first, { ...opts, deadline })) === "object") return;
  if (!visitors && (page_gone === undefined || now - page_gone < TWICE_APART)) {
    if (page_gone === undefined) await save(rt, site, mine, { page_gone: now }, now);
    return;
  }
  const gone = typeof look === "object" ? look.gone : "several visitors got an error there";
  const noted = await save(rt, site, mine, { gone }, now);
  await stopTest(rt.db, site.id, noted.id, now, "page_gone");
  await tellOwners(rt, site, {
    title: `The second page is gone: the test “${test.name}”`,
    lines: [
      `The new version is the page ${path}, but ${unlinked(gone)}. So OpenRev stopped ${test.status === "kept" ? "sending everyone there" : "the test"}, and everyone gets the original again.`,
      ...(test.status === "kept" ? [] : ["The test has no result. To go on, bring the page back and make a new test."]),
    ],
    path: `/tests/${test.id}`,
  });
}

/** A visitor got an error on a page. If it's the second page of a test, and not the first time, it's looked at right away. */
export async function errorOnPage(rt: Runtime, site: Site, path: string, now = Date.now(), opts: { pauseMs?: number } = {}): Promise<void> {
  for (const { id } of (site.settings.tests?.live ?? []).filter((t) => samePath(secondPageOf(t as never) ?? "", path))) {
    const test = await getTest(rt.db, site.id, id, now);
    if (!test || (test.status !== "live" && test.status !== "kept") || now - (stateOf(test).page_at ?? 0) < LOOK_APART) continue;
    const seen = await rt.db.all<{ visitor_id: string; status: number }>(
      "SELECT visitor_id, status FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? AND path = ? AND status IS NOT NULL ORDER BY ts DESC LIMIT 50",
      [site.id, now - HOUR, now, path],
    );
    // Only the errors since it last worked for someone.
    const worked = seen.findIndex((e) => !GONE(Number(e.status)));
    const failed = new Set((worked < 0 ? seen : seen.slice(0, worked)).map((e) => e.visitor_id));
    if (failed.size < VISITORS) continue;
    try {
      await lookAtSecondPage(rt, site, test, true, now, opts);
    } catch (err) {
      if (!(err instanceof TestChanged)) throw err;
    }
  }
}

/** Whether a pageview's status is one of these errors. Costs nothing: every pageview asks. */
export const mayBeGone = (site: Site, path: string, status: number | null): boolean => status !== null && GONE(status) && (site.settings.tests?.live ?? []).some((t) => samePath(secondPageOf(t as never) ?? "", path));
