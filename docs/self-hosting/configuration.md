# Configuration reference

## Node.js / Docker (environment variables)

| Variable | Default | Description |
|---|---|---|
| `PUBLIC_URL` | derived from requests | Public URL of the instance, used in alert links, emails, webhook URLs shown in the dashboard, and the redirect URI of Connect with Google (`PUBLIC_URL/api/google/callback`). |
| `OPENREV_SECRET` | generated & stored in the DB | Key used to encrypt payment-provider credentials (AES-GCM). Set it explicitly so a database dump alone can't reveal credentials, and keep it: if you set it later, keys saved with the generated secret are still read and re-encrypted, but keys saved with a previous `OPENREV_SECRET` can't be read and must be re-entered in **Settings → Revenue**. |
| `PORT` | `3000` | HTTP port. |
| `HOST` | `0.0.0.0` | Interface to bind. |
| `DATA_DIR` | `./data` (`/data` in Docker) | Directory for the SQLite database and the geolocation database. |
| `DATABASE_URL` | `$DATA_DIR/openrev.db` | SQLite file path or `postgres://…` URL. For managed Postgres add `?sslmode=`: it's passed to the driver as-is, so `require` encrypts the connection and `verify-ca` / `verify-full` also verify the server certificate against Node's trusted CAs (add a private CA with `NODE_EXTRA_CA_CERTS`). |
| `DATABASE_POOL_SIZE` | `10` | PostgreSQL connection pool size. |
| `DISABLE_SIGNUP` | `false` | Public sign-ups are closed by default once the first (admin) account exists — people join with invitations, and admins can open sign-ups in **Account → Instance administration**. `true` keeps sign-ups closed regardless of that toggle. |
| `RESEND_API_KEY` | — | Sends emails (invitations, email alerts, digests) with [Resend](https://resend.com). Used instead of SMTP when both are set. See [Email](#email). |
| `SMTP_HOST` | — | Sends emails through your own SMTP server instead of Resend. See [Email](#email). |
| `SMTP_PORT` | `587` | SMTP port: `587` (STARTTLS) or `465` (implicit TLS). |
| `SMTP_USER` / `SMTP_PASSWORD` | — | SMTP login (set both or neither). Only ever sent over TLS. |
| `SMTP_SECURE` | `true` on port 465, else `false` | `true`: TLS from the first byte (SMTPS). `false`: plain connection, upgraded with STARTTLS whenever the server offers it (required before logging in). |
| `OPENREV_EMAIL_FROM` | `OpenRev <onboarding@resend.dev>` with Resend; **required** with SMTP | Sender address, e.g. `OpenRev <analytics@example.com>`. With Resend, on a domain verified in Resend; with SMTP, an address your server lets `SMTP_USER` send as. |
| `RETENTION_DAYS` | — (keep forever) | Delete raw events and sessions older than N days. Payments are kept. |
| `DEMO_MODE` | `false` | Only for instances with made-up data, like the [live demo](https://openrev.si/demo): public share links also show the Visitors tab and visitor profiles. Never set it on an instance that tracks real people. |
| `GOOGLE_CLIENT_ID` | — | Client ID of a Google OAuth client (web application). With `GOOGLE_CLIENT_SECRET`, adds **Connect with Google** for Google Analytics imports and Search Console; without them those features take a service account key. See [Connect with Google](google-oauth.md). |
| `GOOGLE_CLIENT_SECRET` | — | That OAuth client's secret. Both are needed. |
| `PROVISIONING_SECRET` | — | Lets an external service, such as a hosting control plane or a monitoring script, read instance usage: a request with `Authorization: Bearer <PROVISIONING_SECRET>` can call [`GET /api/usage`](../api/README.md#instance-usage) (pageviews per month, per website). Use a long random value (`openssl rand -hex 32`). Without it, only instance admins can read usage. |
| `TRUST_PROXY` | `true` | Read the client IP from `X-Forwarded-For` / `X-Real-IP`. Analytics use the first `X-Forwarded-For` address (the visitor, also when a website proxies the tracker). Login rate limits use the connection's address, or the last `X-Forwarded-For` entry (the one your reverse proxy appends) when the connection comes from a trusted proxy: with `true`, any private or loopback address. Set a comma-separated list of proxy addresses (IPs or IPv4 CIDRs, e.g. `127.0.0.1,10.0.0.0/24`) to trust only those; use it when untrusted clients can reach OpenRev from the same private network. Set `false` if OpenRev is exposed without a reverse proxy: analytics and rate limits then use the connection's address. |
| `GEOIP_DB` | — | Path to a MaxMind GeoLite2 / DB-IP `.mmdb` file. |
| `GEOIP_AUTO_DOWNLOAD` | `true` | Download the free DB-IP Lite city database into `DATA_DIR` and refresh it monthly. |
| `PUBLIC_DIR` | `dist/public` | Location of the built dashboard (advanced). |

## Cloudflare Workers

Variables go in `wrangler.jsonc` → `vars`; secrets are set with `npx wrangler secret put NAME`.

| Name | Type |
|---|---|
| `OPENREV_SECRET` | secret |
| `PUBLIC_URL` | var |
| `DISABLE_SIGNUP` | var |
| `RESEND_API_KEY` | secret |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_SECURE` | var |
| `SMTP_PASSWORD` | secret |
| `OPENREV_EMAIL_FROM` | var |
| `RETENTION_DAYS` | var |
| `GOOGLE_CLIENT_ID` | var |
| `GOOGLE_CLIENT_SECRET` | secret |
| `DEMO_MODE` | var (see above: made-up data only) |
| `CRON_SECRET` | secret, optional: only for Workers that can't have Cron Triggers (below) |
| `PROVISIONING_SECRET` | secret, optional: lets an external service read instance usage (see above) |

Geolocation is provided by Cloudflare. The D1 binding must be named `DB`. Workers can't connect to port 25: for SMTP,
use port 587 or 465.

## Email

Invitations, email alerts and digests are sent with one of:

- **[Resend](https://resend.com)**: set `RESEND_API_KEY`, and `OPENREV_EMAIL_FROM` on a domain verified in Resend.
- **Your own SMTP server** (your email provider, Amazon SES, Postmark, Mailgun, a Postfix relay…): set `SMTP_HOST`,
  `OPENREV_EMAIL_FROM` and, usually, `SMTP_USER` and `SMTP_PASSWORD`.

When both are set, **Resend is used** (the Node startup log says so): unset `RESEND_API_KEY` to switch to SMTP.

```bash
SMTP_HOST=smtp.example.com
SMTP_PORT=587                     # or 465, which uses TLS from the start
SMTP_USER=openrev@example.com
SMTP_PASSWORD=app-password
OPENREV_EMAIL_FROM='OpenRev <openrev@example.com>'
```

How OpenRev uses the SMTP server:

- On port 587 (any port but 465, or `SMTP_SECURE=false`) it connects in plain text and switches to TLS with STARTTLS
  whenever the server offers it. With `SMTP_USER` set, STARTTLS is required: when the server doesn't offer it, OpenRev
  doesn't send the password and the email fails. On port 465 (or `SMTP_SECURE=true`), the connection is TLS from the
  start.
- Server certificates are verified: on Node against Node's trusted CAs (add a private CA with `NODE_EXTRA_CA_CERTS`).
- It logs in with AUTH PLAIN, or AUTH LOGIN when the server only offers that.
- Without `SMTP_USER`, a server that doesn't offer STARTTLS gets the email in plain text. Only use that for a relay on
  the same host or a private network, such as a Postfix container next to OpenRev.
- Each email gives up after 30 seconds.

Without email, everything else works: invitations give you a link to copy. When an invitation email can't be sent,
**Settings → Team** shows why (the server's reply code and text, never the password) next to the link, so you can send
it yourself; failed email alerts show their error in the alert history. On Node, the startup log says which service
sends emails, and why the SMTP settings can't be used, such as an invalid `SMTP_PORT` or a missing
`OPENREV_EMAIL_FROM`.

## Vercel

Set variables in the project's **Settings → Environment Variables**, then redeploy. The Node.js variables above apply, except `PORT`, `HOST`, `DATA_DIR`, `TRUST_PROXY`, `GEOIP_*` and `PUBLIC_DIR`, which Vercel makes unnecessary. Also:

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | set by Neon | A `postgres://` URL is required. `POSTGRES_URL` is used when `DATABASE_URL` isn't one. |
| `DATABASE_POOL_SIZE` | `5` | PostgreSQL connections per function instance. |
| `CRON_SECRET` | — | Vercel Cron sends it, and `/api/cron` then refuses calls without it. Without it, `/api/cron` starts at most one run a minute per instance. |
| `CRON_SCHEDULE` | `17 4 * * *` | When Vercel Cron calls `/api/cron`, read at build time. The Hobby plan allows one run a day; on Pro, `*/10 * * * *` runs the scheduled jobs every 10 minutes. |

Geolocation comes from Vercel's request headers. See [vercel.md](vercel.md).

## Per-website settings (dashboard → Settings)

| Setting | Description |
|---|---|
| Domain & additional domains | Events from other hostnames are rejected unless *Only accept events from my domains* is turned off. Subdomains are always accepted. |
| Timezone & currency | Used for charts/digests; revenue in other currencies is converted with daily ECB rates (frankfurter.dev) with fallbacks. |
| Attribution model | `last_non_direct` (default), `last_touch` or `first_touch`. Changes apply retroactively. |
| #1 KPI | A goal shown as a headline conversion metric. |
| Cookieless mode | No cookies; visitors are identified with a hash of IP + user agent + a salt that rotates daily. |
| Exclusions | IPs (exact, wildcard `1.2.3.*`, CIDR), paths (`/admin/*`), countries, hostnames. |
| Public dashboard | Read-only share link without personal data. |

Instance admins also get **Settings → Usage**: pageviews on all websites of the instance, per calendar month in UTC.
It shows this month so far, last month, the last 12 months and this month per website. Only pageviews count, not
goals, other events or engagement. The same numbers come from [`GET /api/usage`](../api/README.md#instance-usage).

## Scheduled jobs

Node runs them every minute in-process; Cloudflare uses the Cron Trigger in `wrangler.jsonc` (every 10 minutes): traffic-spike alerts and digests (hourly), exchange-rate refresh, cleanup of expired sessions and old raw data (`RETENTION_DAYS`).

A Worker that can't have Cron Triggers, such as a user Worker in a Workers for Platforms dispatch namespace, can have its jobs run over HTTP instead: set the `CRON_SECRET` secret, and have something call `POST /api/cron` with `Authorization: Bearer <CRON_SECRET>` every 10 minutes (for example the dispatch Worker's own Cron Trigger). Each job records its last run, so extra calls repeat nothing. Without `CRON_SECRET` the route doesn't exist.
