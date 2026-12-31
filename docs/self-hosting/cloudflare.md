# Deploy OpenRev on Cloudflare (Workers + D1)

Cloudflare is the recommended way to run OpenRev: it is serverless, global, needs no maintenance and fits comfortably in the **free tier** for small sites (100,000 Worker requests per day, D1 databases up to 500 MB). Each pageview or event is one request.

What gets deployed to **your** Cloudflare account:

| Resource | Purpose |
|---|---|
| Worker `openrev` | API, event collection, webhooks, MCP server, and the dashboard's page, so it can work under a [path](sub-path.md) |
| Workers Static Assets | The dashboard's scripts and styles, and the tracking script (`/js/script.js`) |
| D1 database `openrev` | All analytics, payments and settings (created automatically) |
| R2 bucket (optional) | [Session recordings](../features/session-replay.md#cloudflare), if you use session replay |
| Cron Trigger (every 10 min) | Alerts, traffic-spike checks, daily/weekly digests, FX rates, cleanup |

Visitor geolocation comes for free from Cloudflare (`request.cf`), including city and coordinates for the realtime globe.

## Option 1 — one command

Requirements: Node.js 22.13+ and git.

```bash
curl -fsSL https://raw.githubusercontent.com/CrowdLinker/OpenRev/main/install.sh | bash -s -- --target cloudflare
```

or, from a clone:

```bash
git clone https://github.com/CrowdLinker/OpenRev.git && cd OpenRev
npm install
npm run setup -- --target cloudflare
```

The wizard:

1. logs you in with `wrangler login` (a browser window opens) if needed,
2. asks for a Worker name (default `openrev`),
3. builds the dashboard and tracking script,
4. runs `wrangler deploy` — Wrangler **creates the D1 database automatically** on the first deploy and links it to the Worker,
5. stores a random `OPENREV_SECRET` with `wrangler secret put` (used to encrypt payment-provider credentials),
6. prints your URL, e.g. `https://openrev.your-subdomain.workers.dev`.

Open the URL and create your admin account. Database migrations run automatically on the first request.

## Option 2 — Deploy button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CrowdLinker/OpenRev)

Cloudflare copies the repository to your GitHub/GitLab account, provisions the D1 database, prompts for `OPENREV_SECRET` (generate one with `openssl rand -hex 32` and keep a copy: changing it later means re-entering your payment-provider keys) and sets up Workers Builds so every push to your copy redeploys automatically.

## Option 3 — manually

```bash
git clone https://github.com/CrowdLinker/OpenRev.git && cd OpenRev
npm install
npx wrangler login
npm run deploy                                    # builds and runs wrangler deploy
openssl rand -hex 32 | npx wrangler secret put OPENREV_SECRET
```

## Custom domain

Cloudflare dashboard → **Workers & Pages** → your Worker → **Settings → Domains & Routes → Add → Custom domain** (e.g. `analytics.example.com`). Then set the public URL so alerts, emails and webhook URLs use it:

```jsonc
// wrangler.jsonc
"vars": {
  "PUBLIC_URL": "https://analytics.example.com",
  "DISABLE_SIGNUP": "false"
}
```

and redeploy with `npm run deploy`.

Tip: serving OpenRev from a subdomain of the website you track (e.g. `stats.example.com`) also makes the script first-party, which avoids most ad blockers.

## Configuration

Set variables in `wrangler.jsonc` → `vars`, and secrets with `npx wrangler secret put NAME`:

| Name | Type | Description |
|---|---|---|
| `OPENREV_SECRET` | secret | Encrypts provider credentials. Set by the wizard. |
| `PUBLIC_URL` | var | Public URL of the instance. |
| `DISABLE_SIGNUP` | var | Sign-ups close after the first (admin) account; `true` keeps them closed even if an admin re-opens them. |
| `RESEND_API_KEY` | secret | Sends emails (invites, email alerts, digests) with [Resend](https://resend.com). Used instead of SMTP when both are set. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_SECURE` | var | Sends emails through your own SMTP server instead ([email](configuration.md#email)). Port 25 is blocked on Workers: use 587 (STARTTLS) or 465 (TLS). |
| `SMTP_PASSWORD` | secret | The SMTP password. |
| `OPENREV_EMAIL_FROM` | var | Sender, e.g. `OpenRev <analytics@example.com>`. Required with SMTP. |
| `ALERT_EMAILS_MEMBERS_ONLY` | var | `true`: email alerts only go to people who can see the website ([email](configuration.md#email)). |
| `RETENTION_DAYS` | var | Delete raw events/sessions older than N days. |
| `D1_QUERIES_PER_RUN` | var | How many D1 queries one run of the background jobs may use. Default `50`, which is the Free plan's limit. On Workers Paid, set `1000` ([more](#background-jobs)). |
| `RAW_MAX_GB` | var | How big the database may get before the oldest visits are kept as daily totals only. See [Years of data on a busy website](busy-websites.md). |
| `ARCHIVE` | R2 bucket | Optional: [copies](busy-websites.md#archive) of the visits that `RAW_MAX_GB` deletes. |
| `GOOGLE_CLIENT_ID` | var | Google OAuth client for **Connect with Google** (GA4 imports, Search Console). See [Connect with Google](google-oauth.md). |
| `GOOGLE_CLIENT_SECRET` | secret | That client's secret. |
| `GOOGLE_OAUTH_PROXY_URL`, `GOOGLE_OAUTH_PROXY_CLIENT_ID`, `GOOGLE_OAUTH_PROXY_CLIENT_SECRET` | var, var, secret | Instead of a Google client: an [OAuth proxy](google-oauth.md#sharing-one-google-client-between-instances) that holds it. |
| `SHARE_CACHE_SECONDS` | var | How long public dashboard links keep their numbers in the Cloudflare cache. Default `60`; realtime is kept at most 10 seconds; `0` turns it off. See [Busy database](#busy-database). |

See [configuration.md](configuration.md) for details.

## Updating

```bash
npm run update      # git pull, npm install, build, wrangler deploy
```

If you used the Deploy button, pull upstream changes into your copy of the repository; Workers Builds redeploys automatically. Migrations are applied automatically.

## Limits & scaling

- D1 databases can grow to 10 GB on the Workers Paid plan. On the free plan each database is limited to 500 MB, and 5 GB is the total D1 storage for the account. On a busy website, set `RAW_MAX_GB=8` to [stay below 10 GB for years](busy-websites.md) (Paid plan only), or `RETENTION_DAYS` to delete old visits altogether.
- The free Workers plan allows 100k requests/day. Sites with more traffic should use the Workers Paid plan ($5/month for 10M requests).
- Queries run directly on D1; dashboards stay fast up to several million events per month. For very large sites, consider [PostgreSQL on Node/Docker](docker.md).

### Background jobs

Every 10 minutes, OpenRev checks alerts, syncs connected services, cleans up and so on. Cloudflare lets one such run send
50 queries to D1 on the Free plan and 1,000 on Workers Paid. OpenRev counts them and stops in time. What's left is done
in the next runs, and what waited longest goes first. So with many websites on the Free plan, things come later: a sync
every 20 to 40 minutes instead of every 10, for example. Each run sends one or two daily or weekly summaries, so with
more than about 5 for the same hour, some come hours later, up to 12. With more than about 30, some are left out
that day. Checks for traffic spikes can come up to 3 hours late, and with more than about 40 such alerts, each is left
out in some hours.

The Free plan also lets a run compute for 10 ms only, and stops one that often takes more. Most runs find nothing to do,
and see that with one query. The checks of Site Health, its daily look at a website, the clean-up and summaries need more,
so only one of them runs at a time, and the next one 10 minutes later. A job that was stopped begins again about 20 minutes later. After three stops in a row it
waits its usual time, and the Worker's log names it.

**On Workers Paid, set `D1_QUERIES_PER_RUN` to `1000`**, also when you upgrade from a version that didn't have it.
OpenRev can't see which plan you have, and otherwise keeps to the Free plan's limit. With `RAW_MAX_GB`, which needs the
Paid plan, that's the default. It also lets [exports](upgrading.md#exporting-data) read more rows at once. Don't set more than your plan allows: Cloudflare refuses the queries above its limit, and
the jobs that need them fail.

### Busy database

D1 runs one query at a time per database and stops a database that uses too much CPU within 10 seconds, with the
error `D1 DB is overloaded`. A dashboard page sends about ten reports at once, so on a site with a lot of traffic a page
load can reach that limit. OpenRev handles it like this:

- Reads that fail with that error within a second are tried again twice, after 0.3–0.6 and 1–2 seconds. Most writes are
  not repeated.
- Visits, goals and everything else the tracking script sends are tried again for up to 50 seconds (30 after the
  visitor has left). They're stored once, with the time they came in.
- If the database is still busy, the request answers `503` with `Retry-After: 5` instead of `500`, and the dashboard
  waits and tries again (twice). The page's other reports wait with it.
- The dashboard asks for the main numbers and the chart first, and for the lists after them.
- When nobody has opened a dashboard for a while, D1 has to read everything from its disk again, which can be a lot of
  work for a smaller website too. Then the reports go one at a time, with rests in between, so the lists can take half a
  minute. The next visit is fast again.
- The dashboard runs at most four reports at a time. With `RAW_MAX_GB`, a busy website's reports read [daily
  totals](busy-websites.md). Those that need the visits themselves, such as reports with a filter, go one at a time
  once they're a lot of work, with rests in between. So a long range can take a minute to load.
- On a busy website, reports through the [REST API and the MCP server](../api/README.md#busy-websites) rest too, and
  share what D1 allows. A request whose reports can't begin within 20 seconds is refused: with the `503` by the REST API,
  and with a tool error (a `200` with `isError: true`) that says when to try again by the MCP server. Cloudflare can run
  several instances of the Worker, and they don't know of each other's reports, so scripts should send at most two at a
  time.
- Adding up daily totals and deleting old visits rest after each query too.
- Public dashboard links (`/share/<token>`) are cached for `SHARE_CACHE_SECONDS` (default 60 seconds) through the
  [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/), so many visitors opening the same link
  query D1 once a minute. The cache is per Cloudflare data center and only works on a custom domain, not on
  `*.workers.dev`. Changing the link's settings or disabling it takes effect at once.

If you still see `503`s, look in the Worker's logs for which requests were busy, and consider
[`RAW_MAX_GB`](busy-websites.md) (ranges with many visits read daily totals), `RETENTION_DAYS` or
[PostgreSQL on Node/Docker](docker.md) for very large sites.

## Backups

```bash
npx wrangler d1 export openrev --remote --output openrev-backup.sql
```

D1 also has built-in point-in-time recovery ([Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)) for the last 30 days on the Workers Paid plan (7 days on the free plan).

The export doesn't contain [session recordings](../features/session-replay.md), which are in R2.

## Local development of the Worker

```bash
npm run dev:cf      # builds the client and runs `wrangler dev` with a local D1 database
```
