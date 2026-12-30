/**
 * Reads what Site Health needs from a page's HTML and from robots.txt. Both come from outside and can be anything, so
 * this goes through them once, from start to end, without regular expressions that could take very long. It also has to
 * be quick: Cloudflare's Free plan gives a scheduled run 10 ms of computing.
 */

export interface PageFacts {
  /** False when the page was cut off before its head ended: what's missing may just not have been read. */
  headRead: boolean;
  title: boolean;
  description: boolean;
  canonical: string | null;
  noindex: boolean;
  /** This website's tracking code. */
  script: boolean;
  /** Scripts, styles, frames and images that an https page loads over http. */
  insecure: number;
}

const MAX_TAG = 8_000;

function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of tag.matchAll(/([a-zA-Z][\w:-]{0,60})(?:\s{0,20}=\s{0,20}("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) {
    const name = m[1].toLowerCase();
    if (!out.has(name)) out.set(name, (m[2] ?? "").replace(/^["']|["']$/g, "").replace(/&amp;/g, "&"));
  }
  return out;
}

/** Finds a text from a place on, and remembers where, so that asking again from a bit further costs nothing. */
function finder(html: string, what: string): (from: number) => number {
  let at = -2;
  return (from) => {
    if (at !== -1 && at < from) at = html.indexOf(what, from);
    return at;
  };
}

/** The tags that say something, by their first letter: / b i l m s t. */
const TAG = /^(?:\/head|body|iframe|img|link|meta|script|title)(?![a-z0-9])/i;
/** What can still matter after the head. Without any of it, the body needn't be gone through tag by tag. */
const IN_BODY = /<(?:meta|link)(?![a-z0-9])|src\s{0,20}=\s{0,20}["']?\s{0,20}http:\/\//gi;
const TITLE = /<title(?![a-z0-9])/gi;
const FIRST = new Set([..."/bilmstBILMST"].map((c) => c.charCodeAt(0)));

export function readPage(html: string, siteId: string, truncated: boolean): PageFacts {
  const facts: PageFacts = { headRead: !truncated, title: false, description: false, canonical: null, noindex: false, script: false, insecure: 0 };
  const http = (v: string | undefined) => !!v && v.trim().toLowerCase().startsWith("http://");
  const [close, double, single, id] = [finder(html, ">"), finder(html, '="'), finder(html, "='"), finder(html, siteId)];
  /** Where a tag ends: a ">" inside quotes doesn't end it. After a quote that never closes, quotes aren't looked at any more. */
  let quotes = true;
  const tagEnd = (from: number): number => {
    for (let k = from; quotes; ) {
      const [end, d, s] = [close(k), double(k), single(k)];
      const q = d < 0 || (s >= 0 && s < d) ? s : d;
      if (end >= 0 && end - from < MAX_TAG && (q < 0 || q > end)) return end;
      const shut = q < 0 || q - from >= MAX_TAG ? -1 : html.indexOf(html[q + 1], q + 2);
      if (shut < 0 || shut - from >= MAX_TAG) quotes = false;
      else k = shut + 1;
    }
    return html.indexOf(">", from);
  };
  const next = (what: RegExp, from: number): number => {
    what.lastIndex = from;
    return what.exec(html)?.index ?? -1;
  };
  const matters = (from: number) => next(IN_BODY, from) >= 0 || (!facts.script && id(from) >= 0) || (!facts.title && next(TITLE, from) >= 0);
  let body = false;
  const [endTitle, endScript] = [/<\/title/gi, /<\/script/gi];
  let i = 0;
  while ((i = html.indexOf("<", i)) >= 0) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const end = tagEnd(i);
    if (end < 0) break;
    const name = FIRST.has(html.charCodeAt(i + 1)) ? (TAG.exec(html.slice(i + 1, i + 9))?.[0] ?? "").toLowerCase() : "";
    const start = i + 1 + name.length;
    i = end + 1;
    if (!name) continue;
    // Its attributes are only taken apart when what matters can be in them.
    const tag = html.slice(start, Math.min(end, start - 1 - name.length + MAX_TAG));
    if (name === "/head" || name === "body") {
      facts.headRead = true;
      if (!body && !matters(i)) break;
      body = true;
    }
    else if (name === "title") {
      if (facts.title) continue;
      const stop = next(endTitle, i);
      facts.title = !!html.slice(i, stop < 0 ? i + 1000 : stop).trim();
    } else if (name === "meta") {
      if (!/description|robots|googlebot/i.test(tag)) continue;
      const a = attributes(tag);
      const key = (a.get("name") ?? "").toLowerCase();
      const content = (a.get("content") ?? "").trim();
      if (key === "description" && content) facts.description = true;
      if ((key === "robots" || key === "googlebot") && noindex(content)) facts.noindex = true;
    } else if (name === "link") {
      if (!/canonical|http:/i.test(tag)) continue;
      const a = attributes(tag);
      const rel = (a.get("rel") ?? "").toLowerCase().split(/\s+/);
      if (rel.includes("canonical")) facts.canonical ??= a.get("href") || null;
      if (rel.includes("stylesheet") && http(a.get("href"))) facts.insecure++;
    } else {
      if (/http:/i.test(tag) || (name === "script" && tag.includes(siteId))) {
        const a = attributes(tag);
        if (http(a.get("src"))) facts.insecure++;
        if (name === "script" && a.get("data-website-id") === siteId) facts.script = true;
      }
      if (name === "script") {
        // Tag managers and frameworks add the script from code: the website's id is in there.
        const shut = next(endScript, i);
        const stop = shut < 0 ? html.length : shut;
        const at = id(i);
        if (at >= 0 && at + siteId.length <= stop) facts.script = true;
        i = stop;
      }
    }
  }
  return facts;
}

const noindex = (v: string) => v.toLowerCase().split(/[\s,]+/).some((x) => x === "noindex" || x === "none");

/** An X-Robots-Tag header can name a crawler ("googlebot: noindex"); only the ones for everyone or Google count. */
export function headerNoindex(header: string | undefined): boolean {
  if (!header) return false;
  let who = "";
  for (const part of header.toLowerCase().split(",")) {
    const m = /^\s*([a-z-]+)\s*:\s*(.*)$/.exec(part.slice(0, 200));
    if (m && !m[1].startsWith("max-") && m[1] !== "unavailable_after") who = m[1];
    if ((!who || who === "googlebot") && noindex(m ? m[2] : part)) return true;
  }
  return false;
}

interface Rule {
  allow: boolean;
  path: string;
  /** What's between the wildcards. */
  parts: string[];
  /** It ends with $: nothing may come after it. */
  end: boolean;
}
export interface Robots {
  groups: { agents: string[]; rules: Rule[] }[];
  sitemaps: string[];
  /** More rules than any website needs: it isn't followed, and so nothing is opened. */
  tooMany?: boolean;
}

const MAX_RULES = 2000;
/** Wildcards in all rules together: each can take a walk through the whole address. */
const MAX_STARS = 1000;

/** A rule with few enough wildcards to be quick. A shorter one covers more, so that's only right for what's forbidden. */
function ruleOf(allow: boolean, path: string): Rule | null {
  const stars = path.replace(/\*{2,}/g, "*").split("*");
  if (stars.length <= 11 && path.length <= 300) return rule(allow, comparable(stars.join("*")));
  return allow ? null : rule(allow, comparable(stars.slice(0, 11).join("*").slice(0, 300).replace(/%[^%]?$/, "")));
}

function rule(allow: boolean, path: string): Rule {
  const end = path.endsWith("$");
  return { allow, path, end, parts: (end ? path.slice(0, -1) : path).split("*") };
}

/** The same address can be written in several ways: letters that needn't be encoded aren't, and others are. */
function comparable(path: string): string {
  return path
    .replace(/[^\x00-\x7f]+/g, (m) => {
      try {
        return encodeURIComponent(m);
      } catch {
        return m;
      }
    })
    .replace(/%([0-9a-f]{2})/gi, (m, hex: string) => {
      const c = String.fromCharCode(parseInt(hex, 16));
      return /[\w.~-]/.test(c) ? c : m.toUpperCase();
    });
}

export function parseRobots(text: string): Robots {
  const out: Robots = { groups: [], sitemaps: [] };
  let group: Robots["groups"][number] | null = null;
  let naming = false;
  let rules = 0;
  let stars = 0;
  for (const raw of text.split(/\r?\n|\r/).slice(0, 5000)) {
    const line = raw.split("#", 1)[0];
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim().slice(0, 1000);
    if (key === "sitemap") {
      if (value) out.sitemaps.push(value);
    } else if (key === "user-agent") {
      if (!naming || !group) out.groups.push((group = { agents: [], rules: [] }));
      group.agents.push(value.toLowerCase());
      naming = true;
    } else if (key === "allow" || key === "disallow") {
      naming = false;
      const rule = group && value ? ruleOf(key === "allow", value) : null;
      if (rule && (++rules > MAX_RULES || (stars += rule.parts.length - 1) > MAX_STARS)) return { ...out, tooMany: true };
      if (rule) group!.rules.push(rule);
    }
  }
  return out;
}

/** `*` matches anything and `$` ends the address. Goes over both once, so no rule can make it slow. */
function matches({ parts, end }: Rule, path: string): boolean {
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    if (end && i === parts.length - 1) return path.length - parts[i].length >= at && path.endsWith(parts[i]);
    const found = path.indexOf(parts[i], at);
    if (found < 0) return false;
    at = found + parts[i].length;
  }
  return !end || at === path.length;
}

/** A crawler's rules, kept, since a look asks for many addresses. */
const rulesOf = new WeakMap<Robots, Map<string, Rule[]>>();
function rulesFor(robots: Robots, agent: string): Rule[] {
  let known = rulesOf.get(robots);
  if (!known) rulesOf.set(robots, (known = new Map()));
  let rules = known.get(agent);
  if (!rules) {
    const named = robots.groups.filter((g) => g.agents.includes(agent));
    known.set(agent, (rules = (named.length ? named : robots.groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules)));
  }
  return rules;
}

/** What robots.txt says to one crawler, short enough to keep. Of a longer one, only whether it may open `path`. */
export function rulesToKeep(robots: Robots, agent: string, path: string): string {
  if (robots.tooMany) return "User-agent: *\nDisallow: /";
  const lines = rulesFor(robots, agent.toLowerCase()).map((r) => `${r.allow ? "Allow" : "Disallow"}: ${r.path}`);
  const text = ["User-agent: *", ...lines].join("\n");
  if (text.length <= 4000) return text;
  // A `*` in a rule would open other pages too.
  const open = path.includes("*") ? [] : [path, `${path}/`].filter((p) => robotsAllow(robots, agent, p));
  return ["User-agent: *", "Disallow: /", ...open.map((p) => `Allow: ${p}$`)].join("\n");
}

/** Whether robots.txt lets a crawler open a path: its own group's rules or else those for everyone; the longest rule wins. */
export function robotsAllow(robots: Robots, agent: string, address: string): boolean {
  const path = comparable(address);
  const rules = rulesFor(robots, agent.toLowerCase());
  let best: Rule | null = null;
  for (const r of rules) {
    if (!matches(r, path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best?.allow ?? true;
}

/** Addresses in a sitemap, or null when it isn't one. `index`: they are other sitemaps. */
export function parseSitemap(xml: string, max = 2000): { index: boolean; urls: string[] } | null {
  const index = xml.includes("<sitemapindex");
  if (!index && !xml.includes("<urlset")) return null;
  const urls: string[] = [];
  let i = 0;
  while (urls.length < max && (i = xml.indexOf("<loc>", i)) >= 0) {
    const end = xml.indexOf("</loc>", i);
    if (end < 0) break;
    const url = xml.slice(i + 5, Math.min(end, i + 2005)).replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, "").replace(/&amp;/g, "&").trim();
    if (url) urls.push(url);
    i = end;
  }
  return { index, urls };
}
