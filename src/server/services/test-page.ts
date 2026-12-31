import type { Runtime } from "../context";
import { onPage } from "../../shared/forms";
import { samePath, secondPageOf } from "../../shared/test-rules";
import { checker, isChallenge, isOwnHost, TURNED_AWAY } from "./health-check";
import { oneLine, unlinked } from "../lib/plain";
import { siteHosts, type Site } from "./sites";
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
/** The last pageviews say where a page is. No more than these are read. */
const RECENT = 5000;

/** `unsure`: OpenRev gets no answer that says something, such as from behind a firewall. Visitors may well get one. */
export type PageLook = "there" | "unsure" | { gone: string };

const GONE = (status: number) => status === 404 || status === 410 || status >= 500;
const HTTP: Record<number, string> = { 404: "it doesn't exist (404)", 410: "it was removed (410)" };

/** Opens a page of the website once, as a visitor would come to it. */
export async function lookAtPage(rt: Pick<Runtime, "openPage" | "platform">, site: Site, path: string, opts: { deadline?: number; pauseMs?: number; host?: string } = {}): Promise<PageLook> {
  const http = checker(rt, site, { deadline: opts.deadline ?? Date.now() + RUN_MS, pauseMs: opts.pauseMs, maxBytes: MAX_BYTES, host: opts.host });
  let at = new URL(path, `https://${opts.host ?? site.domain}`);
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

const ownPage = (test: Test) => test.config.pages.find((page) => !page.includes("*")) ?? "/";
const named = (site: Site, host: string) => siteHosts(site).some((own) => host.toLowerCase() === own || host.toLowerCase().endsWith(`.${own}`));
/**
 * The first page that most visitors came to lately, and its host: a website can have its shop at another one, and that's
 * where the test sends them on. Only hosts that count for the website: anyone can send pageviews that name another.
 */
async function firstPage(rt: Runtime, site: Site, test: Test, now: number): Promise<{ page_host?: string; page_first: string }> {
  const { pages, not } = test.config;
  const seen = await rt.db.all<{ path: string; hostname: string | null; visitors: number }>(
    `SELECT path, hostname, COUNT(DISTINCT visitor_id) AS visitors FROM (SELECT path, hostname, visitor_id FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? ORDER BY ts DESC LIMIT ${RECENT})
     v GROUP BY path, hostname ORDER BY visitors DESC, path, hostname LIMIT 1000`,
    [site.id, now - 7 * 24 * HOUR, now],
  );
  const found = seen.find((v) => v.hostname && named(site, v.hostname) && onPage({ include: pages, exclude: not }, v.path));
  return { page_first: found?.path ?? ownPage(test), ...(found && !isOwnHost(site, found.hostname!) ? { page_host: found.hostname!.toLowerCase() } : {}) };
}

/** Before anyone is sent to the second page: why nobody should be, and what to write down about it. */
export async function lookBefore(rt: Runtime, site: Site, test: Test, now = Date.now()): Promise<{ problem?: string; state: SecondPageState }> {
  const path = secondPageOf(test.config)!;
  const { page_host, page_first } = await firstPage(rt, site, test, now);
  const opts = { host: page_host, deadline: Date.now() + RUN_MS };
  const look = await lookAtPage(rt, site, path, opts);
  // When the first page can't be opened either, OpenRev looks at the wrong place, or the website is down.
  const problem = typeof look === "object" && typeof (await lookAtPage(rt, site, page_first, opts)) !== "object" ? `Visitors with the new version would be sent to ${path}, but ${look.gone}. Fix that first` : undefined;
  return { problem, state: { page_host, page_first, page_unseen: look !== "there" } };
}

/** `tests.result`, the part about the second page. */
export interface SecondPageState {
  /** When OpenRev last opened it, and since when it was gone, if it was. */
  page_at?: number;
  page_gone?: number;
  /** The last look didn't say anything, such as behind a firewall. The owner should know that nobody watches. */
  page_unseen?: boolean;
  /** Where the test's first page is, if not at the website's domain, and which one it is. Kept from the start: later, anyone could send pageviews that name another. */
  page_host?: string;
  page_first?: string;
  /** Since when several visitors got an error there, while OpenRev couldn't open it. */
  page_errors?: number;
  /** What was wrong when that stopped the test. */
  gone?: string;
}
const stateOf = (test: Test): SecondPageState => (test.result ? (JSON.parse(test.result) as SecondPageState) : {});
const save = (rt: Runtime, site: Site, test: Test, state: SecondPageState, now: number) => changeTest(rt.db, site.id, test, { result: JSON.stringify({ ...stateOf(test), ...state }) }, now);

export const pageDue = (test: Test, now: number): boolean => !!secondPageOf(test.config) && (test.status === "live" || test.status === "kept") && now >= (stateOf(test).page_at ?? test.started_at!) + HOUR;

/** What visitors tell: several of them just got an error there. `again`: they did 20 minutes ago too, and it worked for nobody since. */
interface Told {
  again: boolean;
}

/**
 * Opens it, and stops the test when it's gone. When the first page can't be opened either, it's the website that is down,
 * and both versions are. Visitors only give the hint, because anyone can send pageviews.
 */
export async function lookAtSecondPage(rt: Runtime, site: Site, test: Test, told: Told | null, now = Date.now(), more: { pauseMs?: number } = {}): Promise<void> {
  const path = secondPageOf(test.config)!;
  // Whoever writes this first does the look.
  const mine = await save(rt, site, test, { page_at: now }, now);
  const { page_gone, page_unseen, page_errors, page_host, page_first = ownPage(test) } = stateOf(mine);
  const opts = { ...more, host: page_host, deadline: Date.now() + RUN_MS };
  const look = await lookAtPage(rt, site, path, opts);
  if (look === "there") {
    if (page_gone || page_unseen || page_errors) await save(rt, site, mine, { page_unseen: false, page_gone: undefined, page_errors: undefined }, now);
    return;
  }
  if (look === "unsure" && !told?.again) {
    const first = told && (!page_errors || now - page_errors > 24 * HOUR);
    if (!page_unseen || told) await save(rt, site, mine, { page_unseen: true, ...(told ? { page_errors: now } : {}) }, now);
    if (first)
      await tellOwners(rt, site, {
        title: `Please look at ${path}`,
        lines: [`Several visitors got an error on ${path}, the new version in the test “${test.name}”. OpenRev can't open the page itself, for example because of a firewall.`, "If it still doesn't work for anyone in 20 minutes, OpenRev stops the test, and everyone gets the original again."],
        path: `/tests/${test.id}`,
      });
    return;
  }
  if (typeof look === "object" && typeof (await lookAtPage(rt, site, page_first, opts)) === "object") return;
  if (!told && (page_gone === undefined || now - page_gone < TWICE_APART)) {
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
    const { page_errors } = stateOf(test);
    const from = Math.min(now - HOUR, page_errors && now - page_errors < 24 * HOUR ? page_errors : now);
    const ON = "site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? AND path = ?";
    const worked = Number((await rt.db.first<{ ts: number | null }>(`SELECT MAX(ts) AS ts FROM events WHERE ${ON} AND status < 500 AND status NOT IN (404, 410)`, [site.id, from, now, path]))?.ts ?? 0);
    // Only the errors since it last worked for someone.
    const failed = Number((await rt.db.first<{ n: number }>(`SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE ${ON} AND (status >= 500 OR status IN (404, 410))`, [site.id, Math.max(worked, now - HOUR), now, path]))?.n ?? 0);
    if (failed < VISITORS) continue;
    const since = page_errors && worked < page_errors && now - page_errors < 24 * HOUR ? page_errors : null;
    // Too early to say it's still so.
    if (since && now - since < TWICE_APART && stateOf(test).page_unseen) continue;
    // When no other page worked for anyone either, the whole website is down.
    if (since && !(await rt.db.first("SELECT 1 AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? AND path <> ? AND status < 400 LIMIT 1", [site.id, since, now, path]))) continue;
    try {
      await lookAtSecondPage(rt, site, test, { again: !!since && now - since >= TWICE_APART }, now, opts);
    } catch (err) {
      if (!(err instanceof TestChanged)) throw err;
    }
  }
}

/** Whether a pageview's status is one of these errors. Costs nothing: every pageview asks. */
export const mayBeGone = (site: Site, path: string, status: number | null): boolean => status !== null && GONE(status) && (site.settings.tests?.live ?? []).some((t) => samePath(secondPageOf(t as never) ?? "", path));
