# Other platforms

OpenRev ships as a Cloudflare Worker, a Vercel project, and a Docker image / Node.js server, so it runs almost anywhere.

| Platform | How |
|---|---|
| **Cloudflare Workers** | [cloudflare.md](cloudflare.md) — recommended, free tier |
| **Vercel** | [vercel.md](vercel.md) — Deploy button with a Neon Postgres database |
| **Render** | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/CrowdLinker/OpenRev) — uses [`render.yaml`](../../render.yaml) (Docker + 1 GB persistent disk) |
| **Railway** | New project → Deploy from GitHub repo → it builds the [`Dockerfile`](../../Dockerfile) ([`railway.json`](../../railway.json)). Add a volume mounted at `/data`, or a Railway PostgreSQL database and set `DATABASE_URL`. |
| **Fly.io** | `fly launch --copy-config --no-deploy && fly volumes create openrev_data --size 1 && fly deploy` ([`fly.toml`](../../fly.toml)) |
| **Coolify / CapRover / Dokku** | Deploy the repository with the Dockerfile, mount a volume at `/data`, expose port 3000. |
| **DigitalOcean / Hetzner / any VPS** | Use the [one-command installer](../../README.md#-quick-start) with the Docker target, or [docker.md](docker.md). |
| **Kubernetes** | Use the image `ghcr.io/crowdlinker/openrev:latest` with a PersistentVolumeClaim at `/data` (SQLite, single replica) or `DATABASE_URL` (PostgreSQL). Health probe: `GET /api/health`. |

On Render, Railway, Fly.io and the like, set two [settings](configuration.md) yourself: `PUBLIC_URL`, the address people open (links in emails, alerts and webhook addresses use it), and `OPENREV_SECRET`, from `openssl rand -hex 32`. Render's button already generates the secret. Without one, OpenRev makes its own and keeps it in the database, next to what it encrypts.

## Choosing a database

| | Use when |
|---|---|
| **Cloudflare D1** | Deploying on Cloudflare. |
| **PostgreSQL on Vercel** | Deploying on Vercel: the Deploy button adds Neon. |
| **SQLite** (default on Node/Docker) | A single server. Handles millions of events per month; back up the `/data` volume. |
| **PostgreSQL** | You want a managed database (Neon, Supabase, RDS, Railway…), several app replicas, or very large volumes. Set `DATABASE_URL`. |

The schema and queries are identical on all three; migrations run automatically.

## Other serverless Node platforms (Netlify, Lambda)

Vercel is packaged ([vercel.md](vercel.md)). OpenRev's server is a standard [Hono](https://hono.dev) app (`createApp` in `src/server/app.ts`) and can be adapted to other serverless runtimes with a PostgreSQL `DATABASE_URL`, as [`src/runtime/vercel.ts`](../../src/runtime/vercel.ts) does, but Netlify and Lambda are not officially packaged yet — contributions welcome.
