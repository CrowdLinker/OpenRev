# Marketing costs

Add what you spend on ads, newsletters, an agency or anything else that brings visits, and see it next to the revenue it brought in. Costs are on the **Revenue** page, and their totals on the Dashboard.

## Add a cost

Click **Add a cost** and fill in:

- **Amount and currency.** Another currency than your website's is converted at the rate of the cost's first day.
- **When.** One day, a period, or every month. The amount of a period is spread evenly over its days, so a report over half of it shows half. Days that haven't come yet don't count.
- **Source**, such as Google, Facebook or the name of a newsletter. Use the name your reports show: that's what puts a cost next to its revenue.
- **Campaign**, if there is one: the `utm_campaign` of its links.
- **Channel.** Left open, OpenRev takes the paid channel most visits from that source or campaign came through in the last 30 days.
- **What was it?** A name such as "Agency fee". Costs with different names are never taken for the same one.

A cost needs a source, a campaign or a channel. Admins add, change and delete costs. Everyone who can see revenue sees them, and people who can't see revenue don't. Share links don't show costs, unless you turn on **Show costs and profit** in Settings → General → Public dashboard, or on a [link for a client](../features/team-and-sharing.md#links-for-clients). They then show the totals and the profit table, never the single costs.

## Upload a file

Click **Upload a file** and choose a CSV. You see what each row will do before anything is saved.

- **Reports from Google Ads and Meta Ads** work as they are downloaded. Add the **Day** segment (Google) or the **By day** breakdown (Meta), so each day gets its own costs. Without days, the amounts are spread over the report's period.
- **Your own list** needs a first row with column names. OpenRev knows `date` (or `from` and `to`, or `month`), `amount`, `currency`, `source`, `campaign`, `channel`, `name`, `clicks`, `impressions` and `id`.

Total rows and rows with an amount of zero are left out. Several rows for the same campaign and days, such as one per ad group, ad or device, are added up. If a date or an amount can be read two ways, OpenRev asks. A file can have 5,000 costs. Uploading a newer version of the same report corrects the amounts and doesn't count anything twice.

## Let an AI assistant copy them

An assistant that is connected to both your ad account and OpenRev's [MCP server](../api/README.md#mcp-server) can copy the costs over. Ask for example:

> Copy last month's Google Ads costs to OpenRev, per campaign and day.

It uses the tool `add_costs`, with a key of someone who is an admin of the website and sees revenue. An assistant you [connected by signing in](../guides/assistants.md) only reads, so it needs a key for this. Ask again whenever you like: days it already sent are corrected, not added.

## From Google Ads and Meta Ads

Connect your [Google Ads](ad-accounts.md) or [Meta Ads](meta-ads.md) account, and OpenRev reads what each campaign cost every day.

## ChatGPT ads

OpenRev doesn't read these costs itself. Type them in or upload a file, with the source **ChatGPT**. Leave the channel open, or choose **Paid Other**. If your ads' links say paid search or paid social in `utm_medium`, choose that channel.

In the **Profit** card, open **Source**: the row **ChatGPT** with **Paid Other** has the costs, the revenue of [visits from these ads](../tracking/channels.md#chatgpt-ads) and the profit. Free visits from ChatGPT have a row of their own, with the channel **AI**. For profit by campaign, give the cost the `utm_campaign` of the ad's link.

Visits from before OpenRev knew these ads count as **AI** or **Direct**. For those days the costs stand without visits, unless the links had a paid `utm_medium`. A cost you saved before then without a channel stands next to all visits from ChatGPT: edit it and choose **Paid Other**.

## The same cost never counts twice

- A cost that arrives again for the same source, campaign, channel, name and days replaces the first one, when it comes from a file, the API or an assistant. So does a cost with the same `id`, also when its days or campaign changed. If you type the same cost again, OpenRev asks, as it may be another charge.
- A cost for something that already has a cost on one of those days isn't saved right away. An example is a Google Ads report by day, when you typed in the month's Google bill before. OpenRev shows what's there and asks: replace it, or keep both because it's other money. Replacing deletes the older costs whole, with all their days.

- On the days a [connected ad account](#from-google-ads-and-meta-ads) covers, its own numbers count, and costs you added for the same thing don't. They stay in the list, marked **Replaced by Google Ads** (or Meta Ads).

Each cost shows where it came from: typed in, a file, the API or an AI assistant.

## Profit and return

Once there are costs, the Revenue page has a **Profit** card with these numbers by channel, source and campaign:

| | |
|---|---|
| **Profit** | Net revenue in the period less the costs in the period. |
| **Return** | Net revenue ÷ costs. 2× means every dollar spent came with two in revenue. The smaller number leaves renewals out. |
| **Cost per customer** | Costs ÷ people whose first payment was in the period. Someone whose first payment OpenRev knows is a renewal was a customer before, so they don't count. The total counts everyone, also those who came for free. |
| **Paid back** | How long after their first payment the customers won in this period had paid the costs back, with everything they paid up to today. "Not yet, 62% back" means they've paid 62% of it so far. |

A subscription pays back over time. A campaign can have a return below 1× this month and still be worth it, so look at **Paid back** too: renewals that come in later count there, also after the period.

What to know when you read them:

- **Revenue goes to the visit your [attribution model](README.md#attribution-models) picks**, the same as in every other report. The card says which one is in use. Another model moves revenue between rows, not the totals.
- **A source stands with its channel**, so what Google Ads cost is compared with the revenue of Google's ads and not of its free results.
- **New and renewals** are apart in the revenue. New is every sale that isn't a renewal, also when a customer buys again.
- **Costs without visits** usually mean the links aren't tagged like the cost: check the `utm_source` and `utm_campaign`. Upper and lower case don't matter.
- **Costs without a campaign** (or source) stand in one row with revenue without one. They may not belong together, so that row has no profit or return.
- **Revenue without costs** is shown too, below the rows with costs.
- **Filters** by channel, source and campaign also apply to costs. Other filters, such as a country or a page, don't: nobody knows what a country cost, so the costs are left out while such a filter is on. A cost that doesn't name what you filter by, such as one without a channel, is left out too, and the card says how much that is.
- **Old visits that were deleted** ([`RETENTION_DAYS`](../self-hosting/configuration.md)) take their source with them. Revenue credited to them is in the totals but in no row, so return and payback look worse there than they are. The card says how much revenue that is. Costs and payments themselves are never deleted.

### App installs

When your ads lead to [installs of your app](../tracking/app-installs.md), the card also shows them by campaign, ad group and ad, for ad accounts [Google Ads](ad-accounts.md) and [Meta Ads](meta-ads.md) that OpenRev reads itself:

- **App installs**: how many came from that ad, counted on the day the app was first opened. That can be days after the click that cost money, so look at longer periods.
- **Each**: the costs of the row ÷ its installs. A campaign that also brings people to your website has a higher number than the installs alone cost.
- **Paid since**: what these people have paid since the install, up to today. It isn't a part of **Revenue**, **Profit** or **Return**, which follow the visit a payment is credited to. Don't add the two: the same payment can be in both.

Only installs that name the ad's campaign are counted there. Those from your website, from unknown sources and [Apple's totals](../tracking/app-installs.md#totals-from-apple) aren't. Below the table, the card says how many installs came from an ad platform without saying which campaign:

- **Meta Ads**: Meta encrypts the name. [Add your app's key](../tracking/app-installs.md#meta-ads-on-android). Installs of the last 90 days get their names too.
- **Google Ads**: Google's app campaigns don't say which campaign it was.
- **iPhones**: they never say it for ads from Meta or Google. If you get Apple's totals, the card reminds you that such installs are missing. If you don't, OpenRev can't know, and a row can have had more installs than it shows.

While there are such installs, a row can have had more than it shows, so it says "at least" for the installs and "up to" for what each cost. Share links don't show installs.

## Over the API

See [Costs](../api/README.md#costs) and [Profit](../api/README.md#get-analyticsprofit) in the API reference. Over MCP, the tool is `get_profit`.
