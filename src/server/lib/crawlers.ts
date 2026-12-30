/**
 * Known crawlers, by the token in their user agent. AI crawlers don't run JavaScript, so the tracker never sees them;
 * the website's server reports their requests (POST /api/v1/crawls) and OpenRev counts them here.
 *
 * Categories:
 * - `ai_training`: collects pages to train AI models.
 * - `ai_search`: indexes pages for an AI search or answer engine.
 * - `ai_user`: fetches a page because a person asked an AI assistant about it, the closest thing to a visit.
 * - `search`: classic search engines, for comparison.
 *
 * Sources: each operator's published crawler documentation. Anyone can copy a user agent, so where the operator says which
 * addresses its crawler uses, OpenRev can compare (CRAWLER_LISTS, services/crawler-lists.ts).
 */

export const CRAWLER_CATEGORIES = ["ai_training", "ai_search", "ai_user", "search"] as const;
export type CrawlerCategory = (typeof CRAWLER_CATEGORIES)[number];

export interface Crawler {
  /** The user agent token, also the name stored and shown. */
  name: string;
  operator: string;
  category: CrawlerCategory;
  /** The addresses it comes from, if the operator publishes them. Without this it can't be checked. */
  list?: CrawlerListId;
  /** It can also come from other addresses: one on the list is real, and any other says nothing. */
  partial?: boolean;
}

/**
 * The lists of addresses that operators publish, and the page of theirs that says so (looked up in December 2026). All
 * have the same form: {"prefixes": [{"ipv4Prefix": "192.0.2.0/24"}, {"ipv6Prefix": "2001:db8::/32"}]}. OpenRev asks for
 * these addresses only, and follows no redirect. Add one only from the operator's own documentation: with a list that
 * isn't complete, a real crawler looks fake (or set `partial`).
 *
 * Without a list, and so without a check:
 * - Meta has no file, only a whois lookup of its network: https://developers.facebook.com/docs/sharing/webmasters/web-crawlers
 * - Mistral has files for its other two crawlers, but none for MistralAI-Training: https://docs.mistral.ai/robots
 * - Yandex says it doesn't disclose its addresses: https://yandex.com/support/webmaster/en/robot-workings/check-yandex-robots.html
 * - For anthropic-ai, Bytespider, cohere-ai, AI2Bot, Diffbot, YouBot, Timpibot and Baiduspider, no list of the operator
 *   was found.
 */
export const CRAWLER_LISTS = {
  // https://developers.openai.com/api/docs/bots
  gptbot: "https://openai.com/gptbot.json",
  "oai-searchbot": "https://openai.com/searchbot.json",
  "chatgpt-user": "https://openai.com/chatgpt-user.json",
  // https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler
  // It says that a crawler from one of these is Anthropic's. It doesn't say that what Claude opens for a person only
  // comes from there, so for Claude-User it's `partial`.
  anthropic: "https://claude.com/crawling/bots.json",
  // https://docs.perplexity.ai/docs/resources/perplexity-crawlers
  perplexitybot: "https://www.perplexity.ai/perplexitybot.json",
  "perplexity-user": "https://www.perplexity.ai/perplexity-user.json",
  // https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests (Googlebot and
  // Google-CloudVertexBot are both "common crawlers")
  google: "https://developers.google.com/static/crawling/ipranges/common-crawlers.json",
  // https://docs.mistral.ai/robots
  "mistralai-user": "https://mistral.ai/mistralai-user-ips.json",
  "mistralai-index": "https://mistral.ai/mistralai-index-ips.json",
  // https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot and .../duckduckbot
  duckassistbot: "https://duckduckgo.com/duckassistbot.json",
  duckduckbot: "https://duckduckgo.com/duckduckbot.json",
  // https://developer.amazon.com/amazonbot
  amazonbot: "https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json",
  "amzn-searchbot": "https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json",
  "amzn-user": "https://amzndevresources.com/amazonbot/amznuser-ip-addresses.json",
  // https://commoncrawl.org/faq
  ccbot: "https://index.commoncrawl.org/ccbot.json",
  // https://www.bing.com/webmasters/help/how-to-verify-bingbot-3905dc26
  bingbot: "https://www.bing.com/toolbox/bingbot.json",
  // https://support.apple.com/en-us/119829
  applebot: "https://search.developer.apple.com/applebot.json",
} as const;
export type CrawlerListId = keyof typeof CRAWLER_LISTS;

export const CRAWLERS: Crawler[] = [
  { name: "GPTBot", operator: "OpenAI", category: "ai_training", list: "gptbot" },
  { name: "OAI-SearchBot", operator: "OpenAI", category: "ai_search", list: "oai-searchbot" },
  { name: "ChatGPT-User", operator: "OpenAI", category: "ai_user", list: "chatgpt-user" },
  { name: "ClaudeBot", operator: "Anthropic", category: "ai_training", list: "anthropic" },
  { name: "Claude-SearchBot", operator: "Anthropic", category: "ai_search", list: "anthropic" },
  { name: "Claude-User", operator: "Anthropic", category: "ai_user", list: "anthropic", partial: true },
  { name: "anthropic-ai", operator: "Anthropic", category: "ai_training" },
  { name: "PerplexityBot", operator: "Perplexity", category: "ai_search", list: "perplexitybot" },
  { name: "Perplexity-User", operator: "Perplexity", category: "ai_user", list: "perplexity-user" },
  { name: "Google-CloudVertexBot", operator: "Google", category: "ai_user", list: "google" },
  { name: "meta-externalagent", operator: "Meta", category: "ai_training" },
  { name: "meta-externalfetcher", operator: "Meta", category: "ai_user" },
  { name: "meta-webindexer", operator: "Meta", category: "ai_search" },
  { name: "MistralAI-Training", operator: "Mistral", category: "ai_training" },
  { name: "MistralAI-Index", operator: "Mistral", category: "ai_search", list: "mistralai-index" },
  { name: "MistralAI-User", operator: "Mistral", category: "ai_user", list: "mistralai-user" },
  { name: "DuckAssistBot", operator: "DuckDuckGo", category: "ai_search", list: "duckassistbot" },
  { name: "Amazonbot", operator: "Amazon", category: "ai_training", list: "amazonbot" },
  { name: "Amzn-SearchBot", operator: "Amazon", category: "ai_search", list: "amzn-searchbot" },
  { name: "Amzn-User", operator: "Amazon", category: "ai_user", list: "amzn-user" },
  { name: "Bytespider", operator: "ByteDance", category: "ai_training" },
  { name: "CCBot", operator: "Common Crawl", category: "ai_training", list: "ccbot" },
  { name: "cohere-ai", operator: "Cohere", category: "ai_training" },
  { name: "AI2Bot", operator: "Allen Institute for AI", category: "ai_training" },
  { name: "Diffbot", operator: "Diffbot", category: "ai_training" },
  { name: "YouBot", operator: "You.com", category: "ai_search" },
  { name: "Timpibot", operator: "Timpi", category: "ai_training" },
  { name: "Googlebot", operator: "Google", category: "search", list: "google" },
  { name: "bingbot", operator: "Microsoft", category: "search", list: "bingbot" },
  { name: "Applebot", operator: "Apple", category: "search", list: "applebot" },
  { name: "DuckDuckBot", operator: "DuckDuckGo", category: "search", list: "duckduckbot" },
  { name: "YandexBot", operator: "Yandex", category: "search" },
  { name: "Baiduspider", operator: "Baidu", category: "search" },
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Longer names first, so "Claude-SearchBot" wins over a shorter token it contains.
const ORDERED = [...CRAWLERS].sort((a, b) => b.name.length - a.name.length);
// A name is a whole token: "Googlebot-Image" counts as Googlebot, "NotGooglebot" doesn't.
const MATCHERS = ORDERED.map((c) => ({ crawler: c, re: new RegExp(`(?:^|[^a-z0-9])${escape(c.name)}(?:[^a-z0-9]|$)`, "i") }));

/** The crawler a user agent belongs to, or null. */
export function matchCrawler(userAgent: string | null | undefined): Crawler | null {
  if (!userAgent) return null;
  for (const m of MATCHERS) if (m.re.test(userAgent)) return m.crawler;
  return null;
}

export function crawlerByName(name: string): Crawler | null {
  return CRAWLERS.find((c) => c.name === name) ?? null;
}

/**
 * One case-insensitive regular expression (source) matching every known crawler, for server middleware to decide
 * which requests to report. OpenRev matches the user agent again, so a loose pre-filter does no harm.
 */
export const CRAWLER_PATTERN = ORDERED.map((c) => escape(c.name)).join("|");
