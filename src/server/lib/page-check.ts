/**
 * Reads what Site Health needs from a page's HTML and from robots.txt. Both come from outside and can be anything, so
 * this goes through them once, from start to end, without regular expressions that could take very long.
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

export function readPage(html: string, siteId: string, truncated: boolean): PageFacts {
  const facts: PageFacts = { headRead: !truncated, title: false, description: false, canonical: null, noindex: false, script: false, insecure: 0 };
  // Only A to Z: other letters can change length, and the positions have to match.
  const lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const http = (v: string | undefined) => !!v && v.trim().toLowerCase().startsWith("http://");
  /** Where a tag ends: a ">" inside quotes doesn't end it. After a quote that never closes, quotes aren't looked at any more. */
  let quotes = true;
  const tagEnd = (from: number): number => {
    if (quotes) {
      let open = "";
      const stop = Math.min(html.length, from + MAX_TAG);
      for (let k = from; k < stop; k++) {
        const c = html[k];
        if (open) open = c === open ? "" : open;
        else if (c === ">") return k;
        else if ((c === '"' || c === "'") && html[k - 1] === "=") open = c;
      }
      quotes = false;
    }
    return html.indexOf(">", from);
  };
  let i = 0;
  while ((i = lower.indexOf("<", i)) >= 0) {
    if (lower.startsWith("<!--", i)) {
      const end = lower.indexOf("-->", i + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const end = tagEnd(i);
    if (end < 0) break;
    const name = /^\/?[a-z][a-z0-9]{0,20}/.exec(lower.slice(i + 1, i + 24))?.[0] ?? "";
    const tag = html.slice(i + 1 + name.length, Math.min(end, i + MAX_TAG));
    i = end + 1;
    if (name === "/head" || name === "body") facts.headRead = true;
    if (name === "title" && !facts.title) {
      const close = lower.indexOf("</title", i);
      facts.title = !!html.slice(i, close < 0 ? i + 1000 : close).trim();
    } else if (name === "meta") {
      const a = attributes(tag);
      const key = (a.get("name") ?? "").toLowerCase();
      const content = (a.get("content") ?? "").trim();
      if (key === "description" && content) facts.description = true;
      if ((key === "robots" || key === "googlebot") && noindex(content)) facts.noindex = true;
    } else if (name === "link") {
      const a = attributes(tag);
      const rel = (a.get("rel") ?? "").toLowerCase().split(/\s+/);
      if (rel.includes("canonical")) facts.canonical ??= a.get("href") || null;
      if (rel.includes("stylesheet") && http(a.get("href"))) facts.insecure++;
    } else if (name === "script" || name === "iframe" || name === "img") {
      const a = attributes(tag);
      if (http(a.get("src"))) facts.insecure++;
      if (name === "script" && a.get("data-website-id") === siteId) facts.script = true;
      if (name === "script") {
        // Tag managers and frameworks add the script from code: the website's id is in there.
        const close = lower.indexOf("</script", i);
        const stop = close < 0 ? html.length : close;
        if (html.slice(i, stop).includes(siteId)) facts.script = true;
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
}
export interface Robots {
  groups: { agents: string[]; rules: Rule[] }[];
  sitemaps: string[];
  /** More rules than any website needs: it isn't followed, and so nothing is opened. */
  tooMany?: boolean;
}

const MAX_RULES = 2000;

/** A rule with few enough wildcards to be quick. A shorter one covers more, so that's only right for what's forbidden. */
function ruleOf(allow: boolean, path: string): Rule | null {
  const stars = path.replace(/\*{2,}/g, "*").split("*");
  if (stars.length <= 11 && path.length <= 300) return { allow, path: comparable(stars.join("*")) };
  return allow ? null : { allow, path: comparable(stars.slice(0, 11).join("*").slice(0, 300).replace(/%[^%]?$/, "")) };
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
      if (rule && ++rules > MAX_RULES) return { ...out, tooMany: true };
      if (rule) group!.rules.push(rule);
    }
  }
  return out;
}

/** `*` matches anything and `$` ends the address. Goes over both once, so no rule can make it slow. */
function matches(rule: string, path: string): boolean {
  const end = rule.endsWith("$");
  const parts = (end ? rule.slice(0, -1) : rule).split("*");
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

/** Whether robots.txt lets a crawler open a path: its own group's rules or else those for everyone; the longest rule wins. */
export function robotsAllow(robots: Robots, agent: string, address: string): boolean {
  const path = comparable(address);
  const named = robots.groups.filter((g) => g.agents.includes(agent.toLowerCase()));
  const rules = (named.length ? named : robots.groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
  let best: Rule | null = null;
  for (const r of rules) {
    if (!matches(r.path, path)) continue;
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
