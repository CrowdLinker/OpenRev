import type { PublicResponse, Runtime } from "../context";
import type { Database } from "../db/types";
import { publicUrl } from "../lib/net";
import { headerNoindex, parseRobots, parseSitemap, readPage, robotsAllow, type PageFacts, type Robots } from "../lib/page-check";
import { normalizePath } from "./ingest";
import type { Found, HealthKind } from "./health";
import { siteHosts, type Site } from "./sites";

/**
 * Site Health's light check: once a day it opens a few pages of a website whose owner turned it on, and reads their
 * status, headers and HTML. It never runs scripts.
 *
 * Every request leaves from the server, so it's a way into the network the server is in. What keeps it out:
 * - only the website's own domains and their subdomains, on the default ports, without a query of a visitor's;
 * - each redirect is looked at before it's followed: one to any other host isn't requested at all;
 * - names that lead to private addresses are refused when connecting (`Runtime.getPublic`; Workers have no private network);
 * - limits on requests, time and size, and nothing of an answer is kept but the facts below.
 */

export const CHECK_AGENT = "OpenRevBot";
const USER_AGENT = `Mozilla/5.0 (compatible; ${CHECK_AGENT}/1.0; +https://github.com/CrowdLinker/OpenRev/blob/main/docs/features/site-health.md)`;

const DAY = 86_400_000;
export const CHECK_EVERY_MS = DAY;
/** Pages opened per day, and requests in all: robots.txt, the sitemap, redirects and second tries included. */
const MAX_PAGES = 8;
const MAX_REQUESTS = 24;
const MAX_REDIRECTS = 3;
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
const MONEY = /(checkout|thank|success|confirm|order-?complete)/i;

export const CHECK_KINDS = ["site_down", "certificate", "no_https", "robots_blocked", "broken_page", "tags_lost", "noindex", "no_script", "mixed_content", "canonical_away", "missing_tags", "no_sitemap"] as const satisfies readonly HealthKind[];

/** What a page showed the last time it was opened. */
interface PageResult {
  at: number;
  host: string;
  path: string;
  visits: number;
  /** The final status, or why there was none. */
  status: number | "unreachable" | "certificate" | "other_host" | "too_many_redirects";
  tagsLost?: boolean;
  noindex?: boolean;
  /** null: not an HTML page, or not read far enough to tell. */
  script?: boolean | null;
  insecure?: number;
  canonical?: string;
  missing?: string[];
}

export interface CheckResult {
  pages: PageResult[];
  /** The check's own requests are turned away, so it can't say much. */
  refused?: boolean;
  /** robots.txt asks OpenRevBot to stay away. */
  notAllowed?: boolean;
  certificateEnds?: number | null;
  noHttps?: boolean;
  robotsBlocked?: boolean;
  noSitemap?: boolean;
  down?: "unreachable" | "certificate" | number;
}

type Outcome = { response: PublicResponse; url: URL } | { failed: "unreachable" | "certificate" | "other_host" | "too_many_redirects" | "private" | "limit"; url: URL };

const CERTIFICATE_ERRORS = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i;

/** The website's own domains and their subdomains. Not `hostAllowed`: a website can accept visits from any host. */
export function isOwnHost(site: Site, host: string): boolean {
  const h = host.toLowerCase();
  return siteHosts(site).some((d) => d.includes(".") && (h === d || h.endsWith(`.${d}`)));
}

/** A client for one check of one website, which holds its limits. */
export function checker(rt: Pick<Runtime, "getPublic">, site: Site, opts: { deadline: number; pauseMs?: number; now?: () => number }) {
  let requests = 0;
  const now = opts.now ?? Date.now;
  const get = async (url: URL): Promise<Outcome> => {
    // Checked for every request, redirects included.
    const safe = publicUrl(url.href);
    if (!safe) return { failed: "private", url };
    if (safe.port || !isOwnHost(site, safe.hostname)) return { failed: "other_host", url };
    const left = opts.deadline - now();
    if (requests >= MAX_REQUESTS || left < 1_000) return { failed: "limit", url };
    if (requests++) await new Promise((r) => setTimeout(r, opts.pauseMs ?? PAUSE_MS));
    const headers = { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,application/xml,text/plain;q=0.9,*/*;q=0.5" };
    const limits = { timeoutMs: Math.min(TIMEOUT_MS, left), maxBytes: MAX_BYTES };
    try {
      return { response: await (rt.getPublic ?? fetchPublic)(safe, headers, limits), url: safe };
    } catch (err) {
      const e = err as { code?: string; message?: string; cause?: { code?: string } };
      const code = e.code ?? e.cause?.code ?? "";
      if (code === "EPRIVATEADDR") return { failed: "private", url };
      return { failed: CERTIFICATE_ERRORS.test(String(code)) ? "certificate" : "unreachable", url };
    }
  };
  /** Follows redirects within the website, a few. */
  const open = async (url: URL): Promise<Outcome> => {
    let at = url;
    for (let hop = 0; ; hop++) {
      const res = await get(at);
      if ("failed" in res) return res;
      const { status, headers } = res.response;
      if (status < 300 || status >= 400 || !headers.location) return res;
      if (hop >= MAX_REDIRECTS) return { failed: "too_many_redirects", url: at };
      try {
        at = new URL(headers.location, at);
      } catch {
        return res;
      }
    }
  };
  return {
    get,
    /** A failure can be a hiccup, on either side: it has to happen twice. */
    async open(url: URL): Promise<Outcome> {
      const first = await open(url);
      const again = "failed" in first ? first.failed === "unreachable" : first.response.status >= 500;
      return again ? open(url) : first;
    },
  };
}

/** Workers can't reach private networks, so plain fetch is safe there. */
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

interface Candidate {
  host: string;
  path: string;
  visits: number;
  landing: boolean;
}

const pageKey = (p: { host: string; path: string }) => `${p.host}${p.path}`;

/** The pages to look at: those visitors open most, and first those they land on from ads and campaigns. */
async function candidates(db: Database, site: Site, now: number): Promise<Candidate[]> {
  const since = now - 7 * DAY;
  const [viewed, landed] = await Promise.all([
    db.all<{ hostname: string; path: string; visits: number }>(
      `SELECT hostname, path, COUNT(*) AS visits FROM events WHERE site_id = ? AND type = 'pageview' AND ts >= ? GROUP BY hostname, path HAVING COUNT(*) >= 3 ORDER BY visits DESC, path LIMIT ${CANDIDATES}`,
      [site.id, since],
    ),
    db.all<{ hostname: string; path: string; visits: number }>(
      `SELECT hostname, entry_page AS path, COUNT(*) AS visits FROM sessions
       WHERE site_id = ? AND started_at >= ? AND (channel LIKE 'Paid%' OR utm_campaign IS NOT NULL) AND entry_page IS NOT NULL
       GROUP BY hostname, entry_page HAVING COUNT(*) >= 3 ORDER BY visits DESC, path LIMIT 10`,
      [site.id, since],
    ),
  ]);
  const all = new Map<string, Candidate>();
  for (const [rows, landing] of [[landed, true], [viewed, false]] as const) {
    for (const r of rows) {
      const page = { host: r.hostname ?? site.domain, path: r.path, visits: Number(r.visits), landing };
      // Paths of a hash-routed app aren't addresses of their own.
      if (!page.path.startsWith("/") || page.path.includes("#") || !isOwnHost(site, page.host)) continue;
      const known = all.get(pageKey(page));
      if (known) known.visits = Math.max(known.visits, page.visits);
      else all.set(pageKey(page), page);
    }
  }
  return [...all.values()];
}

/** Opens a website's pages and returns what was found, with what earlier checks found on the pages whose turn it isn't. */
export async function openWebsite(rt: Runtime, site: Site, before: CheckResult | null, now: number, opts: { deadline: number; pauseMs?: number }): Promise<CheckResult> {
  const http = checker(rt, site, opts);
  const old = new Map((before?.pages ?? []).filter((p) => p.at > now - KEEP_PAGE_MS).map((p) => [pageKey(p), p]));
  const result: CheckResult = { pages: [] };
  const kept = () => [...old.values()].slice(0, 60);

  // robots.txt first: it says whether OpenRev may look at all. When it can't be read, that isn't a yes.
  let home = new URL(`https://${site.domain}/`);
  let robots: Robots = { groups: [], sitemaps: [] };
  let rules = await http.open(new URL("/robots.txt", home));
  if ("failed" in rules && (rules.failed === "unreachable" || rules.failed === "certificate")) {
    // OpenRev leaves "www." out of a website's address, and some websites only answer with it.
    const www = new URL(`https://www.${site.domain}/`);
    const there = await http.open(new URL("/robots.txt", www));
    if ("response" in there) [rules, home] = [there, www];
  }
  if ("failed" in rules) {
    if (rules.failed === "certificate" || rules.failed === "unreachable") return { ...result, pages: kept(), down: rules.failed };
    return { ...result, pages: kept(), refused: true };
  }
  if (rules.response.status === 200) robots = parseRobots(rules.response.body);
  else if (rules.response.status >= 500) {
    const page = await http.open(home);
    const status = "failed" in page ? null : page.response.status;
    return { ...result, pages: kept(), ...(status && status >= 500 && status !== 503 ? { down: status } : { refused: true }) };
  }
  result.certificateEnds = rules.response.certificateEnds;
  result.robotsBlocked = !robotsAllow(robots, "googlebot", "/");
  if (!robotsAllow(robots, CHECK_AGENT, "/")) return { ...result, pages: kept(), notAllowed: true };

  // Typed without https, the address should still end up there.
  const plain = await http.get(new URL(`http://${home.hostname}/`));
  if ("response" in plain) {
    const { status, headers } = plain.response;
    result.noHttps = status === 200 || (status >= 300 && status < 400 && /^http:/i.test(headers.location ?? ""));
  }

  // The sitemap, for whether it's there and for pages that never got a visit.
  const seen = await candidates(rt.db, site, now);
  const listed: Candidate[] = [];
  const own = robots.sitemaps.map((s) => parseUrl(s, home)).filter((u): u is URL => !!u && u.protocol === "https:");
  let map = await http.open(own[0] ?? new URL("/sitemap.xml", home));
  let sitemap = "response" in map && map.response.status === 200 ? parseSitemap(map.response.body) : null;
  if ("response" in map && (map.response.status === 404 || map.response.status === 410)) result.noSitemap = true;
  if (sitemap?.index) {
    const next = sitemap.urls.map((u) => parseUrl(u)).find((u) => u?.protocol === "https:");
    map = next ? await http.open(next) : map;
    sitemap = next && "response" in map && map.response.status === 200 ? parseSitemap(map.response.body) : null;
  }
  if (sitemap && !sitemap.index) {
    for (const raw of sitemap.urls) {
      const u = parseUrl(raw);
      if (!u || !isOwnHost(site, u.hostname)) continue;
      const page = { host: u.hostname.replace(/^www\./, ""), path: normalizePath(u, false), visits: 0, landing: false };
      if (!seen.some((s) => pageKey(s) === pageKey(page))) listed.push(page);
    }
    // Where money is made first, then those that weren't opened for longest.
    listed.sort((a, b) => Number(MONEY.test(b.path)) - Number(MONEY.test(a.path)));
  }

  const age = (c: Candidate) => old.get(pageKey(c))?.at ?? 0;
  const turn = (list: Candidate[]) => list.map((c, i) => ({ c, i })).sort((a, b) => age(a.c) - age(b.c) || a.i - b.i).map((x) => x.c);
  const front: Candidate = seen.find((c) => c.path === "/" && c.host === site.domain) ?? { host: site.domain, path: "/", visits: 0, landing: false };
  const others = turn(seen.filter((c) => c !== front));
  const unseen = turn(listed.filter((c) => c.path !== "/")).slice(0, 2);
  const chosen = [front, ...others.slice(0, MAX_PAGES - 1 - unseen.length), ...unseen];

  for (const c of chosen) {
    if (!robotsAllow(robots, CHECK_AGENT, c.path)) continue;
    const url = parseUrl(`https://${c.host === site.domain ? home.hostname : c.host}${c.path}`);
    if (!url) continue;
    if (c.landing) url.search = TEST_TAG;
    const res = await http.open(url);
    if ("failed" in res && (res.failed === "limit" || res.failed === "private")) break;
    const page: PageResult = { at: now, host: c.host, path: c.path, visits: c.visits, status: "failed" in res ? (res.failed as PageResult["status"]) : res.response.status };
    if ("failed" in res) {
      // Sent to another website, such as a hosted checkout: fine, unless the tags are dropped on the way.
      if (res.failed === "other_host" && c.landing) page.tagsLost = !res.url.href.includes(TEST_TAG);
    } else {
      const { status, headers, body, truncated } = res.response;
      if (c === front && (status === 401 || status === 403 || status === 429 || status === 503)) return { ...result, pages: kept(), refused: true };
      if (c.landing && status < 400) page.tagsLost = !res.url.search.includes(TEST_TAG);
      if (status === 200 && /html/i.test(headers["content-type"] ?? "") && (headers["content-encoding"] ?? "identity") === "identity") {
        Object.assign(page, pageFacts(site, res.url, readPage(body, site.id, truncated), truncated, headers));
      }
    }
    old.delete(pageKey(c));
    result.pages.push(page);
    if (c === front && (page.status === "unreachable" || page.status === "certificate")) {
      result.down = page.status;
      break;
    }
  }
  result.pages.push(...kept());
  return result;
}

function pageFacts(site: Site, url: URL, f: PageFacts, truncated: boolean, headers: Record<string, string>): Partial<PageResult> {
  const out: Partial<PageResult> = {
    noindex: f.noindex || headerNoindex(headers["x-robots-tag"]),
    script: f.script || !truncated ? f.script : null,
    insecure: url.protocol === "https:" ? f.insecure : 0,
  };
  const canonical = f.canonical ? (parseUrl(f.canonical, url)) : null;
  if (canonical && !isOwnHost(site, canonical.hostname)) out.canonical = canonical.hostname.slice(0, 200);
  if (f.headRead) out.missing = [...(f.title ? [] : ["title"]), ...(f.description ? [] : ["description"]), ...(f.canonical ? [] : ["canonical"])];
  return out;
}

/** The problems in what was found. `broken`: pages that visitors' own browsers already reported. */
export function checkProblems(site: Site, r: CheckResult, broken: Set<string>, now: number): Found[] {
  const found: Found[] = [];
  const add = (kind: HealthKind, target: string, level: Found["level"], visits: number, detail: Record<string, unknown> = {}) => found.push({ kind, target, level, visits, revenue: 0, detail });
  if (r.down !== undefined) add("site_down", "", "high", 0, { status: r.down });
  else if (r.certificateEnds && r.certificateEnds < now + CERTIFICATE_MS) add("certificate", "", "high", 0, { ends: r.certificateEnds });
  if (r.noHttps) add("no_https", "", "medium", 0);
  if (r.robotsBlocked) add("robots_blocked", "", "high", 0);
  if (r.noSitemap) add("no_sitemap", "", "low", 0);

  // Only when the code is in the HTML of other pages: a tag manager or an app adds it later, which this can't see.
  const inHtml = r.pages.filter((p) => p.script).length;
  const without = r.pages.filter((p) => p.script === false && p.status === 200);
  // Paths are the same for a website's hosts everywhere in OpenRev, so a page counts once.
  const said = new Set<string>();
  const page = (kind: HealthKind, p: PageResult, level: Found["level"], detail: Record<string, unknown> = {}) => {
    const key = `${kind} ${p.path}`;
    if (said.has(key)) return;
    said.add(key);
    add(kind, p.path, level, p.visits, { host: p.host, ...detail });
  };
  for (const p of r.pages) {
    const dead = p.status === 404 || p.status === 410 || p.status === "too_many_redirects" || (typeof p.status === "number" && p.status >= 500 && p.status !== 503);
    if (dead && !broken.has(p.path)) page("broken_page", p, p.visits ? "high" : "medium", { status: p.status });
    if (p.tagsLost) page("tags_lost", p, "high");
    if (p.noindex && !PRIVATE.test(p.path)) page("noindex", p, p.path === "/" ? "high" : "medium");
    if (p.insecure) page("mixed_content", p, "medium", { count: p.insecure });
    if (p.canonical) page("canonical_away", p, "medium", { canonical: p.canonical });
    const missing = (p.missing ?? []).filter((m) => m !== "canonical" || !PRIVATE.test(p.path));
    if (missing.length && !p.noindex && !PRIVATE.test(p.path)) page("missing_tags", p, missing.includes("title") ? "medium" : "low", { missing });
  }
  // A page with visits has the code, wherever it comes from.
  if (inHtml >= 2 && inHtml > without.length) for (const p of without) if (!p.visits) page("no_script", p, MONEY.test(p.path) ? "high" : "medium");
  return found;
}
