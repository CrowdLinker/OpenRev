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

## Date ranges

Presets from *Today* to *All time*, or a custom range. Hover a preset and click the 📌 pin to keep it as a quick button (stored per website in your browser). Change the chart granularity with Hourly / Daily / Weekly / Monthly. The date range and filters live in the URL, so any view can be bookmarked or shared with teammates.

On an instance that keeps [daily totals](../self-hosting/configuration.md) (`RAW_MAX_GB`), long ranges say **Visitors (about)**, and on D1 so do shorter ones of a busy website: visitors over many days are then an estimate, usually within 1%. Visits, pageviews, goals and revenue stay exact.

## Notes

Use **Note** to annotate the chart ("Launched on Product Hunt", "Started Google Ads"). Notes appear as markers on the chart for everyone on the team.

## Realtime

A live globe of current visitors, a list of active visitors with their current page, source, location, device and a **buyer-intent score** (based on how often their channel converts, whether they're returning, pages like pricing/checkout, goals and identification), plus an activity feed of pageviews, goals and payments.

## Visitors & journeys

Search visitors by name, email, user id or visitor id, show only customers, or visitors who completed a goal. A visitor profile shows lifetime revenue, days to convert, the first touch, custom properties and the full **journey**: every session with its source, every page, goal, outbound click and payment.

### Erasing a person

Owners and admins can erase someone who asks for it: **Erase this person** on a visitor's profile, or the same button beside the email of a payment without a visitor. OpenRev first shows what it found. The [API](../api/README.md#erase) does the same.

- **Deleted:** the visitor and any other visitor with the same email or user id (a payment's email finds the visitor who paid), their visits, events, goals, [app installs](../tracking/app-installs.md), name, email, user id and properties, their [recordings](session-replay.md), the page views and pictures [heatmaps](heatmaps.md) have of them, and what they answered in forms. If someone else wrote one of their emails in an answer, that text is deleted too. Switch off "Also other visitors" to erase only the visitor you're looking at.
- **Kept without a name:** their payments. The amounts still count in your revenue, but no longer for a source, because the visit they came from is gone. The provider's ids of the payment and its subscription stay, since refunds and renewals need them.
- **Changed reports:** visits and goals are counted from the visits themselves, so numbers for past days go down a little. With [`RAW_MAX_GB`](../self-hosting/configuration.md), days that still have all their visits are added up again without the person. Days whose visits were deleted keep their totals: those are counts and name nobody. The daily totals of [page speed](../tracking/page-speed.md) and heatmaps name nobody and keep their counts.
- **They don't come back.** OpenRev keeps a list of scrambled values (not the email itself) that recognises the person. A payment that arrives later from a webhook or an import counts, without a name, email or source, and `identify` calls for them are ignored. That also holds if they become a customer again. Deleting the website deletes the list. Resetting it keeps the list.
- **Test payments** without a visitor may keep the buyer's customer id from the test account until they're deleted, after 30 days at the latest. They never hold a name or an email.
- **Not covered:** your payment provider, alerts and emails already sent, your [notes](#notes), backups, and the archive of old visits, if you set one up (`ARCHIVE_DIR` or an R2 bucket). The archive has visitor ids, but no names or emails from profiles. Paths and goal properties are in it as they came. [How to take someone out of it](../tracking/privacy-and-cookies.md#erasing-a-person-from-the-archive). If you restore a backup, erase the person again. In [cookieless mode](../tracking/privacy-and-cookies.md#cookieless-mode) someone gets a new id every day, so OpenRev can't find their other visits.
- **Is this the same person?** People share browsers, and anyone can send a wrong email to `identify`. So when a visitor, email or user id turns up that names someone else, OpenRev lists it for you to tick, and leaves it alone if you don't. That includes the second visitor id an app install can have, from before a link from your website said who it was. A payment with another email keeps its name, but not the link to the erased visit.
- Sharing an email or user id doesn't always mean one person either: an app may send the same one for everybody. With more than 20 visitors or customers, or more than 3 names, OpenRev asks you to confirm. Someone who can't see revenue always has to, since OpenRev can't tell them who paid.
- The same browser can be used by someone else afterwards. Their own email or user id counts as usual.

## Revenue

Net revenue, new revenue, renewals, refunds, payments, average order value and customers; revenue by channel, referrer, campaign, country and landing page; **customer lifetime value** by first touch; and every payment with its attributed source. **Revenue traced** shows how much of it is credited to a visit and why the rest isn't. Click the reason, there or beside a payment, to see how to fix it with your payment provider and framework.

## Funnels

Build funnels from page visits (equals / starts with / contains), goals and payments, with a live preview. Each step shows visitors, conversion from the first step, drop-off and revenue.
