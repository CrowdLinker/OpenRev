# Deploy OpenRev on Vercel

On Vercel, OpenRev's API runs as a Node.js Vercel Function and the dashboard's files and tracking script are served as static files from Vercel's CDN. The function also serves the dashboard's page, so it can work under a [path](sub-path.md). The data lives in PostgreSQL: the Deploy button adds a [Neon](https://vercel.com/marketplace/neon) database from the Vercel Marketplace.

What gets deployed to **your** Vercel account:

| Resource | Purpose |
|---|---|
| Project `openrev`, built from your copy of the repository | Redeploys on every push |
| Static files | The dashboard's scripts and styles, and the tracking script (`/js/script.js`) |
| Vercel Function `/api` | API, event collection, webhooks, MCP server, the dashboard's page |
| Neon Postgres | All analytics, payments and settings. Sets `DATABASE_URL` |
| Cron Job (`/api/cron`, daily) | Runs the [scheduled jobs](#scheduled-jobs) when no requests arrive |

Visitor geolocation comes from Vercel's request headers, including city and coordinates for the realtime globe.

Vercel's free Hobby plan is for personal, non-commercial use; commercial use needs a Pro plan ([fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines)).

## Option 1 — Deploy button

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FCrowdLinker%2FOpenRev&project-name=openrev&repository-name=openrev&env=OPENREV_SECRET&envDescription=A%20long%20random%20string%20that%20encrypts%20payment-provider%20keys.%20Generate%20one%20with%20%60openssl%20rand%20-hex%2032%60%20and%20keep%20a%20copy.&envLink=https%3A%2F%2Fgithub.com%2FCrowdLinker%2FOpenRev%2Fblob%2Fmain%2Fdocs%2Fself-hosting%2Fvercel.md%23configuration&stores=%5B%7B%22type%22%3A%22integration%22%2C%22protocol%22%3A%22storage%22%2C%22productSlug%22%3A%22neon%22%2C%22integrationSlug%22%3A%22neon%22%7D%5D)

Vercel:

1. copies the repository to your GitHub, GitLab or Bitbucket account and creates the project,
2. adds a Neon Postgres database (its free plan is enough to start), which sets `DATABASE_URL`,
3. asks for `OPENREV_SECRET`: generate one with `openssl rand -hex 32` and keep a copy (changing it later means re-entering your payment-provider keys),
4. builds and deploys. Every push to your copy redeploys.

Open the production URL and create your admin account straight away: the first account becomes the admin, and sign-ups close after it. Database migrations run automatically on the first request.

## Option 2 — Vercel CLI

```bash
git clone https://github.com/CrowdLinker/OpenRev.git && cd OpenRev
npx vercel link                      # creates the project
npx vercel integration add neon      # adds a Neon database and sets DATABASE_URL
openssl rand -hex 32 | npx vercel env add OPENREV_SECRET production
npx vercel deploy --prod
```

Any PostgreSQL database works: set `DATABASE_URL` (or `POSTGRES_URL`) to its `postgres://` URL. Pooled connection strings, such as Neon's default or Supabase's transaction pooler, are fine.

## Custom domain

Vercel dashboard → your project → **Settings → Domains → Add** (e.g. `analytics.example.com`). Then set `PUBLIC_URL` to `https://analytics.example.com` in **Settings → Environment Variables**, so alerts, emails and webhook URLs use it, and redeploy.

Tip: serving OpenRev from a subdomain of the website you track (e.g. `stats.example.com`) also makes the script first-party, which avoids most ad blockers.

## Configuration

Set variables in **Settings → Environment Variables**, then redeploy:

| Name | Description |
|---|---|
| `DATABASE_URL` | PostgreSQL URL, set by Neon. `POSTGRES_URL` is used when `DATABASE_URL` isn't a `postgres://` URL. If you gave the database an environment variable prefix, copy its pooled connection string into `DATABASE_URL`. |
| `OPENREV_SECRET` | Encrypts provider credentials. Asked for by the Deploy button. |
| `PUBLIC_URL` | Public URL of the instance. |
| `CRON_SECRET` | Optional. Vercel Cron sends it, and `/api/cron` then refuses calls without it. |
| `CRON_SCHEDULE` | When Vercel Cron calls `/api/cron`. Default `17 4 * * *` (daily, the most the Hobby plan allows). |
| `DATABASE_POOL_SIZE` | PostgreSQL connections per function instance. Default `5`. |
| `DISABLE_SIGNUP` | Sign-ups close after the first (admin) account; `true` keeps them closed even if an admin re-opens them. |
| `RESEND_API_KEY` | Enables emails (invites, email alerts, digests) via [Resend](https://resend.com). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_SECURE` | Send emails through your own SMTP server instead. See [Email](configuration.md#email). |
| `OPENREV_EMAIL_FROM` | Sender, e.g. `OpenRev <analytics@example.com>`. Required with SMTP. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional. Enable **Connect with Google** for the GA4 import and Search Console: see [google-oauth.md](google-oauth.md). Set `PUBLIC_URL` too, so the redirect URI matches the one registered with Google (preview deployments have other addresses). |
| `RETENTION_DAYS` | Delete raw events/sessions older than N days. |
| `REPLAY_S3_ENDPOINT`, `REPLAY_S3_BUCKET`, `REPLAY_S3_REGION`, `REPLAY_S3_ACCESS_KEY_ID`, `REPLAY_S3_SECRET_ACCESS_KEY` | Optional. An S3-compatible bucket for [session recordings](../features/session-replay.md#storage). |

See [configuration.md](configuration.md) for details.

## Scheduled jobs

Alerts (traffic spikes and drops, digests), currency rates, the Search Console and social syncs, and cleanup run on a schedule. On Vercel they start in two ways:

- **From requests.** When a function instance handles a request (a tracked pageview, the dashboard), it starts a run in the background, at most once a minute.
- **From Vercel Cron**, which calls `/api/cron` once a day, so the jobs also run when no requests arrive.

Every job records its last run in the database, so runs that overlap don't repeat work. While your sites get traffic the jobs run on time. If traffic stops entirely, the hourly checks (including the traffic-drop alert) wait for the next cron run. On a Pro plan, set `CRON_SCHEDULE` to `*/10 * * * *` and redeploy to run them every 10 minutes regardless. On Hobby, a schedule that runs more than once a day fails the deployment.

## Proxied tracking

Vercel replaces `X-Forwarded-For` and its `x-vercel-ip-*` location headers with values for the address that connects to it. If your website [proxies the tracker](../tracking/proxy.md) through its own server, OpenRev on Vercel sees your server's address. Locations still work when the proxy sends the [`X-OpenRev-Country` headers](../tracking/proxy.md#where-openrev-is-hosted-matters), but IP exclusions and cookieless visitor counting see the proxy's address. If you rely on a proxy, host OpenRev on Cloudflare, Docker or Node.js instead.

## Updating

Migrations are applied automatically on the first request after an update.

**Deployed with the button.** Vercel builds from the copy of the repository it created for you, so you update that copy
and push. The copy starts from a single commit of its own, without OpenRev's history, so the first update needs
`--allow-unrelated-histories`, and `-X theirs` takes OpenRev's version of every file that both sides have:

```bash
git clone <your copy's URL> openrev && cd openrev
git remote add upstream https://github.com/CrowdLinker/OpenRev.git
git fetch upstream
git merge upstream/main --allow-unrelated-histories -X theirs   # first update only
```

If you changed files in your copy, leave out `-X theirs` and resolve the conflicts yourself.

The merge keeps files that OpenRev has deleted since your copy was made. List the files your copy has and OpenRev
doesn't, remove the ones you didn't add yourself, and only then push:

```bash
git diff --name-only --diff-filter=A upstream/main HEAD   # files only your copy has
git rm <each file OpenRev deleted> && git commit -m "Remove files OpenRev deleted"
git push                                                  # Vercel redeploys
```

After the first update the histories are joined, and later updates are `git fetch upstream && git merge upstream/main
&& git push`; files deleted upstream are then deleted in your copy too.

Tip: to update from GitHub's **Sync fork** button instead, fork the repository on GitHub and import your fork in Vercel
(**Add New → Project**) rather than using the Deploy button. Then add the database and `OPENREV_SECRET` as in
[Option 2](#option-2--vercel-cli).

**Deployed with the CLI.** The project isn't connected to a Git repository, so pushing doesn't deploy it. Pull the
changes into your clone and deploy again:

```bash
git pull https://github.com/CrowdLinker/OpenRev.git main
npx vercel deploy --prod
```

## Backups

Neon keeps a restore window for point-in-time recovery. For your own copy, use the direct (unpooled) connection
string of the production database: in the Neon console, open **Connect** and turn off connection pooling (the Neon
integration also stores it in your Vercel project as `DATABASE_URL_UNPOOLED`, or under your prefix). Then:

```bash
printf 'Direct connection string: ' && read -rs DATABASE_URL_UNPOOLED && echo   # not echoed, not in your history
host_format='([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]+)?'
url_format="^postgres(ql)?://[^:@/?#,]+(:[^@/?#]*)?@$host_format(,$host_format)*/[^/?#]+([?][^#]*)?\$"
overrides='[?]([^#]*&)?([^=&#]*%|(host|hostaddr|port|dbname|user|service)=)'
u=$DATABASE_URL_UNPOOLED
if [[ $u == *'**'* || $u == *'<'* || $u == *'>'* || $u == *'…'* ]]; then
  echo "That's a hidden or placeholder value: copy the full string. Nothing was backed up."
elif [[ $u =~ $overrides ]]; then
  echo "That URL sets its host, port, database or user in the query. Copy the plain string. Nothing was backed up."
elif [[ $u =~ $url_format ]]; then
  tmp=$(mktemp openrev-backup.sql.XXXXXX) && pg_dump "$DATABASE_URL_UNPOOLED" > "$tmp" && mv "$tmp" openrev-backup.sql
else
  echo "That isn't a full postgres:// URL with a user, host and database. Nothing was backed up."
fi
```

The check stops before `pg_dump` unless the string has a user, a host (or several, separated by commas), an optional
port and a database name, in that order: given a bare `postgresql://`, or one without a host or database, `pg_dump`
would fall back to local defaults and could back up another database. Query parameters that change where it connects
(`host=`, `dbname=` and the like, also percent-encoded) are refused for the same reason. The dump goes to a new
temporary file first and replaces `openrev-backup.sql` only when it succeeds, so a failed run keeps your previous
backup (and leaves its partial `openrev-backup.sql.*` file, which you can delete). If your password really contains
`**`, write each `*` as `%2A`, or the check reads it as hidden.

`vercel env pull` doesn't help here: it can't read variables marked Sensitive, and production database URLs often are.

## How the build works

`vercel.json` makes `npm run build:vercel` the build command. It builds the dashboard and tracking script, then [`scripts/build-vercel.mjs`](../../scripts/build-vercel.mjs) writes `.vercel/output` in Vercel's [Build Output API](https://vercel.com/docs/build-output-api) format: the static files, one function bundled from [`src/runtime/vercel.ts`](../../src/runtime/vercel.ts), the routes and the cron. Run `npm run build:vercel` locally to check a change.
