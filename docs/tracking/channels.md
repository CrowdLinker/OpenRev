# Sources and channels

Every session gets a **source** (Google, Hacker News, newsletter…) and a **channel** (Organic Search, Paid Social, Email…). Revenue, goals and visitors are credited to them, so it's worth knowing how they're decided and how to tag your links.

## When attribution is decided

At the start of each session, from the landing URL and the referrer. A session ends after 30 minutes without activity. UTM tags or a different referrer later in the same session don't change it.

Someone who comes back to a tab that was in the background for more than 30 minutes begins a new session, and its source is **Direct**: the ad or link that opened the tab brought them the first time, not this time ([more](script-reference.md#when-a-visit-ends)). In the browser inside a social app, it's still that app. With **Last non-direct touch**, a sale after that is still credited to the ad or link.

The dashboard shows it in the sources panel: **Channel**, **Referrer**, **Campaign**, **UTM source**, **Medium** and **Ref** tabs.

## Source

A click on a [ChatGPT ad](#chatgpt-ads) has the source **ChatGPT**, except when another ad's click id is there too or the visitor comes back from a checkout page. For all others, it's the first of these that exists:

1. a **known referrer**, shown by name (`google.com`, `google.de` → Google; `news.ycombinator.com` → Hacker News; `chatgpt.com` → ChatGPT);
2. any other **referrer domain** (`someblog.com`);
3. **`utm_source`**, with common values given a proper name (`twitter` / `x` → X, `fb` → Facebook, `ig` → Instagram, `hn` → Hacker News, `chatgpt.com` → ChatGPT, `newsletter` → Newsletter);
4. the app of an **in-app browser** (Instagram, Facebook, TikTok, LinkedIn, X, Snapchat, Pinterest, Reddit, Threads, WeChat, LINE, Telegram, Discord, YouTube) when there's no referrer;
5. the **`ref`**, **`via`** or **`source`** URL parameter;
6. otherwise **Direct**.

A visit with an external referrer keeps the referrer as its source, even if the link has a `utm_source`. The UTM values are still stored and shown in their own tabs.

## Channel

Rules are checked in this order; the first match wins. With `oppref` on the landing URL, a `utm_source` or referrer from a search engine or social network doesn't count for rules 1 and 2.

| # | Channel | When |
| --- | --- | --- |
| 1 | **Paid Search** | Landing URL has `gclid`, `gbraid`, `wbraid` or `gad_campaignid` (Google Ads) or `msclkid` (Microsoft Ads); or a paid `utm_medium` (below) with a search engine source; or `utm_medium=paidsearch` / `paid_search` / `paid-search` / `sem` (any source) |
| 2 | **Paid Social** | Landing URL has `ttclid` (TikTok), `li_fat_id` (LinkedIn), `twclid` (X), `sccid` (Snapchat), `epik` (Pinterest) or `rdt_cid` (Reddit); or a paid `utm_medium` with a social source; or `utm_medium` like `paid_social`, `paid-social`, `paidsocial` |
| 3 | **Paid Other** | Landing URL has `oppref` (ChatGPT ads), whatever the referrer and the other tags. See [ChatGPT ads](#chatgpt-ads) |
| 4 | **Display** | `utm_medium` is `display`, `banner`, `cpm` or `programmatic` |
| 5 | **Paid Other** | Any other paid `utm_medium` |
| 6 | **Affiliate** | `utm_medium` is `affiliate`, `affiliates`, `partner` or `referral_program` |
| 7 | **Email** | `utm_medium` contains `email`, `e-mail` or `newsletter`; or `utm_source` is `newsletter` or `email`; or the referrer is webmail (Gmail, Outlook, Yahoo Mail, Proton Mail, Fastmail, iCloud Mail) |
| 8 | **AI** | The referrer (or, without a referrer, the `utm_source`) is an AI assistant, and the visit isn't from an ad: ChatGPT, Perplexity, Claude, Gemini, Copilot, DeepSeek, Grok, Meta AI, Mistral, Poe, You.com, Phind, Kimi, Qwen — e.g. `utm_source=chatgpt.com` |
| 9 | **Organic Search** | The referrer is a search engine (Google and its country domains, Bing, DuckDuckGo, Yahoo, Yandex, Baidu, Ecosia, Brave Search, Startpage, Qwant, Naver, Seznam, Sogou, Kagi, AOL, Ask, Mojeek, Daum); or `utm_source` names a search engine (`google`, `bing`, `duckduckgo`, `yahoo`… or its domain); or `utm_medium=organic` |
| 10 | **Organic Social** | The referrer is a social network or community (X, Facebook, Instagram, LinkedIn, Reddit, Hacker News, YouTube, TikTok, Pinterest, Threads, Bluesky, Mastodon, Product Hunt, Indie Hackers, Discord, Telegram, WhatsApp, Slack, Medium, Quora, Dev.to, Stack Overflow…); or `utm_source` names one of them (`x`, `twitter`, `facebook`, `fb`, `instagram`, `ig`, `linkedin`, `reddit`, `hn`, `producthunt`, `youtube`, `tiktok`, `snapchat`, `pinterest`, `threads`, `bluesky`… or its domain); or `utm_medium` is `social`, `social-media`, `social_media`, `social-network` or `sm` |
| 11 | **Referral** | Any other external referrer |
| 12 | **Organic Social** | No referrer, but the visit opened in a social app's in-app browser |
| 13 | **Referral** | No referrer, but the URL has a `utm_source` or a `ref` / `via` / `source` parameter |
| 14 | **Direct** | None of the above |

**Paid `utm_medium` values:** `cpc`, `ppc`, `paid`, `paidsearch`, `paid_search`, `paid-search`, `cpv`, `cpa`, `cpm`, `paid_social`, `paidsocial`, `paid-social`, `ad`, `ads`, `sponsored`. Matching is case-insensitive.

### Special cases

- **Your own domains** (your domain, its subdomains and your [additional domains](cross-domain.md)) are never a referrer. A visit "from" your own site with no tags is Direct.
- **Checkout pages:** a new session whose referrer is a payment page (Stripe Checkout, Lemon Squeezy, Polar, Paddle, PayPal, Gumroad, Dodo Payments, Creem, Shopify checkout, Paystack, Razorpay) is classified as **Direct**, with the checkout as its source. With the default *last non-direct* attribution model, the purchase stays credited to the source that brought the buyer, not to the checkout.
- **`fbclid`** doesn't make a visit paid (and isn't stored): Facebook adds it to organic link clicks too. Tag Meta ads with `utm_medium=paid_social` (or `cpc` with `utm_source=facebook`).
- **Android apps:** referrers like `android-app://com.google.android.gm` are recognized (Gmail, Google, YouTube, X, LinkedIn, Reddit, Slack, Telegram, WhatsApp, Facebook, Instagram, Discord, Outlook).

### ChatGPT ads

OpenAI adds `oppref` to the address of every ad in ChatGPT. OpenRev sees it, so the visit is paid without any tags, also when the ChatGPT app sends no referrer. The first of these that fits decides:

1. **Back from a checkout page:** Direct, as for every visit.
2. **The click id of another paid ad** is there too (`gclid`, `ttclid`… of rules 1 and 2, not `fbclid`): the visit belongs to that ad.
3. **`utm_medium` says paid search or paid social** (`paidsearch`, `paid_search`, `paid-search`, `sem`, `paidsocial`, `paid_social`, `paid-social`): the channel is Paid Search or Paid Social, and the source ChatGPT.
4. **Everything else:** the channel is **Paid Other** and the source ChatGPT, whatever the referrer, `utm_source` and `utm_medium` say.

`utm_campaign` and the other tags are stored and shown as they are.

- **`oppref` itself is never stored.** It points to one click of one person, like `gclid`. OpenRev only looks whether it's there.
- **A shared or bookmarked address** that still has `oppref` on it counts as a click on the ad each time a visit starts with it. The same goes for `gclid`.
- **Visits from before you updated OpenRev** stay as they were: ads without tags are in **AI**, with the free visits from ChatGPT, or in **Direct** if there was no referrer. OpenRev never stored the reference, so nobody can tell them apart any more.

To put what the ads cost next to these visits, see [ChatGPT ads in costs](../revenue/costs.md#chatgpt-ads).

## Tagging links: best practices

Use UTM parameters on every external or campaign link you control: newsletters, ads, social posts, partner links. Leave internal links untagged (see below).

```text
https://example.com/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=2026-10-launch
```

| Parameter | Use it for | Tips |
| --- | --- | --- |
| `utm_source` | Where the link lives | Lowercase, consistent names: `google`, `facebook`, `linkedin`, `x`, `reddit`, `newsletter`, `producthunt`. Pick one spelling and stick to it. |
| `utm_medium` | The type of traffic, which decides the channel | `cpc` for paid search, `paid_social` for social ads, `email` for emails, `social` for organic posts, `affiliate` for partners, `display` for banners |
| `utm_campaign` | The campaign | `2026-10-launch`, `black-friday`. Shown in the **Campaign** tab. |
| `utm_term`, `utm_content` | Keyword, ad variant or link position | Optional |

- Tag **paid** links with a paid `utm_medium`. Google Ads and Microsoft Ads auto-tagging (`gclid`, `msclkid`) is enough for those.
- For **ChatGPT ads**, add `utm_source=chatgpt&utm_medium=cpc&utm_campaign=your-campaign` to the ad's address. The campaign lets you compare your ads, and if a redirect drops `oppref`, the visit still counts as paid. Not `utm_medium=cpm`: without `oppref`, that's Display.
- **Don't** tag links between pages of your own site. Within a session the tags are ignored, but if a visitor clicks one after 30 idle minutes, the new session takes your internal tags as its source.
- A `utm_source` that names a known site (or is its domain, like `news.ycombinator.com`) sets the channel on its own. Unknown values land in **Referral** when the browser sends no referrer — add `utm_medium=social` (or `email`, `cpc`…) to choose the channel.
- AI assistants often add `utm_source=chatgpt.com` (or similar) to links. The visit is **AI** whether or not the browser also sends the assistant as referrer, unless it's a click on a [ChatGPT ad](#chatgpt-ads).

## The `ref` parameter

`?ref=`, `?via=` and `?source=` are a lightweight alternative to UTM tags, common for launches and affiliate tools:

```text
https://example.com/?ref=producthunt
```

- The value is stored as the session's **Ref** (dashboard **Ref** tab), whatever the referrer.
- It's used as the source only when there's no referrer, no `utm_source` and no in-app browser. The channel is then **Referral**.
- To credit affiliates to the **Affiliate** channel, add `utm_medium=affiliate` as well.
- If your site already uses a `source` query parameter for something else, those values show up under Ref too.

## Attribution models

Which session gets credit for a payment is set in **Settings → General → Revenue attribution model**:

- **Last non-direct touch** (recommended): the most recent session before the payment that wasn't Direct, or the last session if all were Direct.
- **Last touch**: the most recent session before the payment.
- **First touch**: the visitor's first session.

More in [Revenue](../revenue/README.md).
