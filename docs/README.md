# OpenRev documentation

## Get started
- [Quick start](../README.md#-quick-start) — one command to deploy
- Self-hosting: [Cloudflare](self-hosting/cloudflare.md) · [Vercel](self-hosting/vercel.md) · [Docker](self-hosting/docker.md) · [Node.js](self-hosting/node.md) · [Other platforms](self-hosting/platforms.md)
- [Configuration reference](self-hosting/configuration.md) · [Upgrading & backups](self-hosting/upgrading.md)
- [Years of data on a busy website](self-hosting/busy-websites.md): daily totals, and an archive of old visits
- [Serve OpenRev under a path](self-hosting/sub-path.md), such as example.com/analytics, behind nginx or Caddy
- [Connect with Google](self-hosting/google-oauth.md): an OAuth client for Google Analytics imports and Search Console
- [Sign in through a proxy](self-hosting/proxy-sign-in.md): let a sign-in proxy in front of OpenRev sign people in
- [Check your set-up](guides/check-your-setup.md): what the Dashboard's checklist looks at, and a message for your AI coding tool

## Tracking
- [Install the script](tracking/install.md) (HTML, Next.js, WordPress, Shopify, Webflow, Framer, GTM…)
- [Script reference](tracking/script-reference.md)
- [Custom goals](tracking/goals.md) · [Identify users](tracking/identify.md)
- [Show the versions of an A/B test in your own code](tracking/tests-in-code.md) (servers, Next.js, edge, browser)
- [A/B tests and feature flags in your app](tracking/tests-in-apps.md) (React Native, iPhone, iPad and Mac, Android)
- [Forms in your app](tracking/forms-in-apps.md) (React Native, iPhone, iPad and Mac, Android)
- [Page speed](tracking/page-speed.md) (Core Web Vitals from real visitors)
- [Channels & UTM parameters](tracking/channels.md)
- [Proxy through your domain](tracking/proxy.md) (bypass ad blockers)
- [Cross-domain & subdomains](tracking/cross-domain.md) · [SPA & hash routing](tracking/spa-and-hash-routing.md)
- [Mobile apps (React Native, Expo) & web-to-app funnels](tracking/mobile-apps.md) (beta)
- [iPhone, iPad and Mac apps (Swift)](tracking/ios-and-mac.md) (beta) · [Android apps (Kotlin)](tracking/android.md) (beta)
- [App installs](tracking/app-installs.md): which ad or link led to them
- [Exclude visits](tracking/exclusions.md) · [Privacy, cookies & GDPR](tracking/privacy-and-cookies.md)

## Revenue
- [How revenue attribution works](revenue/README.md)
- [Marketing costs and profit](revenue/costs.md): type them in, upload a file, or let an AI assistant copy them
- [Why a sale has no source](revenue/README.md#why-a-payment-has-no-source), and how to fix it
- [Google Ads](revenue/ad-accounts.md): read what each campaign costs, every day (beta)
- [Meta Ads](revenue/meta-ads.md): the same for Facebook and Instagram, by campaign, ad set and ad (beta)
- Providers: [Stripe](revenue/stripe.md) · [Lemon Squeezy](revenue/lemonsqueezy.md) · [Polar](revenue/polar.md) · [Paddle](revenue/paddle.md) · [Shopify](revenue/shopify.md) · [Dodo Payments](revenue/dodo.md) · [Creem](revenue/creem.md) · [Gumroad](revenue/gumroad.md) · [Paystack](revenue/paystack.md) · [Razorpay](revenue/razorpay.md) · [WooCommerce](revenue/woocommerce.md) · [RevenueCat](revenue/revenuecat.md) (beta)
- [Any other provider (custom webhook) & writing an adapter](revenue/custom-provider.md)

## Product
- [Using the dashboard](features/dashboard.md)
- [MRR and churn](features/mrr.md)
- [Session replay](features/session-replay.md) (watch what buyers did before they paid, and where others left)
- [Heatmaps](features/heatmaps.md) (where people click and how far they scroll, buyers and others)
- [Forms](features/forms.md) (ask buyers how they found you, and see what each answer is worth)
- [A/B tests and feature flags](features/tests.md) (which version of a page brings more buyers, without a developer if you like)
- [Google Search Console](features/search-console.md) (keywords and their estimated revenue; beta)
- [Social: 𝕏 and Hacker News](features/social.md) (posts that mention you, and the revenue they bring; 𝕏 is in beta)
- [AI crawlers](features/ai-crawlers.md) (GPTBot, ClaudeBot and others, reported by your server)
- [Site Health](features/site-health.md) (what's wrong with your website, and what to do)
- [Alerts & digests](features/alerts.md)
- [Team, access & public dashboards](features/team-and-sharing.md)
- [Seller's report](features/seller-report.md) (a frozen link that shows a possible buyer your revenue by channel)
- [Live badge](features/live-badge.md) (visitors online and today, linking to your public dashboard)
- [Public numbers](features/public-numbers.md) (your revenue, read from Stripe, Polar or Paddle, for anyone to see)

## Developers
- [REST API](api/README.md) · [MCP server](api/README.md#mcp-server) · [ChatGPT, Claude and other assistants](guides/assistants.md) · [CLI](guides/cli.md) · [Player for phone apps](api/player.md)
- [Contributing](../CONTRIBUTING.md)

## Guides
- [Import history from Plausible or Google Analytics](guides/import-history.md) (Google Analytics is in beta)
- [Migrate from DataFast](guides/migrate-from-datafast.md)
- [Troubleshooting](guides/troubleshooting.md)
