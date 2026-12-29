# Alerts & digests

**Settings → Alerts** sends notifications to **Slack, Discord, Telegram, email or any webhook**.

| Alert | When | Message |
|---|---|---|
| New sale / refund | A payment is recorded | Amount (and original currency), product, source & channel, campaign, location & device, landing page, journey (visits, pageviews, days to convert), customer, provider |
| Goal completed | A visitor completes the chosen goal | Goal, source, location, visitor |
| Traffic spike | A source sends ≥ N× (default 4×) its usual hourly visitors, with at least M visitors (default 20) | Source, visitors last hour vs. average, landing page |
| Daily / weekly digest | At the chosen hour in the website timezone (weekly: Mondays) | Visitors, revenue, payments, conversion rate, revenue/visitor, top sources — compared with the previous period |
| New problem (Site Health) | A check finds something new that is wrong, at most every 6 hours | What is wrong and what to do ([Site Health](site-health.md)). Nothing about revenue |

Use **Send test** to check a destination. The last 50 deliveries (and errors) are listed under the alerts. Admins
without **Can see revenue** don't see the deliveries of payment alerts there, since they carry the amount.

New sale / refund alerts and digests send revenue wherever they go, so only members who can see revenue can set them
up, change, pause or test them. Admins without it can still add goal, traffic spike and Site Health alerts, and delete any alert.

Limits, so that alerts can't be used to flood an inbox or a channel:

- an email alert goes to up to 10 addresses. On an instance where people you don't know manage websites, set
  [`ALERT_EMAILS_MEMBERS_ONLY`](../self-hosting/configuration.md#email) so they can only belong to people who can see the website;
- **Send test** waits once the alert was sent 5 times in the last 10 minutes (tests and real alerts both count);
- a goal alert is sent up to 30 times an hour. The 30th says that more are paused until the hour is up; the dashboard
  still counts every completion. Goals come from the public tracker, so without this anyone could trigger them.

## Email and “Can see revenue”

Email alerts follow each recipient's **Can see revenue** ([who sees revenue](team-and-sharing.md#who-sees-revenue)).
Recipients who are members of the website without it:

- get no new sale or refund alerts;
- get digests without revenue: visitors and the top sources by visitors, with no revenue, payments, conversion rate,
  revenue per visitor or customers;
- get goal, traffic spike and Site Health alerts as usual.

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

Events: `payment.created`, `payment.refunded`, `goal.completed`, `traffic.spike`, `health.problems`, `digest`, `test`. Use it with Zapier, Make, n8n or your own backend.

These calls aren't signed, and one that fails isn't sent again. So put a long secret in the address, like
`https://example.com/hooks/openrev?key=LONG-SECRET`, and refuse every call without it. Before you act on a payment, look
it up with the [API](../api/README.md).

Slack, Discord and webhook URLs must be public `https://` URLs. `localhost`, internal hostnames (single-label names, `.local`, `.internal`, `.lan`…) and private, loopback or link-local IP addresses are rejected when you save the alert and again before each delivery; on Node/Docker, OpenRev also refuses hostnames that resolve to such addresses and connects to the address it checked. Redirects aren't followed (a `3xx` response counts as an error), deliveries time out after 10 seconds, and errors from your own webhook show only the HTTP status. Telegram bot tokens are checked against BotFather's `<digits>:<key>` format.

Anyone who has a Slack, Discord or webhook URL or a Telegram bot token can post to that channel, so OpenRev treats them like passwords: they're stored encrypted with `OPENREV_SECRET` (see [configuration](../self-hosting/configuration.md)), and after saving, the dashboard only shows the URL's host and its last characters. To change one, paste the full new value; leave the masked value as it is to keep the saved one. Alerts saved by earlier versions keep working, and a scheduled job encrypts their destinations, going through up to 200 alerts per run: the first run starts with the first scheduled job after the upgrade (on Vercel, the first request if it comes sooner), and the next ones come at most hourly, whenever scheduled jobs run. If several instances share the database, give them all the same `OPENREV_SECRET` before upgrading: an instance with another one, or none, can't send alerts whose destination another instance encrypted.

Text that comes from visitors (names, sources, pages…) is escaped in Slack and Discord messages, so it can't add formatting or masked links, and it can't ping the channel: Slack's `<!channel>` syntax is escaped and Discord mentions are disabled.

Set `PUBLIC_URL` so messages link to your dashboard.
