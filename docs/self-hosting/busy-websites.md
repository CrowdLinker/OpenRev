# Years of data on a busy website

OpenRev keeps every visit and pageview, for as long as you like. On a website with 1 million pageviews a month that is
about 24 MB a day, or 9 GB a year. That fills a D1 database (at most 10 GB), and makes reports over a whole year slow.

`RAW_MAX_GB` solves both. It's off unless you set it: without it, nothing on this page happens.

```bash
RAW_MAX_GB=8
```

On Cloudflare it's a variable of the Worker. For D1, 8 leaves room for a busy day and for what is kept for ever. It needs
the **Workers Paid plan**: a run can take a few hundred database queries, and the free plan allows 50. A free database
is at most 500 MB, which is too small to need this.

## What happens

1. **Daily totals.** Once the database is half as big as `RAW_MAX_GB`, OpenRev adds up every day that is over: visits,
   visitors, pageviews, bounces, goals and time, for each page, source, country and so on. Each day is checked against
   its visits. Reports over more than about three months then read these totals, which takes a second instead of a
   minute. On D1, both begin sooner: totals from 1 GB on, and reports read them once their range has more than about
   300,000 pageviews. D1 runs one query at a time, so reading more than that would [keep it
   busy](cloudflare.md#busy-database).
2. **Room.** Once the database is bigger than `RAW_MAX_GB`, the visits of the oldest days are deleted, only as many
   days as needed. Before a day goes, its totals are checked once more, and it's [archived](#archive) if you want that.
   A day whose totals don't match stays, and is added up again. A day also stays until its totals are two days old, so a
   [backup](#backups) that takes hours always has its visits, its totals or both.

A smaller website never gets there and keeps everything.

## What stays the same

Pageviews, visits, goals, revenue, and the sources, pages and campaigns that revenue came from are exact, however old.

These stay for ever, whatever the size of the database:

- Every payment, and every visit and event of people who paid.
- The profile of everyone you [identified](../tracking/identify.md), and of everyone else for as long as they come back.
- Of the people you identified, whether they paid or not, their first visit, their last one, and the last one that wasn't
  direct. Someone who signs up for free and pays a year later is still credited to the right source.
- Of others who come back, their first visit and the last one that wasn't direct, for as long as they do.
- The last 35 days, in full.

## What changes

- **Visitors over long ranges are an estimate**, usually within 1%. The dashboard says **Visitors (about)**, and the API
  sends `"estimated": true`. Single days are exact, as they were when the day was added up: if two visitors later turn
  out to be one person, older days still count two.
- **Funnels, visitor profiles and filters only cover the visits that are left.** The dashboard says from which date, and
  the API sends `"limitedFrom"`.
- **Exports** contain the visits that are left. The page says from which day.
- Someone who isn't identified, never paid, and comes back after their last visit was deleted counts as a new visitor.
- Someone you identified who first pays long after their visits were deleted is credited to the right source. The pages
  they saw and the goals they reached back then get no revenue, since those events are gone, and their profile and the
  alert for the sale only show the visits that are left.
- A day keeps up to 2,000 different values per report, such as pages. Rarer ones are added up together.
- A goal that your server sends later, for a day whose visits are gone, still counts. How many visitors reached that goal
  can then be off by one.

Deleting can't be undone. Setting `RAW_MAX_GB` higher or removing it stops it, but doesn't bring anything back.

## How long visits are kept

It depends on how many pages people look at, how many of them pay, and how many you
[identify](../tracking/identify.md), since what stays of those people takes room too. With `RAW_MAX_GB=8`, about:

| Pageviews a month | In the first year | After 3 years, 5% of visitors identified | After 3 years, 30% identified |
|---|---|---|---|
| 300,000 | everything | about 2.5 years | less than that |
| 1 million | about 10 months | 7 to 8 months | 3 to 4 months |
| 3 million | about 3.5 months | 35 days, and the database is bigger than 8 GB | 35 days, and the database is bigger than 8 GB |

This is worked out from a test over two years at a tenth of the size, and one over a year at full size. Every million
pageviews adds about 80 MB that stays for ever: totals, people who paid, and people you identified (at 5%; about
160 MB at 30%). So 3 million pageviews a month fill a D1 database (10 GB) after 2.5 to 3 years, or about 1.5 years with 30%
identified. A website that big is better off on [PostgreSQL](docker.md), with a higher limit.

## When something is wrong

The **Usage** card in **Account** says so, and `problems` and `full` in [`GET /api/usage`](../api/README.md#instance-usage):

- **A day can't be added up, archived or deleted**, after three tries. Its website keeps its visits from that day on, and
  the database grows. The other websites go on.
- **The database is bigger than `RAW_MAX_GB`, and only the last 35 days are left.** It keeps growing. Then it's time for
  [PostgreSQL](docker.md), where you can set a much higher limit.

## Archive

Set up an archive to keep a copy of what is deleted. OpenRev writes each day, reads it back, and only then deletes it.
If the archive can't be reached, nothing is deleted.

**Node and Docker:** set `ARCHIVE_DIR` to a folder, such as `/data/archive` with Docker (the volume).

**Cloudflare:** create an R2 bucket, and bind it as `ARCHIVE` in `wrangler.jsonc`:

```bash
npx wrangler r2 bucket create openrev-archive
```

```jsonc
"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "openrev-archive" }]
```

**Vercel:** there's no archive yet. Take a [backup](upgrading.md#backups) before you set `RAW_MAX_GB`.

Every day of a website is a folder, `openrev/<website id>/<date>_<start>/`, with:

- `sessions-001.ndjson.gz` and `events-001.ndjson.gz`, and more when there are more than 5,000 rows: one row per line, as
  JSON, with the columns of the database.
- `manifest.json`: the number of rows, and a SHA-256 of each file's content. `"incomplete": true` means that some of the
  day's visits were gone already when it was archived, such as those of a person you erased.

The archive has no names or emails from profiles. But paths and goal properties are stored as they came, so they hold
whatever your website put there.

A year at 1 million pageviews a month takes about 1 GB. OpenRev never reads the archive again. It's for you: DuckDB, for
example, opens it as it is.

```sql
SELECT path, COUNT(*) FROM 'archive/openrev/*/2026-*/events-*.ndjson.gz' WHERE type = 'pageview' GROUP BY path;
```

Resetting or deleting a website deletes its archive too, within about ten minutes. `RETENTION_DAYS` also applies to it.

## Together with RETENTION_DAYS

`RETENTION_DAYS` deletes by age, `RAW_MAX_GB` by size. You can set both. `RETENTION_DAYS` deletes everything older, also of
people who paid.

With both, the days it deletes keep their daily totals. Once OpenRev has begun to add up days, a day waits until its
totals are two days old. So `RETENTION_DAYS` below 5 works like 5. When you set it on a big database, the days that are old enough wait until they're added up, which can take
hours or days. The **Usage** card says how many are left.

`RETENTION_DAYS` is a promise to delete. So a day that can't be added up for three days goes without totals, and only
that day. The log says which one.

## Backups

The totals are ordinary tables, so [backups](upgrading.md#backups) work as before. After you restore an older
backup, OpenRev goes on from there. Days that were archived in the meantime are archived again, over the old copy. A day
that was being deleted when the backup was made keeps its totals and its archive, and the rest of its visits go.

On SQLite, the file itself doesn't get smaller: the space is used again for new visits. To give it back to the
disk, stop OpenRev and run `sqlite3 data/openrev.db "VACUUM"`, which needs as much free space as the database.

## Erasing a person

[Erasing a person](../features/dashboard.md#erasing-a-person) also takes them out of the daily totals of days that
still have all their visits. It doesn't cover the archive: see
[how to take them out of it](../tracking/privacy-and-cookies.md#erasing-a-person-from-the-archive).
