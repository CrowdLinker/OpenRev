# Using the dashboard

## Overview

The top row shows **Visitors, Revenue, Conversion rate** (visitors who made a first purchase ÷ visitors), **Revenue per visitor, Bounce rate, Session time** and **Online now**, each compared with the previous period of the same length. Click a metric to plot it; click **Revenue** to toggle the revenue bars. Under it, [**Revenue traced**](../revenue/README.md#revenue-traced) says how much of your revenue OpenRev credits to a visit.

Below the chart, every panel shows visitors **and** revenue:

| Panel | Tabs |
|---|---|
| Sources | Channel, Referrer, Campaign, UTM source, Medium, Ref |
| Pages | Page, Entry, Exit, Exit links (outbound clicks), Hostname |
| Locations | Map, Country, Region, City |
| Devices | Device, Browser, OS |
| Goals | Goals with visitors, completions, conversion rate and revenue — click one for its custom properties |
| Funnel | Your funnels, with drop-off between steps |

Hover a row for bounce rate, session time, customers, conversion rate and revenue per visitor. Click a row to **filter the whole dashboard** (e.g. Country is France → see which sources make money in France). **Details** opens the full sortable table.

**Which pages did people read before they signed up?** Click a goal, then look at the pages. The list shows the visits in which the goal was reached. Hover a page, or open **Details**, to see how many of those people had seen it in the 30 days before, in the same visit or an earlier one. Someone who reads your pricing page on Monday and signs up on Tuesday counts there. It works with one goal at a time, and share links don't show it. In cookieless mode the number is too low, because someone who comes back on another day counts as a new person.

## Who comes back, and when people buy

Two reports at the bottom of the dashboard. They follow the date range and the filters like the rest.

**New and returning visitors.** Someone is new when their first visit was in the period, and returning when they had been here before. For each group you see the visitors, what they paid, how many of them bought, and the revenue per visitor.

- Only purchases count. Renewals aren't in it, because a subscription renews without anyone visiting. Refunds aren't taken off. The card says how much that is, and how much came from sales without a known visitor.
- In [cookieless mode](../tracking/privacy-and-cookies.md#cookieless-mode) everyone gets a new id each day, so OpenRev can't tell who came back and says so.

**When people come and buy.** A grid of weekdays and hours. Switch between visitors and revenue, and point at an hour (or tap it, or use the arrow keys) for its numbers. It helps you decide when to post, send an email or run an ad.

- Hours are on the clock of the website's timezone, also in weeks when the clocks change.
- The color is the average for that hour. A period of 10 days has some weekdays twice and others once, and this keeps them comparable.
- **Too early to read a pattern** means that the grid could still be chance. It takes 2 weeks, and 500 visitors or 100 sales. Someone who comes back often is one visitor here. With fewer, one sale can make an hour look like the best one.
- Imported history isn't in either report. It has totals per day, so no hours, and it doesn't say who came back.
- If OpenRev has nothing from the first days of the period, the card says from which date it counts. Nothing is filled in.
- With [`RAW_MAX_GB`](../self-hosting/configuration.md), old days are read from hourly totals, which are kept for ever. With a filter the visits themselves are needed, so the report then starts at the first day that still has them, and says which day that is.

People in other countries have other hours. Filter by country before you decide when to email them.

The [API](../api/README.md#get-analyticstiming) and the MCP server have the same report. On a [share link](team-and-sharing.md) it comes with the Dashboard tab, and without money when the link hides revenue.

## Date ranges

Presets from *Today* to *All time*, or a custom range. Hover a preset and click the 📌 pin to keep it as a quick button (stored per website in your browser). Change the chart granularity with Hourly / Daily / Weekly / Monthly. The date range and filters live in the URL, so any view can be bookmarked or shared with teammates.

On an instance that keeps [daily totals](../self-hosting/configuration.md) (`RAW_MAX_GB`), long ranges say **Visitors (about)**, and on D1 so do shorter ones of a busy website: visitors over many days are then an estimate, usually within 1%. Visits, pageviews, goals and revenue stay exact.

## Notes

Use **Note** to annotate the chart ("Launched on Product Hunt", "Started Google Ads"). Notes appear as markers on the chart for everyone on the team.

### Before and after a note

Click a note's marker on the chart, or the note under **Settings → Chart notes**, to see what changed after it: visitors,
new sales, the share of visitors who bought, revenue from new sales, refunds, and the share who completed your #1 KPI
goal, if you set one. People who open a [share link](team-and-sharing.md) with the Dashboard tab can do this too, without
what the link hides.

- **The weeks:** the same number of whole weeks on both sides, up to 4. The note's own day belongs to neither. Until a
  whole week has passed, it says when to look again. On a new website there are only as many weeks as it had before the note.
- **New sales only:** renewals aren't counted, and refunds have their own line.
- **The verdict:** *more* and *less* only when chance gives such a difference less than once in a hundred times, and
  when it's larger than what your website usually changes from one week to the next (from up to 8 weeks before the note).
  Otherwise it says *could be chance*. With very small numbers it says *too few to tell*: fewer than 10 on both sides
  together, and for shares fewer than 100 visitors or 5 expected conversions on a side.
- **The likely range:** where the true change is in about 19 of 20 cases, if nothing but chance played a part. It counts
  chance only. The verdict asks for more, so it can say *could be chance* although the range is all above zero. With 80
  sales before and 80 after, the range is about 31% either way; with 800, about 10%.
- **Revenue has no verdict:** a few large orders decide it.
- **Already going this way:** when the weeks before the note changed the same way, it says so.
- **Sales or a goal that OpenRev only knows of from later on,** for example since you connected your payment provider,
  aren't compared: before that, there would seem to be none.
- **Imported history isn't used,** since other tools count visitors differently. Visitors of days that only have
  [daily totals](../self-hosting/busy-websites.md) left are estimated.

Ads, the season and other changes count in these numbers too, so it isn't proof. Other notes in the same weeks are listed
for that reason.

## Realtime

A live globe of current visitors, a list of active visitors with their current page, source, location, device and a **buyer-intent score** (based on how often their channel converts, whether they're returning, pages like pricing/checkout, goals and identification), plus an activity feed of pageviews, goals and payments.

## Visitors & journeys

Search visitors by name, email, user id or visitor id, show only customers, or visitors who completed a goal. A visitor profile shows lifetime revenue, days to convert, the first touch, custom properties and the full **journey**: every session with its source, every page, goal, outbound click and payment.

A source can send both paid and free visits: Google has ads and search results. Where only the source of a visit is shown, as in the visitors list, Realtime, recordings and form answers, a visit from an ad says so: **Google · ad**. Hover over it for the [channel](../tracking/channels.md). It's for Paid Search, Paid Social, Paid Other and Display.

### Erasing a person

Owners and admins can erase someone who asks for it: **Erase this person** on a visitor's profile, or the same button beside the email of a payment without a visitor. OpenRev first shows what it found. The [API](../api/README.md#erase) does the same.

- **Deleted:** the visitor and any other visitor with the same email or user id (a payment's email finds the visitor who paid), their visits, events, goals, [app installs](../tracking/app-installs.md), name, email, user id and properties, their [recordings](session-replay.md), the page views and pictures [heatmaps](heatmaps.md) have of them, and what they answered in forms. [Site Health](site-health.md) forgets the pages that nobody else opened in the last 30 days, unless they're in your sitemap. If someone else wrote one of their emails in an answer, that text is deleted too. They're also taken off the lists of your [feature flags](tests.md#feature-flags). Switch off "Also other visitors" to erase only the visitor you're looking at.
- **Kept without a name:** their payments. The amounts still count in your revenue, but no longer for a source, because the visit they came from is gone. The provider's ids of the payment and its subscription stay, since refunds and renewals need them.
- **Changed reports:** visits and goals are counted from the visits themselves, so numbers for past days go down a little. With [`RAW_MAX_GB`](../self-hosting/configuration.md), days that still have all their visits are added up again without the person. Days whose visits were deleted keep their totals: those are counts and name nobody. The daily totals of [page speed](../tracking/page-speed.md) and heatmaps name nobody and keep their counts.
- **They don't come back.** OpenRev keeps a list of scrambled values (not the email itself) that recognizes the person. A payment that arrives later from a webhook or an import counts, without a name, email or source, and `identify` calls for them are ignored. That also holds if they become a customer again. Deleting the website deletes the list. Resetting it keeps the list.
- **Test payments** without a visitor may keep the buyer's customer id from the test account, and the visitor id the checkout sent, until they're deleted, after 30 days at the latest. They never hold a name or an email.
- **Not covered:** your payment provider, alerts and emails already sent, your [notes](#notes), backups, and the archive of old visits, if you set one up (`ARCHIVE_DIR` or an R2 bucket). The archive has visitor ids, but no names or emails from profiles. Paths and goal properties are in it as they came. [How to take someone out of it](../tracking/privacy-and-cookies.md#erasing-a-person-from-the-archive). If you restore a backup, erase the person again. In [cookieless mode](../tracking/privacy-and-cookies.md#cookieless-mode) someone gets a new id every day, so OpenRev can't find their other visits.
- **Is this the same person?** People share browsers, and anyone can send a wrong email to `identify`. So when a visitor, email or user id turns up that names someone else, OpenRev lists it for you to tick, and leaves it alone if you don't. That includes the second visitor id an app install can have, from before a link from your website said who it was. A payment with another email keeps its name, but not the link to the erased visit.
- Sharing an email or user id doesn't always mean one person either: an app may send the same one for everybody. With more than 20 visitors or customers, or more than 3 names, OpenRev asks you to confirm. Someone who can't see revenue always has to, since OpenRev can't tell them who paid.
- The same browser can be used by someone else afterwards. Their own email or user id counts as usual. A new visit with that browser counts too, also one that begins while you erase them: as a visitor without a name, with the browser's old id.

## Revenue

Net revenue, new revenue, renewals, refunds, payments, average order value and customers; revenue by channel, referrer, campaign, country and landing page; **customer lifetime value** by first touch; and every payment with its attributed source. **Revenue traced** shows how much of it is credited to a visit and why the rest isn't. Click the reason, there or beside a payment, to see how to fix it with your payment provider and framework.

## Funnels

Build funnels from page visits (equals / starts with / contains), goals and payments, with a live preview. Each step shows visitors, conversion from the first step, drop-off and revenue.

## Can this website test?

An A/B test shows two versions of a page and sees which one brings more sales. With too few sales it never gives an answer. The card at the bottom of **Funnels** tells you before you start, whatever tool you test with.

Pick what the change should bring (a purchase or one of your goals), the page it's on if it's on one, and how much better the new version would be: 10, 20 or 50%. The card says how many weeks that takes, such as "About 5 weeks", and the smallest improvement that shows within 8 weeks. For anything longer than 8 weeks it says "Too long", with the number of weeks, and what to do instead: look for a bigger change, or measure an earlier step, such as a signup instead of a purchase.

How it counts:

- It takes the last 28 full days. With fewer days of visits it takes those, and with fewer than 7 it's too early to say.
- Half of the visitors see each version. If the versions are the same, a test finds a difference in 5% of cases (95% confidence). If the new one is as much better as you picked, a test finds that in 80%.
- A test runs whole weeks, and at least two, because weekdays differ.
- Purchases are one-time payments and the first payment of a subscription. Renewals happen by themselves, so they don't count.
- With a page, only visitors who saw it count, and only what they did after they saw it. So sales without a known visitor aren't in there. Without a page, they are.
- A goal or page you added in the last 28 days looks rarer than it is. Look again once it's 28 days old.
- In [cookieless mode](../tracking/privacy-and-cookies.md) someone who comes back counts as a new visitor each day. So there seem to be more visitors, who buy less often, and the answer is less certain.

Members who can't see revenue can ask about goals, not about purchases. The same answer is in the [API](../api/README.md#can-this-website-test) and in the MCP tool `get_test_size`. The same check is in the form for a new [test in OpenRev](tests.md).
