# Marketing costs

Add what you spend on ads, newsletters, an agency or anything else that brings visits, and keep it in the same place as your revenue. The costs are on the **Revenue** page, below the reports.

## Add a cost

Click **Add a cost** and fill in:

- **Amount and currency.** Another currency than your website's is converted at the rate of the cost's first day.
- **When.** One day, a period, or every month. The amount of a period is spread evenly over its days, so a report over half of it shows half. Days that haven't come yet don't count.
- **Source**, such as Google, Facebook or the name of a newsletter. Use the name your reports show: that's what puts a cost next to its revenue.
- **Campaign**, if there is one: the `utm_campaign` of its links.
- **Channel.** Left open, OpenRev takes the paid channel most visits from that source or campaign came through in the last 30 days.
- **What was it?** A name such as "Agency fee". Costs with different names are never taken for the same one.

A cost needs a source, a campaign or a channel. Admins add, change and delete costs. Everyone who can see revenue sees them, and people who can't see revenue don't. Share links don't show costs.

## Upload a file

Click **Upload a file** and choose a CSV. You see what each row will do before anything is saved.

- **Reports from Google Ads and Meta Ads** work as they are downloaded. Add the **Day** segment (Google) or the **By day** breakdown (Meta), so each day gets its own costs. Without days, the amounts are spread over the report's period.
- **Your own list** needs a first row with column names. OpenRev knows `date` (or `from` and `to`, or `month`), `amount`, `currency`, `source`, `campaign`, `channel`, `name`, `clicks`, `impressions` and `id`.

Total rows and rows with an amount of zero are left out. Several rows for the same campaign and days, such as one per ad group, ad or device, are added up. If a date or an amount can be read two ways, OpenRev asks. A file can have 5,000 costs. Uploading a newer version of the same report corrects the amounts and doesn't count anything twice.

## Let an AI assistant copy them

An assistant that is connected to both your ad account and OpenRev's [MCP server](../api/README.md#mcp-server) can copy the costs over. Ask for example:

> Copy last month's Google Ads costs to OpenRev, per campaign and day.

It uses the tool `add_costs`, with a key of someone who is an admin of the website and sees revenue. An assistant you [connected by signing in](../guides/assistants.md) only reads, so it needs a key for this. Ask again whenever you like: days it already sent are corrected, not added.

## The same cost never counts twice

- A cost that arrives again for the same source, campaign, channel, name and days replaces the first one, when it comes from a file, the API or an assistant. So does a cost with the same `id`, also when its days or campaign changed. If you type the same cost again, OpenRev asks, as it may be another charge.
- A cost for something that already has a cost on one of those days isn't saved right away. An example is a Google Ads report by day, when you typed in the month's Google bill before. OpenRev shows what's there and asks: replace it, or keep both because it's other money. Replacing deletes the older costs whole, with all their days.

Each cost shows where it came from: typed in, a file, the API or an AI assistant.

## Over the API

See [Costs in the API reference](../api/README.md#costs).
