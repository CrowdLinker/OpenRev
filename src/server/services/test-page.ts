import type { Runtime } from "../context";
import { samePath, secondPageOf, type FirstPage } from "../../shared/test-rules";
import { isOnPage } from "../../shared/tests";
import { checker, isChallenge, isOwnHost } from "./health-check";
import { cut, oneLine, say } from "../lib/plain";
import { hostExcluded, normalizeDomain, siteHosts, type Site } from "./sites";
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
/** It has to be gone twice: a deploy is over by then. With visitors who get errors, LOOK_APART is enough between the two. */
const TWICE_APART = 20 * MINUTE;
const RUN_MS = 15_000;
const MAX_BYTES = 32 * 1024;
/** The last pageviews say where a page is. No more than these are read. */
const RECENT = 5000;

/** `unsure`: OpenRev gets no answer that says something, such as from behind a firewall. Visitors may well get one. */
export type PageLook = "there" | "unsure" | Gone;
/**
 * `alone`: it says something about this page, whatever the first one does. An error of the server doesn't: the whole
 * website may be down. Neither does being refused: that can be a firewall. Then the first page has to open.
 */
interface Gone {
  gone: string;
  alone: boolean;
  /** There's no such page here. Otherwise something answered, such as a firewall that turns OpenRev away. */
  missing?: boolean;
}

const HTTP: Record<number, string> = { 404: "it doesn't exist (404)", 410: "it was removed (410)" };

/** Opens a page of the website once, as a visitor would come to it. */
export async function lookAtPage(rt: Pick<Runtime, "openPage" | "platform" | "config">, site: Site, path: string, opts: { deadline?: number; pauseMs?: number; host?: string } = {}): Promise<PageLook> {
  if (rt.config.siteChecksOff) return "unsure";
  const http = checker(rt, site, { deadline: opts.deadline ?? Date.now() + RUN_MS, pauseMs: opts.pauseMs, maxBytes: MAX_BYTES, host: opts.host });
  let at = new URL(path, `https://${opts.host ?? site.domain}`);
  const seen = new Set<string>();
  let cookies = false;
  // The same page with "www.", or with a slash at its end, isn't another one.
  for (let hops = 0; hops < 4; hops++) {
    seen.add(at.href);
    const res = await http.get(at);
    if ("failed" in res) return res.failed === "unreachable" || res.failed === "certificate" ? { gone: "it can't be opened", alone: false, missing: true } : "unsure";
    const { status, headers } = res.response;
    if (isChallenge(res.response) || status === 429) return "unsure";
    if (status < 300) return "there";
    if (status >= 400) return { gone: HTTP[status] ?? (status >= 500 ? `it answers with an error (${status})` : `it answers ${status}`), alone: status in HTTP, missing: status in HTTP };
    let next: URL;
    try {
      next = new URL(headers.location ?? "", at);
    } catch {
      return "unsure";
    }
    if (!headers.location) return "unsure";
    cookies ||= !!headers["set-cookie"];
    const here = next.host.replace(/^www\./, "") === at.host.replace(/^www\./, "");
    if (!here || !samePath(next.pathname, path)) return { gone: `it leads to ${oneLine(here ? next.pathname : next.host, 100)}`, alone: true };
    // A browser would send the cookie, and may get further.
    if (seen.has(next.href)) return cookies ? "unsure" : { gone: "it leads back to itself", alone: true };
    at = next;
  }
  return "unsure";
}

/** Opens the second page, and the first one too before it says that the second is gone. */
async function lookAtBoth(rt: Runtime, site: Site, second: string, first: string, opts: { deadline: number; pauseMs?: number; host?: string }): Promise<"there" | "unsure" | { gone: string }> {
  const look = await lookAtPage(rt, site, second, opts);
  if (typeof look === "string") return look;
  const other = await lookAtPage(rt, site, first, opts);
  if (other === "there") return { gone: look.alone ? look.gone : `${look.gone}, although ${first} opens` };
  return other === "unsure" && look.alone ? { gone: look.gone } : "unsure";
}

const ownPage = (test: Test) => test.config.pages.find((page) => !page.includes("*")) ?? "/";
const named = (site: Site, host: string) => siteHosts(site).some((own) => host.toLowerCase() === own || host.toLowerCase().endsWith(`.${own}`));
/**
 * The first page that most visitors came to lately, and its host: a website can have its shop at another one, and that's
 * where the test sends them on. Only hosts that count for the website: anyone can send pageviews that name another.
 * They can name one of its subdomains too. The owner can exclude that one in the settings.
 */
async function firstPage(rt: Runtime, site: Site, test: Test, now: number): Promise<FirstPage> {
  const { pages, not, first } = test.config;
  const seen = await rt.db.all<{ path: string; hostname: string | null; visitors: number }>(
    `SELECT path, hostname, COUNT(DISTINCT visitor_id) AS visitors FROM (SELECT path, hostname, visitor_id FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? ORDER BY ts DESC LIMIT ${RECENT})
     v GROUP BY path, hostname ORDER BY visitors DESC, path, hostname LIMIT 1000`,
    [site.id, now - 7 * 24 * HOUR, now],
  );
  const found = seen.find((v) => v.hostname && named(site, v.hostname) && !hostExcluded(site, v.hostname) && isOnPage({ pages, not }, v.path));
  if (!found) return first ?? { path: ownPage(test) };
  return { path: found.path, ...(isOwnHost(site, found.hostname!) ? {} : { host: found.hostname!.toLowerCase() }) };
}

/** Before anyone is sent to the second page: why nobody should be, and what to write down about it. */
export async function lookBefore(rt: Runtime, site: Site, test: Test, now = Date.now()): Promise<{ problem?: string; state: SecondPageState; first: FirstPage }> {
  const path = secondPageOf(test.config)!;
  let first = await firstPage(rt, site, test, now);
  let look = await lookAtBoth(rt, site, path, first.path, { host: first.host, deadline: Date.now() + RUN_MS });
  if (look === "unsure" && first.host) {
    // Not even the first page is there. Someone may have made up those visits, and this host would be watched from now on.
    // When OpenRev is only turned away, it stays: the website's own domain can answer for any address.
    const there = await lookAtPage(rt, site, first.path, { host: first.host, deadline: Date.now() + RUN_MS });
    if (typeof there === "object" && there.missing && (await lookAtBoth(rt, site, path, first.path, { deadline: Date.now() + RUN_MS })) === "there") {
      first = { path: first.path };
      look = "there";
    }
  }
  const problem = typeof look === "object" ? `Visitors with the new version would be sent to ${first.host ?? ""}${path}, but ${look.gone}. Fix that first` : undefined;
  return { problem, state: { page_unseen: look !== "there", page_gone: undefined, page_errors: undefined }, first };
}

/** `tests.result`, the part about the second page. */
export interface SecondPageState {
  /** When OpenRev last opened it, and since when it was gone, if it was. */
  page_at?: number;
  page_gone?: number;
  /** The last look didn't say anything, such as behind a firewall. The owner should know that nobody watches. */
  page_unseen?: boolean;
  /** When the owners were told that visitors get an error there, while OpenRev couldn't open it. */
  page_errors?: number;
  /** What was wrong when that stopped the test. */
  gone?: string;
}
const stateOf = (test: Test): SecondPageState => (test.result ? (JSON.parse(test.result) as SecondPageState) : {});
/** One email a day about what only visitors say. */
const toldLately = (test: Test, now: number): boolean => now - (stateOf(test).page_errors ?? 0) < 24 * HOUR;
const save = (rt: Runtime, site: Site, test: Test, state: SecondPageState, now: number) => changeTest(rt.db, site.id, test, { result: JSON.stringify({ ...stateOf(test), ...state }) }, now);

export const pageDue = (test: Test, now: number): boolean => !!secondPageOf(test.config) && (test.status === "live" || test.status === "kept") && now >= (stateOf(test).page_at ?? test.started_at!) + HOUR;

/** What visitors tell: several of them just got an error there. */
interface Told {
  /** Other pages worked for someone meanwhile, so the website isn't down. */
  elsewhere: boolean;
}

/**
 * Opens it, and stops the test when it's gone. Visitors only give the hint, because anyone can send pageviews: where
 * OpenRev can't see for itself, the owners hear of it, and the test goes on.
 */
export async function lookAtSecondPage(rt: Runtime, site: Site, test: Test, told: Told | null, now = Date.now(), more: { pauseMs?: number } = {}): Promise<void> {
  const path = secondPageOf(test.config)!;
  // Whoever writes this first does the look.
  const mine = await save(rt, site, test, { page_at: now }, now);
  const { page_gone, page_unseen } = stateOf(mine);
  const first = mine.config.first ?? { path: ownPage(mine) };
  const look = await lookAtBoth(rt, site, path, first.path, { ...more, host: first.host, deadline: Date.now() + RUN_MS });
  if (look === "there") {
    if (page_gone || page_unseen) await save(rt, site, mine, { page_unseen: false, page_gone: undefined }, now);
    return;
  }
  if (look === "unsure") {
    if (told?.elsewhere && !toldLately(mine, now)) {
      await save(rt, site, mine, { page_unseen: true, page_gone: undefined, page_errors: now }, now);
      await tellOwners(rt, site, {
        title: say`Please look at ${path}`,
        lines: [
          say`Several visitors got an error on ${path}, the new version in the test “${test.name}”. OpenRev can't open the page itself, for example because of a firewall.`,
          say`So it can't tell whether that's true, and ${test.status === "kept" ? "goes on sending everyone there" : "the test goes on"}. Open the page. If it doesn't work, stop ${test.status === "kept" ? "that" : "the test"} in OpenRev: then everyone gets the original again.`,
        ],
        path: `/tests/${test.id}`,
      });
    } else if (page_gone || !page_unseen) await save(rt, site, mine, { page_unseen: true, page_gone: undefined }, now);
    return;
  }
  if (page_gone === undefined || now - page_gone < (told ? LOOK_APART : TWICE_APART)) {
    // One failure can be a hiccup, or a deploy.
    if (page_gone === undefined) await save(rt, site, mine, { page_gone: now, page_unseen: false }, now);
    return;
  }
  const noted = await save(rt, site, mine, { gone: look.gone }, now);
  await stopTest(rt.db, site.id, noted.id, now, "page_gone");
  await tellOwners(rt, site, {
    title: say`The second page is gone: the test “${test.name}”`,
    lines: [
      say`The new version is the page ${path}, but ${cut(look.gone, 200)}. So OpenRev stopped ${test.status === "kept" ? "sending everyone there" : "the test"}, and everyone gets the original again.`,
      ...(test.status === "kept" ? [] : [say`The test has no result. To go on, bring the page back and make a new test.`]),
    ],
    path: `/tests/${test.id}`,
  });
}

/** A visitor got an error on a page. If it's the second page of a test, and not the first time, it's looked at right away. */
export async function errorOnPage(rt: Runtime, site: Site, path: string, now = Date.now(), opts: { pauseMs?: number } = {}): Promise<void> {
  for (const { id } of (site.settings.tests?.live ?? []).filter((t) => samePath(secondPageOf(t as never) ?? "", path))) {
    const test = await getTest(rt.db, site.id, id, now);
    if (!test || (test.status !== "live" && test.status !== "kept") || now - (stateOf(test).page_at ?? 0) < LOOK_APART) continue;
    // Then there's nothing new to find out here. It's still opened once an hour.
    if (stateOf(test).page_unseen && toldLately(test, now)) continue;
    // Only at the host where the test sends visitors, as when OpenRev looks: another one can have a page with the same path.
    const host = (test.config.first?.host ?? normalizeDomain(site.domain)).replace(/^www\./, "");
    const ON = "site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? AND path = ? AND hostname = ?";
    const worked = Number((await rt.db.first<{ ts: number | null }>(`SELECT MAX(ts) AS ts FROM events WHERE ${ON} AND status < 400`, [site.id, now - HOUR, now, path, host]))?.ts ?? 0);
    // Only the errors since it last worked for someone.
    const failed = await rt.db.first<{ n: number; first: number }>(`SELECT COUNT(DISTINCT visitor_id) AS n, MIN(ts) AS first FROM events WHERE ${ON} AND status >= 400`, [site.id, Math.max(worked, now - HOUR), now, path, host]);
    if (Number(failed?.n ?? 0) < VISITORS) continue;
    const elsewhere = !!(await rt.db.first("SELECT 1 AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? AND ts <= ? AND path <> ? AND hostname = ? AND status < 400 LIMIT 1", [site.id, Number(failed!.first), now, path, host]));
    try {
      await lookAtSecondPage(rt, site, test, { elsewhere }, now, opts);
    } catch (err) {
      if (!(err instanceof TestChanged)) throw err;
    }
  }
}

/** Whether a pageview's status is one of these errors. Costs nothing: every pageview asks. */
export const mayBeGone = (site: Site, path: string, status: number | null): boolean => status !== null && status >= 400 && (site.settings.tests?.live ?? []).some((t) => samePath(secondPageOf(t as never) ?? "", path));
