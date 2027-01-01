# Alerts & digests

**Settings → Alerts** sends notifications to **Slack, Discord, Telegram, email or any webhook**.

| Alert | When | Message |
|---|---|---|
| New sale / refund | A payment is recorded | Amount (and original currency), product, source & channel, campaign, location & device, landing page, journey (visits, pageviews, days to convert), customer, provider |
| Payment failed for good | A bill of a subscription failed, and the provider has stopped trying. Once for each bill. [Stripe](../revenue/stripe.md#failed-payments) so far | Amount, why it failed, how often it was tried, source, channel & campaign, customer |
| Goal completed | A visitor completes the chosen goal | Goal, source, location, visitor |
| Traffic spike | A source sends ≥ N× (default 4×) its usual hourly visitors, with at least M visitors (default 20) | Source, visitors last hour vs. average, landing page |
| Daily / weekly digest | At the chosen hour in the website timezone (weekly: Mondays) | Visitors, revenue, payments, conversion rate, revenue/visitor, top sources — compared with the previous period. The weekly one also says [why the week was better or worse](#the-weekly-digest) |
| New answer to a form | A visitor answers a [form](forms.md). You can pick one form, only low scores, or only one option | Form, what was picked, source and page. What people wrote only if you turn that on |
| New problem (Site Health) | A check finds something new that is wrong, at most every 6 hours | What is wrong and what to do ([Site Health](site-health.md)). Nothing about revenue |

Use **Send test** to check a destination. The last 50 deliveries (and errors) are listed under the alerts. Admins
without **Can see revenue** don't see the deliveries of payment alerts there, since they carry the amount, nor those of alerts with answers from buyers.

New sale / refund alerts, alerts about unpaid bills, and digests send revenue wherever they go, so only members who can see revenue can set them
up, change, pause or test them. The [weekly email for yourself](#the-weekly-digest) is the exception, since it follows your own permission. Admins without it can still add goal, answer, traffic spike and Site Health alerts, and delete any alert.

Limits, so that alerts can't be used to flood an inbox or a channel:

- an email alert goes to up to 10 addresses. On an instance where people you don't know manage websites, set
  [`ALERT_EMAILS_MEMBERS_ONLY`](../self-hosting/configuration.md#email) so they can only belong to people who can see the website;
- **Send test** waits once the alert was sent 5 times in the last 10 minutes (tests and real alerts both count);
- a goal alert is sent up to 30 times an hour. The 30th says that more are paused until the hour is up; the dashboard
  still counts every completion. Goals come from the public tracker, so without this anyone could trigger them;
- an alert about unpaid bills is sent up to 30 times an hour too. The 30th says so. Those above
  the limit aren't sent later either, but the
  [Revenue page](../revenue/README.md#failed-payments-and-refunds) has all of them;
- alerts about answers have the same limit, and the next alert after the hour says how many answers were left out.

## New answers

Each answer is sent once, when the visitor finishes the form or closes it halfway.

- **Only low scores** are 0 to 6 on a scale to 10, and 1 or 2 stars.
- **Include written text** is off at first: the alert then only says that there is text. With it on, what visitors
  wrote goes to the channel, and OpenRev can't delete it there later. In messages, addresses in it aren't links.
- Email alerts follow who may read [single answers](forms.md#who-sees-what). Viewers who may not only get the form's
  name. On a form that only buyers see, members without **Can see revenue** get no email.
- An alert set up by an admin without **Can see revenue** never has answers from forms that only buyers see. One set up
  by someone who can see revenue has them, so only members who can see revenue can change, pause or test it.
- Other addresses, Slack, Discord, Telegram and webhooks get the whole alert.

## The weekly digest

**Email me every Monday**, at the top of **Settings → Alerts** and in the set-up list, sends it to the address of your
own account, Mondays at 8:00 in the website's timezone. **Preview last week** shows the email without sending it, and
**Send me a test** sends it once, to you only. It's off until you turn it on. This is for owners and
admins, also without **Can see revenue**: they get the version without revenue. For other channels, addresses or
hours, add a digest under **New alert**.

![The set-up list with the offer to get your week in one email](../assets/screenshots/weekly-email.png)

It covers the last whole week, Monday to Sunday in the website's timezone, and begins with what changed:

![Three weekly digests as emails: a good week and a bad week on a phone, and the bad week on a computer](../assets/screenshots/weekly-digest.png)

Those sentences come from fixed rules over the same numbers the dashboard shows. There's no AI in it, and nothing is
sent to anyone for it. At most three sentences, made like this:

1. **The total.** A change under 10% is "nothing much changed". With fewer than 10 sales in both weeks together, or
   fewer than 50 visitors on a website without sales, it says that it's too few to tell.
2. **What the change came from.** The first of these that made up at least 60% of it:
   - one payment that's at least three times as big as the others on average, and what revenue would have done without it;
   - refunds, or renewals;
   - one source, or else one country, or else one landing page. It isn't named when the rest changed in the same
     direction at least half as much in proportion: then everything changed, and the biggest source only looks like the reason.
   A source's ads (the Paid channels and Display) and its other visits are told apart: "ChatGPT ads" and "Unpaid visits
   from ChatGPT". In the dashboard you find them with a filter on the source and the channel.
   Ads that came without a referrer and without a `utm_source` are "Ads without a source name": tag them with `utm_source` to see their name.
3. **One more thing**, if there is one: a source's best week in at least five, a source that went the other way, or the visitors.

It says where the change was, not why: OpenRev can't know why people came. It names no source when it can't tell:

- when sales without a known source went the other way by at least half as much, since a source may only have lost its sales to them;
- when someone set the source of a payment by hand;
- when OpenRev doesn't have the visits of both weeks, such as on a new website;
- while older payments are being converted to a new currency.

Below that is **Worth a look**, only when there's something: sales without a source, new problems from
[Site Health](site-health.md), and a payment provider or tracking script that the set-up list shows as failing.

Visitors and **Top sources** go by source, with ads and other visits together, as in the dashboard's table.

The link opens the dashboard on the same week, where you find the same numbers. The week before goes by the calendar, so
in the two weeks a year around a clock change, the dashboard's own comparison can differ by an hour.

Digest emails have no pictures from elsewhere, and OpenRev doesn't track whether they're opened or clicked.

## Stopping the emails

Every alert email ends with a **Stop these emails** link, which works without signing in. It opens a page with one
button. That takes the reader's address out of that one alert: others on it still get it, and an alert with no one left
is turned off. Opening the link changes nothing by itself, since mail apps and virus scanners do that too. Mail apps
can also show their own unsubscribe button. The list of deliveries says that someone stopped, not who.

- With `PUBLIC_URL` set, everyone gets an email of their own, so recipients don't see each other's addresses. Without
  it, it's one email to all of them, and they do.
- The link holds the alert and the address, encrypted with `OPENREV_SECRET`. It doesn't expire, but a new
  `OPENREV_SECRET` ends the links in older emails. Links from before you first set one, made with the secret OpenRev
  generated itself, stay valid.
- The links need `PUBLIC_URL`. Without it, OpenRev doesn't know its own address when it sends alerts, and the emails
  have no link.
- Someone who manages alerts can add an address again.

## Email and “Can see revenue”

Email alerts follow each recipient's **Can see revenue** ([who sees revenue](team-and-sharing.md#who-sees-revenue)).
Recipients who are members of the website without it:

- get no new sale or refund alerts, and none about unpaid bills;
- get digests without revenue: visitors and the top sources by visitors, with no revenue, payments, conversion rate,
  revenue per visitor or customers. The weekly digest then explains the change in visitors, and doesn't mention sales
  without a source or payment providers;
- get goal, traffic spike and Site Health alerts as usual, and [new answers](#new-answers) except to forms that only buyers see.

Other recipients get every alert in full: owners, members with **Can see revenue**, and addresses that aren't members
of the website. When members change their account email, their address in the website's email alerts changes with it.
When they're removed from the website, it's taken out of them, and deleting an account takes its address out of every
website's email alerts. An alert with no one left is turned off. Slack, Discord, Telegram and webhooks don't change either: they get the alert as it is, wherever it points. Payment alerts and digests that existed before 0.2.0 keep sending to their destinations, even if whoever set
them up has since lost **Can see revenue**, so owners should check those destinations after upgrading. When no
recipient of a payment alert can see revenue, **Send test** says so.

## Channels

- **Slack** — an [incoming webhook](https://api.slack.com/messaging/webhooks) URL.
- **Discord** — channel settings → Integrations → Webhooks → copy URL.
- **Telegram** — create a bot with [@BotFather](https://t.me/BotFather), send it a message, then get your chat id from `https://api.telegram.org/bot<token>/getUpdates`.
- **Email** — requires email on the instance: `RESEND_API_KEY`, or your own SMTP server with `SMTP_HOST` ([email](../self-hosting/configuration.md#email)).
- **Webhook** — OpenRev POSTs JSON:

```json
{
  "event": "payment.created",
  "website": { "id": "abc123", "domain": "example.com", "name": "Example" },
  "title": "💰 New sale: $49",
  "text": "📣 Source: Hacker News (Organic Social)\n…",
  "url": "https://analytics.example.com/sites/abc123/visitors/…",
  "data": { "amount": 49, "currency": "USD", "source": "Hacker News", "channel": "Organic Social", "country": "US", "visitor_id": "…" }
}
```

In a weekly digest, `data` also has `explanation` (the sentences) and `look_at` (`text` and `url` of each).

For `form.answered`, `data` looks like this. `text` is only there when written text is included, and is exactly what a
visitor wrote: treat it as untrusted.

```json
{
  "form": { "id": "k3v9…", "name": "How did you hear about us?" },
  "answer_id": "5f0c…",
  "finished": true,
  "page": "/pricing",
  "source": "Google",
  "channel": "Organic Search",
  "visitor_id": "…",
  "answers": [{ "question": "How did you hear about us?", "picked": ["Podcast"], "score": null, "has_text": false }],
  "left_out": 0
}
```

Events: `payment.created`, `payment.refunded`, `payment.failed`, `goal.completed`, `form.answered`, `traffic.spike`, `health.problems`, `health.recovered`, `digest`, `test`. Use it with Zapier, Make, n8n or your own backend.

These calls aren't signed, and one that fails isn't sent again. So put a long secret in the address, like
`https://example.com/hooks/openrev?key=LONG-SECRET`, and refuse every call without it. Before you act on a payment, look
it up with the [API](../api/README.md).

Slack, Discord and webhook URLs must be public `https://` URLs. `localhost`, internal hostnames (single-label names, `.local`, `.internal`, `.lan`…) and private, loopback or link-local IP addresses are rejected when you save the alert and again before each delivery; on Node/Docker, OpenRev also refuses hostnames that resolve to such addresses and connects to the address it checked. Redirects aren't followed (a `3xx` response counts as an error), deliveries time out after 10 seconds, and errors from your own webhook show only the HTTP status. Telegram bot tokens are checked against BotFather's `<digits>:<key>` format.

Anyone who has a Slack, Discord or webhook URL or a Telegram bot token can post to that channel, so OpenRev treats them like passwords: they're stored encrypted with `OPENREV_SECRET` (see [configuration](../self-hosting/configuration.md)), and after saving, the dashboard only shows the URL's host and its last characters. To change one, paste the full new value; leave the masked value as it is to keep the saved one. Alerts saved by earlier versions keep working, and a scheduled job encrypts their destinations, going through up to 200 alerts per run: the first run starts with the first scheduled job after the upgrade (on Vercel, the first request if it comes sooner), and the next ones come at most hourly, whenever scheduled jobs run. If several instances share the database, give them all the same `OPENREV_SECRET` before upgrading: an instance with another one, or none, can't send alerts whose destination another instance encrypted.

Text that comes from visitors (names, sources, pages…) is escaped in Slack and Discord messages, so it can't add formatting or masked links, and it can't ping the channel: Slack's `<!channel>` syntax is escaped and Discord mentions are disabled.

On every channel, such text is short, stays on its line, and isn't a link, even when it's an address: a source called `news.example` is only its name. OpenRev puts invisible spaces (U+200B) in it for that, which you may notice when you copy one. What stays a link is the button to your dashboard, and a buyer's email address in payment alerts can be copied as it is. In a webhook, `title` and `text` are like that too. The fields in `data` are exactly what was sent, for your program to compare: treat them as text from strangers if you show them to people.

Set `PUBLIC_URL` so messages link to your dashboard.
