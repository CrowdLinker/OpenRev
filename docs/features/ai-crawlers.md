# AI crawlers

See which AI crawlers read your website, which pages they read, and what the visits from AI assistants are worth. The
**Crawlers** page shows requests from AI training crawlers (GPTBot, ClaudeBot…), AI search crawlers, AI assistants
fetching a page for someone (ChatGPT-User, Claude-User…) and, for comparison, search engines. Next to them are the
visitors and revenue that came from ChatGPT, Claude, Perplexity and other assistants (the AI channel).

## What AI reads, and what it brings you

One table puts it together, with a row for each page: how often AI read it, how many visitors AI assistants sent to it,
how many of them bought, and the revenue. It answers two questions:

- **Which pages does AI read without sending anyone?** Choose **Read, no visitors**.
- **Which pages earn from AI?** Click **Revenue** to sort by it. Every column sorts.

![The Crawlers page with the table of AI reads, visitors, buyers and revenue per page](../assets/screenshots/ai-pages.png)

![The same table on a phone](../assets/screenshots/ai-pages-phone.png)

What the columns mean:

- **AI reads** are the requests of AI crawlers and assistants. On a wide screen you also see them apart: **Training**,
  **AI search** and **For a person**, when an assistant fetched the page because someone asked about it. Search engines
  aren't in it, and neither are files such as `robots.txt`, sitemaps, images and PDFs.
  Requests that [aren't real](#real-or-fake) aren't either.
- **Visitors** are people who came from an assistant and started their visit on this page. Clicks on
  [ChatGPT ads](../tracking/channels.md#chatgpt-ads) aren't among them: those are paid.
- **Buyers** are those of them who bought for the first time. **Revenue** is everything those visits brought in, less
  refunds, by your [attribution model](../revenue/README.md). Members who can't see revenue have neither column.

Reads and visits meet on the page's path. Both are stored without the query string and the slash at the end, and
`/Pricing` and `/pricing` are one row. Language folders stay apart, because `/de/pricing` is another page than
`/pricing`. If your website uses paths such as `/#/pricing`, your server only sees what's before the `#`, so all reads
are on that page.

Without the set-up below, the table still shows the visitors and the money. Only the reads are missing.

On a very busy website, or when old visits were [deleted](../self-hosting/busy-websites.md), the table can start later
than the period you chose. It says so, and all its columns start on the same day.

## Why your server reports them

Crawlers don't run JavaScript, so the tracking script never sees them. Your website's server does: it receives every
request with its user agent. A few lines of server code (a Next.js proxy, a Cloudflare Worker, an Express middleware)
send the crawler requests to OpenRev in the background, without slowing the page down.

They can also send the address each request came from. Then OpenRev can tell
[real crawlers from fake ones](#real-or-fake).

## Set up

1. Create a website API key in **Settings → API & MCP** and add it to your website's server as an environment variable,
   `OPENREV_API_KEY`. The key can also send payments and goals, so keep it on the server.
2. Add the code for your platform below, replacing `https://analytics.example.com` with your OpenRev address. The
   **Crawlers** page shows the same code with your address filled in.

Each example only reports requests whose user agent matches a known crawler. `CRAWLERS` lists them: copy the full
expression from the setup panel on the Crawlers page, or from the `pattern` field of
[`GET /analytics/crawlers`](../api/README.md#get-analyticscrawlers). The short version below is enough to start. OpenRev
checks the user agent again and ignores anything it doesn't recognize, so a loose filter does no harm.

```js
const CRAWLERS = /GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-SearchBot|Claude-User|PerplexityBot|Perplexity-User|Google-CloudVertexBot|meta-externalagent|meta-webindexer|MistralAI-|Bytespider|CCBot|Amazonbot|Amzn-|Googlebot|bingbot|Applebot/i;
```

### Next.js

`proxy.ts` next to your `app` folder (Next.js 16). On Next.js 15 or earlier, name the file `middleware.ts` and the
function `middleware`.

```ts
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";

const CRAWLERS = /GPTBot|ClaudeBot|ChatGPT-User|Claude-User|PerplexityBot|Googlebot|bingbot/i; // the full list above
const OPENREV_API_KEY = process.env.OPENREV_API_KEY;

export function proxy(req: NextRequest, event: NextFetchEvent) {
  const ua = req.headers.get("user-agent") ?? "";
  if (OPENREV_API_KEY && CRAWLERS.test(ua)) {
    event.waitUntil(
      fetch("https://analytics.example.com/api/v1/crawls", {
        method: "POST",
        headers: { Authorization: `Bearer ${OPENREV_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path: new URL(req.url).pathname, user_agent: ua, ip: req.headers.get("x-real-ip") }),
      }).catch(() => {}),
    );
  }
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
```

The matcher leaves out Next.js's own assets but keeps `robots.txt` and `sitemap.xml`, which crawlers read first. `x-real-ip` is
right on Vercel. Elsewhere, [check which address you send](#send-the-right-address).

If you added this code before and use `i18n` or `basePath` in your Next.js settings, change `req.nextUrl.pathname` to
`new URL(req.url).pathname`. The old way leaves the language folder out, so `/de/pricing` counted as `/pricing`.

### Cloudflare Workers

A Worker in front of your site, with `OPENREV_API_KEY` as a secret (`npx wrangler secret put OPENREV_API_KEY`). On
Cloudflare Pages, put the same check in `functions/_middleware.js`: `export async function onRequest(context)`, with
`context.request`, `context.env` and `context.waitUntil`, and `return context.next()` at the end.

```js
const CRAWLERS = /GPTBot|ClaudeBot|ChatGPT-User|Claude-User|PerplexityBot|Googlebot|bingbot/i; // the full list above

export default {
  async fetch(request, env, ctx) {
    const ua = request.headers.get("user-agent") || "";
    if (env.OPENREV_API_KEY && CRAWLERS.test(ua)) {
      ctx.waitUntil(
        fetch("https://analytics.example.com/api/v1/crawls", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.OPENREV_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ path: new URL(request.url).pathname, user_agent: ua, ip: request.headers.get("cf-connecting-ip") }),
        }).catch(() => {}),
      );
    }
    return fetch(request);
  },
};
```

`cf-connecting-ip` is set by Cloudflare itself, so it's the right address.

### Express and other Node.js servers

Before your routes. Node.js 18 or later has `fetch` built in.

```js
const CRAWLERS = /GPTBot|ClaudeBot|ChatGPT-User|Claude-User|PerplexityBot|Googlebot|bingbot/i; // the full list above
const OPENREV_API_KEY = process.env.OPENREV_API_KEY;

app.use((req, res, next) => {
  const ua = req.get("user-agent") || "";
  if (OPENREV_API_KEY && CRAWLERS.test(ua)) {
    fetch("https://analytics.example.com/api/v1/crawls", {
      method: "POST",
      headers: { Authorization: `Bearer ${OPENREV_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: req.path, user_agent: ua, ip: req.ip }),
    }).catch(() => {});
  }
  next();
});
```

Behind a proxy, `req.ip` needs Express's `trust proxy` setting ([more](#send-the-right-address)). In plain Node.js, without
a proxy, it's `req.socket.remoteAddress`.

### Access logs

Any other server (nginx, Apache, Caddy, a CDN's log export) can send its logs in batches of up to 1,000 requests, with
the time of each one:

```bash
curl -X POST https://analytics.example.com/api/v1/crawls \
  -H "Authorization: Bearer $OPENREV_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"hits": [
    {"path": "/pricing", "user_agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)", "timestamp": "2026-10-26T09:12:00Z", "ip": "203.0.113.7"},
    {"path": "/blog/launch", "user_agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ClaudeBot/1.0; +claudebot@anthropic.com"}
  ]}'
```

The [openrev CLI](../guides/cli.md) does it for you: `npx openrev-cli crawls send /var/log/nginx/access.log.1` reads a
log in the default "combined" format (nginx and Apache) and sends its crawler requests. Run it once a day on the
previous day's log: sending the same log twice counts its requests twice. Add `--ip` to send the addresses too, if your
log has [the right ones](#send-the-right-address).

Without Node.js packages, this script does the same:

```js
// node send-crawls.mjs /var/log/nginx/access.log.1
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const OPENREV = "https://analytics.example.com";
const CRAWLERS = /GPTBot|ClaudeBot|ChatGPT-User|Claude-User|PerplexityBot|Googlebot|bingbot/i; // the full list above
// 1.2.3.4 - - [26/Oct/2026:09:12:00 +0000] "GET /pricing HTTP/1.1" 200 5120 "-" "Mozilla/5.0 (compatible; GPTBot/1.2)"
const LINE = /^(\S+) \S+ \S+ \[([^\]]+)\] "(?:GET|HEAD) ([^\s"]+)(?: [^"]*)?" \d{3} \S+ "[^"]*" "([^"]*)"/;

const send = async (hits) => {
  const res = await fetch(`${OPENREV}/api/v1/crawls`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENREV_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ hits }),
  });
  if (!res.ok) throw new Error(`OpenRev answered ${res.status}: ${await res.text()}`);
};

let batch = [];
let sent = 0;
for await (const line of createInterface({ input: createReadStream(process.argv[2]) })) {
  const m = LINE.exec(line);
  if (!m || !CRAWLERS.test(m[4])) continue;
  // "26/Oct/2026:09:12:00 +0000" → "26 Oct 2026 09:12:00 +0000"
  const timestamp = Date.parse(m[2].replace(":", " ").replaceAll("/", " "));
  // Leave ip out if your log has the address of a proxy.
  batch.push({ path: m[3], user_agent: m[4], timestamp, ip: m[1] });
  if (batch.length === 1000) {
    await send(batch);
    sent += batch.length;
    batch = [];
  }
}
if (batch.length) await send(batch);
console.log(`Sent ${sent + batch.length} crawler requests`);
```

## Real or fake

Anyone can send a request that says it's GPTBot. Some operators publish the addresses their crawlers use. If your server
sends the address of each request as `ip` (IPv4 or IPv6), OpenRev compares the two:

| | When | Counted |
| --- | --- | --- |
| Real | The address is on the operator's list | Yes |
| Not real | The operator has a list, the address isn't on it, and your website had a real crawler that day or in the 7 days before | Apart, under **Not real**, and in no other number |
| Unknown | No address was sent, the operator has no list, or OpenRev can't tell | Yes, as before |

The 7 days are there because a server behind a CDN often sends the CDN's address: then no crawler is ever real, and
OpenRev calls none fake. The first real one shows that your addresses are right.

So nothing changes for a website that doesn't send addresses. OpenRev uses the address for this comparison only. It
doesn't store it.

OpenRev fetches the lists once a day in the background, from these addresses only. It contacts none of them before a
website of yours sends the first address. The lists are there some minutes later, and until then requests are unknown.

| Crawler | The operator's list |
| --- | --- |
| GPTBot | <https://openai.com/gptbot.json> |
| OAI-SearchBot | <https://openai.com/searchbot.json> |
| ChatGPT-User | <https://openai.com/chatgpt-user.json> |
| ClaudeBot, Claude-SearchBot, Claude-User | <https://claude.com/crawling/bots.json> |
| PerplexityBot | <https://www.perplexity.ai/perplexitybot.json> |
| Perplexity-User | <https://www.perplexity.ai/perplexity-user.json> |
| Googlebot, Google-CloudVertexBot | <https://developers.google.com/static/crawling/ipranges/common-crawlers.json> |
| MistralAI-User | <https://mistral.ai/mistralai-user-ips.json> |
| MistralAI-Index | <https://mistral.ai/mistralai-index-ips.json> |
| DuckAssistBot | <https://duckduckgo.com/duckassistbot.json> |
| DuckDuckBot | <https://duckduckgo.com/duckduckbot.json> |
| Amazonbot | <https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json> |
| Amzn-SearchBot | <https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json> |
| Amzn-User | <https://amzndevresources.com/amazonbot/amznuser-ip-addresses.json> |
| CCBot | <https://index.commoncrawl.org/ccbot.json> |
| bingbot | <https://www.bing.com/toolbox/bingbot.json> |
| Applebot | <https://search.developer.apple.com/applebot.json> |

- The other crawlers can't be checked, because no list of their operator is known: anthropic-ai, meta-externalagent,
  meta-externalfetcher, meta-webindexer, MistralAI-Training, Bytespider, cohere-ai, AI2Bot, Diffbot, YouBot, Timpibot, YandexBot and Baiduspider. That doesn't
  make them fake.
- Claude-User can be real, but is never called fake: Anthropic doesn't say that its list has every address for it.
- If a list can't be fetched, or it's empty or has a range that's far too wide, OpenRev keeps the one it has and tries again every hour. When a list and a request are more
  than 7 days apart, an address that isn't on the list is unknown, not fake. That's also so for old logs.
- Requests from before you sent addresses stay as they are.

### Send the right address

The address has to be the crawler's. If a proxy, load balancer or CDN is in front of your server, the connection comes
from there, and with that address OpenRev **can't tell real from fake**. If you aren't sure, leave `ip` out.

| Your server | Where the crawler's address is |
| --- | --- |
| Cloudflare in front, with any server behind it | The `CF-Connecting-IP` header |
| Vercel | The `x-real-ip` header. With Cloudflare in front of Vercel, `CF-Connecting-IP` |
| Next.js behind your own nginx | `x-real-ip`, once nginx sets it: `proxy_set_header X-Real-IP $remote_addr;` |
| Express behind one proxy | `req.ip`, with `app.set("trust proxy", 1)`. The number is how many proxies there are |
| nginx logs behind a proxy | The first field, once you set `set_real_ip_from` (your proxy's addresses) and `real_ip_header` |
| Apache logs behind a proxy | Turn on `mod_remoteip`, and use `%a` instead of `%h` in the log's format |

- Only read a header that your own proxy or CDN sets, and only if visitors can't reach your server around it. Otherwise
  anyone can write a crawler's address in it.
- `X-Forwarded-For` can have several addresses. The first ones can be made up by the visitor, so don't take the first.
  Take the one your own proxy added: with one proxy, that's the last.
- A private address such as `10.0.0.5` or `127.0.0.1` is never a crawler's, so OpenRev counts it as unknown. If you put
  a CDN in front later and forget to change the address, real crawlers can be counted as not real for up to 7 days.
- To check it, look at **Real** after a few days. If Googlebot or GPTBot came and none was real, the address is wrong.
- Requests that were already counted don't move between real, not real and unknown.

## What OpenRev counts

- One request is one hit. OpenRev keeps the number of hits per day, crawler and page, and how many
  of them were real or fake. It keeps no IP addresses and no full user agents.
- Pages are stored like entry pages: the path, without the query string or a trailing slash.
- Requests from user agents OpenRev doesn't recognize are ignored, and the response says how many
  (`{"recorded": 12, "ignored": 3}`). If any request had an address, it also says how many were `verified` and `fake`.
  The fake ones are part of `recorded`.
- Days follow the website's time zone. Without a `timestamp`, a hit counts at the time OpenRev receives it.
- Hits are stored per day, at midnight in the time zone the website had then. If you change the website's time zone
  later, hits already stored can show up a day earlier or later.
- Because hits are counted per day, a report covers whole days: **Last 24 hours** shows yesterday's and today's hits.
- **Visitors from AI** and **Revenue from AI** are visits and payments from the AI channel: people who came from
  ChatGPT, Claude, Perplexity, Gemini, Copilot and other assistants. Clicks on
  [ChatGPT ads](../tracking/channels.md#chatgpt-ads) aren't among them: those are paid. They come from the
  tracking script, like the rest of the dashboard, and use your attribution model.

## Categories and crawlers

| Category | What it means | Crawlers |
| --- | --- | --- |
| AI training | Collect pages to train AI models | GPTBot, ClaudeBot, anthropic-ai, meta-externalagent, MistralAI-Training, Amazonbot, Bytespider, CCBot, cohere-ai, AI2Bot, Diffbot, Timpibot |
| AI search | Index pages for AI search and answer engines | OAI-SearchBot, Claude-SearchBot, PerplexityBot, meta-webindexer, MistralAI-Index, Amzn-SearchBot, DuckAssistBot, YouBot |
| AI assistants | Fetch a page because a person asked an AI assistant about it: the closest thing to a visit | ChatGPT-User, Claude-User, Perplexity-User, Google-CloudVertexBot, meta-externalfetcher, MistralAI-User, Amzn-User |
| Search engines | Classic search crawlers, for comparison | Googlebot, bingbot, Applebot, DuckDuckBot, YandexBot, Baiduspider |

A crawler is recognized by its token anywhere in the user agent, as a whole word: `Googlebot-Image` counts as
Googlebot, `NotGooglebot` doesn't. The list is in
[`src/server/lib/crawlers.ts`](../../src/server/lib/crawlers.ts); pull requests for new crawlers are welcome.

## Limits

- User agents can be copied, so a scraper can claim to be GPTBot. OpenRev can only tell if your server
  [sends the address](#real-or-fake) and the operator publishes a list.
- Filters (country, campaign…) don't apply: crawler hits have no visitor attributes.
- Every reported request is a call to OpenRev. On a busy site, send search engines' requests from logs in batches, or
  drop `Googlebot` and `bingbot` from your `CRAWLERS` expression.
- Shared dashboards show the Crawlers page once the server has reported crawler requests.

## API and MCP

- `POST /api/v1/crawls` records requests: `{ "path": "/pricing", "user_agent": "…" }`, or `{ "hits": [...] }` with up to
  1,000 of them. `url` and `userAgent` work too, and `timestamp` (milliseconds, seconds or ISO 8601) and
  `ip` are optional. See the
  [REST API](../api/README.md#post-crawls).
- `GET /api/v1/analytics/crawlers?period=30d` returns the report: `summary`, `timeseries`, `crawlers`, `fake`,
  `pages`, `ai_pages` and `pattern`. `category` (`ai_training`, `ai_search`, `ai_user` or `search`) narrows the crawlers,
  the fake ones and the pages. `ai_pages` is the table above: `page_sort` sorts it, and `unvisited=1` keeps the pages without visitors.
- AI assistants can use the MCP tool `get_crawlers`, for example: *"Which pages did AI crawlers read most last month?"* or
  *"Which pages does AI read without sending anyone?"*
