# create-openrev

Deploy [OpenRev](https://github.com/CrowdLinker/OpenRev) — open-source, revenue-first web analytics — in one command:

```bash
npm create openrev@latest
```

The wizard asks where to run it:

- **Cloudflare** (Workers + D1, free tier) — logs you in with Wrangler, creates the database and deploys.
- **Docker** — writes a `.env` and starts `docker compose`.
- **Node.js** — builds and starts the server with SQLite or PostgreSQL.

For Vercel, Render, Railway or Fly.io, use their [button or steps](https://github.com/CrowdLinker/OpenRev/blob/main/docs/self-hosting/platforms.md).

Non-interactive: `npm create openrev@latest my-analytics -- --target cloudflare --name my-analytics --yes`
