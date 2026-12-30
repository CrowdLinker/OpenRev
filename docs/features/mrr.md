# MRR and churn

The **MRR** tab shows monthly recurring revenue and what moved it. It also shows which channels and campaigns bring in
subscribers who stay.

- **MRR and ARR:** at the end of the selected period.
- **Subscribers** and **revenue per subscriber.**
- **Movements:**
  - **New:** first subscriptions.
  - **Expansion:** upgrades.
  - **Reactivation:** subscribers who come back.
  - **Contraction:** downgrades.
  - **Churn:** cancellations.

  Each is shown for the period and per day, week or month on the chart.
- **Subscriber churn:** the share of subscribers at the start of the period who had churned by its end.
- **Revenue churn:** MRR lost to churn and contraction from those subscribers, as a share of the MRR at the start.
- **Net revenue retention:** what those subscribers pay at the end of the period compared with the start, upgrades
  included. Above 100% means expansion outweighs churn.
- **MRR by acquisition:** current MRR, MRR won and MRR lost, by the channel, referrer, campaign or country that brought
  each subscriber in. Each subscription is credited to the session of its first payment, using the website's
  attribution model.

- **Do customers stay?** The share of subscribers still paying 1, 2, 3, 6 and 12 months after their first payment, by
  the channel, source or campaign that brought them ([below](#do-customers-stay)).

Filters work here too: filter by country or campaign, for example, to see the MRR of subscribers who came from it.

## Do customers stay?

A cheap customer who leaves in the second month wasn't cheap. This table shows, for each channel, source or campaign:

- **Customers:** everyone whose first payment is a new sale in the period, one-time buyers included. The table has its own
  period (all time, 12 months or 90 days), which says when they first paid. They are followed up to today.
- **Subscribers:** those of them who subscribed. The months are about them.
- **1 to 12 months:** the share still paying, with the numbers behind it.
- **Cost per customer** and **Paid back:** when there are [costs](../revenue/costs.md), as in the Profit report. Paid back
  is how long after their first payment these customers had paid what they cost. It includes renewals that only name
  their subscription, which the Profit report can't assign to a customer, so it can be shorter here.

The months start at someone's first subscription payment. Each month is checked a week later, as a renewal can be late.
There, a subscriber is one of these:

| | |
| --- | --- |
| **Still paying** | A payment covers that day, and they paid again after their first period. Changing the plan counts as paying again. A second subscription bought next to the first one doesn't, until it's renewed. |
| **Left** | No payment covers it. A pause looks the same, until they pay again. |
| **Not asked yet** | Their first payment still covers it, such as a yearly plan in month 3. They haven't stayed or left. |
| **Too early** | The month isn't over for them, or a late renewal may still come. |

Only the first two are in the share. With both monthly and yearly plans, it's mostly about the monthly ones, so the table
always says what it rests on: "68 of 73 asked, 17 not asked yet". It also says how many of those not asked yet have
canceled already, if the payment provider sends that as a [goal](../tracking/goals.md). If they change their mind before
their period ends, they stay in that number until they pay again.

"Too early" is in the note you see when you point at a month, so a new month never looks like people leaving.

- **Failed payments:** someone who pays within 30 days after their period ended never left. Until they pay, they count as
  left once the renewal is 7 days late.
- **Refunds:** a payment refunded in full doesn't count, so a yearly customer who got the money back has left. A partial
  refund changes nothing.
- **Small groups:** with fewer than 10 people asked there is no share, only the count, in gray.
- **Unknown beginnings:** someone whose first known payment is a renewal isn't in the table, as nobody knows when they
  started.
- **Shopify and WooCommerce:** their orders don't name a subscription, so these buyers only count as customers.
- **Which channel:** that of the visit behind the first payment, by the website's attribution model. "Lifetime value" on
  the Revenue tab goes by the first visit instead, so the two can differ.

Sales from before OpenRev was on your website have no source and stand under "Unattributed". Until the first subscriber
with a known source is due to renew, the table says so, with the date of the first answer. For a monthly plan that's about
five weeks after the first payment.

## Where the numbers come from

MRR is built from subscription payments only: payments with a subscription id, from a
[payment provider](../revenue/README.md) or the [Payments API](../api/README.md#post-payments). There's nothing extra to
connect, and imported history counts too.

Shopify and WooCommerce are the exception: their orders don't say which subscription they belong to, so renewals count
as revenue but subscriptions sold there don't appear in MRR. With Lemon Squeezy, select the `subscription_created`
webhook event so that a subscription's first payment counts ([details](../revenue/lemonsqueezy.md)).

- **One payment pays for one billing period.** A $120 yearly payment is $10 of MRR, a $30 quarterly one $10.
- **A subscription stays active** while renewals keep coming. A renewal up to 7 days late (card retries, dunning) doesn't
  count as churn.
- **When no renewal comes,** the subscription churns at the end of the period it paid for. A cancelled yearly plan keeps
  its MRR until the year it paid for ends.
- **A later payment** with the same subscription id counts as a reactivation.
- **Upgrades and downgrades** show up as expansion or contraction when a payment for a new amount arrives.
- **A subscription that moves to another website's product** ends here at that moment, if you use
  [Products to count](../revenue/README.md#several-products-in-one-account). Stripe reports the move at once, and
  so does Creem with `subscription.update`. The others report it with the first payment for the new product. If the
  change itself costs nothing, that's the next renewal.
- **Refunds don't change MRR.** It measures recurring commitments; [Revenue](dashboard.md) shows refunds.
- **Mid-cycle proration charges** (for example Stripe with `proration_behavior: always_invoice`) count as the subscription's
  MRR until its next full renewal. For Stripe, `customer.subscription.updated` tells the plan's full price, so MRR uses
  that (plus the charge's tax rate) instead, unless the subscription has a discount or usage-based or tiered prices.
  Paddle's transaction lists the prices that changed, so MRR moves by the difference between them.
  With Stripe's default, prorations are added to the next invoice instead, and MRR is only off for that one period.

### Billing intervals

To spread a payment over its period, OpenRev needs to know how often the subscription bills. Most providers say so, and
OpenRev stores it with each payment:

| Provider | Interval from |
| --- | --- |
| Stripe | The price (`recurring.interval`) or billing period of the invoice's subscription line. For an invoice with only proration lines, the subscription's interval |
| Paddle | The price's `billing_cycle`, or the transaction's `billing_period` |
| Polar | The subscription's or product's `recurring_interval` |
| Gumroad | The membership's `recurrence` |
| Paystack | The plan's `interval` |
| Dodo Payments | `payment_frequency_interval` and `payment_frequency_count` |
| Creem | The product's `billing_period`, or the subscription's current period |
| Razorpay | The subscription's current billing cycle |
| Custom webhook | The **Billing interval path** you configure |
| Payments API | The `interval` and `interval_count` fields |

For other payments, OpenRev infers the interval from the gaps between a subscription's payments. It snaps them to
weekly, monthly, quarterly, half-yearly or yearly. A subscription with a single payment and no interval is assumed to be
monthly until its next payment shows otherwise. The MRR tab says how many subscriptions that applies
to. When only some payments of a subscription lack an interval, such as a mid-cycle proration charge, they use the
interval of the payment before them and end with the period that's already paid.

## API and MCP

- `GET /api/v1/analytics/mrr` returns the summary and the time series.
- `GET /api/v1/analytics/mrr/breakdown?group=channel|source|utm_campaign|country` returns MRR by acquisition.

- `GET /api/v1/analytics/retention?group=channel|source|utm_campaign` returns who stays.

See the [REST API](../api/README.md#get-analyticsmrr). AI assistants can ask through the MCP tools `get_mrr`,
`get_mrr_breakdown` and `get_retention`, for example: *"How much MRR did we lose to churn last month, and which channel's subscribers churn
most?"*
