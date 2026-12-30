# Google Play listing

Copy each field into the Play Console, under Grow users, Store presence, Main store listing. Google's limits are in brackets.

## App name [30]

Recommended: **OpenRev: Revenue Analytics**

If you want another one: `OpenRev Web Analytics`, or `OpenRev for Websites`. The name under the icon stays `OpenRev`.

## Short description [80]

> See what makes you money: visitors, sales and where each one came from.

## Full description [4000]

```
OpenRev shows which channels, pages and campaigns actually bring in money. This app puts your OpenRev on your phone and tablet.

HOW IS TODAY GOING?
Open the app and you know: revenue, visitors, conversion and revenue per visitor, next to yesterday at the same time. See who's on your website right now, and the latest sales with where each one came from.

YOUR REPORTS, MADE FOR TOUCH
• Drag across any chart to read a day or an hour
• Channels, sources, campaigns, pages, countries, devices and goals, each with its visitors and its revenue
• Funnels: where people drop out on the way to paying, and what each step is worth
• Google searches, posts on X and Hacker News, and AI crawlers, for websites that follow them
• A map of your visitors' countries, and your own notes on the chart
• Payments, renewals and refunds
• MRR, subscribers, churn and customer value, and which sources your recurring revenue comes from
• Visitors one by one, with their whole journey from the first visit to the sale
• Any period, compared with the one before, and filters you can combine with one thumb

ON YOUR HOME SCREEN
A widget shows a website's day, in any size. Hold the app's icon to jump straight to a website, or to find a visitor.

MADE FOR TABLETS TOO
A sidebar with all your websites, reports side by side, and keyboard shortcuts.

CONNECT IN A MINUTE
Scan the code your OpenRev shows under Account, or type its address and a token. The app only shows your reports: it never changes them.

ALL YOUR WEBSITES
Connect more than one OpenRev and switch between websites with a tap. Every website keeps its own currency and time zone.

PRIVATE BY DESIGN
The app talks only to your OpenRev. No tracking, no ads, no analytics in the app, nothing sent to anyone else. Your key is encrypted on this device. What your account can't see, such as revenue, the app doesn't show.

NO OPENREV YET?
Choose the demo and look around. It works without an account and without a connection.

OpenRev, the web analytics this app connects to, is open source: github.com/CrowdLinker/OpenRev

The app needs OpenRev 0.2.0 or later. Signing in with a code needs 0.3.0; before that, enter the address and a token.
```

Google has no field for keywords: it reads the texts above. Don't add lists of words or names of other companies; its rules on metadata forbid both.

## What's new, version 1.0 [500]

> The first version. Tell us what you miss: github.com/CrowdLinker/OpenRev/issues

## Everything else

| Field | Value |
|---|---|
| App or game | App |
| Category | Business |
| Tags | Analytics, or the nearest that Google offers |
| Price | Free, no in-app purchases. A free app can never become a paid one |
| Email (public) | an address for support that you read |
| Website | https://openrev.si |
| Privacy policy | https://openrev.si/privacy/app (see [data-safety.md](data-safety.md): it has to mention Android first) |
| Ads | contains no ads |
| Target audience | 18 and over |
| Content rating | the questionnaire's category "Utility, productivity, communication or other", "No" to everything |
| News, health, finance, government app | no to all. It shows sales; it doesn't handle money |

## Pictures

Everything is from the demo, so nobody's figures are in it. `PlayStore/screenshots` has them in the shapes Google asks for:

| Field | File | Size |
|---|---|---|
| App icon | `icon-512.png` | 512 × 512. Google rounds its corners |
| Feature graphic | `feature-1024x500.png` | 1024 × 500 |
| Phone | `phone-1-today` to `phone-6-dark` | 1215 × 2160, 9:16 |
| 7-inch and 10-inch tablet | `tablet-1-today` to `tablet-6-dark` | 2560 × 1440, 16:9 |

To make them again: `DEMO_GOOD_DAY=1 ./gradlew :app:recordRoborazziDebug --tests '*StoreTest*'`, best in the afternoon of a weekday in New York. They land in `screenshots/jvm/store-*.png`.
