<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/openrev-logo-dark.png" />
  <img src="docs/assets/brand/openrev-logo-light.png" alt="OpenRev" width="300" />
</picture>

### Open-source, revenue-first web analytics

See which channels, campaigns and pages make you money, and what's left after your costs. On infrastructure you own.

[![CI](https://github.com/CrowdLinker/OpenRev/actions/workflows/ci.yml/badge.svg)](https://github.com/CrowdLinker/OpenRev/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/CrowdLinker/OpenRev?color=5b4cf5)](https://github.com/CrowdLinker/OpenRev/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-5b4cf5.svg)](LICENSE)
[![Tracker: 4.7 kB gzipped](https://img.shields.io/badge/tracker-4.7%20kB%20gzipped-10b981.svg)](src/tracker/script.ts)
[![Runs on Cloudflare, Vercel, Docker and Node.js](https://img.shields.io/badge/runs%20on-Cloudflare%20%C2%B7%20Vercel%20%C2%B7%20Docker%20%C2%B7%20Node.js-18181b.svg)](#-self-hosting)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-5b4cf5.svg)](CONTRIBUTING.md)

[**Live demo**](https://demo.openrev.si/share/433q3zchrwgapmwb31d1) · [**Quick start**](#-quick-start) · [Product tour](#-product-tour) · [Payment providers](#-connect-any-payment-provider) · [API & MCP](#-for-developers-and-ai-agents) · [Docs](docs/README.md) · [Website](https://openrev.si)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/hero-dark.webp" />
  <img src="docs/assets/screenshots/hero-light.webp" alt="The OpenRev dashboard: visitors, revenue, conversion rate and revenue per visitor, how much of the revenue is traced to a visit, costs and profit, a chart of daily visitors and revenue, and sources and pages with the revenue each one brought in" width="100%" />
</picture>

</div>

## Why OpenRev

Most web analytics stop at traffic. OpenRev links your payments to the visits that led to them, so revenue sits next to every source, campaign, page, country and goal. Add what you spend, and you see the profit too.

It's free and MIT-licensed, and you run it yourself: on Cloudflare, on Vercel, in Docker or on any Node.js server. Your visitors and payments stay in your own database.

Don't want to host it yourself? [OpenRev Cloud](https://openrev.si) runs it for you.

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>💸 Revenue by source</h4>
      Stripe, Lemon Squeezy, Polar, Paddle, Shopify, RevenueCat and 6 more built in, plus any other system through a custom webhook or the Payments API.
    </td>
    <td width="33%" valign="top">
      <h4>📈 Profit after costs</h4>
      Type costs in, upload a CSV, or let OpenRev read Google Ads and Meta Ads (beta). See profit, return and payback time by campaign.
    </td>
    <td width="33%" valign="top">
      <h4>🔍 No mystery sales</h4>
      When a sale has no source, OpenRev says why and how to fix it. A checklist shows whether your checkout passes on who bought.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h4>🤖 Ask ChatGPT or Claude</h4>
      Sign in from your assistant and ask about your numbers. It only reads, unless you allow more. AI traffic has its own channel in your reports.
    </td>
    <td valign="top">
      <h4>🩺 What to fix next</h4>
      Broken, slow and lost pages, the worst first. Page speed, session replay and heatmaps are there when you turn them on.
    </td>
    <td valign="top">
      <h4>🪶 A 4.7 kB script</h4>
      Cookies, cookieless, or cookieless until consent. No third-party trackers. Coming from DataFast? It understands your existing calls.
    </td>
  </tr>
</table>

## 🚀 Quick start

### One command

```bash
curl -fsSL https://raw.githubusercontent.com/CrowdLinker/OpenRev/main/install.sh | bash
```

The installer downloads OpenRev and asks where to run it: Cloudflare, Docker or Node.js. The other hosts start with a button or their own command:

| Host | How to start | What happens | What you need |
|---|---|---|---|
| **Cloudflare** (recommended) | The command above, or the [button](#one-click) | Logs you in with Wrangler, creates the D1 database, deploys the Worker and stores a secret. | A Cloudflare account. The free plan is enough for small sites: 100,000 requests a day and a 500 MB database |
| **Vercel** | The [button](#one-click), or the [Vercel CLI](docs/self-hosting/vercel.md#option-2--vercel-cli) | Runs OpenRev as a Vercel Function and adds a Neon Postgres database. | A Vercel account. The free Hobby plan is for personal, non-commercial use |
| **Docker** | The command above, or [`docker run`](#docker) | Writes `.env` and starts `docker compose` with SQLite or a bundled PostgreSQL. | A small server |
| **Node.js** | The command above | Builds and runs the server with a SQLite file or a `postgres://` URL. | Node.js 22.13 or later |
| **Render** | The [button](#one-click) | Builds the Docker image and keeps SQLite on a 1 GB disk. | A Render account with a paid plan, for the disk |
| **Railway, Fly.io and others** | [Their steps](docs/self-hosting/platforms.md) | Builds the Docker image, with SQLite on a volume or PostgreSQL. | An account there |

Prefer npm? [`npm create openrev@latest`](https://www.npmjs.com/package/create-openrev) does the same thing as the installer. Already cloned the repo? Run `npm install && npm run setup`.

### One click

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CrowdLinker/OpenRev)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/CrowdLinker/OpenRev)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FCrowdLinker%2FOpenRev&project-name=openrev&repository-name=openrev&env=OPENREV_SECRET&envDescription=A%20long%20random%20string%20that%20encrypts%20payment-provider%20keys.%20Generate%20one%20with%20%60openssl%20rand%20-hex%2032%60%20and%20keep%20a%20copy.&envLink=https%3A%2F%2Fgithub.com%2FCrowdLinker%2FOpenRev%2Fblob%2Fmain%2Fdocs%2Fself-hosting%2Fvercel.md%23configuration&stores=%5B%7B%22type%22%3A%22integration%22%2C%22protocol%22%3A%22storage%22%2C%22productSlug%22%3A%22neon%22%2C%22integrationSlug%22%3A%22neon%22%7D%5D)

The Vercel button also adds a Neon Postgres database ([vercel.md](docs/self-hosting/vercel.md)).

### Docker

```bash
docker run -d --name openrev -p 3000:3000 -v openrev-data:/data \
  -e PUBLIC_URL=https://analytics.example.com ghcr.io/crowdlinker/openrev:latest
```

### Add the script to your site

Open your instance, create the admin account, add your website and paste the snippet into your site's `<head>`:

```html
<script
  defer
  data-website-id="YOUR_WEBSITE_ID"
  data-domain="example.com"
  src="https://analytics.example.com/js/script.js"
></script>
```

Then connect your payment provider under **Settings → Revenue**. Traffic shows up right away, and a checklist on the dashboard follows the rest: the first visit, the first payment, and [whether your checkout says who bought](docs/guides/check-your-setup.md). There are guides for [Next.js, WordPress, Shopify, Webflow, Framer, GTM and more](docs/tracking/install.md).

## 🧭 Product tour

The pictures show made-up data, and so does the [live demo](https://demo.openrev.si/share/433q3zchrwgapmwb31d1).

### Profit, and why a sale has no source

Put your [costs](docs/revenue/costs.md) next to the revenue they brought in: profit, return, cost per new customer and how long it takes to earn that back, by channel, source and campaign. Type costs in, upload a CSV, send them over the API, or let OpenRev read [Google Ads](docs/revenue/ad-accounts.md) and [Meta Ads](docs/revenue/meta-ads.md) every day (both beta).

**Revenue traced** says how much of your revenue OpenRev could link to a visit, [why the rest has no source](docs/revenue/README.md#why-a-payment-has-no-source), and how to fix it. You can also set a sale's source by hand.

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/profit-dark.webp" />
        <img src="docs/assets/screenshots/profit-light.webp" alt="Profit by channel: costs, profit, return, cost per new customer and payback, with paid social losing money" />
      </picture>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/traced-dark.webp" />
        <img src="docs/assets/screenshots/traced-light.webp" alt="Revenue traced: 92% of revenue is linked to a visit, with the reasons for the rest and a link to fix each one" />
      </picture>
    </td>
  </tr>
</table>

### Revenue next to every source

Revenue, payments, customers, conversion rate and revenue per visitor for every channel, referrer, campaign, page, country, device and goal. Channels are [classified for you](docs/tracking/channels.md): direct, organic and paid search, organic and paid social, **AI**, email, referral, affiliate and display. Pick first-touch, last-touch or last-non-direct attribution. Currencies are converted to your website's. Lifetime value and [MRR and churn](docs/features/mrr.md) show which channels bring customers who stay.

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/sources-dark.webp" />
        <img src="docs/assets/screenshots/sources-light.webp" alt="Sources by channel with visitors and revenue, including an AI channel and the revenue without a source" />
      </picture>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/ltv-dark.webp" />
        <img src="docs/assets/screenshots/ltv-light.webp" alt="Customer lifetime value by first source: customers, lifetime value, average and repeat purchases" />
      </picture>
    </td>
  </tr>
</table>

### What to fix next

[Site Health](docs/features/site-health.md) lists what's wrong with your website and what to do about it: pages with errors, broken links, slow pages, tracking that stopped, and payments without a source. Broken pages show the revenue of the visitors who saw them. Funnels show the drop-off and the revenue at each step, from a page to a payment.

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/health-dark.webp" />
        <img src="docs/assets/screenshots/health-light.webp" alt="Site Health: a pricing page with a server error to fix now, and a slow page worth fixing, each with what to do" />
      </picture>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/funnel-dark.webp" />
        <img src="docs/assets/screenshots/funnel-light.webp" alt="Funnel from the homepage to pricing, signup and payment, with drop-off and revenue at each step" />
      </picture>
    </td>
  </tr>
</table>

Three more are off until you turn them on:

- **[Page speed](docs/tracking/page-speed.md)**: Core Web Vitals from real visitors, and whether slow visits buy less.
- **[Session replay](docs/features/session-replay.md)**: watch what a buyer did before they paid, or where someone left the checkout. What people type never leaves their browser. In many countries you need consent for recordings.
- **[Heatmaps](docs/features/heatmaps.md)**: where people click and how far they scroll, buyers next to everyone else. Replay and heatmaps need [storage](docs/features/session-replay.md#storage), such as a folder or an R2 bucket.

### Visitor journeys

Every session, page, goal and payment of a visitor in one timeline. Call `openrev("identify", { user_id, email, name })`, and visits on several devices become one person. When someone asks to be forgotten, [erase them](docs/features/dashboard.md#erasing-a-person) from their profile.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/visitor-dark.webp" />
  <img src="docs/assets/screenshots/visitor-light.webp" alt="Visitor profile with identity, first-touch source, lifetime revenue and a timeline of sessions, goals and payments" width="100%" />
</picture>

### Realtime

A live globe, the visitors on your site right now with a buyer-intent score, and a feed of pageviews, goals and payments as they happen.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/realtime-dark.webp" />
  <img src="docs/assets/screenshots/realtime-light.webp" alt="Realtime view with a globe of live visitors, a live visitor list and an activity feed" width="100%" />
</picture>

### And the rest

| Area | What you get |
|---|---|
| **Traffic** | Goals from JavaScript, HTML attributes, scrolling or your server, with properties. UTM parameters, `?ref=` links, entry and exit pages, outbound links, cities, browsers and devices, all as filters. |
| **[Forms](docs/features/forms.md)** | Ask buyers "How did you hear about us?" right after a sale. See the revenue of each answer, next to the source OpenRev tracked. Your own questions work too. |
| **[A/B tests](docs/features/tests.md)** | Show half of your visitors a new version of a page, and see which one brings more buyers. Change texts and pictures by pointing at your page, without a developer. Feature flags are included. |
| **Search, social and AI** | [Google Search Console](docs/features/search-console.md) keywords with an estimate of their revenue (beta). [Posts on 𝕏 (beta) and Hacker News](docs/features/social.md) with the visitors and revenue each one brings. [AI crawlers](docs/features/ai-crawlers.md) and the pages they read, reported by your server, next to the visitors and revenue that AI assistants send to each page. |
| **Mobile apps** (beta) | SDKs for [iPhone, iPad and Mac](docs/tracking/ios-and-mac.md), [Android](docs/tracking/android.md), and [React Native and Expo](docs/tracking/mobile-apps.md). Funnels from the website into the app, and [which ad or link led to an install](docs/tracking/app-installs.md). |
| **[Alerts](docs/features/alerts.md)** | Sales and refunds with their source and journey, goals, answers to forms, traffic spikes, new problems, and daily or weekly digests, to Slack, Discord, Telegram, email or a webhook. |
| **[Team and sharing](docs/features/team-and-sharing.md)** | Unlimited websites and members, with a "Can see revenue" permission for each member. Public dashboards that hide personal data, and revenue too if you choose. A share link of its own for each client, with the tabs you pick. A [live badge](docs/features/live-badge.md) for your site, and [public numbers](docs/features/public-numbers.md) read from your payment provider. |
| **[Selling your business](docs/features/seller-report.md)** | A dated report for a buyer: revenue by month and channel, and what stands behind every number. It names no customers. |
| **Your data** | History from [Plausible or Google Analytics 4 (beta)](docs/guides/import-history.md), and CSV export. On [busy websites](docs/self-hosting/busy-websites.md), daily totals can replace the visits of old days. |
| **Tracking options** | Subdomains and [cross-domain](docs/tracking/cross-domain.md) tracking, a [proxy](docs/tracking/proxy.md) through your own domain, and [exclusions](docs/tracking/exclusions.md) by IP address, path, country, hostname or browser. |

## 💳 Connect any payment provider

| Provider | Events | History import |
|---|---|:-:|
| [Stripe](docs/revenue/stripe.md) | Checkout, Payment Links, subscriptions, PaymentIntents, refunds | ✅ |
| [Lemon Squeezy](docs/revenue/lemonsqueezy.md) | Orders, subscription renewals, refunds | ✅ |
| [Polar](docs/revenue/polar.md) | Orders, renewals, refunds | ✅ (beta) |
| [Paddle Billing](docs/revenue/paddle.md) | Transactions, renewals, refunds and chargebacks | ✅ |
| [Shopify](docs/revenue/shopify.md) | Paid orders, refunds | |
| [Dodo Payments](docs/revenue/dodo.md) | Payments, renewals, refunds | ✅ (beta) |
| [Creem](docs/revenue/creem.md) | Checkouts, subscription payments, refunds | |
| [Gumroad](docs/revenue/gumroad.md) | Sales, memberships, refunds | |
| [Paystack](docs/revenue/paystack.md) | Charges, refunds | ✅ (beta) |
| [Razorpay](docs/revenue/razorpay.md) | Payments, subscriptions, invoices, refunds | |
| [WooCommerce](docs/revenue/woocommerce.md) | Orders, refunds | |
| [RevenueCat](docs/revenue/revenuecat.md) (beta) | App subscriptions, renewals, one-time purchases, refunds | |
| **Anything else** | [Custom webhook](docs/revenue/custom-provider.md): map JSON paths and a signature for any provider | |
| **Your backend** | [`POST /api/v1/payments`](docs/api/README.md#payments) | |

With Stripe, Polar, Paddle and Dodo Payments, paste one key and OpenRev makes the webhook itself. For every provider, you can also add the webhook by hand.

Connect several providers to the same website. Webhook retries are recorded once, refunds inherit the attribution of the payment they refund, and payments that can't be linked to a visit still count toward your totals, as *Unattributed*. Test payments stay out of your reports.

## 🔗 How attribution works

```mermaid
flowchart LR
    A["Visitor lands on your site"] --> B["Tracker sets the<br/>openrev_visitor_id cookie"]
    B --> C["Checkout carries<br/>the visitor id"]
    C --> D["Payment provider"]
    D -- "signed webhook" --> E["OpenRev verifies<br/>the signature"]
    E --> F["Payment linked to the<br/>visitor's sessions"]
    F --> G["Revenue and profit by source,<br/>campaign, page and goal"]
    H["Costs: typed in, CSV, API,<br/>Google Ads, Meta Ads"] --> G
```

Pass the visitor id when you create a checkout. With Stripe:

```js
const session = await stripe.checkout.sessions.create({
  // ...
  metadata: {
    openrev_visitor_id: cookies.get("openrev_visitor_id"),
    openrev_session_id: cookies.get("openrev_session_id"),
  },
});
```

No access to your checkout code? The tracker can tag Stripe Payment Links, Lemon Squeezy and Gumroad links and Shopify carts for you, detect the checkout success page, or match payments by email after `openrev("identify")`. [Read how a payment finds its visitor](docs/revenue/README.md), and [test your checkout](docs/guides/check-your-setup.md#test-your-checkout-before-the-first-sale) before the first sale.

## 🤖 For developers and AI agents

**ChatGPT, Claude and other assistants.** [Paste your instance's `/mcp` address and sign in](docs/guides/assistants.md), then ask *"Which channels brought the most revenue last month?"* or *"Show me the journey of my last 5 customers"*. You choose the websites it can read. It can't change anything unless you allow it. Other MCP clients use an API key:

```bash
claude mcp add --transport http openrev https://analytics.example.com/mcp \
  --header "Authorization: Bearer or_xxx"
```

**REST API.** Query analytics and send payments, costs, goals and identities from your backend with a website key or an account token. Every instance serves an [OpenAPI 3.1 spec](docs/api/README.md).

```bash
curl "https://analytics.example.com/api/v1/analytics/breakdowns/source?period=30d&sort=revenue" \
  -H "Authorization: Bearer or_xxxxxxxxxxxxxxxxxxxxxxxx"
```

**CLI.** `npx openrev-cli stats`, `top pages`, `live`, `mrr` and more in your terminal, with `--json` for scripts ([guide](docs/guides/cli.md)).

**Tracker API.** Goals, properties and identity from the browser:

```js
openrev("signup", { plan: "pro" });                              // custom goal
openrev("identify", { user_id: "u_42", email: "jane@example.com" });
```

```html
<button data-openrev-goal="start_trial" data-openrev-goal-plan="pro">Start trial</button>
```

See the [API reference](docs/api/README.md), the [MCP tools](docs/api/README.md#mcp-server) and the [script reference](docs/tracking/script-reference.md).

## 🏠 Self-hosting

| | Database | Best for | Guide |
|---|---|---|---|
| **Cloudflare Workers** | D1 | No server to maintain, and free for small sites | [cloudflare.md](docs/self-hosting/cloudflare.md) |
| **Vercel** | PostgreSQL (Neon) | Serverless, if your sites are already on Vercel | [vercel.md](docs/self-hosting/vercel.md) |
| **Docker** | SQLite or PostgreSQL | A VPS or your own servers | [docker.md](docs/self-hosting/docker.md) |
| **Node.js** | SQLite or PostgreSQL | Any host with Node.js 22.13 or later | [node.md](docs/self-hosting/node.md) |
| **Render, Railway, Fly.io** | SQLite on a volume, or PostgreSQL | Managed containers | [platforms.md](docs/self-hosting/platforms.md) |

Migrations run on start-up, and IP geolocation works out of the box (from Cloudflare, Vercel or CloudFront headers, or the free DB-IP Lite database). Everything else is in the [configuration reference](docs/self-hosting/configuration.md) and the [upgrade and backup guide](docs/self-hosting/upgrading.md).

## 🔒 Privacy and security

- **Your data, your database.** No third-party scripts, and your visitors' data goes nowhere you didn't connect. Your server fetches exchange rates, the icons of your sources (from DuckDuckGo) and, outside Cloudflare and Vercel, a location database.
- **Three tracking modes:** cookies, cookieless, or cookieless until the visitor consents. IP addresses are never stored. See [privacy, cookies and GDPR](docs/tracking/privacy-and-cookies.md).
- **Off until you turn it on:** session replay, heatmaps, page speed and the daily look at your pages.
- **Hardened by default.** Provider webhooks are checked against their signing secrets, alert webhooks can't reach private networks, sign-in and password checks are rate-limited, and the proxy headers you trust are configurable with `TRUST_PROXY`.
- Found a vulnerability? Please report it privately as described in [SECURITY.md](SECURITY.md).

## ⚖️ How it compares

[DataFast](https://datafa.st) and [DataBull](https://databull.app) also link payments to the visits behind them.

| | OpenRev | DataFast | DataBull |
|---|---|---|---|
| Pricing | **Free, open source (MIT)** | Subscription | One-time license, or hosted (beta) |
| Self-hosted | Cloudflare, Vercel, Docker, Node.js | No: it's hosted for you | Cloudflare |
| Where your data lives | Your D1, SQLite or PostgreSQL | DataFast's service | Your Cloudflare D1, or DataBull's service |
| Payment providers | 11 built in, custom webhook, API | 8 built in, API | 4 built in, API |
| Costs and profit | Typed in, CSV, API, Google Ads and Meta Ads (beta) | Meta Ads spend and return | Not listed |
| Why a sale has no source | ✅ | Not listed | ✅ |
| MRR and churn | ✅ | ✅ | Not listed |
| Session replay | ✅ off by default | ✅ on one plan, kept for 7 days | — |
| Heatmaps | Clicks and scrolling, off by default | — | Scroll depth |
| Mobile app SDKs | Swift, Kotlin, React Native (beta) | React Native | Not listed |
| App to check your numbers | — | iPhone and Android | Not listed |
| Alerts | Slack, Discord, Telegram, email, webhooks | Email | Telegram |
| API, CLI and MCP server | ✅ | ✅ | ✅ read-only, plus a Payments API |

**Where they do more:** DataFast has phone apps, watches Reddit as well as 𝕏, and there's no server to look after. DataBull reports the hours people buy, how many days and visits they take before they buy, and how long buyers read compared with everyone else.

<sub>From each product's own website in December 2026. "Not listed" means we didn't find it there; it may still exist. The [full comparison](https://openrev.si/compare) covers Plausible, Fathom, Umami, PostHog, Google Analytics and more, with sources. Moving over? OpenRev understands <code>window.datafast()</code>, <code>data-fast-goal</code> and <code>datafast_visitor_id</code>: follow the [DataFast migration guide](docs/guides/migrate-from-datafast.md).</sub>

## 🏗️ Architecture

```mermaid
flowchart LR
    T["Tracker<br/>(4.7 kB, your site)"] -- "events" --> S
    P["Payment providers"] -- "webhooks" --> S
    C["Google Ads, Meta Ads,<br/>Search Console"] -- "costs and keywords" --> S
    S["OpenRev server<br/>Hono + TypeScript"] --> DB[("D1, SQLite<br/>or PostgreSQL")]
    S --> UI["React dashboard"]
    S --> API["REST API + MCP"]
    S --> AL["Alerts and digests"]
```

One TypeScript codebase built on [Hono](https://hono.dev) runs unchanged on Cloudflare Workers ([`src/runtime/cloudflare.ts`](src/runtime/cloudflare.ts)), Node.js ([`src/runtime/node.ts`](src/runtime/node.ts)) and Vercel ([`src/runtime/vercel.ts`](src/runtime/vercel.ts)), with one portable SQL schema for D1, SQLite (`node:sqlite`, no native dependencies) and PostgreSQL.

## 🛠️ Development

```bash
npm install
npm run dev        # dashboard on http://localhost:5173, API on :3000 (SQLite in ./data)
npm test           # SQLite and PostgreSQL (PGlite)
```

Contributions are welcome: [CONTRIBUTING.md](CONTRIBUTING.md) has the other commands, the rules and where things are. Adding a payment provider is one small adapter ([guide](docs/revenue/custom-provider.md#option-3-adding-a-built-in-adapter)).

## 🗺️ Roadmap

- History import for the other providers (Creem, Gumroad, Razorpay, Shopify, WooCommerce)

Have an idea? [Open an issue](https://github.com/CrowdLinker/OpenRev/issues).

## 📄 License

MIT © [Crowdlinker](https://crowdlinker.com). IP geolocation by [DB-IP](https://db-ip.com) (CC BY 4.0).

OpenRev is an independent open-source project and is not affiliated with DataFast or DataBull.
