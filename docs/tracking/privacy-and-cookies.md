# Privacy and cookies

OpenRev is self-hosted: the data goes to your server and nowhere else. This page explains what the script collects, what it stores in the browser, and the three tracking modes: cookies, cookieless, and cookieless until the visitor consents.

*This is a technical description, not legal advice. Check your obligations (GDPR, ePrivacy, CCPA…) with someone qualified.*

## What is collected

For each visit, OpenRev records:

| Data | Details |
| --- | --- |
| Page | Hostname and path. The query string is dropped, except UTM parameters and `ref` / `via` / `source`, which are stored on the session, and the ids of the ad campaign, ad group and ad. Click ids such as `gclid` and `oppref` aren't stored. |
| Referrer | Origin and path of the referring page (no query string). Referrals from your own domains are ignored. |
| Device | Browser and version, OS and version, device type (from the user agent and screen width), browser language. The raw user agent is not stored. |
| Location | Country, region, city and approximate coordinates, derived from the IP address. |
| Activity | Pageviews, engaged time (added to the session duration), outbound link clicks, goals and their properties. |
| Page speed (only if you turn it on) | How long the page took to load and react, as counts per page, country, browser and device type, and the load time on the pageview. See [Page speed](page-speed.md). |
| Session replay (only if you turn it on) | What the visitor saw and did: the page as it looked, with typed text, emails and digits hidden in the browser, and their clicks, scrolls and moves. See [Session replay](../features/session-replay.md#what-is-hidden). |
| Heatmaps (only if you turn them on) | Where on a page the visitor clicked and how far down they got, without any text. Kept with the visitor for a week (two at most, if the server falls behind; less with a shorter `RETENTION_DAYS`), then only as totals per page and day. Now and then one visit sends a picture of the page, with the same things hidden as in a recording. See [Heatmaps](../features/heatmaps.md#privacy). |
| A/B tests (only while one runs) | Which version of a page a visitor saw, when they saw it first and when they reached the test's goal. One line per visitor and test, or per visit where there are no cookies. |
| Identity (only if you send it) | User id, name, email, avatar URL and custom properties from [`identify`](identify.md). |
| Payments (only if you connect a provider) | Amount, currency, customer email/name and ids from your payment provider. |

### The IP address is not stored

OpenRev uses the IP address while it processes the request, for three things: geolocation, IP [exclusion rules](exclusions.md), and the anonymous visitor id in cookieless mode. It's never written to the database.

Your website's server can also send the addresses of [AI crawlers](../features/ai-crawlers.md#real-or-fake). OpenRev compares them with the lists that the crawlers' operators publish, and doesn't store them either.

### Geolocation

- **Node / Docker:** OpenRev looks up the IP in a local database file. By default it downloads the free [DB-IP](https://db-ip.com) Lite City database (CC BY 4.0) into its data folder when the server starts and the file is missing or more than 35 days old. You can point it to your own DB-IP or MaxMind GeoLite2 `.mmdb` file, or turn off the download; see the [configuration options](../self-hosting/configuration.md). If no database is loaded, location headers from your host (Vercel, Netlify, CloudFront, Google Cloud, Cloudflare) are used when present.
- **Cloudflare Workers and Vercel:** OpenRev uses the location Cloudflare or Vercel attaches to each request.

Either way, no IP address is sent to a third-party geolocation API.

## Cookie mode (default)

The default script (`/js/script.js`) sets two first-party cookies:

| Cookie | Lifetime | Purpose |
| --- | --- | --- |
| `openrev_visitor_id` | 1 year, renewed on every visit | Random id that recognizes a returning visitor, so a payment days later can be credited to the visit that brought them |
| `openrev_session_id` | 30 minutes, renewed on activity | Random id that groups the pages of one visit |

Both are random UUIDs, not derived from any personal data. They're set by the script on your domain (shared across subdomains when `data-domain` is set), with `SameSite=Lax` and `Secure` on HTTPS. They're never shared with other websites.

Cookie mode gives the most accurate data: returning visitors, multi-day journeys and attribution of payments made days or weeks after the first visit. In the EU and UK, storing a persistent identifier on a visitor's device generally falls under ePrivacy rules, which may require consent depending on your use and jurisdiction.

## Cookieless mode

In cookieless mode the browser stores no cookies and no visitor id.

- **Visitor id:** computed on the server for each request as a SHA-256 hash of a random daily salt, your website id and domain, the visitor's IP address and user agent. Only a shortened hash is stored.
- **Daily salt:** a new random salt is created every day (UTC) and deleted after 3 days, so the hash can't be recomputed afterwards and the same person gets a different id each day.
- **Session id:** kept in the tab's `sessionStorage` (cleared when the tab closes), replaced by a new one [when the visit ends](script-reference.md#when-a-visit-ends).

### Trade-offs

- A returning visitor counts as new each day (UTC). Multi-day journeys, multi-day funnels and first-touch attribution only work within a day.
- Payments made on a later day can't be linked to the original visit through the visitor id.
- Payment links aren't tagged and Shopify carts don't get the visitor id, since there's none in the browser. Checkout success page detection (`?session_id=cs_…`), `openrev("payment", { email })` and email matching still work. See [Revenue](../revenue/README.md).
- Visitors sharing an IP address and browser version on the same day (an office, a school) can be counted as one.

### Turn it on

1. **Settings → General → Cookieless mode**: turn it on and save. The server then ignores any visitor id sent by the browser and always uses the hash.
2. **Switch the script** to `/js/script.cookieless.js` (or add `data-cookieless="true"`). The snippet in **Settings → Tracking code** updates automatically once the setting is on.

```html
<script
  defer
  data-website-id="YOUR_WEBSITE_ID"
  data-domain="example.com"
  src="https://analytics.example.com/js/script.cookieless.js"
></script>
```

Do both. With only the setting, the old script keeps setting cookies (which the server then ignores). With only the script, nothing breaks, but the setting keeps the dashboard snippet in sync.

## Cookieless until consent

If you show a cookie banner, use the consent build, `/js/script.consent.js`. It works like cookieless mode until the visitor accepts, then like cookie mode.

- **Before consent:** no cookies and no visitor id in the browser. The server counts the visitor with the daily hash, like in cookieless mode, and the session id lives in the tab's `sessionStorage`.
- **When the visitor accepts:** the script sets the visitor and session cookies, plus `openrev_consent=1` (1 year), and tells the server. The server moves the current visit (its pageviews, goals and payments, and what `identify` recorded) from the anonymous hash to the visitor's new id, which is the visit's id from before, even if the visit began before midnight UTC, when the daily hash changes. The script sends it once its earlier request has landed, so the visit exists on the server, and retries twice if it fails. The visit isn't counted twice, and a payment keeps the source that brought the visitor in. Only the current visit moves; earlier visits stay anonymous.
- **On later visits:** the `openrev_consent` cookie tells the script that the visitor accepted, so it uses cookies from the first pageview.
- **When the visitor withdraws consent:** the script deletes its three cookies and goes back to cookieless, in a new session. What was measured or recorded on the page and not sent yet is dropped, and the visitor id is taken out of links that were already tagged with it. What was sent before stays: [erase the visitor](#gdpr-notes) to delete it. An id that's already in a Shopify cart stays there until the cart is gone.
- **Other tabs that are open** follow when the visitor comes back to them, or with the next event they send. Until then, one can go on recording for up to half a minute, but what it recorded after the withdrawal isn't sent. A tab the visitor duplicated before they accepted doesn't hear of a later withdrawal until it's reloaded: it goes on without cookies, but with the same visit id.
- **When the visitor refuses without having accepted before:** the visit goes on being counted without cookies. Recording and heatmaps stop, also if you turned them on for visitors tracked without cookies. The script doesn't store the answer, so tell it on every page. Most consent tools do.
- **When consent is given again:** everything starts anew with the next page the visitor opens, in the new session.

Leave **Settings → General → Cookieless mode** off: with it on, the server ignores visitor ids, consent included.

### Connect it to your banner

Use the consent build with the queue snippet:

```html
<script>
  window.openrev = window.openrev || function () { (window.openrev.q = window.openrev.q || []).push(arguments); };
</script>
<script
  defer
  data-website-id="YOUR_WEBSITE_ID"
  data-domain="example.com"
  src="https://analytics.example.com/js/script.consent.js"
></script>
```

Then call OpenRev from your consent tool's accept and reject handlers:

```js
openrev("consent", true); // the visitor accepted analytics cookies
openrev("consent", false); // the visitor refused or withdrew consent
```

`"granted"` and `"denied"` work too. Calls made before the script loads (through the queue snippet) apply before the first pageview, so a visitor who accepts right away is tracked with cookies from the start.

With Cookiebot, for example:

```js
window.addEventListener("CookiebotOnAccept", () => openrev("consent", Cookiebot.consent.statistics));
window.addEventListener("CookiebotOnDecline", () => openrev("consent", false));
```

### Google Consent Mode

If your site already uses [Google Consent Mode](https://developers.google.com/tag-platform/security/guides/consent), directly with `gtag` or through a consent tool that updates it, add `data-consent="google"` instead of calling `openrev("consent", …)`:

```html
<script
  defer
  data-consent="google"
  data-website-id="YOUR_WEBSITE_ID"
  data-domain="example.com"
  src="https://analytics.example.com/js/script.consent.js"
></script>
```

OpenRev then follows `analytics_storage`. `granted` switches it to cookies, and an `update` to `denied` takes it back to cookieless. A `default` of `denied` leaves alone the cookies of a visitor who accepted on an earlier visit, because consent tools send the stored choice as an `update` right after. It works whether Google's tag loads before or after OpenRev.

### Trade-offs

Until a visitor accepts, cookieless mode's [trade-offs](#trade-offs) apply. A visitor who never accepts counts as new each day, and their later payments can only be linked through the checkout success page, `identify` or their email. Visitors who accept get cookie-mode attribution from the visit where they accepted.

## Tests in the browser

A website that tests changes in the browser has one more line in its head. It loads `/js/script.tests-head.js` and the live tests, and shows each visitor one of the two versions.

- **The version isn't stored.** It's calculated from the id the tracker uses anyway: the visitor id with cookies, or the visit's id without them and before consent. On a visitor's first page this file runs before the tracker, so it makes the id in the same place, and the tracker goes on with it. It sets a cookie only when it finds the tracker's script tag on the page and that one may set cookies too. It tells that from the file's name, so [keep the name](proxy.md#keep-the-files-names) when you serve the file from your own domain. Otherwise the visitor sees the original and isn't counted.
- **It holds a page back** until the answer is there, for half a second at most, whenever a page with a test loads. The browser keeps the answer for a minute, so the next page within that time hardly waits. That makes the page slower for both versions, and [page speed](page-speed.md) shows it. On the other pages the file loads once they're done.
- **It works on websites made with React or Vue,** such as those with Next.js and Nuxt. When these start, they compare each text with their own. So while React is at work on the page, a script that reads a changed text can get the old one, until 5 seconds after the page has loaded at the latest. Vue may say once in the browser's console that the page "contains mismatches". Visitors don't notice either, and session recordings have the new text.
- **Looking at a test isn't a visit.** Whoever opens a preview link, or the link to change a test on the page, isn't tracked and gets no id. A preview lasts until "Close" or until the tab is closed.
- **A test can send half of the visitors to a second page.** While it runs, keep both pages. If you want to delete or redirect the second one, stop the test first.
- What it keeps in the tab is in the table below. None of it says who the visitor is.

## Other browser storage

| Key | Storage | When |
| --- | --- | --- |
| `openrev_session_id`, `openrev_session_id_t` | `sessionStorage` | Cookieless mode, and the consent build before consent |
| `openrev_cart` | `sessionStorage` | Shopify stores only: remembers that the cart was tagged |
| `openrev_forms` | `localStorage`, or `sessionStorage` without cookies | Only on websites that show forms: which ones this browser has seen, so that nobody is asked twice, and when it last asked whether there was a sale. Withdrawing consent deletes it |
| `openrev_late` | `sessionStorage`, also without cookies | Only on websites with [tests in the browser](#tests-in-the-browser): `1` when the test came too late in this tab, so that the rest of the visit shows the original |
| `openrev_from`, `openrev_jump` | `sessionStorage`, also without cookies | Only while a test sends a visitor to a second page: the page they came from before, and which test and version it is. Both are deleted by the next page that has OpenRev |
| `openrev_jumps` | `sessionStorage`, also without cookies | Only on websites with a test that has a second page: how often this tab was sent there, and when, so that a page that sends visitors back can't do it without end |
| `openrev_preview`, `openrev_preview_at`, `openrev_tries` | `sessionStorage`, also without cookies | Only for someone who opened a preview link of a test: which version they look at, the page they started on, and how often its check ran. Visitors never have them |
| `openrev_tests` | `sessionStorage` | Only on pages with an A/B test: which tests were already counted in this tab, each with a number from 0 to 9,999 that decides the visitor's version. Their id can't be calculated from it |
| `openrev_ignore` | `localStorage` | Only if you [exclude your browser](exclusions.md#exclude-your-own-visits) |

The script also reads DataFast's `datafast_visitor_id` / `datafast_session_id` cookies if they exist, to keep visitors continuous after [switching from DataFast](../guides/migrate-from-datafast.md).

## Errors on pages

Off unless you turn it on ([Site Health](../features/site-health.md#errors-on-your-pages)). OpenRev then keeps the message, file and
line of what fails on your pages, with the browser, and which visits had it on which page.

- **What's taken out:** emails, long numbers, ids, quoted data and query strings, in the browser before anything is sent and
  again on the server. Never the whole stack. Only owners and admins can read the texts (on a
  [demo instance](../features/team-and-sharing.md#demo-instances), which has made-up data only, anyone with the share link).
- **Do Not Track and Global Privacy Control:** nothing is collected from these visitors.
- **Consent and cookieless mode:** it stores nothing in the browser. Without consent, an error belongs to the same daily
  visitor as the visit; with consent it moves along with it. When consent is withdrawn, what wasn't sent yet isn't sent.
- **How long:** which visits had an error, and on which pages, for 7 days, the texts and daily counts for 30, or less with a shorter
  `RETENTION_DAYS`. A text that only one visitor had goes with their visit.
- **Deletion:** erasing a person deletes which errors they had, and the texts and pages that only they had. Turning it off, or
  resetting or deleting the website, deletes everything.

## GDPR notes

- **Where data lives:** on your OpenRev server and database. For the tracking data OpenRev collects, your hosting provider is the only processor involved. Services you connect are separate: assess your payment providers on their own, and note that alerts (Slack, Discord, Telegram, webhooks, email via Resend or your SMTP server) can include customer names and emails.
- **Personal data:** in cookie mode the visitor id is a pseudonymous identifier. Data you send with `identify` (names, emails) and payment data from providers is personal data. Mention OpenRev in your privacy policy and have a legal basis for it.
- **Minimization:** don't put personal data in goal properties or URLs. Query strings are dropped, but paths are stored as they are.
- **Retention:** by default, data is kept until you delete it. Set `RETENTION_DAYS` on your instance to delete raw events and sessions older than that many days automatically ([configuration](../self-hosting/configuration.md)). [`RAW_MAX_GB`](../self-hosting/busy-websites.md) isn't meant for this: it deletes by size, not by age, and keeps the visits of people who paid.
- **Access and export:** **Settings → Data** exports raw data as CSV or JSON. **Visitors** lets you search by name, email or user id to see everything recorded about a person.
- **Deletion:** owners and admins can [erase one person](../features/dashboard.md#erasing-a-person) from the dashboard or the API, with their recordings and what [heatmaps](../features/heatmaps.md#privacy) keep of them. **Settings → Data** can reset or delete a whole website's data. With an archive of old visits, [one more step](#erasing-a-person-from-the-archive) is needed.
- **Shared dashboards:** public share links hide names and emails, [also in page addresses, campaign tags and goals](../features/team-and-sharing.md#what-a-link-never-says), and leave visitor, session, transaction, subscription and checkout ids out of realtime and payment data. OpenRev counts how often a link was opened, and stores nothing about who opened it. The IP address is only held in the server's memory for a while, so that one visitor can't push the count up.

### Failed payments

When a payment fails, the person may never become a customer. OpenRev then stores no name, email or customer id. What it keeps:

- the amount and currency, when it failed, how often it was tried and when the next try is
- the reason, such as "The card has expired"
- the payment provider, and the payment's id there
- the visitor id, if the visitor is known, with the visits that led to the purchase
- the channel, source and campaign they came from, as text

30 days after the last try, the payment's id, the visitor id and the link to the visits are deleted. The rest stays for the reports and names nobody.

For someone who has paid you before, that's different: OpenRev keeps those ids, and their customer and subscription id at the provider, as it does for their sales.

When Paddle cancels a payment, OpenRev keeps its id for 30 days, with nothing about the person. Otherwise a late event could show it as still owed.

Erasing a person deletes their failed payments, and so do resetting and deleting the website. With `RETENTION_DAYS`, all failed payments go after that many days.

### Erasing a person from the archive

This is only for you if you set [`RAW_MAX_GB`](../self-hosting/busy-websites.md) and keep an archive of the visits it
deletes. [Erasing a person](../features/dashboard.md#erasing-a-person) takes them out of the database, but not out of
the archive. That has visitor ids, but no names or emails from profiles. Paths and goal properties are in it as they came.

1. **Write down their visitor ids first.** Once they're erased, you can't look them up any more. Search for the person
   under **Visitors**, by name, email or user id, and open each profile: its address ends with the id. One person can
   have several, one for each browser.
2. Erase them in OpenRev.
3. Take them out of the archive:

   ```bash
   node scripts/forget-visitor.mjs /data/archive <visitor id> <another visitor id>
   ```

   In Docker, run it in the container: `docker exec openrev node scripts/forget-visitor.mjs /data/archive <visitor id>`,
   or with Compose `docker compose exec openrev node scripts/forget-visitor.mjs /data/archive <visitor id>`.

   For an R2 bucket, copy it to a folder first and back afterwards, for example with
   [rclone](https://developers.cloudflare.com/r2/examples/rclone/).

Keep this order: a day that is archived before you erase them still has their visits.

**Daily totals** have no visitor ids, names or emails, only counts per page, source, goal and so on. Days that still have
all their visits are added up again without the person. Older ones stay as they are. If you put personal data in paths or
goal properties, look for it in the table `rollup_stats` (columns `value` and `meta`).

## Choosing a mode

| | Cookie mode | Cookieless mode | Cookieless until consent |
| --- | --- | --- | --- |
| Stores an identifier in the browser | Yes (1 year) | No | After consent (1 year) |
| Recognizes returning visitors | Yes | Same day only | Once they've accepted |
| Revenue attribution over days or weeks | Yes | Limited to the same day, or by email | For visitors who accept |
| Automatic payment link tagging | Yes | No | After consent |
| Accuracy for shared IPs | High | Lower | High after consent |

If you show a consent banner, use the [consent build](#cookieless-until-consent): it counts every visitor, and gives full revenue attribution for those who accept. If you can't store anything on the device without consent and don't want a banner, use cookieless mode and rely on [identify](identify.md) and checkout metadata to connect payments. Cookie mode suits sites that don't need consent for it.
