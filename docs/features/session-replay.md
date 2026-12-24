# Session replay

Session replay records what a visitor sees and does on your website, so you can watch what a buyer did before they paid,
or where someone left the checkout.

**It's being built.** This version has the storage, the limits and the deletion. The recorder, its settings page and
the player come in the next versions, and until then nothing is recorded. You can set up the storage now.

Replay is off until you turn it on, for each website on its own.

## Storage

Recordings are too big for the database. They go in object storage or a folder, and the database only keeps one row per
recording (when, how long, how many pages and clicks).

| OpenRev runs on | Where recordings go |
|---|---|
| Docker or Node.js with SQLite | The `recordings` folder in `DATA_DIR`. Nothing to set up. |
| Docker Compose with PostgreSQL | `/data/recordings`, in the `openrev-data` volume. Nothing to set up. |
| Node.js with PostgreSQL | Set `REPLAY_DIR` to a folder that survives a restart, or use an S3-compatible bucket. |
| Several Node.js servers | An S3-compatible bucket. A folder on one server isn't seen by the others. |
| Cloudflare | An [R2 bucket](#cloudflare). |
| Vercel | An S3-compatible bucket. Functions have no lasting disk. |

Without storage, replay can't be turned on. Everything else works as before.

### Cloudflare

R2 has to be turned on once for your account, in the Cloudflare dashboard under **R2**. Then:

```bash
npx wrangler r2 bucket create openrev-recordings
```

and in `wrangler.jsonc`, next to `d1_databases`:

```jsonc
"r2_buckets": [{ "binding": "REPLAY", "bucket_name": "openrev-recordings" }],
```

Deploy again with `npm run deploy`. The binding must be named `REPLAY`. Leave the bucket private: OpenRev reads it
through the binding, and it needs no public address.

### S3-compatible services

This works with Amazon S3, Cloudflare R2, Backblaze B2, MinIO, Hetzner and others. Set:

```bash
REPLAY_S3_ENDPOINT=https://s3.eu-central-1.amazonaws.com
REPLAY_S3_REGION=eu-central-1
REPLAY_S3_BUCKET=example-recordings
REPLAY_S3_ACCESS_KEY_ID=…
REPLAY_S3_SECRET_ACCESS_KEY=…
```

- The bucket must be private. Browsers never talk to it: OpenRev passes recordings on, so it needs no CORS rules.
- Give the key the right to read, write and delete objects in this bucket only.
- `REPLAY_S3_REGION` can be left out for services without regions, such as R2 (`auto`).
- `REPLAY_PREFIX` puts recordings under a name of their own in a bucket that also holds other files.
- These settings are used instead of a folder when both are set. An R2 binding comes before both.
- Use `https`, unless the service runs on the same machine or a private network.

If you change where recordings are kept, move the files yourself, with the same names. OpenRev looks for them in the new
place only.

## Size and cost

A recording is a compressed copy of the page's HTML and styles, then the changes, moves and scrolls. Images aren't in it.
Measured on six public websites:

| | Compressed |
|---|---|
| One page | 12–120 KB for most, 450 KB for the heaviest |
| One minute of use | 1–4 KB |
| A visit of 3 pages and 3 minutes | about 160 KB |

So 1,000 recordings a month are about 160 MB, sent in about 8,000 parts. On R2 (prices of December 2026) that costs less
than one cent to store and four cents to write, and is inside the free allowance of 10 GB and 1 million writes. Pages
with a lot of HTML cost more.

## Limits

| Limit | Default |
|---|---|
| Share of visits recorded | 100% |
| Recordings per website and month (UTC) | 1,000 |
| Kept for | 30 days, 365 at most. `RETENTION_DAYS` applies too when it's shorter. |
| Recordings per website and day | a tenth of the monthly limit for ordinary visits, a quarter for visits with a goal or a checkout |
| Uploads per website and day | 0.5 MB for each recording in the monthly limit, at least 50 MB |
| One recording | 60 minutes, 15 MB or 400 parts |

- **Visits that matter come first.** A visit that reaches a goal or a checkout is recorded from then on, also when it
  wasn't in the share. When the month is full, only these visits are still recorded. They take the place of the oldest
  ordinary recordings: those without a payment, a checkout, a goal, an error or repeated angry clicks. When none are
  left, nothing more is recorded that month. Deleting recordings yourself makes room again.
- **A limit only stops recording.** Visits are still counted.
- **Uploads come from browsers, so anyone can send some.** OpenRev only takes them for visits it counted and picked, and
  only up to the limits above. Those are also the most someone could use up on purpose: 500 MB a day per website with
  the default limit, kept for as long as you keep recordings. Lower the monthly limit if that's too much for your disk.
- In a folder, recordings stop when less than 1 GB is free (10% on disks under 10 GB), so the database next to them can
  go on.
- Bots, and the addresses, countries and pages you [exclude](../tracking/exclusions.md), are never recorded. Neither are
  visitors whose browser sends Do Not Track or Global Privacy Control.
- Visitors tracked without cookies aren't recorded, unless you turn that on. That includes those who haven't consented yet.

## Deleting

Recordings are deleted when they're older than the days you keep them, when you delete one or all of them, and when you
reset or delete the website. A deleted recording disappears from OpenRev at once. Its files go in the background,
usually within minutes. Thousands of recordings can take hours, and if the storage can't be reached, OpenRev tries again
until it can.

Keep the storage set up until the files are gone: without it, OpenRev can't delete them.

[Database backups](../self-hosting/upgrading.md#backups) don't contain recordings. Back up the folder or bucket
separately if you want to keep them, and remember that a backup also keeps what you deleted.
