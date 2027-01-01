# Upgrading, backups & data

## Upgrading

| Deployment | Command |
|---|---|
| Installed with the wizard (Cloudflare, Docker or Node.js) | `npm run update`. On Node.js, restart the server afterwards |
| Docker | `docker compose pull && docker compose up -d` |
| Cloudflare | `git pull && npm install && npm run deploy` |
| Vercel | Update your copy of the repository and push: [the steps](vercel.md#updating) |
| Node.js | `git pull && npm install && npm run build`, then restart the server |

Database migrations run automatically when the new version starts (or on the first request on Cloudflare and Vercel). They are safe to run concurrently (on PostgreSQL, instances that start at the same moment take turns: each migration runs in a transaction under an advisory lock, and applies once), and almost all of them only add tables, columns or indexes; the upgrade notes below say when one removes data (as migration 10 does with invitations that have no email address).

## Upgrade notes

### Upgrading to 0.6.0: A/B tests and feature flags

[Tests and flags](../features/tests.md) are new, and nothing on your website changes until you start one. If you want to
use them:

- **A test that changes the page in the browser** needs one more piece of code in the page's head. The test's page shows it.
  If your website shows the versions in its own code, it needs [a small file](../tracking/tests-in-code.md) instead.
- **In an app:** it needs a new version of the SDK: 0.4.0 for React Native and Expo, 0.6.0 for Swift, 0.2.0 for Android
  ([the guide](../tracking/tests-in-apps.md)). Update your server first. An app
  without tests doesn't need the new version.
- **The script through your own domain:** let through
  [the files and addresses for tests](../tracking/proxy.md#files-and-addresses-for-optional-features), and keep the files' names.
- **What others can see:** your website needs to know which tests are on, so their key, pages and changes are public while
  they run. The goal, your notes and the numbers aren't ([more](../features/tests.md#what-visitors-and-others-can-see)).
- **Without cookies,** a version holds for one visit, and visits are counted instead of visitors.

### Upgrading to 0.6.0: assistants and the API

- **Assistants can run tests** if you allow it, within limits that you set. Assistants you connected before can't. To
  change that, disconnect the assistant and connect it again ([more](../guides/assistants.md#let-an-assistant-run-ab-tests)).
- **Errors on pages:** an assistant without the box for names and emails still sees which pages have errors, but no longer
  the errors' texts. A text can have a name in it.
- **The phone app:** two new boxes next to its QR code say what a phone may do, once its version of the app can do it:
  [stop tests and turn flags on or off](../api/README.md#tests-and-flags), and watch recordings and see heatmaps. Both are off.
  For a phone that's connected already, tick what you want and connect it again. Whoever has the phone in their hand then sees
  what was on your pages: a name in a page's text too, unless you
  [hide it](../features/session-replay.md#what-is-hidden). All other keys can read tests and flags, but not change them, and get
  no recordings and no pictures of pages.
- **`payments` includes renewals,** as before. For new sales only, there's now `new_payments` and `new_revenue`.
- **Busy websites on Cloudflare:** reports through the API and for assistants now take turns. When one can't begin within
  20 seconds, the answer is `503` with `Retry-After`. A script of yours should then wait that long and ask again.

### Upgrading to 0.6.0: alerts

- **Names in messages** (a source, a page, a person) are plain text on every channel, and never links. Invisible spaces
  keep apps from making a link of them, and whoever copies a name copies those too.
- **Your own webhook:** this also goes for `title` and `text`. Use `data` in your program: it has exactly what was sent.

### Upgrading to 0.6.0: what share links show

- **Email addresses** in page addresses, campaign tags, exit links and goals read `[email]` on share links, and goal properties
  named like a person's details (email, name, phone and so on) aren't on them
  ([more](../features/team-and-sharing.md#what-a-link-never-says)). Members see everything as before.
- **Links with Revenue but without the Dashboard** only answer for what the Revenue tab shows: channel, referrer, campaign,
  country and landing page. To share pages, goals or devices too, add the Dashboard.
- **Tests** have a box of their own. It's off, also on links you already have.

### Upgrading to 0.5.0: numbers that change

**Tabs that stay open:** someone who comes back to an open tab after more than 30 minutes in the background now begins a
new visit. Before, the old visit went on, sometimes for days
([how it works now](../tracking/script-reference.md#when-a-visit-ends)). From the day you update:

- **Up:** visits, page views, returning visitors and **Direct**. The bounce rate can go up too: a short look at an old tab is
  a visit with one page.
- **Down:** pages and time per visit.
- **Sales** stay with the ad or link that brought the customer, unless you chose **Last touch**: then a sale after such a
  return goes to Direct. Goals after it count for Direct too.

How much changes depends on how long your visitors keep your pages open. Older visits stay as they are.

**"Paid back" in Profit** can come sooner than before: renewals that only name their subscription now count for the customer
who started it. So do their refunds.

### Upgrading to 0.5.0: what to set up

- **Failed payments, connected by hand:** add the events for them to your webhook, five in
  [Stripe](../revenue/stripe.md#failed-payments) and two in [Paddle](../revenue/paddle.md#failed-payments). Without them,
  sales come in as before. With one key, OpenRev adds them when someone opens **Settings → Revenue**.
- **The script through your own domain:** [errors on pages](../features/site-health.md#errors-on-your-pages) are off until
  you turn them on, and need one more file ([which one](../tracking/proxy.md#files-and-addresses-for-optional-features)).
- **Dashboards that are open while you update** can go blank once more. Reload them. From the next update on, they do that
  themselves.

### Upgrading to 0.5.0: what assistants can read

- When you connect an assistant, names and emails now have a box of their own, and so does what people wrote in your forms.
  Both are off until you tick them. Assistants you connected before still read names and emails, and don't read written
  answers. To change that, disconnect the assistant and connect it again
  ([more](../guides/assistants.md#what-an-assistant-can-read)).
- API keys stay as they are. With the new [form addresses](../api/README.md#forms), a key also reads written answers if the
  person who made it may.

### Upgrading to 0.4.0: emails, forms and WooCommerce

- **Alert emails:** each one now ends with a link that stops it for the reader. It needs `PUBLIC_URL`. With that set,
  everyone on an alert gets an email of their own ([more](../features/alerts.md#stopping-the-emails)).
- **Weekly digests** start with why the week was better or worse. You don't have to change anything.
- **WooCommerce without PHP:** the script in the guide never reported the order. If you pasted it into your shop, replace
  it with [the new one](../revenue/woocommerce.md#alternative-without-php).
- **The script through your own domain:** forms need one more file and address ([which ones](../tracking/proxy.md)).
- **Payment providers** that are connected stay as they are. Stripe, Polar, Paddle and Dodo Payments can also be
  connected [with one key](../revenue/README.md) now.

### Upgrading to 0.4.0: ChatGPT ads

Clicks on ads in ChatGPT now count as paid: source ChatGPT, channel **Paid Other** ([how](../tracking/channels.md#chatgpt-ads)).
Without campaign tags they were in **AI** or **Direct** before. If you buy these ads, expect those to go down and
Paid Other to go up from the day you update. Older visits stay as they are. If you saved costs for ChatGPT without a
channel, [choose one](../revenue/costs.md#chatgpt-ads).

### Upgrading to 0.3.2: busy websites on Cloudflare

With `RAW_MAX_GB`, daily totals now begin at 1 GB instead of half the limit, and more reports read them
([which ones](busy-websites.md#what-happens)). A database between those sizes adds up its past days in the background,
up to eight every 10 minutes, with rests so that visits still get through. Nothing is deleted sooner than before.

### Upgrading to 0.3.0: payments

- **Stripe webhooks on API version 2025-03-31 or later:** add the event `invoice_payment.paid` to your webhook in
  Stripe. Then a subscription's refund is credited to the visit that made the sale. Without it, the customer's latest
  visit gets it.
- **Test payments don't count any more.** Stripe, Lemon Squeezy, Creem, Shopify, Gumroad and Paystack say which payments
  are tests. For Paddle, Polar, Dodo Payments, Razorpay, WooCommerce and custom webhooks, open the connection of a test
  account in **Settings → Revenue** and turn on **This is a test or sandbox account**. On a staging website, turn on
  **Count test payments as revenue** in **Settings → General**. Tests recorded before the upgrade stay in your reports.
- **Older sales can get a source.** OpenRev looks once more at stored payments without one, in the background. Some of
  them move from "Unattributed" to a source.
- **Trials and plan changes** count better from now on, so new customers and MRR can differ from what 0.2.3 would have
  shown. Stored payments aren't changed. How each provider counts is in [its guide](../revenue/README.md#providers).

### Upgrading to 0.3.0: settings and files

- **Cloudflare, Workers Paid plan:** set `D1_QUERIES_PER_RUN` to `1000`. OpenRev counts the queries of its background
  jobs now, and otherwise keeps to the Free plan's 50 per run ([more](cloudflare.md#background-jobs)). With `RAW_MAX_GB`
  you don't need it.
- **Docker Compose:** the new settings only reach the container with the new compose file. If you changed yours, add the
  new lines of `environment`.
- **The script through your own domain:** page speed, session replay and heatmaps are off until you turn them on, and
  each needs its own file. Forward them too ([which ones](../tracking/proxy.md)).

### Upgrading to 0.2.3: Docker Compose passes every setting in `.env`

The compose files used to pass only part of `.env` to the container, so settings such as `RETENTION_DAYS`,
`ALERT_EMAILS_MEMBERS_ONLY`, `BASE_PATH` or `DATABASE_URL` did nothing there. Once you update your copy of the compose
file they all apply: [check your `.env` first](docker.md#updating), above all `RETENTION_DAYS` (deletes old raw data)
and `DATABASE_URL` (another database).

If the startup log warns that the SQLite database is outside `DATA_DIR`, that file is not in the Docker volume and is
lost when the container is recreated. Stop OpenRev, copy the file into the volume, and only then remove `DATABASE_URL`:
removing it first starts an empty database.

The dashboard no longer loads the `image` a website sends with [`identify`](../tracking/identify.md): visitors show
their initials. The image is still stored and returned by the API.

### Upgrading to 0.2.3: Lemon Squeezy MRR, account tokens over MCP

- **Lemon Squeezy:** a subscription's first payment now counts toward MRR, where it used to start at the first
  renewal. Select the `subscription_created` event on your Lemon Squeezy webhook if it isn't selected yet. For
  subscriptions that started earlier, click **Import history** again: it reads subscriptions too and links their
  first payments, each with its plan's billing interval. Nothing is counted twice.
- **MCP:** an instance admin's account token reaches the websites the admin is a member of, as it already did over the
  REST API. If an assistant used such a token for other websites, add the admin to those websites.
- The database gets one new table (`payment_links`) on the first start; there is nothing to do.

### Upgrading to 0.2.2: removed people leave email alerts, and the dashboard has a page policy

Removing a member now takes their address out of the website's email alerts, and deleting an account takes it out of
every website's. An alert with no one left is turned off. Addresses of people removed before the update stay where they
are: check the recipients in **Settings → Alerts**.

The dashboard's pages now have a Content-Security-Policy that only lets OpenRev's own scripts run. If a proxy in front
of OpenRev adds scripts to them, the browser blocks those.

### Upgrading to 0.2.1: PostgreSQL reads time out

On PostgreSQL, a read query now has `DATABASE_STATEMENT_TIMEOUT` seconds to finish (default `30`; `0` turns the limit
off), so one slow query can't hold a pooled connection while other requests wait. Before, reads had no limit. A read
that takes longer is cancelled and its request fails with "ran longer than 30s". Writes, imports, migrations, CSV
exports, revenue recomputes and backfills aren't limited. If dashboard or API requests on a very large website start
failing this way, raise `DATABASE_STATEMENT_TIMEOUT` (see [configuration](configuration.md)).

"Waited longer than 30s for a free connection" has two causes. Either every connection in the pool was busy for that
long: raise `DATABASE_POOL_SIZE`, or look for what keeps them busy. Or PostgreSQL was slow to accept a new connection:
check that the database is reachable from OpenRev, and how long it takes to open a connection (network, TLS, a
connection pooler or a database that was asleep).

OpenRev cancels a read with a cancel request on a new connection. If that request can't get through (a connection
pooler may not pass it on), OpenRev logs "Couldn't cancel a database read", and the read keeps its connection until it
ends. Set `statement_timeout` on the database role to end such reads on the server (see [configuration](configuration.md)).

### Upgrading to 0.2.0: invitations are for one email address

Invitations now need an email, and only that address can use the link. Pending invitations created without an email
are deleted when you update, since they can't be tied to anyone: invite those people again by email from
**Settings → Team**.

### Upgrading to 0.2.0: who sees revenue

Team members now need **Can see revenue** to see revenue
([who sees revenue](../features/team-and-sharing.md#who-sees-revenue)). After the update, only owners see it: admins
and viewers who saw revenue before don't, in the dashboard, their API keys, the CLI, MCP, exports or emailed alerts,
until an owner turns it on for them. **After updating, grant "Can see revenue" in Settings → Team to the members who
should keep seeing it.** A notice there reminds each owner once (and each admin, once they can see revenue). Only
members who can see revenue can grant it, so an admin who lost it can't turn it back on for themselves. Invitations
that were pending start without it too.

Payment alerts and digests that already exist keep sending to their Slack, Discord, Telegram, webhook and outside
email destinations, whoever set them up. **Check them in Settings → Alerts after updating**, and delete any that point
somewhere that shouldn't see revenue. From now on only members who can see revenue can create or change them.

**Hide revenue** is now **Hide revenue on share links**. It keeps its value, but only applies to public share links,
where it now removes revenue on the server. Owners and members with **Can see revenue** see revenue in the dashboard
even when it's on.

### Social keywords match whole words

Keywords now match [whole words and phrases](../features/social.md#keywords-and-exclusions), so `Spectr` no longer
finds "Spectrum". Posts found before the update that only matched inside a longer word stay until you save the social
settings once (**Settings → General → Social: 𝕏 and Hacker News → Save**, unchanged is fine). That removes them,
except posts that link to your website or that visits were credited to, and doesn't start the searches over.

## Backups

| Database | Backup |
|---|---|
| SQLite | Copy `data/openrev.db` (use `sqlite3 data/openrev.db ".backup backup.db"` while running), or snapshot the Docker volume. |
| PostgreSQL, also Neon on Vercel | `pg_dump "$DATABASE_URL" > openrev.sql` |
| Cloudflare D1 | `npx wrangler d1 export openrev --remote --output openrev.sql` (and D1 Time Travel). |

[Session recordings](../features/session-replay.md#storage) aren't in the database: back up their folder or bucket separately if you want to keep them.

With an [archive](busy-websites.md#archive) of deleted visits, back up its folder too.

Keep `OPENREV_SECRET` with your backups — it's needed to decrypt stored payment-provider credentials (you can always re-enter them).

## Exporting data

Owners and admins can download the raw sessions, events, payments, failed payments, costs and visitors of a website from **Settings → Data**, as CSV or JSON. Payments, failed payments and costs are only there for people who can see revenue. [Errors on your pages](../features/site-health.md#errors-on-your-pages) aren't in these downloads. The [API](../api/README.md) has visitors, payments and costs too, a page at a time.

- **There's no limit on rows.** Pick the first and the last day, or leave them empty to get everything. Days are in the website's timezone. For visitors, it's everyone who was first seen before the end of the period and last seen after its start. For costs, it's every cost with a day in the period. For failed payments, it's the day they first failed.
- **You get the whole file or none.** The page shows how many rows there are and how many it has. It saves the file once it has all of them. If the connection breaks, **Continue** goes on where it stopped. If someone adds, removes or moves a form's questions during a CSV download, it has to start again. Keep the page open until then.
- **It doesn't slow down counting visits.** Rows are read a few thousand at a time. On Cloudflare D1, it rests in between, so a big table takes some minutes.
- **Excel** shows 1,048,576 rows of a file at most. Pick a shorter period, or open the file with another program.

You can also open the address of a download yourself, signed in: `/api/sites/{id}/export/events?from=2026-01-01&to=2026-01-31&format=json`. It comes as one file, with the number of rows in its name (`…-76805-rows.json`). If it breaks off, your browser or `curl` reports an error, and the rows are fewer than the name says. On Vercel, use the page for big tables: a single request may only run for some minutes there.

On Cloudflare, one request can only do so much, so big files come in parts. The page does that by itself. If you open the address yourself, add `part=1`, then `after=` with the `X-Next` header of each answer, until one has `X-Last: 1` instead. An answer with neither isn't complete: a proxy took the headers away. The parts one after another are the file.

| Cloudflare plan | Rows in one part | Rows in one file, without parts |
|---|---|---|
| Free | 500 (50 answers of a form) | The same as one part |
| Workers Paid, with [`D1_QUERIES_PER_RUN`](cloudflare.md#background-jobs) set to `1000` | 2,000 (500 answers of a form) | 1,000,000 |

A bigger file without parts is refused with an error that says so. You never get half a file that looks complete.

In a CSV file, text cells that start with `=`, `+`, `-` or `@` are prefixed with an apostrophe (`'`) so spreadsheet apps don't run them as formulas. So is what looks like a formula after a semicolon or line break inside a text, as some of them split there. JSON has them as they are. With [`RAW_MAX_GB`](busy-websites.md), an export only has the visits that are left, and the page says from which day; the archive has the rest.

## Moving between databases

Export the data from the old instance, or use the database's own tools; the schema (`src/server/db/migrations.ts`) is identical on D1, SQLite and PostgreSQL.
