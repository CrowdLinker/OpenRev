# Page speed

OpenRev can measure how fast your pages load for the people who visit them, in their own browser: Google's Core Web Vitals and two more numbers.

It's off until you turn it on, and your snippet stays the same.

## Turn it on

Open **Speed** in your website's dashboard and choose **Turn on page speed**, or use the switch in **Settings → Tracking code**. You need to be an owner or admin. The next visits are measured; it can take half a minute to start.

## What's measured

| Metric | What it says | Good | Poor |
| --- | --- | --- | --- |
| LCP (largest contentful paint) | When the main content is on screen | up to 2.5 s | over 4 s |
| INP (interaction to next paint) | How long the page takes to react to a click, tap or key | up to 200 ms | over 500 ms |
| CLS (cumulative layout shift) | How much the page jumps around | up to 0.1 | over 0.25 |
| FCP (first contentful paint) | When the first text or image is on screen | up to 1.8 s | over 3 s |
| TTFB (time to first byte) | How long the server takes to answer | up to 0.8 s | over 1.8 s |

Between good and poor is "needs work". The limits are Google's.

Not every browser can measure everything. Chrome, Edge and other Chromium browsers measure all five. Safari and Firefox leave out CLS, and older versions leave out LCP and INP.

## Reading the Speed page

Every number is the 75th percentile: three out of four page loads were this fast or faster. That's also how Google rates a page. Numbers in gray rest on fewer than 50 page loads: one slow visitor can move them a lot.

- **Over time.** Choose a metric at the top to see it per day, week or month, against Google's two limits.
- **Fix these pages first.** Pages whose LCP, INP or CLS isn't good, ordered by the revenue of visitors who saw the page, times the share of loads that aren't good. Pages without revenue come after, by visitors. The report looks at the 1,000 pages with the most measured loads, and the 60 that earn the most.
- **Do slow pages cost you conversions?** Compares visits with fast pages (LCP up to 2.5 seconds, on average) with slower ones. A conversion is a first purchase during that visit or within an hour after it, or your #1 KPI goal if you have no purchases. Renewals and refunds aren't counted. It needs at least 100 visits of each kind, and enough conversions that each kind would have at least 5 if speed made no difference. It only names a winner when chance alone would give such a difference about once in a hundred times or less.
- **Pages, devices, countries, browsers.** The same metrics for each, and for pages the visitors, revenue, and conversion rate of fast and slow visits.

A lower conversion rate for slow visits is a link, not proof. People with an old phone or a poor connection may also buy less for other reasons.

The device tabs narrow everything but the list of devices. Other dashboard filters don't apply, because the counters aren't kept per source or campaign. Days are in your website's timezone. The page is for members of the website: share links don't show it (except on a [demo instance](../features/team-and-sharing.md#demo-instances), which has made-up data only). Members who can't see revenue get the page without amounts and purchases.

The same report is in the [API](../api/README.md#get-analyticsspeed) and the MCP tool `get_page_speed`.

## How it works

- **Your page comes first.** The tracking script doesn't measure anything itself. Once your page has loaded and the browser has nothing else to do, it loads a second small file, `script.speed.js` (1.7 kB compressed), from the same place. The browser remembers what happened before that. Only a reaction to an early click that took less than about 0.1 seconds is lost to it, and then the page counts as fast.
- **Only when it's on.** The answer to a pageview tells the script whether this visit is measured. When it's off, or this visit isn't picked, the file is never requested.
- **One small request.** What was measured is sent when the visitor leaves the page or switches to another tab. What happens on that page afterwards isn't counted. A single-page app sends another one if more pages are viewed after that.
- **One visit can't outweigh the others.** At most five loads of the same page count per visit in half an hour.
- **Busy websites are sampled.** Above about 2,000 pageviews a day, OpenRev measures a part of the visits, so that about 2,000 pageviews a day are measured. The part is set again every 3 hours. A visit is measured as a whole or not at all.

A visitor who leaves before the page has finished loading isn't measured. So a page that loads so slowly that people give up looks a little better than it is. A page opened in a background tab has no LCP, FCP or CLS: nobody was waiting for it.

### Single-page apps

LCP, FCP and TTFB belong to the page the visitor loaded first. When your app then shows another page, that page gets its own INP and CLS. The other three don't exist for it, because the browser didn't load anything. One request holds up to ten pages: the first one and the latest nine.

### Back and forward

When the browser brings a page back at once from its back/forward cache, that counts as a new, very fast load. Google counts it the same way.

## Ad blockers, proxies and Content Security Policy

The second file comes from the folder your script comes from: `/js/script.speed.js` next to `/js/script.js`. If you [proxy](proxy.md) the script, forward this file too, and send the answer of `POST /api/events` back to the browser as it is.

With a strict Content Security Policy it works when your policy allows the script by host or by nonce (the nonce is passed on). With Trusted Types, allow a policy named `openrev-speed` if you list the names. If the policy forbids the file, the page isn't measured and nothing else changes.

## What's stored

A measurement isn't kept as a row of its own. It adds one to counters: one set per day, device and page, country or browser. The percentiles are read from those counters, so they are close estimates (usually within 10%), while the shares of good, needs work and poor are exact. The counters are kept for 13 months.

The pageview itself also keeps its LCP, to compare fast and slow visits. It goes when the pageview goes ([`RETENTION_DAYS`](../self-hosting/configuration.md)).

For a website with 100,000 pageviews a month, page speed adds about 2 to 4 MB a month (15,000 to 31,000 rows, from 300 to 5,000 different pages) and about 241,000 written rows, four for each measured pageview (three counters, and the LCP on the pageview). Sampling keeps it there: a website with 3 million pageviews a month adds as much. On Cloudflare D1, that's how to estimate the cost.
