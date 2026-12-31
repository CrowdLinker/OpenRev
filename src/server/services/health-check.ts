import type { PublicResponse, Runtime } from "../context";
import { queriesLeft, together } from "../db/query-budget";
import type { Database, SqlValue, Statement } from "../db/types";
import { publicUrl } from "../lib/net";
import { headerNoindex, parseRobots, parseSitemap, readPage, robotsAllow, type PageFacts, type Robots } from "../lib/page-check";
import { sendWaitingHealthAlerts, type HealthNews } from "./alerts";
import { CHECK_KINDS, knownProblems, pageRevenue, problemChanges, sendNews, tellNews, weeksAgo, type Found, type HealthKind } from "./health";
import { normalizePath } from "./ingest";
import { parseSite, type Site } from "./sites";
import { tellsUptime, type UptimeState } from "./uptime-state";

/**
 * Site Health's daily look: it opens a few pages of a website whose owner turned it on, and reads their status, headers
 * and HTML. It never runs scripts.
 *
 * Every request leaves from the server, so it's a way into the network the server is in, and anyone can add addresses
 * by sending pageviews, or a domain that isn't theirs. What keeps it safe, checked for every request and so for each redirect too:
 * - only the website's own domain, with or without "www.", on the default ports;
 * - names that lead to private addresses are refused when connecting (`Runtime.openPage`). Workers can't reach private
 *   networks, and anywhere else nothing is requested without it;
 * - robots.txt, and no address that looks like it does something or belongs to one person;
 * - limits on requests, time and size, and nothing of an answer is kept but the facts below.
 */

export const CHECK_AGENT = "OpenRevBot";
const USER_AGENT = `Mozilla/5.0 (compatible; ${CHECK_AGENT}/1.0; +https://github.com/CrowdLinker/OpenRev/blob/main/docs/features/site-health.md)`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** What failed is tried again this soon: a deploy or a hiccup is over by then. */
const AGAIN_MS = 30 * MINUTE;
/** Two failures at least this far apart count. */
const APART_MS = 20 * MINUTE;
const RUN_MS = 30_000;
const MIN_LEFT_MS = 12_000;
/**
 * Pages opened per day, and requests in all: robots.txt, the sitemap, redirects and second tries included. One look
 * leaves some of the day's requests for looking again at what failed.
 */
const MAX_PAGES = 8;
/** Reading eight takes more than the 10 ms that a run may compute for on Cloudflare's Free plan. */
const MAX_PAGES_FREE = 4;
const MAX_REQUESTS = 24;
const MAX_PER_LOOK = 18;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;
/** Between two requests, so a small server doesn't notice. */
const PAUSE_MS = 500;
/** With less than this left, a certificate didn't renew itself: that's done a month ahead, or with a third of a short one left. */
const CERTIFICATE_MS = 14 * DAY;
const CERTIFICATE_SHARE = 0.2;
/** Pages take turns; one that nothing was wrong with is forgotten after this long. */
const KEEP_PAGE_MS = 10 * DAY;
/** Pages with a problem go when nobody met them, nor the sitemap named them, for this long. */
const UNMET_MS = 30 * DAY;
/** More than 8 a day for those times leaves: only a guard. */
const MAX_KEPT = 250;
/** A robots.txt that was there and is refused now: for this long it may be a mistake, then it's gone (RFC 9309). */
const HIDDEN_MS = 3 * DAY;
/** Without visits to go by, a website has to be silent for this long. */
const SILENT_MS = 12 * HOUR;
/** A website whose tracking code never reported is asked about after 2 hours, then less often. */
const IDLE_MS = [2 * HOUR, 6 * HOUR, DAY];
const CANDIDATES = 30;
const MAX_SITEMAP = 2000;
/** Added to a landing page's address, to see whether a redirect drops it. */
const TEST_TAG = "utm_source=openrev_check";
/** Pages that search engines have no business with. */
const PRIVATE = /(log-?in|sign-?in|sign-?up|account|admin|cart|basket|checkout|thank|success|confirm|order|password|dashboard)/i;
const MONEY = /(checkout|thank|success|confirmation|order-?complete)/i;
/** Opening these can do something: a sign-out, an unsubscribe link, an approval. */
const RISKY = /((log|sign)[-_ +]?(out|off)|subscri|opt[-_ +]?(in|out)|delete|remove|cancel(?!l)|revoke|verify|confirm(?!ation)|approv|accept(?!a)|activat|disable|unlock|redeem|claim|publish(?!e)|callback|magic|reset|invit|token|add[-_ +]?to|@)/i;

/** An address part that belongs to one person or thing: an id, a key, a code, a private link. */
function isToken(part: string): boolean {
  if (/^[0-9a-f-]{16,}$/i.test(part)) return /\d/.test(part);
  if (/[a-z0-9]{20,}/i.test(part)) return true;
  return part.split(/[_-]/).some((p) => {
    if (p.length < 8) return false;
    // Letters and digits in turns, or capitals among them, aren't words.
    const turns = p.match(/\d+|[a-z]+/gi)?.length ?? 0;
    return turns >= 4 || (part.length >= 12 && /\d/.test(p) && /[a-z]/.test(p) && /[A-Z]/.test(p));
  });
}

export function isRisky(pathname: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  // Encoded twice, or with characters no page has: made to look like something else.
  return /[%\\\p{Cc}]/u.test(path) || RISKY.test(path) || path.split(/[/.]/).some(isToken);
}

/**
 * What's known of a page. A fact that's missing was never seen, and one that couldn't be seen this time stays as it was:
 * a problem only ends when the page was read without it, and is only news when the page was read without it before.
 */
interface PageState {
  path: string;
  /** Its address in the sitemap, when that isn't the path. */
  address?: string;
  /** When it was opened last, and when visitors or the sitemap last led to it. */
  at: number;
  met: number;
  /** Pageviews in 7 days, and whether it's in the sitemap. */
  visits: number;
  listed?: boolean;
  /** It was there once, so it's a page of the website, not just an address someone sent. */
  ok?: boolean;
  /** What's wrong with it, null for nothing. A server's error counts when it's seen twice. */
  status?: number | "circles" | null;
  /** Since when it gives a server error, or is gone, which was only seen once. */
  failing?: number;
  /** Since OpenRev read it itself, it gave OpenRev an error, but not visitors: when that was seen last. */
  spared?: number;
  /** At which look a sitemap last had it: see `map`. */
  listedAt?: number;
  tagsLost?: boolean;
  noindex?: boolean;
  script?: boolean;
  insecure?: number;
  canonical?: string | null;
  missing?: string[];
}

type Down = "unreachable" | "certificate" | number;

export interface CheckResult {
  at: number;
  /** When it last looked at everything, not just again at what failed. */
  full?: number;
  pages: PageState[];
  /** Pages that began to fail, to open again soon. */
  retry?: string[];
  /** It looks again before a day is over. */
  soon?: boolean;
  /** The check's own requests are turned away, so it can't say much. */
  refused?: boolean;
  /** robots.txt asks OpenRevBot to stay away. */
  notAllowed?: boolean;
  /** Its requests were turned away, and nothing got through since: when it doesn't answer, that may be why. */
  blocked?: boolean;
  /** Nothing was asked: it has no visits. And how often that was so. */
  noVisits?: boolean;
  idle?: number;
  /** How often in a row OpenRev ran out of time. */
  late?: number;
  /** robots.txt was there. */
  robots?: boolean;
  /** Since when it's refused, though it was there. */
  robotsHidden?: number;
  robotsBlocked?: boolean;
  noHttps?: boolean;
  /** How often in a row nothing answered on http. */
  httpFails?: number;
  noSitemap?: boolean;
  /** Which of several sitemaps is next, and where in each the next pages without visits come from. */
  map?: number;
  places?: Record<string, number>;
  /** How many sitemaps each of them lists, for those that are lists. */
  parts?: number[];
  /** How many looks in a row it was gone. */
  sitemapGone?: number;
  certificateEnds?: number;
  /** For how long it was made. */
  certificateFor?: number;
  certificateFailed?: boolean;
  /** Browsers refuse the domain itself, while its www. address works. */
  apexRefused?: boolean;
  /** It didn't answer, since when, and how often it tried. `sure`: and visitors don't get through either. */
  down?: Down;
  downSince?: number;
  tries?: number;
  sure?: boolean;
}

/** `limit`: OpenRev's own doing (out of time or requests, no network), which says nothing about the website. */
export type Failure = "unreachable" | "certificate" | "elsewhere" | "circles" | "unsure" | "limit";
type Outcome = { response: PublicResponse; url: URL } | { failed: Failure; url: URL };

/** What browsers refuse too. An incomplete chain isn't in here: many browsers complete it. */
const CERTIFICATE_ERRORS = ["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN"];
const OWN_NETWORK_ERRORS = ["EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EADDRNOTAVAIL", "EMFILE", "ENFILE"];

function failureOf(err: unknown): Failure {
  const e = err as { code?: string; message?: string; cause?: { code?: string } };
  const code = String(e.code ?? e.cause?.code ?? "");
  // The second is Workers' limit on requests.
  if (OWN_NETWORK_ERRORS.includes(code) || /subrequest/i.test(e.message ?? "")) return "limit";
  if (CERTIFICATE_ERRORS.includes(code)) return "certificate";
  // It answered, in a way this can't read.
  if (/^HPE_|CERT|SSL|TLS|UNABLE_TO/.test(code)) return "unsure";
  // A name that leads to a private address looks the same as one that doesn't exist.
  return "unreachable";
}

/** The website's own domain, with or without "www.". Not its other allowed hosts: anyone can send those. */
export function isOwnHost(site: Site, host: string): boolean {
  const [domain, h] = [site.domain.toLowerCase(), host.toLowerCase()];
  return domain.includes(".") && (h === domain || h === `www.${domain}`);
}

/** `spent`: the requests of the last 24 hours, which go up. */
type LookOptions = { deadline: number; pauseMs?: number; spent?: { n: number }; maxBytes?: number; /** One more host that counts as the website's own. The caller makes sure that it is. */ host?: string };

/** A client for one look at one website, which holds its limits. */
export function checker(rt: Pick<Runtime, "openPage" | "platform">, site: Site, opts: LookOptions) {
  const { spent = { n: 0 } } = opts;
  const most = Math.min(MAX_REQUESTS, spent.n + MAX_PER_LOOK);
  let begun = false;
  let robots: Robots | null = null;
  const allowed = (url: URL): boolean => {
    if (isRisky(url.pathname)) return false;
    if (!robots) return true;
    const path = url.pathname + url.search;
    // OpenRev keeps paths without the slash at their end, which a rule can ask for.
    return robotsAllow(robots, CHECK_AGENT, path) && (!!url.search || path.endsWith("/") || robotsAllow(robots, CHECK_AGENT, `${path}/`));
  };
  const get = async (url: URL): Promise<Outcome> => {
    const safe = publicUrl(url.href);
    if (!safe || safe.port || !(isOwnHost(site, safe.hostname) || (opts.host && [opts.host, `www.${opts.host}`].includes(safe.hostname.toLowerCase())))) return { failed: "elsewhere", url };
    const send = rt.openPage ?? (rt.platform === "cloudflare" ? fetchPublic : null);
    if (!send || !allowed(safe)) return { failed: "unsure", url };
    const left = opts.deadline - Date.now();
    if (spent.n >= most || left < 1_000) return { failed: "limit", url };
    spent.n++;
    if (begun) await new Promise((r) => setTimeout(r, opts.pauseMs ?? PAUSE_MS));
    begun = true;
    const headers = { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,application/xml,text/plain;q=0.9,*/*;q=0.5" };
    const limits = { timeoutMs: Math.min(TIMEOUT_MS, left), maxBytes: opts.maxBytes ?? MAX_BYTES };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Whatever a server does, the look goes on.
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("No answer in time")), limits.timeoutMs + 500)));
    try {
      return { response: await Promise.race([send(safe, headers, limits), late]), url: safe };
    } catch (err) {
      return { failed: failureOf(err), url };
    } finally {
      clearTimeout(timer);
    }
  };
  /** Follows redirects within the website, a few. With `untilHttps`, no further than the first https address. */
  const follow = async (url: URL, untilHttps = false): Promise<Outcome> => {
    let at = url;
    let cookies = false;
    const seen = new Set<string>();
    for (;;) {
      seen.add(at.href);
      const res = await get(at);
      if ("failed" in res) return res;
      const { status, headers } = res.response;
      if (status < 300 || status >= 400 || !headers.location) return res;
      cookies ||= !!headers["set-cookie"];
      const next = parseUrl(headers.location, at);
      if (!next) return { failed: "unsure", url: at };
      if (untilHttps && next.protocol === "https:") return { failed: "elsewhere", url: next };
      // A browser would send the cookie, and may get further.
      if (seen.has(next.href)) return { failed: cookies ? "unsure" : "circles", url: next };
      if (seen.size > MAX_REDIRECTS) return { failed: "unsure", url: next };
      at = next;
    }
  };
  return {
    get,
    /** From here on, robots.txt says what may be opened. */
    follows: (rules: Robots) => void (robots = rules),
    allowed,
    /** A failure can be a hiccup, on either side: it has to happen twice. */
    async open(url: URL, once = false): Promise<Outcome> {
      const first = await follow(url);
      if (once) return first;
      const again = "failed" in first ? first.failed === "unreachable" : first.response.status >= 500;
      return again ? follow(url) : first;
    },
    /** Where an http address leads to, up to the first https one. Asked once: it isn't worth the time of the pages. */
    untilHttps: (url: URL) => follow(url, true),
  };
}

/** Workers can't reach private networks. `global_fetch_strictly_public` (wrangler.jsonc) sends requests to the Worker's own zone through its front door. */
async function fetchPublic(url: URL, headers: Record<string, string>, opts: { timeoutMs: number; maxBytes: number }): Promise<PublicResponse> {
  const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(opts.timeoutMs) });
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  let truncated = false;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    body += decoder.decode(value, { stream: true });
    if (size > opts.maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const all: Record<string, string> = {};
  res.headers.forEach((v, k) => (all[k.toLowerCase()] = v));
  // Workers undo the compression, and keep the header.
  delete all["content-encoding"];
  return { status: res.status, headers: all, body, truncated, certificateEnds: null };
}

function parseUrl(raw: string, base?: URL): URL | null {
  try {
    return new URL(raw, base);
  } catch {
    return null;
  }
}

export const readable = (r: PublicResponse) => (r.headers["content-encoding"] ?? "identity") === "identity";
/** A page that a firewall shows instead of the website's. Normal pages behind one load its scripts too, so those say nothing. */
export const isChallenge = (r: PublicResponse) =>
  !!r.headers["cf-mitigated"] || /_cf_chl_opt|<title>Just a moment/.test(r.body.slice(0, 20_000)) || (r.body.length < 3_000 && r.body.includes("_Incapsula_Resource"));
export const TURNED_AWAY = [401, 403, 429];

interface Candidate {
  /** As OpenRev names it, and its address when a sitemap has it otherwise. */
  path: string;
  address?: string;
  visits: number;
  landing: boolean;
  listed?: boolean;
}

/** The pages to look at: those visitors open most, and first those they land on from ads and campaigns. */
async function candidates(db: Database, site: Site, now: number): Promise<Candidate[]> {
  const since = now - 7 * DAY;
  const [viewed, landed] = await Promise.all([
    db.all<{ path: string; visits: number }>(
      `SELECT path, COUNT(*) AS visits FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? AND hostname = ? GROUP BY path HAVING COUNT(*) >= 3 ORDER BY visits DESC, path LIMIT ${CANDIDATES}`,
      [site.id, since, site.domain],
    ),
    db.all<{ path: string; visits: number }>(
      `SELECT entry_page AS path, COUNT(*) AS visits FROM sessions
       WHERE site_id = ? AND started_at >= ? AND hostname = ? AND (channel LIKE 'Paid%' OR utm_campaign IS NOT NULL) AND entry_page IS NOT NULL
       GROUP BY entry_page HAVING COUNT(*) >= 3 ORDER BY visits DESC, path LIMIT 10`,
      [site.id, since, site.domain],
    ),
  ]);
  const all = new Map<string, Candidate>();
  for (const [rows, landing] of [[landed, true], [viewed, false]] as const) {
    for (const r of rows) {
      const known = all.get(r.path);
      if (known) known.visits = Math.max(known.visits, Number(r.visits));
      else all.set(r.path, { path: r.path, visits: Number(r.visits), landing });
    }
  }
  return [...all.values()];
}

/** The address of a page, or null when it isn't one to open. */
function addressOf(http: ReturnType<typeof checker>, home: URL, path: string): URL | null {
  // Paths of a hash-routed app aren't addresses of their own.
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 1000 || /[\\#?\p{Cc}]/u.test(path)) return null;
  const url = parseUrl(path, home);
  return url && url.host === home.host && http.allowed(url) ? url : null;
}

function tagUrl(plain: URL): URL {
  const url = new URL(plain);
  url.search = TEST_TAG;
  return url;
}

/** Whether visitors' browsers got a page since then. A server can give only OpenRev an error, to turn it away. */
async function visited(db: Database, site: Site, path: string, since: number): Promise<boolean> {
  return !!(await db.first("SELECT 1 AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND path = ? AND hostname = ? AND status BETWEEN 200 AND 299 LIMIT 1", [site.id, since, path, site.domain]));
}

/** How long a page counts as fine for visitors after OpenRev saw them get it. */
const SPARED_MS = 3 * DAY;

/** What opening a page told: facts about it, a server's error, or nothing (`away`: it doesn't let OpenRev in). */
type Seen = { facts: Partial<PageState> } | { error: number } | { away: Failure | "refused" };

/** Its own facts when they can't be told, or aren't this page's: it's gone, or it leads elsewhere. */
const NO_FACTS: Partial<PageState> = { noindex: undefined, script: undefined, insecure: undefined, canonical: undefined, missing: undefined };

function judge(site: Site, tagged: boolean, asked: URL, res: Outcome): Seen {
  const tags = (): Partial<PageState> => (tagged ? { tagsLost: !res.url.href.includes(TEST_TAG) } : {});
  if ("failed" in res) {
    if (res.failed === "circles") return { facts: { ...NO_FACTS, status: "circles" } };
    if (res.failed === "elsewhere") return { facts: { ...NO_FACTS, ...tags(), status: null, ok: true } };
    return { away: res.failed };
  }
  const { status, headers, body, truncated } = res.response;
  if (isChallenge(res.response) || TURNED_AWAY.includes(status)) return { away: "refused" };
  if (status === 404 || status === 410) return { facts: { ...NO_FACTS, status } };
  if (status >= 500) return { error: status };
  if (status >= 400) return { away: "unsure" };
  const there: Partial<PageState> = { ...NO_FACTS, ...tags(), status: null, ok: true };
  // Sent on to a sign-in or a cart: what's there isn't about this page.
  const sentOn = res.url.pathname.replace(/\/$/, "") !== asked.pathname.replace(/\/$/, "") && PRIVATE.test(res.url.pathname);
  if (status !== 200 || sentOn || !/html/i.test(headers["content-type"] ?? "")) return { facts: there };
  if (!readable(res.response)) return { away: "unsure" };
  return { facts: { ...there, ...pageFacts(site, res.url, readPage(body, site.id, truncated), truncated, headers) } };
}

function pageFacts(site: Site, url: URL, f: PageFacts, truncated: boolean, headers: Record<string, string>): Partial<PageState> {
  const out: Partial<PageState> = {
    noindex: f.noindex || headerNoindex(headers["x-robots-tag"]),
    script: f.script || !truncated ? f.script : undefined,
    insecure: url.protocol === "https:" ? f.insecure : 0,
  };
  const canonical = f.canonical ? parseUrl(f.canonical, url) : null;
  const domain = site.domain.toLowerCase();
  const away = canonical && !isOwnHost(site, canonical.hostname) && !canonical.hostname.endsWith(`.${domain}`);
  if (f.headRead) {
    out.canonical = away ? canonical.hostname.slice(0, 200) : null;
    out.missing = [...(f.title ? [] : ["title"]), ...(f.description ? [] : ["description"]), ...(f.canonical ? [] : ["canonical"])];
  }
  return out;
}

/**
 * Opens a website's pages and returns what's known now. Null when OpenRev ran out of time or requests, or has no network
 * itself, before it could tell anything.
 */
export async function openWebsite(rt: Runtime, site: Site, before: CheckResult | null, now: number, opts: LookOptions): Promise<CheckResult | null> {
  const http = checker(rt, site, opts);
  const turn = before?.map ?? 0;
  const pages = new Map((before?.pages ?? []).map((p) => [p.path, p]));
  const retry: string[] = [];
  const result: CheckResult = {
    at: now,
    full: before?.full,
    pages: [],
    blocked: before?.blocked,
    robots: before?.robots,
    robotsHidden: before?.robotsHidden,
    robotsBlocked: before?.robotsBlocked,
    noHttps: before?.noHttps,
    httpFails: before?.httpFails,
    noSitemap: before?.noSitemap,
    sitemapGone: before?.sitemapGone,
    map: before?.map,
    places: before?.places,
    parts: before?.parts,
    certificateEnds: before?.certificateEnds,
    certificateFor: before?.certificateFor,
    certificateFailed: before?.certificateFailed,
    apexRefused: false,
  };
  const done = (why: Partial<CheckResult> = {}): CheckResult => {
    const all = [...pages.values()];
    const bad = levels({ ...result, pages: all }, now);
    const kept = all.filter((p) => p.path === "/" || (bad.has(p.path) ? p.met > now - UNMET_MS && (bad.get(p.path)! < 2 || p.at > now - UNMET_MS) : p.at > now - KEEP_PAGE_MS || (p.failing ?? 0) > now - UNMET_MS));
    const place = (p: PageState) => (p.path === "/" ? -1 : (bad.get(p.path) ?? 3));
    kept.sort((a, b) => place(a) - place(b) || b.at - a.at);
    return { ...result, retry: retry.length ? retry : undefined, ...why, pages: kept.slice(0, MAX_KEPT) };
  };

  // robots.txt first: it says whether OpenRev may look at all.
  let home = new URL(`https://${site.domain}/`);
  /** Whether the domain itself answers. */
  let apex = true;
  // It's a second look already when it was down.
  const once = before?.down !== undefined;
  let rules = await http.open(new URL("/robots.txt", home), once);
  if ("failed" in rules && (rules.failed === "unreachable" || rules.failed === "certificate")) {
    // OpenRev leaves "www." out of a website's address, and some websites only answer with it.
    const www = new URL(`https://www.${site.domain}/`);
    const there = await http.open(new URL("/robots.txt", www), once);
    if ("response" in there) {
      result.apexRefused = rules.failed === "certificate";
      [rules, home, apex] = [there, www, false];
    }
    else if (there.failed === "limit") return null;
  }
  if ("failed" in rules) {
    if (rules.failed === "limit") return null;
    if (rules.failed === "certificate") result.certificateFailed = true;
    return done(rules.failed === "certificate" || rules.failed === "unreachable" ? { down: rules.failed } : { refused: true });
  }
  const { response } = rules;
  // The certificate of the address without www. is another one: this answer says nothing about it.
  if (!result.apexRefused) result.certificateFailed = false;
  // Its other address is the one it uses: going there right away saves a redirect for every page.
  if (response.status < 400 && isOwnHost(site, rules.url.hostname)) home = new URL(`https://${rules.url.hostname}/`);
  if (response.certificateEnds && !result.apexRefused) {
    result.certificateEnds = response.certificateEnds;
    result.certificateFor = response.certificateStarts ? response.certificateEnds - response.certificateStarts : undefined;
  }
  if (response.status >= 500) {
    // No rules to go by, so only the home page, to see whether it's all of the website.
    const front = await http.open(home);
    if ("failed" in front && front.failed === "limit") return null;
    const seen = judge(site, false, home, front);
    return done("error" in seen ? { down: seen.error } : { refused: true });
  }
  // Turned away, or not readable: that isn't a yes. A server that never had one may answer 403 for it (Amazon S3).
  const hidden = response.status === 401 || response.status === 403;
  result.robotsHidden = hidden && result.robots ? (result.robotsHidden ?? now) : undefined;
  if (response.status === 429 || isChallenge(response) || (result.robotsHidden && now - result.robotsHidden < HIDDEN_MS) || (response.status === 200 && !readable(response))) return done({ refused: true });
  result.robotsHidden = undefined;
  result.robots = response.status === 200;
  const robots = parseRobots(result.robots ? response.body : "");
  if (robots.tooMany) return done({ notAllowed: true });
  http.follows(robots);
  result.robotsBlocked = !robotsAllow(robots, "googlebot", "/");
  if (!robotsAllow(robots, CHECK_AGENT, "/")) return done({ notAllowed: true });

  /**
   * Opens a page and keeps what it tells. Null when there's no time left, or its address isn't one to open. An error of
   * the home page is only its own when `others` work.
   */
  let single = once;
  const look = async (c: Candidate, others = false, was?: Seen): Promise<Seen | null> => {
    const old = pages.get(c.path);
    const known = c.address ?? old?.address;
    const url = addressOf(http, home, known ?? c.path);
    if (!url) return null;
    // Whether the tags get through is seen by sending one, unless robots.txt doesn't want that.
    const open = async (plain: URL): Promise<Seen | null> => {
      const withTag = tagUrl(plain);
      const tagged = (c.landing || !!old?.tagsLost) && http.allowed(withTag);
      const res = await http.open(tagged ? withTag : plain, single);
      return "failed" in res && res.failed === "limit" ? null : judge(site, tagged, plain, res);
    };
    let seen = was ?? (await open(url));
    if (!seen) return null;
    if ("facts" in seen && (typeof seen.facts.status === "number" || seen.facts.tagsLost) && !known && !/\/$|\.\w{1,5}$/.test(url.pathname)) {
      // The slash that OpenRev leaves out can be what the page needs.
      const slash = new URL(`${url.pathname}/`, home);
      const other = http.allowed(slash) ? await open(slash) : null;
      if (other && "facts" in other && other.facts.status === null && !other.facts.tagsLost) seen = other;
    }
    if (c.path === "/" && !("facts" in seen) && !("error" in seen && others)) return seen;
    const listed = c.listed ?? old?.listed;
    const page: PageState = { ...old, path: c.path, address: known, at: now, met: c.visits || listed ? now : (old?.met ?? now), visits: c.visits, listed, listedAt: old?.listedAt ?? (listed ? turn : undefined), failing: undefined };
    // The tag can't be sent any more, so there's no telling.
    if (page.tagsLost && !http.allowed(tagUrl(url))) page.tagsLost = undefined;
    // Nor whether it still gives an error, when it doesn't let OpenRev in.
    if ("away" in seen && seen.away === "refused" && page.status) page.status = undefined;
    const status = "error" in seen ? seen.error : "facts" in seen ? seen.facts.status : null;
    if (!status) {
      if ("facts" in seen) Object.assign(page, seen.facts, { spared: undefined });
    } else {
      // It failed before, long enough ago.
      const twice = (old?.failing !== undefined && now - old.failing >= APART_MS) || (!!old?.status && ("facts" in seen || (typeof old.status === "number" && old.status >= 500)));
      // Visitors' browsers can get it all the same: a server can give only OpenRev an error, to turn it away. Once that's
      // known, a few days without visitors don't mean that it's broken now.
      const since = old?.spared ? Math.min(old.at, now - SPARED_MS) : (old?.failing ?? (old?.status ? old.at : now - DAY));
      const got = await visited(rt.db, site, c.path, since);
      if (got && (twice || old?.spared)) [page.status, page.spared] = [null, now];
      else if (twice) Object.assign(page, "facts" in seen ? seen.facts : { status });
      else if ("error" in seen || old?.status === null || got) {
        // Can be a deploy, also when a page is gone or goes in circles: a second look tells.
        page.failing = old?.failing ?? now;
        retry.push(c.path);
      } else if ("facts" in seen) Object.assign(page, seen.facts);
    }
    pages.set(c.path, page);
    return seen;
  };
  const again = (p: PageState, landing = false): Candidate => ({ path: p.path, visits: p.visits, landing, listed: p.listed });

  // Half an hour after a page began to fail: only those pages, once.
  if (before?.retry && !before.down && (before.full ?? 0) > now - 3 * HOUR) {
    for (const path of before.retry) {
      const p = pages.get(path);
      if (p) await look(again(p), true);
    }
    retry.length = 0;
    return done();
  }

  const seen = await candidates(rt.db, site, now);
  const byPath = new Map(seen.map((c) => [c.path, c]));

  // The home page tells whether the website is there at all.
  const start = byPath.get("/") ?? { path: "/", visits: 0, landing: false };
  let first = await look(start);
  if (!first) return null;
  const tried = new Set(["/"]);
  if ("error" in first) {
    // Or whether only that page is broken: then another one works. Asked at the first two looks, and now and then later,
    // to have requests left for seeing that it's back.
    const tries = before?.down !== undefined ? (before.tries ?? 0) : 0;
    const known = [...pages.values()].filter((p) => p.path !== "/" && p.status === null && !p.failing).map((p) => byPath.get(p.path) ?? again(p));
    const probes = tries < 2 || tries % 6 === 0 ? [...known, ...seen.filter((c) => c.path !== "/" && !known.some((k) => k.path === c.path))].slice(0, 2) : [];
    const kept = new Map(pages);
    let works = false;
    single = true;
    for (const c of probes) {
      tried.add(c.path);
      const other = await look(c);
      works = !!other && "facts" in other && other.facts.status === null;
      if (works) break;
    }
    single = once;
    if (!works) {
      // It's one problem, so what the others gave isn't one of their own.
      pages.clear();
      for (const [path, p] of kept) pages.set(path, p);
      retry.length = 0;
      return done({ down: first.error });
    }
    first = (await look(start, true, first)) ?? first;
  }
  if ("away" in first) return done(first.away === "unreachable" ? { down: "unreachable" } : { refused: true });

  // Typed without https, the address should still end up there.
  const plain = await http.untilHttps(new URL(`http://${apex ? site.domain : home.hostname}/`));
  if (plain.url.protocol === "https:") [result.noHttps, result.httpFails] = [false, 0];
  else if ("response" in plain) {
    const { status } = plain.response;
    if (status < 500) result.httpFails = 0;
    // Turned away there says nothing about where visitors get to.
    if (status < 500 && !TURNED_AWAY.includes(status) && !isChallenge(plain.response)) result.noHttps = status < 400;
  } else if (plain.failed === "unreachable") {
    // Closed for good is fine too, but once can be a hiccup.
    result.httpFails = (result.httpFails ?? 0) + 1;
    if (result.httpFails >= 3) result.noHttps = false;
  }

  // The sitemap, for whether it's there and for pages that never got a visit.
  const named = robots.sitemaps.map((s) => parseUrl(s, home)).filter((u): u is URL => !!u);
  const mine = named.filter((u) => isOwnHost(site, u.hostname));
  const maps = mine.length ? mine : named.length ? [] : [new URL("/sitemap.xml", home)];
  const readSitemap = async (u: URL) => {
    u.protocol = "https:";
    const res = await http.open(u);
    return "response" in res ? res.response : null;
  };
  // One a day where there are several, also when they're in a list of their own.
  result.map = turn + 1;
  let which = `${turn % Math.max(1, maps.length)}`;
  let several = maps.length > 1;
  let map = maps.length ? await readSitemap(maps[turn % maps.length]) : null;
  if (!maps.length || map?.status === 200) [result.noSitemap, result.sitemapGone] = [false, undefined];
  else if (map?.status === 404 || map?.status === 410) {
    // All of them have to be gone, and one that was there twice.
    result.sitemapGone = (result.sitemapGone ?? 0) + 1;
    if (result.sitemapGone >= maps.length + (result.noSitemap === false ? 1 : 0)) result.noSitemap = true;
  } else result.sitemapGone = undefined;
  let sitemap = map?.status === 200 && readable(map) ? parseSitemap(map.body, MAX_SITEMAP) : null;
  let counted = sitemap ? 1 : undefined;
  if (sitemap?.index) {
    const parts = sitemap.urls.map((u) => parseUrl(u)).filter((u): u is URL => !!u && isOwnHost(site, u.hostname));
    const part = Math.floor(turn / maps.length) % Math.max(1, parts.length);
    which += `.${part}`;
    several ||= parts.length > 1;
    counted = parts.length;
    map = parts.length ? await readSitemap(parts[part]) : null;
    sitemap = map?.status === 200 && readable(map) ? parseSitemap(map.body, MAX_SITEMAP) : null;
  }
  const listed = new Map<string, Candidate>();
  if (sitemap && !sitemap.index) {
    for (const raw of sitemap.urls) {
      const u = parseUrl(raw);
      // One with a query is another page than the same path without.
      if (!u || !isOwnHost(site, u.hostname) || u.search) continue;
      const path = normalizePath(u, false);
      const visited = byPath.get(path);
      const address = u.pathname === path ? undefined : u.pathname;
      if (visited) [visited.listed, visited.address] = [true, address];
      else listed.set(path, { path, address, visits: 0, landing: false, listed: true });
    }
  }
  // Only the first hundred, since the numbers are kept.
  const parts = Array.from({ length: Math.min(maps.length, 100) }, (_, k) => (k === turn % maps.length ? (counted ?? before?.parts?.[k]) : before?.parts?.[k]) ?? 1);
  result.parts = parts.some((n) => n > 1) ? parts : undefined;
  const round = maps.length * Math.max(1, ...parts);
  several ||= round > 1;
  // Only a sitemap that was read to its end can say that a page isn't in it any more. With several, a page isn't in any
  // when it wasn't seen for two rounds: once can be a hiccup.
  const whole = !several && !!sitemap && !sitemap.index && !map?.truncated && sitemap.urls.length < MAX_SITEMAP;
  for (const p of pages.values()) {
    const c = byPath.get(p.path) ?? listed.get(p.path);
    const still = !!p.listed && !whole && (!several || turn - (p.listedAt ?? turn) <= 2 * round);
    pages.set(p.path, { ...p, visits: c?.visits ?? 0, met: c ? now : p.met, listed: !!c?.listed || still, listedAt: c?.listed ? turn : p.listedAt });
  }

  // Pages with a problem come next, also those nobody visits any more, so that a repair is seen soon.
  const oldest = <T extends { path: string }>(list: T[]) => list.map((c, i) => ({ c, i, at: pages.get(c.path)?.at ?? 0 })).sort((a, b) => a.at - b.at || a.i - b.i).map((x) => x.c);
  const bad: Candidate[] = [];
  const troubled = levels({ ...result, pages: [...pages.values()] }, now);
  const waiting: PageState[] = [];
  for (const p of oldest([...pages.values()].filter((p) => p.path !== "/" && troubled.has(p.path)))) {
    // robots.txt keeps OpenRev out of it now: no telling how it is.
    if (!addressOf(http, home, p.address ?? p.path)) pages.delete(p.path);
    else if (!tried.has(p.path)) waiting.push(p);
  }
  // Those that began to fail and weren't opened since, then one of the worst, the serious one that waited longest, or else
  // it would never have its turn, and a small one.
  for (const p of pages.values()) if (p.failing && p.at < now && !tried.has(p.path) && bad.length < (rt.freePlan ? 2 : 3) && addressOf(http, home, p.address ?? p.path)) bad.push(byPath.get(p.path) ?? again(p));
  for (const c of bad) tried.add(c.path);
  waiting.splice(0, waiting.length, ...waiting.filter((p) => !tried.has(p.path)));
  const serious = waiting.filter((p) => troubled.get(p.path)! < 2);
  const worst = [...serious].sort((a, b) => troubled.get(a.path)! - troubled.get(b.path)!)[0];
  const longest = serious.filter((p) => p !== worst);
  const small = waiting.filter((p) => !serious.includes(p));
  // With four pages in all, one of them in turns: a problem that stays may not take the places of the others.
  const picked = rt.freePlan ? (bad.length ? [] : [waiting[0]]) : [worst, longest[0], small[0] ?? longest[1]];
  for (const p of picked) if (p) bad.push(byPath.get(p.path) ?? again(p));
  const taken = new Set([...tried, ...bad.map((c) => c.path)]);
  // Two pages without visits: one where money is made, if one waited for a week, and then in turns, further down the
  // sitemap every day.
  const rest = [...listed.values()];
  const opens = (c: Candidate) => !taken.has(c.path) && !!addressOf(http, home, c.address ?? c.path);
  const lastAt = (c: Candidate) => pages.get(c.path)?.at ?? 0;
  const money = rest.filter((c) => MONEY.test(c.path) && lastAt(c) < now - 7 * DAY).sort((a, b) => lastAt(a) - lastAt(b)).slice(0, 100).find(opens);
  const mostUnseen = rt.freePlan ? Math.max(0, 2 - bad.length) && 1 : 2;
  const unseen = money && mostUnseen ? [money] : [];
  let place = result.places?.[which] ?? 0;
  const next = new Map<Candidate, number>();
  for (let i = 0; i < Math.min(rest.length, 100) && unseen.length < mostUnseen; i++) {
    const c = rest[place++ % rest.length];
    if (c === money || !opens(c)) continue;
    unseen.push(c);
    next.set(c, place % rest.length);
  }
  const goOn = (to: number) => (result.places = { ...(Object.keys(result.places ?? {}).length < 100 ? result.places : {}), [which]: to });
  if (rest.length && !next.size) goOn(place % rest.length);
  // Anyone can send visits to made-up addresses, so those the sitemap knows have places of their own.
  const others = oldest(seen.filter((c) => !taken.has(c.path) && addressOf(http, home, c.path)));
  const [sure, unknown] = [others.filter((c) => c.listed), others.filter((c) => !c.listed)];
  const mixed = Array.from({ length: Math.max(sure.length, unknown.length) }, (_, i) => [sure[i], unknown[i]]).flat().filter(Boolean);
  const left = Math.max(rt.freePlan ? 1 : 0, (rt.freePlan ? MAX_PAGES_FREE : MAX_PAGES) - new Set([...tried, ...bad.map((c) => c.path)]).size - unseen.length);
  // Visited and unvisited ones by turns, or else the last kind gets nothing when there are few requests left.
  const visitedOnes = mixed.slice(0, left);
  const turns = Array.from({ length: Math.max(left, unseen.length) }, (_, i) => [visitedOnes[i], unseen[i]]).flat().filter(Boolean);
  for (const c of [...bad, ...turns]) {
    // One there were no requests left for keeps its turn.
    if ((await look(c)) && next.has(c)) goOn(next.get(c)!);
  }
  result.full = now;
  result.blocked = undefined;
  return done();
}

const LEVELS = { high: 0, medium: 1, low: 2 };
/** Pages with a problem, and how bad the worst of each is: 0 is high. */
function levels(r: CheckResult, now: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of checkProblems(r, now)) out.set(f.target, Math.min(out.get(f.target) ?? 2, LEVELS[f.level]));
  return out;
}

/** The problems in what's known. */
export function checkProblems(r: CheckResult, now: number): Found[] {
  const found: Found[] = [];
  const add = (kind: HealthKind, target: string, level: Found["level"], visits: number, detail: Record<string, unknown> = {}) => found.push({ kind, target, level, visits, revenue: 0, detail });
  // Once its date has passed, a certificate that can't be seen may have been renewed. Not when it just failed.
  const ends = r.certificateEnds;
  const expired = !!ends && ends <= now && (!!r.certificateFailed || !!r.apexRefused);
  if (r.apexRefused && !expired) add("certificate", "", "high", 0, { apex: true });
  else if (expired || (ends && ends > now && ends < now + Math.min(CERTIFICATE_MS, (r.certificateFor ?? Infinity) * CERTIFICATE_SHARE))) add("certificate", "", "high", 0, { ends, ended: expired });
  if (r.sure && r.down !== undefined && !(expired && r.down === "certificate")) add("site_down", "", "high", 0, { status: r.down, since: r.downSince });
  if (r.noHttps) add("no_https", "", "medium", 0);
  if (r.robotsBlocked) add("robots_blocked", "", "high", 0);
  if (r.noSitemap) add("no_sitemap", "", "low", 0);

  for (const p of r.pages) {
    const page = (kind: HealthKind, level: Found["level"], detail: Record<string, unknown> = {}) => add(kind, p.path, level, p.visits, detail);
    // An address that was never a page, and that only visits name, may be made up.
    const ours = p.path === "/" || p.listed || (p.ok && p.visits > 0);
    if (p.status && ours) page("broken_page", p.visits || p.path === "/" ? "high" : "medium", { status: p.status, listed: !!p.listed });
    if (p.tagsLost) page("tags_lost", "high");
    if (p.noindex && !PRIVATE.test(p.path)) page("noindex", p.path === "/" ? "high" : "medium");
    if (p.insecure) page("mixed_content", "medium", { count: p.insecure });
    if (p.canonical) page("canonical_away", "medium", { canonical: p.canonical });
    if (p.missing?.length && !p.noindex && !PRIVATE.test(p.path)) page("missing_tags", p.missing.includes("title") ? "medium" : "low", { missing: p.missing });
  }
  // Only when the code is in the HTML of other pages: a tag manager or an app adds it later, which this can't see. And a
  // page with visits has it, wherever it comes from.
  const inHtml = r.pages.filter((p) => p.script).length;
  const without = r.pages.filter((p) => p.script === false);
  if (inHtml >= 2 && inHtml > without.length) for (const p of without) if (!p.visits) add("no_script", p.path, MONEY.test(p.path) ? "high" : "medium", 0);
  return found;
}

/** Whether a problem is new: it was seen to be fine before. What was never seen may have been wrong for years. */
function isNews(f: Found, before: CheckResult | null): boolean {
  if (f.kind === "site_down") return true;
  if (f.kind === "certificate") return f.detail.apex ? before?.apexRefused === false : !!before?.certificateEnds;
  if (f.kind === "no_https") return before?.noHttps === false;
  if (f.kind === "robots_blocked") return before?.robotsBlocked === false;
  if (f.kind === "no_sitemap") return before?.noSitemap === false;
  const p = before?.pages.find((x) => x.path === f.target);
  if (!p) return false;
  const fine: Partial<Record<HealthKind, boolean>> = {
    broken_page: p.status === null && !p.spared,
    tags_lost: p.tagsLost === false,
    noindex: p.noindex === false,
    mixed_content: p.insecure === 0,
    canonical_away: p.canonical === null,
    missing_tags: p.missing?.length === 0,
    no_script: p.script === true,
  };
  return !!fine[f.kind];
}

/** Pageviews on the website's own domain between two times. */
async function pageviews(db: Database, site: Site, from: number, to: number): Promise<number> {
  const r = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND ts <= ? AND hostname = ? AND COALESCE(status, 200) < 400", [site.id, from, to, site.domain]);
  return Number(r?.n ?? 0);
}

/** It didn't answer: whether that's the website's fault, seen from its visits. Sets when it's looked at again. */
async function weighOutage(db: Database, site: Site, before: CheckResult | null, result: CheckResult, now: number): Promise<number> {
  const since = before?.downSince ?? now;
  // Its server said what's wrong. 503 is also how one says "not you".
  const told = typeof result.down === "number" && result.down !== 503;
  result.tries = (before?.tries ?? 0) + 1;
  result.downSince = since;
  const wait = AGAIN_MS * 2 ** Math.min(result.tries - 1, 8);
  if (since < now) {
    const [seen, ...weeks] = await Promise.all([
      pageviews(db, site, since, now),
      ...[1, 2].map((w) => pageviews(db, site, weeksAgo(site.timezone, since, w), weeksAgo(site.timezone, now, w))),
    ]);
    const usual = Math.min(...weeks);
    // Visitors get through, so it's only OpenRev that doesn't. A few can come from pages that were still open.
    if (seen > usual * 0.1) {
      delete result.down;
      delete result.downSince;
      result.refused = true;
      return DAY;
    }
    // No visits only mean something when there usually are some. Without that, its silence has to last, and doesn't count
    // for a website that turned OpenRev away before, or never let it in.
    result.sure = now - since >= (told || usual >= 5 ? APART_MS : result.full && !result.blocked ? SILENT_MS : Infinity);
  }
  // One that's gone for days isn't asked every few hours.
  return Math.min(wait, (result.sure || (result.full && !result.blocked)) && now - since < 2 * DAY ? 4 * HOUR : DAY);
}

/** Looks at one website, and writes what began, changed and ended. Returns the problems that are new, whether it looked at everything, and when it ran out of time, how long to wait. */
export async function checkWebsite(rt: Runtime, site: Site, now: number, opts: { deadline: number; pauseMs?: number; spent: Spent; over: () => Statement[] }): Promise<{ alerts?: HealthNews | null; full: boolean; limit?: number }> {
  const db = rt.db;
  const row = await db.first<{ result: string | null }>("SELECT result FROM health_runs WHERE site_id = ? AND kind = 'check'", [site.id]);
  const before = row?.result ? (JSON.parse(row.result) as CheckResult) : null;
  const result = await openWebsite(rt, site, before, now, opts);
  // `ran_at` is what makes it due a day later, so sooner means an earlier one.
  const save = (ms: number, value: CheckResult | null) => ({
    sql: "UPDATE health_runs SET ran_at = ?, result = ? WHERE site_id = ? AND kind = 'check'",
    params: [now - DAY + ms, value ? JSON.stringify(value) : null, site.id] as SqlValue[],
  });
  if (!result) {
    const late = (before?.late ?? 0) + 1;
    const ms = Math.min(DAY, HOUR * 2 ** (late - 1));
    await db.batch([save(ms, { ...(before ?? { pages: [] }), at: now, late })]);
    return { full: false, limit: ms };
  }

  let wait = result.retry ? AGAIN_MS : Math.max(HOUR, (result.full ?? now) + DAY - now);
  if (result.down !== undefined) wait = await weighOutage(db, site, before, result, now);
  else if (result.refused || result.notAllowed) wait = DAY;
  if (result.refused) result.blocked = true;
  // Nothing left to ask with today.
  if (usedUp(opts.spent)) wait = Math.max(wait, opts.spent.from + DAY - now);
  result.soon = wait < DAY && (!!result.retry || result.tries !== undefined);

  const known = await knownProblems(db, site.id, now);
  let found = checkProblems(result, now);
  // D1 takes 100 values per query.
  const silent = found.filter((f) => f.kind === "no_script").map((f) => f.target).slice(0, 90);
  if (silent.length) {
    const visited = await db.all<{ path: string }>(`SELECT DISTINCT path FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? AND path IN (${silent.map(() => "?").join(", ")})`, [site.id, now - 30 * DAY, ...silent]);
    const has = new Set(visited.map((v) => v.path));
    found = found.filter((f) => f.kind !== "no_script" || (silent.includes(f.target) && !has.has(f.target)));
  }
  // Only what was opened now can have changed; the others keep their numbers, which saves writing them.
  const opened = new Set(result.pages.filter((p) => p.at === now).map((p) => p.path));
  const open = new Map(known.rows.filter((r) => r.ended_at === null).map((r) => [`${r.kind} ${r.target}`, r]));
  for (const f of found) {
    const r = open.get(`${f.kind} ${f.target}`);
    if (r && f.target && !opened.has(f.target)) [f.level, f.visits, f.revenue] = [r.level, Number(r.visits), Number(r.revenue)];
  }
  await pageRevenue(db, site, found.filter((f) => opened.has(f.target)), now);
  // Turned off, deleted, or given another domain while it was looking.
  const fresh = await db.first<{ settings: string; domain: string; uptime: string | null }>("SELECT settings, domain, (SELECT result FROM health_runs WHERE site_id = sites.id AND kind = 'uptime') AS uptime FROM sites WHERE id = ?", [site.id]);
  if (!fresh || fresh.domain !== site.domain || !(JSON.parse(fresh.settings) as Site["settings"]).siteCheck) return { full: false };
  // The look every few minutes knows better, and has told it.
  if ((JSON.parse(fresh.settings) as Site["settings"]).uptime && tellsUptime(JSON.parse(fresh.uptime ?? "{}") as UptimeState, now)) found = found.filter((f) => f.kind !== "site_down");
  const { statements, news } = problemChanges(site.id, found, known, CHECK_KINDS, now);
  // Visitors' browsers may have told it already.
  const told = (f: Found) => f.kind === "broken_page" && (open.has(`not_found ${f.target}`) || open.has(`page_error ${f.target}`));
  const alerts = await tellNews(rt, site, news.filter((f) => isNews(f, before) && !told(f)), "check");
  await db.batch([save(wait, result), ...statements, ...(alerts ? [alerts.statement] : []), ...opts.over()]);
  return { alerts, full: result.full === now };
}

const domainJob = (domain: string) => `site-check:${domain}`;

/** The requests to a domain in the 24 hours since `from`: over all looks, and all websites here that have the domain. */
type Spent = { from: number; n: number };
const usedUp = (spent: Spent) => spent.n > MAX_REQUESTS - 2;
const spentJob = (domain: string) => `site-asked:${domain}`;

/** Kept in the jobs table as one number: the second it began, and two digits for how many. */
async function readSpent(db: Database, domain: string, now: number): Promise<Spent> {
  const row = await db.first<{ last_run_at: number }>("SELECT last_run_at FROM jobs WHERE name = ?", [spentJob(domain)]);
  const value = Number(row?.last_run_at ?? 0);
  const from = Math.floor(value / 100) * 1000;
  return from + DAY > now ? { from, n: value % 100 } : { from: now, n: 0 };
}

/** A look that was stopped is due again after this long, like the job itself (job-claims.ts). */
const STOPPED_MS = 15 * 60_000;

/** What looking at one website can take, alerts apart. */
export const SITE_CHECK_QUERIES = 30;

/** The websites whose turn it is. */
const DUE = `FROM sites s LEFT JOIN health_runs r ON r.site_id = s.id AND r.kind = 'check' LEFT JOIN jobs j ON j.name = 'site-check:' || s.domain
       WHERE s.settings LIKE '%"siteCheck":true%' AND (r.ran_at IS NULL OR r.ran_at <= ?)
         AND (j.last_run_at IS NULL OR j.last_run_at <= ? OR r.result LIKE '%"soon":true%')`;
export const siteChecksDue = (now: number): Statement => ({ sql: `SELECT 1 ${DUE}`, params: [now - DAY, now - DAY] });

/** Looks at the websites whose turn it is, one after the other. */
export async function runSiteChecks(rt: Runtime, now = Date.now(), opts: { pauseMs?: number } = {}): Promise<void> {
  if (rt.config.siteChecksOff) return;
  if (!(await sendWaitingHealthAlerts(rt))) return;
  const deadline = Date.now() + RUN_MS;
  // Workers' free plan allows 50 requests per run, for all scheduled jobs and the alerts together.
  const sites = rt.platform === "cloudflare" ? 1 : 2;
  for (let i = 0, looked = 0; i < 5 && looked < sites && (looked === 0 || deadline - Date.now() > MIN_LEFT_MS); i++) {
    if (i && queriesLeft(rt) < SITE_CHECK_QUERIES) return;
    // A domain that several websites here have is looked at once a day, in turns: nobody has to show that it's theirs.
    // When that was is kept by domain, so it outlives a website that's deleted or emptied, and a new one waits its turn.
    const row = await rt.db.first<Parameters<typeof parseSite>[0] & { ran_at: number | null; soon: number; result: string | null }>(
      `SELECT s.*, r.ran_at, r.result, CASE WHEN r.result LIKE '%"soon":true%' THEN 1 ELSE 0 END AS soon
       ${DUE}
       ORDER BY COALESCE(r.ran_at, s.created_at), s.id LIMIT 1`,
      [now - DAY, now - DAY],
    );
    if (!row) return;
    const { ran_at: _ranAt, soon, result, ...rest } = row;
    // Anyone can add any domain. One without the tracking code gets no requests, nor does it take the domain's turn.
    const [visited, spent] = await together(
      rt.db,
      () => rt.db.first("SELECT 1 AS n FROM events WHERE site_id = ? AND type = 'pageview' AND ts > ? AND hostname = ? LIMIT 1", [rest.id, now - 30 * DAY, rest.domain]),
      () => readSpent(rt.db, rest.domain, now),
    );
    if (!visited) {
      const idle = (result && (JSON.parse(result) as CheckResult).idle) || 0;
      const nothing: CheckResult = { at: now, pages: [], noVisits: true, idle: idle + 1 };
      // What it found before can't be seen any more.
      await rt.db.batch([
        { sql: "INSERT INTO health_runs (site_id, kind, ran_at, result) VALUES (?, 'check', ?, ?) ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at, result = excluded.result", params: [rest.id, now - DAY + (IDLE_MS[idle] ?? DAY), JSON.stringify(nothing)] },
        endProblems(rest.id, now),
      ]);
      continue;
    }
    if (usedUp(spent)) {
      const again = Math.min(now, spent.from + 1000);
      await rt.db.run("INSERT INTO health_runs (site_id, kind, ran_at) VALUES (?, 'check', ?) ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at", [rest.id, again]);
      continue;
    }
    looked++;
    const claim = (at: number) => ({ sql: "INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at", params: [domainJob(rest.domain), at] as SqlValue[] });
    const spentNow = (n: number) => ({ sql: "INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at", params: [spentJob(rest.domain), Math.floor(spent.from / 1000) * 100 + n] as SqlValue[] });
    // It counts as if it asked for all it may: Cloudflare can stop a run halfway, when it takes too much computing, and
    // then nothing below is written. Then its turn comes again soon, but the requests it may send don't start again.
    const back = now - DAY + STOPPED_MS;
    await rt.db.batch([
      spentNow(Math.min(MAX_REQUESTS, spent.n + MAX_PER_LOOK)),
      { sql: "INSERT INTO health_runs (site_id, kind, ran_at) VALUES (?, 'check', ?) ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at", params: [rest.id, back] },
      ...(Number(soon) ? [] : [claim(back)]),
    ]);
    // Written with what it found, or else two websites with one domain could both be looked at when a run is stopped.
    const over = () => [spentNow(spent.n), ...(Number(soon) ? [] : [claim(now)])];
    let alerts: HealthNews | null | undefined;
    try {
      const site = parseSite(rest);
      const done = await checkWebsite(rt, site, now, { deadline, ...opts, spent, over }).finally(() =>
        rt.db.batch([
          ...over(),
          // Its turn is over, also when it failed.
          { sql: "UPDATE health_runs SET ran_at = ? WHERE site_id = ? AND kind = 'check' AND ran_at = ?", params: [now, rest.id, back] },
        ]),
      );
      const { full, limit } = done;
      alerts = done.alerts;
      if (limit || (full && Number(soon))) await rt.db.batch([claim(limit ? now - DAY + limit : now)]);
    } catch (err) {
      console.error(`[openrev] site check of ${rest.id} failed:`, err);
    }
    if (alerts && !(await sendNews(alerts, rest.id))) return;
  }
}

const endProblems = (siteId: string, now: number) => ({
  sql: `UPDATE health_problems SET ended_at = ? WHERE site_id = ? AND ended_at IS NULL AND kind IN (${CHECK_KINDS.map(() => "?").join(", ")})`,
  params: [now, siteId, ...CHECK_KINDS] as SqlValue[],
});

/**
 * Turned off, or the website has another domain now: what it found is over. When it looked last stays, so that turning it
 * off and on asks nothing more of the website.
 */
export async function stopSiteChecks(db: Database, siteId: string, now = Date.now()): Promise<void> {
  await db.batch([
    endProblems(siteId, now),
    { sql: "UPDATE health_runs SET result = NULL WHERE site_id = ? AND kind = 'check'", params: [siteId] },
  ]);
}
