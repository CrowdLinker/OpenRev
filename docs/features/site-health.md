# Site Health

The **Health** tab says what's wrong with your website and what to do about it, the worst first. There's no score: each
problem shows how many visits met it and, if you can see revenue, what visitors who saw the page paid.

Most of it works from what OpenRev already has, and there's nothing to turn on. A
[daily look at the website itself](#a-daily-look-at-your-website) and [errors on your pages](#errors-on-your-pages) find
more; both are off until you turn them on.

## From your visits

| Problem | When it's listed |
|---|---|
| No pageviews | None for at least 3 hours, while the same hours of both last weeks had 20 or more. The tracking code is probably gone or blocked, or the website is down |
| A page gives an error | At least 3 visitors in 7 days got a server error (or another error than "not found") on it. One that comes and goes is listed while it still happens, to one load in ten or to 20 visits a week |
| A page doesn't exist | At least 3 visitors in 7 days got a 404 or 410. It says where they came from: the page they saw before it, which probably has the wrong link, or the other website |
| Payments aren't linked to visits | At least 3 payments and one in five of the last 30 days can't be credited to a visit, for a reason you can fix |
| A page gets no visits any more | It had 50 pageviews or more in each of two weeks, also on the same days, and none in the last 3 days, while the rest of the website went on |
| A page is slow | [Page speed](../tracking/page-speed.md) is on and the page's LCP, INP or CLS is poor by Google's limits. The ten with the most visitors are listed |

A broken page that visitors reach from ads you pay for is marked **Fix now**. Up to 40 broken pages, 20 without visits
and 10 slow ones are listed at a time.

Each website is checked every 6 hours. With more than about 15 websites on
Cloudflare's Free plan, 36 on Workers Paid ([with `D1_QUERIES_PER_RUN`](../self-hosting/cloudflare.md#background-jobs)), or 280 elsewhere, each has its
turn less often: on the Free plan about every 10 hours with 30 websites, and once a day with 45. A problem ends by itself and is then listed for 30 days under **No longer there**. A broken page ends
when OpenRev sees it working, or when nobody met it broken for 30 days. A page without visits ends when they return, or
after 30 days. Admins can **Ignore** a problem that isn't one, and it stays ignored when it comes back.

Screens of your [mobile apps](../tracking/mobile-apps.md) don't count here. A broken page on another host than your
website's domain is named with that host; slow pages and those without visits are by path only. In cookieless mode a
visitor is new every day, so the same person on 3 days counts as 3.

## A daily look at your website

Turn on **Look at the website itself every day** on the Health page (owners and admins). OpenRev then opens a few of your
pages once a day and reads their status, headers and HTML. It finds:

| Problem | When it's listed |
|---|---|
| Your website doesn't answer | It failed twice, half an hour apart: the home page and up to two others, or robots.txt. And hardly any pageviews came in since, at a time when there usually are some. With few visits, the second failure is enough when its server gives an error. Without an answer or with a 503, it takes 12 hours, and it isn't said if OpenRev was turned away before |
| The certificate ends soon | Within 14 days, or with a fifth of its time left if it's a short one (Node.js and Vercel; Cloudflare Workers can't see it) |
| Browsers refuse your address without www | Its certificate isn't valid, while the address with `www.` works |
| It also opens without https | The http address isn't redirected to https |
| robots.txt keeps Google out | It doesn't allow Google to open the home page |
| A page is broken | It redirects in circles, gives a server error, or is gone. One that worked before has to fail twice, half an hour apart, and not while visitors' browsers get it. Only the home page, pages in your sitemap, and visited ones that worked before |
| A page loses campaign tags | A page that ads or campaigns lead to redirects, and drops `utm_source` on the way |
| A page is hidden from search engines | `noindex` in its HTML or headers. Not said for pages like the cart, the checkout or a sign-in |
| A page has no tracking code | Most other pages have it in their HTML, this one doesn't, and it had no visit for a month |
| Files without https | An https page loads scripts, styles, images or frames from `http://` addresses |
| The canonical link leads to another website | |
| No title, description or canonical link | |
| No sitemap | Neither at `/sitemap.xml` nor in robots.txt, twice in a row if there was one |

**What it does to your website**

- It only opens a website that had visits in the last 30 days. A domain without your tracking code gets no requests.
- It asks for robots.txt, the sitemap and up to 8 pages (4 on Cloudflare's Free plan): your home page, those with a problem, the most visited, those
  ads lead to, and up to 2 from your sitemap that nobody visited. The others take their turn on later days, and
  so do further sitemaps. That's 24
  requests a day at most, counted from the first one, redirects and second tries included, half a second apart.
  After an error it tries again half an hour later, then less often. On Vercel's Hobby plan, without any traffic, the second look can
  come as late as the next day.
- A domain that several websites on one instance have is looked at once a day for all of them, in turns.
- It calls itself `OpenRevBot` and follows robots.txt. When robots.txt gives a server error, it only
  opens the home page. One that was there and is refused (401 or 403) keeps it out for 3 days, then counts as gone. To keep it out:

  ```
  User-agent: OpenRevBot
  Disallow: /
  ```

- It only opens your website's own domain, with or without `www.`, and never another subdomain or website, also when a
  page redirects there. On Node.js and Vercel it refuses names that lead to private addresses; Cloudflare Workers can't
  reach those. It reads up to 512 kB of a page and keeps only the facts in the table above.
- It leaves out addresses that look like they do something or belong to one person, such as signing out, confirming,
  unsubscribing or a reset link. It sends nothing about your visitors. To pages that campaigns lead to it adds
  `utm_source=openrev_check`.
- It doesn't run scripts, so it isn't counted as a visit. What a script adds to a page later, such as a title or a
  tracking code from a tag manager, it can't see. Nor can it tell whether the tracking code is blocked in browsers.

One instance looks at about 45 websites a day on Cloudflare's Free plan, up to 140 on Workers Paid, and up to 280
elsewhere. With more, each has its turn less often. A look at 8 pages takes about 15 ms of computing, and more
with large pages. Cloudflare's Free plan gives a scheduled run 10 ms, so there a look opens 4 pages. If Cloudflare stops it
all the same, it's tried once more that day, about 20 minutes later. Turning it off removes its problems from the list. Whoever runs the server can turn it off for all websites with
[`SITE_CHECKS=off`](../self-hosting/configuration.md).

## Is the website up?

Turn on **Watch whether your website is up** on the Health page (owners and admins). OpenRev then asks for your home page
about every 10 minutes, or for another page you pick. An alert for Site Health tells you when it's down, and another when
it's back, with how long it was down. The page shows whether it's up now, the last outages with their length, and the
share of time it was up in the last 7, 30 and 90 days.

**Down** means that it failed twice in a row, a few minutes apart: no answer within 8 seconds, a certificate that
browsers refuse, redirects in circles, a server error, or a page that's gone (404 or 410). It's **back** after two good
answers in a row, so a website that comes and goes doesn't send an alert each time. An outage counts from the first
failure to the first good answer.

**Visits don't mean that it's up**, because your error page can have the tracking code too. They only count the other
way round: when OpenRev gets no answer at all while visitors still load pages, it's probably OpenRev that's kept out. That's then
"not measured", for a day or until it gets an answer again. Pages of an app that's already open don't count, nor do visitors
whose browser doesn't tell a page's status, such as most Safari versions. An error, a certificate that isn't valid or a page that's gone counts as
down with or without visits.

**How precise it is:** OpenRev looks every 10 minutes at best, from the one place your server runs in. So

- it can miss outages of less than about 15 minutes, and those that only some of your visitors have,
- times are off by up to 10 minutes, and
- the percentages are rounded down, so 100% means that no outage was seen, not that there was none.

**What wasn't measured isn't counted**, neither as up nor as down, and the page says how much of the time was measured.
Nothing is measured while

- your website turns OpenRev away (401, 403, 429 or a firewall's test page, or no answer while visitors load pages), or
  robots.txt keeps `OpenRevBot` out,
- OpenRev's own server has no network, or
- the scheduled jobs run too rarely: with more than 35 minutes between two looks, the time in between isn't counted.

On Vercel, jobs start when visits come in, or once a day. A website that's down sends no visits, so its outage can be found
late or not at all, and the switch says so. With a [cron job every 10 minutes](../self-hosting/vercel.md#scheduled-jobs),
which needs a paid Vercel plan, it works like elsewhere.

The rules of the [daily look](#a-daily-look-at-your-website) hold here too: only your own domain, `OpenRevBot`,
robots.txt (read once a day, and followed for redirects too), and no addresses that look like they do something. It
reads up to 32 kB of the page. A website without visits in the last 30 days isn't asked, and a domain that several
websites on one instance have is asked once for all of them. While this can tell how your website is, and did so within
the last hour, the daily look doesn't report that it's down.

OpenRev keeps the outages for 180 days and two numbers per day, not every look. Turning it off keeps them; the time it's off
isn't measured. Another domain for the website deletes them. In one run, OpenRev looks at up to 5 websites on Cloudflare's Free plan, 12 on
Workers Paid and 30 elsewhere. With more, each has its turn less often. `SITE_CHECKS=off` turns this off for all websites.

## Errors on your pages

A script that fails on the checkout page can cost sales without anyone telling you. Turn on **Find errors on your pages**
on the Health page (owners and admins), and OpenRev lists the errors that several visitors had, with the message, the page,
the browser and how many visitors it was. This is not an error tracker: there are no stack traces, source maps or
releases.

**What's collected:** errors that no code caught, promises that were rejected and not caught, and scripts and stylesheets
that didn't load. Of each the message, the file and the line. Not what your pages write to the console.

**When it's listed:** at least 3 visitors had it in the last 7 days, and the last one within 3 days. Once nobody has had it
for 3 days, it goes by itself. The 20 with the most visitors are listed. One error is one problem, also when it has
another number in its message, or your files got new names in a release.

**Whether it costs sales:** OpenRev takes the page where most visitors had the error. It compares those visitors with the
others who saw the same page in the same days without it: how many of each bought afterwards. You need **Can see revenue**
for this part. It only says that an error probably costs you sales, and marks it **Fix now**, when

- at least 30 visitors had it on that page,
- at least 10 of the others bought, and at least 5 sales were to be expected from those who had it, and
- the difference is too large to be chance: the 95% ranges of both shares don't overlap.

With less, it says that it's too early to say, or that there's no clear difference. It shows both counts and never an
amount, because nobody can know what was lost. The difference is a link, not proof: when an error only happens in one
browser, and people with that browser buy less anyway, it looks the same. Visitors who came in the last hour are left
out, since they may still buy. The 10 errors with the most visitors are compared, once a day, by the latest 100,000
pageviews of the week.

If [recordings](session-replay.md) are on and one was running when the error happened, there's a link to it.

**What it misses**

- The file that collects errors loads after your page, so that it doesn't slow it down. Errors from before that aren't seen.
- A script from another server only says "Script error." unless it's loaded with `crossorigin` and that server allows it.
  Those are left out, as they can't be told apart. So are errors of browser extensions.
- Ad blockers stop many ad and analytics scripts on purpose. OpenRev leaves out the best known ones; **Ignore** any other.
- Screens of [mobile apps](../tracking/mobile-apps.md).

**Limits:** 10 errors per page load. Per website and day, 50 different errors, and 2,000 errors in all. An error counts
once per page load, so a page with 10 different ones uses 10 of the 2,000. What's beyond that is left out. The page then says how many and on which days, since problems from those days can be missing.

Turning it off deletes what was collected. If you load OpenRev through [a proxy of your own](../tracking/proxy.md), it also
has to forward `/js/script.errors.js`.

**Personal data:** an email in the address of a page is shown as `[email]`, in every kind of problem. A message can have a visitor's data in it too. The browser takes out emails, long numbers, ids, quoted data
and what follows a `?` or `#` in addresses before it sends anything, and the server does so again. A name in a sentence
can't be recognized, so [who sees the texts](#who-sees-it) is limited too. How long it's kept, and what consent and Do Not Track do:
[Privacy](../tracking/privacy-and-cookies.md#errors-on-pages).

## What it can't see

- **Not every browser tells whether a page exists.** Chrome and browsers built on it do; others may not. The page says
  for what share of your pageviews OpenRev knows it, and broken pages are found among those.
- A page **without the tracking code** can't report itself. If your 404 page doesn't have it, broken links to it stay
  unseen, so put the code on that page too.
- In a **single-page app**, only the page that was loaded has a status, not the ones shown after it. Many such apps
  answer 200 for pages that don't exist, which looks like a normal page. Some hosts do the opposite and answer 404 for
  pages the app then shows, such as GitHub Pages with a `404.html`: **Ignore** those.
- Pages that ask to sign in (401, 403) aren't counted as broken.
- With `RETENTION_DAYS` under 21, OpenRev can't tell what's normal, so pages that lose their visits aren't found (under
  14, nor is a whole website that does).
- Pageviews come from browsers, and anyone can send some. Made-up ones can add a problem that isn't there, or end one.
- With fewer than 20 pageviews in a week, the page says there are **too few visits to tell**.

## Alerts

Add an alert of the type **New problem (Site Health)** under **Settings → Alerts** to hear about new problems on Slack,
Discord, Telegram, email or a webhook. What was already wrong when OpenRev first saw a page isn't sent, and neither is a
problem that comes back within 3 days or one marked **Nice to have**. Alerts never mention payments or revenue, and web addresses in
them can't be clicked, since anyone's browser can send them. Of an error on your pages they say that a script fails,
where, in which browser and for how many visitors, but not the message. So payments that aren't linked to visits only show on the
page.

A webhook gets `"event": "health.problems"`, with `kind`, `target`, `level`, `visits`, `title`, `text` and `fix` for up
to 5 problems in `data.problems`, and how many there are in `data.total`. When a website is up again, it gets
`"event": "health.recovered"`, with `kind` (`offline`), `started_at` and `ended_at`.

## Who sees it

Members of the website. Share links don't show it (except on a [demo instance](team-and-sharing.md#demo-instances), which has made-up data only). Members without **Can see revenue** see no revenue, no problems
with payments, and not whether an error costs sales.

Only owners and admins see the message, file and line of an [error on your pages](#errors-on-your-pages), because there can be
personal data in it that OpenRev doesn't recognize. Viewers see the rest: that a script fails, on which pages, in which
browsers and for how many visitors. API keys and assistants see what the person who made them sees. An assistant only gets the
message, file and line if that person also ticked [Names, emails and single visitors](../guides/assistants.md#what-an-assistant-can-read). The link to a
recording is there for those who may [watch recordings](session-replay.md). Share links show nothing of errors. On a demo instance they do, with the texts, and
browsers can't send any in there.

The API has it as `GET /api/v1/analytics/health`, and the MCP server as `get_site_health`.
