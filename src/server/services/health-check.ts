import type { PublicResponse, Runtime } from "../context";
import type { Database, SqlValue } from "../db/types";
import { publicUrl } from "../lib/net";
import { headerNoindex, parseRobots, parseSitemap, readPage, robotsAllow, type PageFacts, type Robots } from "../lib/page-check";
import { CHECK_KINDS, knownProblems, pageRevenue, problemChanges, tellNews, web, weeksAgo, type Found, type HealthKind } from "./health";
import { normalizePath } from "./ingest";
import { parseSite, type Site } from "./sites";

/**
 * Site Health's daily look: it opens a few pages of a website whose owner turned it on, and reads their status, headers
 * and HTML. It never runs scripts.
 *
 * Every request leaves from the server, so it's a way into the network the server is in, and anyone can add addresses
 * by sending pageviews. What keeps it safe, checked for every request and so for each redirect too:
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
/** Pages opened per day, and requests in all: robots.txt, the sitemap, redirects and second tries included. */
const MAX_PAGES = 8;
const MAX_REQUESTS = 24;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;
/** Between two requests, so a small server doesn't notice. */
const PAUSE_MS = 500;
/** A certificate that renews itself does so a month ahead: with less than this left, that didn't work. */
const CERTIFICATE_MS = 14 * DAY;
/** What was found on a page holds this long; pages take turns within it. */
const KEEP_PAGE_MS = 10 * DAY;
const CANDIDATES = 30;
/** Added to a landing page's address, to see whether a redirect drops it. */
const TEST_TAG = "utm_source=openrev_check";
/** Pages that search engines have no business with. */
const PRIVATE = /(log-?in|sign-?in|sign-?up|account|admin|cart|basket|checkout|thank|success|confirm|order|password|dashboard)/i;
const MONEY = /(checkout|thank|success|confirmation|order-?complete)/i;
/** Opening these can do something: a sign-out, an unsubscribe link, an approval. */
const RISKY = /(log-?out|sign-?out|subscri|opt-?(in|out)|delete|remove|cancel(?!l)|revoke|verify|confirm(?!ation)|approv|accept(?!a)|activat|publish(?!e)|callback|magic|reset|invit|token|add-to|@)/i;

/** An address part that belongs to one person or thing: an id, a key, a private link. */
function isToken(part: string): boolean {
  if (/^[0-9a-f-]{16,}$/i.test(part)) return /\d/.test(part);
  if (/[a-z0-9]{20,}/i.test(part)) return true;
  return /^[\w-]{12,}$/.test(part) && part.split(/[_-]/).some((p) => /\d/.test(p) && /[a-z]/.test(p) && /[A-Z]/.test(p));
}

function isRisky(pathname: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  // Encoded twice, or with characters no page has: made to look like something else.
  return /[%\\\p{Cc}]/u.test(path) || RISKY.test(path) || path.split(/[/.]/).some(isToken);
}

/** What a page showed the last time it was opened. */
interface PageResult {
  at: number;
  path: string;
  /** Pageviews in 7 days, and whether it's in the sitemap. */
  visits: number;
  listed?: boolean;
  /** `elsewhere`: it leads to another website. `unsure`: nothing can be said, such as when it asks for a cookie. */
  status: number | "circles" | "elsewhere" | "unsure";
  /** A server's error: when it was first seen, and whether the page was fine before. */
  since?: number;
  wasFine?: boolean;
  tagsLost?: boolean;
  noindex?: boolean;
  /** null: not read far enough to tell. */
  script?: boolean | null;
  insecure?: number;
  canonical?: string;
  missing?: string[];
}

type Down = "unreachable" | "certificate" | number;

export interface CheckResult {
  at: number;
  pages: PageResult[];
  /** It has had a full look once: what's found later is new. */
  looked?: boolean;
  /** The check's own requests are turned away, so it can't say much. */
  refused?: boolean;
  /** robots.txt asks OpenRevBot to stay away. */
  notAllowed?: boolean;
  certificateEnds?: number | null;
  noHttps?: boolean;
  robotsBlocked?: boolean;
  noSitemap?: boolean;
  down?: Down;
  downSince?: number;
  tries?: number;
  /** It looks again soon, at pages that gave a server error. */
  again?: boolean;
}

/** `limit`: OpenRev's own doing (out of time or requests, no network), which says nothing about the website. */
type Failure = "unreachable" | "certificate" | "elsewhere" | "circles" | "unsure" | "limit";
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

/** A client for one look at one website, which holds its limits. */
export function checker(rt: Pick<Runtime, "openPage" | "platform">, site: Site, opts: { deadline: number; pauseMs?: number }) {
  let requests = 0;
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
    if (!safe || safe.port || !isOwnHost(site, safe.hostname)) return { failed: "elsewhere", url };
    const send = rt.openPage ?? (rt.platform === "cloudflare" ? fetchPublic : null);
    if (!send || !allowed(safe)) return { failed: "unsure", url };
    const left = opts.deadline - Date.now();
    if (requests >= MAX_REQUESTS || left < 1_000) return { failed: "limit", url };
    if (requests++) await new Promise((r) => setTimeout(r, opts.pauseMs ?? PAUSE_MS));
    const headers = { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,application/xml,text/plain;q=0.9,*/*;q=0.5" };
    const limits = { timeoutMs: Math.min(TIMEOUT_MS, left), maxBytes: MAX_BYTES };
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
    async open(url: URL, untilHttps = false): Promise<Outcome> {
      const first = await follow(url, untilHttps);
      const again = "failed" in first ? first.failed === "unreachable" : first.response.status >= 500;
      return again ? follow(url, untilHttps) : first;
    },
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

const readable = (r: PublicResponse) => (r.headers["content-encoding"] ?? "identity") === "identity";
/** A page that a firewall shows instead of the website's. */
const isChallenge = (r: PublicResponse) => !!r.headers["cf-mitigated"] || /_Incapsula_Resource|\/cdn-cgi\/challenge-platform\/|<title>Just a moment/.test(r.body.slice(0, 20_000));
const TURNED_AWAY = [401, 403, 429, 503];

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
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#?\p{Cc}]/u.test(path)) return null;
  const url = parseUrl(path, home);
  return url && url.host === home.host && http.allowed(url) ? url : null;
}

const isFailing = (p: PageResult) => typeof p.status === "number" && p.status >= 500;
/** Pages whose server error was only seen once so far. */
const waiting = (r: CheckResult | null) => (r?.pages ?? []).filter((p) => p.since !== undefined && p.at - p.since < APART_MS);

/**
 * Opens a website's pages and returns what was found, with what earlier looks found on the pages whose turn it isn't.
 * Null when OpenRev ran out of time or requests, or has no network itself, before it could tell anything.
 */
export async function openWebsite(rt: Runtime, site: Site, before: CheckResult | null, now: number, opts: { deadline: number; pauseMs?: number }): Promise<CheckResult | null> {
  const http = checker(rt, site, opts);
  const old = new Map((before?.pages ?? []).filter((p) => p.at > now - KEEP_PAGE_MS).map((p) => [p.path, p]));
  const kept = () => [...old.values()].slice(0, 60);
  // What was known holds until it's seen otherwise. A certificate's old date says nothing once it has passed.
  const result: CheckResult = {
    at: now,
    pages: [],
    looked: before?.looked,
    certificateEnds: (before?.certificateEnds ?? 0) > now ? before!.certificateEnds : null,
    noHttps: before?.noHttps,
    robotsBlocked: before?.robotsBlocked,
    noSitemap: before?.noSitemap,
  };
  const stop = (why: Partial<CheckResult>): CheckResult => ({ ...result, ...why, pages: [...result.pages, ...kept()] });

  // robots.txt first: it says whether OpenRev may look at all. When it can't be read, that isn't a yes.
  let home = new URL(`https://${site.domain}/`);
  let rules = await http.open(new URL("/robots.txt", home));
  if ("failed" in rules && (rules.failed === "unreachable" || rules.failed === "certificate")) {
    // OpenRev leaves "www." out of a website's address, and some websites only answer with it.
    const www = new URL(`https://www.${site.domain}/`);
    const there = await http.open(new URL("/robots.txt", www));
    if ("response" in there) [rules, home] = [there, www];
    else if (there.failed === "limit") return null;
  }
  if ("failed" in rules) {
    if (rules.failed === "limit") return null;
    return stop(rules.failed === "certificate" || rules.failed === "unreachable" ? { down: rules.failed } : { refused: true });
  }
  if (rules.response.certificateEnds) result.certificateEnds = rules.response.certificateEnds;
  if (rules.response.status >= 500) {
    const page = await http.open(home);
    if ("failed" in page) return page.failed === "limit" ? null : stop({ refused: true });
    return stop(page.response.status >= 500 && page.response.status !== 503 ? { down: page.response.status } : { refused: true });
  }
  if (rules.response.status === 200 && !readable(rules.response)) return stop({ refused: true });
  const robots = rules.response.status === 200 ? parseRobots(rules.response.body) : { groups: [], sitemaps: [] };
  http.follows(robots);
  result.robotsBlocked = !robotsAllow(robots, "googlebot", "/");
  if (!robotsAllow(robots, CHECK_AGENT, "/")) return stop({ notAllowed: true });

  /** Opens a page and keeps what it shows. False when there's no time left. */
  const look = async (c: Candidate): Promise<PageResult | "stop" | null> => {
    const url = addressOf(http, home, c.address ?? c.path);
    if (!url) return null;
    const open = async (at: URL) => {
      if (c.landing) at.search = TEST_TAG;
      const res = await http.open(at);
      return "failed" in res && res.failed === "limit" ? null : judge(site, c, at, res, now);
    };
    let page = await open(url);
    if (!page) return "stop";
    // The slash that OpenRev leaves out can be what the page needs.
    if ((page.status === 404 || page.status === 410 || page.tagsLost) && !c.address && !/\/$|\.\w{1,5}$/.test(url.pathname)) {
      const slash = new URL(`${url.pathname}/`, home);
      const other = http.allowed(slash) ? await open(slash) : null;
      if (other && typeof other.status === "number" && other.status < 400 && !other.tagsLost) page = other;
    }
    if (isFailing(page)) {
      const was = old.get(c.path);
      page.since = was?.since ?? now;
      page.wasFine = was?.since !== undefined ? was.wasFine : !!was;
    }
    old.delete(c.path);
    result.pages.push(page);
    return page;
  };

  const seen = await candidates(rt.db, site, now);
  const again = waiting(before);
  // Half an hour after a server error: only that page.
  if (again.length && !before!.down && before!.at > now - 3 * HOUR) {
    for (const p of again) if ((await look(seen.find((c) => c.path === p.path) ?? { path: p.path, visits: p.visits, landing: false, listed: p.listed })) === "stop") break;
    return { ...before!, certificateEnds: result.certificateEnds, robotsBlocked: result.robotsBlocked, pages: [...result.pages, ...kept()] };
  }

  // Typed without https, the address should still end up there.
  const plain = await http.open(new URL(`http://${home.hostname}/`), true);
  if ("response" in plain && plain.response.status < 400) result.noHttps = true;
  else if (plain.url.protocol === "https:") result.noHttps = false;

  // The sitemap, for whether it's there and for pages that never got a visit.
  const named = robots.sitemaps.map((s) => parseUrl(s, home)).filter((u): u is URL => !!u);
  const own = named.find((u) => isOwnHost(site, u.hostname)) ?? (named.length ? null : new URL("/sitemap.xml", home));
  const readSitemap = async (u: URL) => {
    u.protocol = "https:";
    const res = await http.open(u);
    return "response" in res ? res.response : null;
  };
  const listed: Candidate[] = [];
  let map = own && (await readSitemap(own));
  if (!own || map?.status === 200) result.noSitemap = false;
  else if (map?.status === 404 || map?.status === 410) result.noSitemap = true;
  let sitemap = map?.status === 200 && readable(map) ? parseSitemap(map.body) : null;
  if (sitemap?.index) {
    const next = sitemap.urls.map((u) => parseUrl(u)).find((u) => u && isOwnHost(site, u.hostname));
    map = next ? await readSitemap(next) : null;
    sitemap = map?.status === 200 && readable(map) ? parseSitemap(map.body) : null;
  }
  if (sitemap && !sitemap.index) {
    for (const raw of sitemap.urls) {
      const u = parseUrl(raw);
      // One with a query is another page than the same path without.
      if (!u || !isOwnHost(site, u.hostname) || u.search || !addressOf(http, home, u.pathname)) continue;
      const path = normalizePath(u, false);
      const known = seen.find((s) => s.path === path);
      if (known) known.listed = true;
      else listed.push({ path, address: u.pathname, visits: 0, landing: false, listed: true });
    }
    // Where money is made first, then those that weren't opened for longest.
    listed.sort((a, b) => Number(MONEY.test(b.path)) - Number(MONEY.test(a.path)));
  }

  const age = (c: Candidate) => old.get(c.path)?.at ?? 0;
  const turn = (list: Candidate[]) => list.map((c, i) => ({ c, i })).sort((a, b) => age(a.c) - age(b.c) || a.i - b.i).map((x) => x.c);
  const front: Candidate = seen.find((c) => c.path === "/") ?? { path: "/", visits: 0, landing: false };
  // Pages that had a problem come first, also those nobody visits any more, so that a repair is seen soon.
  const byPath = new Map([...listed, ...seen].map((c) => [c.path, c]));
  const hadProblem = (p: PageResult) => isFailing(p) || checkProblems({ at: now, pages: [p] }, new Set(), now).length > 0;
  const bad = turn([...old.values()].filter((p) => p.path !== "/" && hadProblem(p)).map((p) => byPath.get(p.path) ?? { path: p.path, visits: 0, landing: p.tagsLost !== undefined, listed: p.listed })).slice(0, 3);
  const taken = new Set([front, ...bad].map((c) => c.path));
  const unseen = turn(listed.filter((c) => !taken.has(c.path))).slice(0, 2);
  const others = turn(seen.filter((c) => !taken.has(c.path) && addressOf(http, home, c.path)));
  for (const c of [front, ...bad, ...others.slice(0, MAX_PAGES - 1 - bad.length - unseen.length), ...unseen]) {
    const page = await look(c);
    if (page === "stop") break;
    if (c === front && page && (page.status === "unsure" || TURNED_AWAY.includes(page.status as number))) {
      result.pages.pop();
      return stop({ refused: true });
    }
  }
  return stop({ looked: true });
}

/** What an answer says about a page. */
function judge(site: Site, c: Candidate, asked: URL, res: Outcome, now: number): PageResult {
  const page: PageResult = { at: now, path: c.path, visits: c.visits, listed: c.listed, status: "unsure" };
  if ("failed" in res) {
    if (res.failed === "circles" || res.failed === "elsewhere") page.status = res.failed;
  } else if (!isChallenge(res.response)) page.status = res.response.status;
  const there = page.status === "elsewhere" || (typeof page.status === "number" && page.status < 400);
  if (c.landing && there) page.tagsLost = !res.url.href.includes(TEST_TAG);
  if ("failed" in res || page.status !== 200) return page;
  const { headers, body, truncated } = res.response;
  // Sent on to a sign-in or a cart: what's there isn't about this page.
  const sentOn = res.url.pathname.replace(/\/$/, "") !== asked.pathname.replace(/\/$/, "") && PRIVATE.test(res.url.pathname);
  if (sentOn || !/html/i.test(headers["content-type"] ?? "") || !readable(res.response)) return page;
  return Object.assign(page, pageFacts(site, res.url, readPage(body, site.id, truncated), truncated, headers));
}

function pageFacts(site: Site, url: URL, f: PageFacts, truncated: boolean, headers: Record<string, string>): Partial<PageResult> {
  const out: Partial<PageResult> = {
    noindex: f.noindex || headerNoindex(headers["x-robots-tag"]),
    script: f.script || !truncated ? f.script : null,
    insecure: url.protocol === "https:" ? f.insecure : 0,
  };
  const canonical = f.canonical ? parseUrl(f.canonical, url) : null;
  const domain = site.domain.toLowerCase();
  if (canonical && !isOwnHost(site, canonical.hostname) && !canonical.hostname.endsWith(`.${domain}`)) out.canonical = canonical.hostname.slice(0, 200);
  if (f.headRead) out.missing = [...(f.title ? [] : ["title"]), ...(f.description ? [] : ["description"]), ...(f.canonical ? [] : ["canonical"])];
  return out;
}

/** The problems in what was found. `broken`: pages that visitors' own browsers already reported. */
export function checkProblems(r: CheckResult, broken: Set<string>, now: number): Found[] {
  const found: Found[] = [];
  const add = (kind: HealthKind, target: string, level: Found["level"], visits: number, detail: Record<string, unknown> = {}) => found.push({ kind, target, level, visits, revenue: 0, detail });
  if (r.down !== undefined) add("site_down", "", "high", 0, { status: r.down, since: r.downSince });
  else if (r.certificateEnds && r.certificateEnds < now + CERTIFICATE_MS) add("certificate", "", "high", 0, { ends: r.certificateEnds });
  if (r.noHttps) add("no_https", "", "medium", 0);
  if (r.robotsBlocked) add("robots_blocked", "", "high", 0);
  if (r.noSitemap) add("no_sitemap", "", "low", 0);

  for (const p of r.pages) {
    const page = (kind: HealthKind, level: Found["level"], detail: Record<string, unknown> = {}) => add(kind, p.path, level, p.visits, detail);
    const gone = p.status === 404 || p.status === 410 || p.status === "circles";
    const failing = isFailing(p) && p.since !== undefined && p.at - p.since >= APART_MS;
    if ((gone || failing) && !broken.has(p.path)) page("broken_page", p.visits || p.path === "/" ? "high" : "medium", { status: p.status, listed: !!p.listed });
    if (p.tagsLost) page("tags_lost", "high");
    if (p.noindex && !PRIVATE.test(p.path)) page("noindex", p.path === "/" ? "high" : "medium");
    if (p.insecure) page("mixed_content", "medium", { count: p.insecure });
    if (p.canonical) page("canonical_away", "medium", { canonical: p.canonical });
    if (p.missing?.length && !p.noindex && !PRIVATE.test(p.path)) page("missing_tags", p.missing.includes("title") ? "medium" : "low", { missing: p.missing });
  }
  // Only when the code is in the HTML of other pages: a tag manager or an app adds it later, which this can't see. And a
  // page with visits has it, wherever it comes from.
  const inHtml = r.pages.filter((p) => p.script).length;
  const without = r.pages.filter((p) => p.script === false && p.status === 200);
  if (inHtml >= 2 && inHtml > without.length) for (const p of without) if (!p.visits) add("no_script", p.path, MONEY.test(p.path) ? "high" : "medium", 0);
  return found;
}

/** Pageviews of the website between two times, without its apps' screens. */
async function pageviews(db: Database, site: Site, from: number, to: number): Promise<number> {
  const w = web(site);
  const r = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM events e WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts > ? AND e.ts <= ?${w.sql}`, [site.id, from, to, ...w.params]);
  return Number(r?.n ?? 0);
}

/** Looks at one website, and writes what began, changed and ended. Returns the problems that are new. */
export async function checkWebsite(rt: Runtime, site: Site, now: number, opts: { deadline: number; pauseMs?: number }): Promise<Found[]> {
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
    await db.batch([save(HOUR, before)]);
    return [];
  }

  result.again = waiting(result).length > 0;
  let wait = result.again ? AGAIN_MS : Math.max(HOUR, result.at + DAY - now);
  let sure = false;
  if (result.down !== undefined) {
    const since = before?.downSince ?? now;
    if (since < now && (await pageviews(db, site, since, now))) {
      // Visitors get through, so it's only OpenRev that doesn't.
      delete result.down;
      result.refused = true;
    } else {
      result.downSince = since;
      result.tries = (before?.tries ?? 0) + 1;
      wait = Math.min(AGAIN_MS * 2 ** (result.tries - 1), 2 * HOUR);
      if (now - since >= 6 * HOUR) sure = true;
      else if (now - since >= APART_MS) {
        // No visits only means something when there usually are some.
        const usual = await Promise.all([1, 2].map((w) => pageviews(db, site, weeksAgo(site.timezone, since - HOUR, w), weeksAgo(site.timezone, now, w))));
        sure = Math.min(...usual) >= 5;
      }
    }
  }

  const known = await knownProblems(db, site.id, now);
  const broken = new Set(known.rows.filter((r) => r.ended_at === null && (r.kind === "not_found" || r.kind === "page_error")).map((r) => r.target));
  let found = checkProblems(sure ? result : { ...result, down: undefined }, broken, now);
  const silent = found.filter((f) => f.kind === "no_script").map((f) => f.target).slice(0, 60);
  if (silent.length) {
    const visited = await db.all<{ path: string }>(`SELECT DISTINCT path FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? AND path IN (${silent.map(() => "?").join(", ")})`, [site.id, now - 30 * DAY, ...silent]);
    const has = new Set(visited.map((v) => v.path));
    found = found.filter((f) => f.kind !== "no_script" || !has.has(f.target));
  }
  await pageRevenue(db, site, found, now);
  // Turned off, or deleted, while it was looking.
  const fresh = await db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = ?", [site.id]);
  if (!fresh || !(JSON.parse(fresh.settings) as Site["settings"]).siteCheck) return [];
  const { statements, news } = problemChanges(site.id, found, known, CHECK_KINDS, now);
  await db.batch([...statements, save(wait, result)]);

  // News is what was fine before: pages take turns, and one opened for the first time can have had its faults for years.
  const earlier = new Map((before?.pages ?? []).map((p) => [p.path, p]));
  const later = new Map(result.pages.map((p) => [p.path, p]));
  return news.filter((f) => {
    if (!f.target) return !!before?.looked;
    const p = later.get(f.target);
    return p?.since !== undefined ? !!p.wasFine : typeof earlier.get(f.target)?.status === "number";
  });
}

/** Looks at the websites whose turn it is, one after the other. */
export async function runSiteChecks(rt: Runtime, now = Date.now(), opts: { pauseMs?: number } = {}): Promise<void> {
  if (rt.config.siteChecksOff) return;
  const deadline = Date.now() + RUN_MS;
  // Workers' free plan allows 50 requests per run, for all scheduled jobs and the alerts together.
  const sites = rt.platform === "cloudflare" ? 1 : 2;
  for (let i = 0; i < sites && (i === 0 || deadline - Date.now() > MIN_LEFT_MS); i++) {
    // A domain that several websites here have is looked at once a day: nobody has to show that it's theirs.
    const row = await rt.db.first<Parameters<typeof parseSite>[0] & { ran_at: number | null }>(
      `SELECT s.*, r.ran_at FROM sites s LEFT JOIN health_runs r ON r.site_id = s.id AND r.kind = 'check'
       WHERE s.settings LIKE '%"siteCheck":true%' AND (r.ran_at IS NULL OR r.ran_at <= ?)
         AND NOT EXISTS (SELECT 1 FROM sites o JOIN health_runs h ON h.site_id = o.id AND h.kind = 'check' WHERE o.domain = s.domain AND o.id <> s.id AND (h.ran_at > ? OR (h.ran_at > ? AND h.result LIKE '%"again":true%')))
       ORDER BY COALESCE(r.ran_at, 0), s.id LIMIT 1`,
      [now - DAY, now - DAY, now - DAY - 2 * HOUR],
    );
    if (!row) return;
    const { ran_at: _ranAt, ...rest } = row;
    // Its turn is over whatever happens.
    await rt.db.run("INSERT INTO health_runs (site_id, kind, ran_at) VALUES (?, 'check', ?) ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at", [rest.id, now]);
    try {
      const site = parseSite(rest);
      await tellNews(rt, site, await checkWebsite(rt, site, now, { deadline, ...opts }));
    } catch (err) {
      console.error(`[openrev] site check of ${rest.id} failed:`, err);
    }
  }
}

/** Turned off, or the website has another domain now: what it found is over. When it looked last stays, so that turning it off and on asks nothing more of the website. */
export async function stopSiteChecks(db: Database, siteId: string, now = Date.now()): Promise<void> {
  await db.batch([
    { sql: `UPDATE health_problems SET ended_at = ? WHERE site_id = ? AND ended_at IS NULL AND kind IN (${CHECK_KINDS.map(() => "?").join(", ")})`, params: [now, siteId, ...CHECK_KINDS] },
    { sql: "UPDATE health_runs SET result = NULL WHERE site_id = ? AND kind = 'check'", params: [siteId] },
  ]);
}
