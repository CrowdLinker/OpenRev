# Site Health

The **Health** tab says what's wrong with your website and what to do about it, the worst first. There's no score: each
problem shows how many visits met it and, if you can see revenue, what visitors who saw the page paid.

It works from what OpenRev already has. It asks nothing of your website, and there's nothing to turn on.

| Problem | When it's listed |
|---|---|
| No pageviews | None for at least 3 hours, while the same hours of both last weeks had 20 or more. The tracking code is probably gone or blocked, or the website is down |
| A page gives an error | At least 3 visitors in 7 days got a server error (or another error than "not found") on it |
| A page doesn't exist | At least 3 visitors in 7 days got a 404 or 410. It says where they came from: the page on your website with the wrong link, or the other website |
| Payments aren't linked to visits | At least 3 payments and one in five of the last 30 days can't be credited to a visit, for a reason you can fix |
| A page gets no visits any more | It had 50 pageviews or more in each of two weeks, and none in the last 3 days, while the rest of the website went on |
| A page is slow | [Page speed](../tracking/page-speed.md) is on and one of the pages to fix first is poor by Google's limits |

Problems with ad clicks come first: a broken page that visitors reach from ads you pay for is marked **Fix now**.

Each website is checked every 6 hours. A problem ends by itself, for example when a missing page works again, and stays
listed for 30 days under **Over in the last 30 days**. Admins can **Ignore** a problem that isn't one.

## What it can't see

- **Not every browser tells whether a page exists.** Chrome and browsers built on it do; others may not. The page says for what
  share of your pageviews OpenRev knows it, and broken pages are found among those.
- A page **without the tracking code** can't report itself. If your 404 page doesn't have it, broken links to it stay
  unseen, so put the code on that page too.
- In a **single-page app**, only the page that was loaded has a status, not the ones shown after it. Many such apps
  answer 200 for pages that don't exist, which looks like a normal page.
- Pages that ask to sign in (401, 403) aren't counted as broken.
- With `RETENTION_DAYS` under 21, OpenRev can't tell what's normal, so pages that lose their visits aren't found (under 14, nor is a whole website that does).

## Alerts

Add an alert of the type **New problem (Site Health)** under **Settings → Alerts** to hear about new problems on Slack,
Discord, Telegram, email or a webhook. What was already wrong when OpenRev first checked isn't sent, and neither is a
problem that comes back within 3 days. Alerts never mention payments or revenue, so payments that aren't linked to
visits only show on the page.

A webhook gets `"event": "health.problems"`, with `kind`, `target`, `level`, `visits`, `title`, `text` and `fix` for up
to 5 problems in `data.problems`, and how many there are in `data.total`.

## Who sees it

Members of the website. Share links don't show it. Members without **Can see revenue** see no revenue and no problems
with payments.

The API has it as `GET /api/v1/analytics/health`, and the MCP server as `get_site_health`.
