# Revenue attribution

OpenRev links each payment to the visitor who made it when it can find them, then credits the traffic source, campaign, landing page, country and device of that visitor's visit. You get revenue, conversion rate and revenue per visitor next to every row of the dashboard — not just traffic.

## How a payment finds its visitor

The tracking script gives each visitor an id, stored in the first-party cookie `openrev_visitor_id` (and the session in `openrev_session_id`). When a payment arrives, OpenRev looks for that id, in this order:

1. **Checkout metadata** — the id you attached when creating the checkout (`metadata.openrev_visitor_id`, Lemon Squeezy `custom_data`, Paddle `custom_data`, Shopify cart attributes…). `datafast_visitor_id` is accepted too.
2. **Automatic tagging** — the tracker adds the visitor id to Stripe Payment Links (`client_reference_id`), Lemon Squeezy checkout links and Gumroad links, and to Shopify carts.
3. **Success-page detection** — when the visitor lands back on your site with `?session_id=cs_…` (Stripe Checkout), `?checkout_id=…` (Polar, Creem) or `?payment_id=…&status=succeeded` (Dodo), the tracker reports it and OpenRev links the payment — even if the webhook arrived first, as long as the payment is less than 2 hours old.
4. **Returning customers** — a refund reuses the visitor of the payment it refunds; otherwise renewals and refunds reuse the first visitor linked to the customer (`customer_id`), from their earliest attributed payment.
5. **Email** — if you call `openrev("identify", { email })` or `openrev("payment", { email })`, payments with that email are linked: those that arrive later, and unattributed ones from the last 2 hours ([server-side identify](../api/README.md#identify) reaches older ones too). `identify` sets the visitor's email (replacing an earlier one); `payment` only records it when the visitor has no email yet. If several visitors claim the same email and no earlier payment with that email is linked yet, a payment that only matches by email stays unattributed rather than guessing.

An id from the checkout (steps 1 and 2) only counts when the tracker has seen that visitor on your website. Apps often put their own user id in Stripe's `client_reference_id` or a `visitor_id` metadata key; OpenRev then falls back to steps 3–5 instead of trusting an id it has never seen. A success page that reports the checkout also replaces such an id later, whenever it arrives.

Payments that can't be linked still count toward totals and show as **Unattributed**. In the list of payments, members see the reason instead.

OpenRev keeps which of these found the visitor, as `match_method` in the [API](../api/README.md#get-payments): `checkout` (1 and 2), `success_page`, `refund`, `customer`, `earlier_sale` (an earlier payment with the same email), `user_id` (the user id in your app, with RevenueCat) or `email`, and `chosen` or `by_hand` for [what you set yourself](#set-a-source-by-hand). `unknown` means the payment was linked before OpenRev kept this.

## Why a payment has no source

For a payment that isn't credited to a visit, the API gives the reason as `match_reason`:

| Reason | What it means | What helps |
|---|---|---|
| `before_script` | OpenRev hadn't seen any visit to your website when the sale was made, or when its subscription started. | Nothing for sales from before the installation. For a new sale, [check the script](../guides/troubleshooting.md#no-data-at-all). |
| `no_visitor_id` | The checkout carried no visitor id, and no success page reported it. | Pass `openrev_visitor_id` at checkout, or add the checkout id to your success URL ([provider guides](#providers)). |
| `script_blocked` | The same, but most of the provider's other recent sales did carry an id. The buyer's browser probably blocked the script. | A [proxy](../tracking/proxy.md). |
| `unknown_visitor_id` | The checkout sent an id this website has never seen as a visitor, often the app's own user id. | Pass the value of the `openrev_visitor_id` cookie as well. |
| `no_visit` | The visitor is known, but not from a visit before the sale. | Make sure the script runs on the pages people see before they pay. |
| `visit_deleted` | The visit has been deleted since (`RETENTION_DAYS`). | Keep visits for longer. |
| `erased` | You [erased the buyer](../features/dashboard.md#erasing-a-person). | |
| `shared_email` | Several visitors have the buyer's email, so OpenRev doesn't pick one. | Pass the visitor id at checkout. |
| `outside_website` | The provider says it was an invoice, a point-of-sale order or an order made by hand (Stripe, Shopify, WooCommerce), or [you said so](#set-a-source-by-hand). | Nothing: no visit led to it. |
| `no_checkout` | A Stripe subscription that didn't start in Stripe Checkout. | Put `openrev_visitor_id` in the subscription's metadata when your code creates it. |
| `earlier_sale_untraced` | A renewal or refund of a sale that has no source itself. | Look at the first sale. |
| `earlier_sale_missing` | A renewal or refund of a sale OpenRev doesn't have, or a charge that follows a free trial. | Import your payment history, if your provider allows it. For trials, put `openrev_visitor_id` in the subscription's metadata. |
| `cookieless` | The website is in cookieless mode, so there's no id to pass, and nothing else told who paid. | The success page, or the buyer's email ([details](../guides/troubleshooting.md#payments-appear-as-unattributed)). |
| `unknown` | What's stored doesn't tell. | |

A customer's payments follow each other. Once one of them is linked to a visit, the others at the same provider are too, if the customer had visited before they paid: a renewal that arrived before its first sale, or earlier sales from before your checkout passed the id. Only a visitor that the checkout or its success page named decides over the others, never an email alone. A refund goes to the visit of the sale it gives back. When it isn't clear which sale that was, it stays without a source.

Imported payments, and those stored before OpenRev kept this, are filled in in the background, as far as the stored data still tells (about 14,000 payments without a source a day). Until then both fields are empty.

### Set a source by hand

In **Revenue**, click the reason under a sale without a source. Admins who can see revenue can say where it came from:

- **Use this visit**: OpenRev lists up to five visits the sale may have come from, and what speaks for each: the visitor gave the buyer's email, has the user id your checkout sent, or was on your website in the 20 minutes before the sale. It isn't sure about any of them, so nothing is linked until you pick one.
- **Set source**: name the source yourself, such as a podcast. Your reports then show it like any other source, but not as a visit.
- **It wasn't sold on my website**: the sale no longer lowers your percentage.

The customer's renewals and refunds follow, and with a visit or a source also their other sales without one. A refund only follows if your provider says which sale or customer it belongs to. The sale is marked **Set by hand**. **Undo** takes everything back.

## Revenue traced

**Revenue traced** is the share of your revenue that OpenRev credits to a visit by itself. It says how well your set-up works. You see it on the Dashboard and in **Revenue**, with what the rest is made of and how to fix it. It's also in the [API](../api/README.md#get-analyticstraced) and over MCP.

It covers first payments and renewals. Refunds don't count, and filters don't change it. A sale that came from a direct visit counts as traced: OpenRev knows the visit.

Some sales don't say how well your set-up works, so the share leaves them out and shows them apart:

- **From before OpenRev**: sales made before the script saw its first visit, and renewals of subscriptions that started before it.
- **Not sold on your website**: what the provider says was an invoice, a point-of-sale order or an order made by hand, and what you said wasn't sold there.
- **Source set by hand**: you named the source or picked the visit, also for the renewals that follow. The share only says what OpenRev links by itself.
- **Not checked yet**: after upgrading, older payments that OpenRev hasn't looked at yet.

Members who can't see revenue don't see it, and neither do share links.

## Several products in one account

One account at your payment provider can sell for several websites, two apps for example. Each website that's connected to it then gets the sales of both. **Products to count** tells a website which products are its own. It works with [Stripe](stripe.md#products-to-count), [Polar](polar.md#several-products-in-one-organization), [Paddle](paddle.md#products-to-count), [Dodo Payments](dodo.md#products-to-count), [Creem](creem.md#products-to-count) and [RevenueCat](revenuecat.md#products-to-count).

Connect each website, and set its products under **Settings → Revenue**, while you connect or later with **Edit**. If OpenRev has a key, click **Pick from your products** and choose them by name. You can also paste their ids, one per line or separated by commas. List every product of the website, up to 50: monthly and yearly plans, one-time offers, add-ons. Leave the list empty to count everything.

With a list set:

- **A sale counts when one of its products is listed, and then in full.** OpenRev doesn't split a sale, because its tax, discounts and refunds belong to all of it. So if one checkout sells a product of each of your websites, both count the whole amount.
- **A renewal goes by its own product.** When a subscription moves to a product of another website, it ends here, also in [MRR](../features/mrr.md), and starts there. Stripe reports the move at once, and so does Creem if your webhook has the `subscription.update` event. The others report it with the first payment for the new product. If the change itself costs nothing, that's the next renewal.
- **A refund follows its sale.** If the sale is stored here, so is its refund, even if you changed the list since. If it isn't, the refund goes by its product.
- **A sale without a product** counts only if something else shows that it's yours: it carries the visitor id of someone who has visited this website, or it belongs to a subscription with a payment here. With [cross-domain tracking](../tracking/cross-domain.md), one visitor has the same id on both websites, and both count such a sale.
- **Import history** follows the same rules. It reads the whole account, so the number it says it left out includes the payments of your other products.

**When you change the list**, it counts from then on. Sales that are stored already stay as they are. To add past sales of a product you added, click **Import history**.

**Nothing is left out without a word.** **Settings → Revenue** shows the last sale that was left out, with a button that adds its product to the list. Only people who can see revenue see it. For each sale, OpenRev's answer to the webhook gives the reason, such as `payment for product prod_…, which isn't in Products to count`. Your provider shows it in its list of webhook deliveries.

## Test payments

Payments made in your payment provider's test mode aren't revenue, so they stay out of every report, and so do test trials and subscriptions. They still show whether your checkout works: **Settings → Revenue** says for each connection whether its last test payment was linked to a visit, and if not, why. Test payments are kept for 30 days, without the amount, the name or the email. So if you link buyers by email alone, a real sale can be linked where a test isn't.

- **Stripe, Lemon Squeezy, Creem, Shopify, Gumroad, Paystack and RevenueCat** say which payments are tests. When they don't say, the payment counts.
- **Paddle, Polar, Dodo Payments, Razorpay, WooCommerce and custom webhooks** don't. For a test or sandbox account, make a separate connection and turn on **This is a test or sandbox account**. Connected with one key, OpenRev sees it from the key and does this itself.

For a staging website, turn on **Count test payments as revenue** in **Settings → General**.

Test payments recorded before OpenRev told them apart stay in your reports, and a later refund of one still counts.

## Failed payments and refunds

The **Revenue** page has a card with the payments that failed, by channel, source or campaign. They come from [Stripe](stripe.md#failed-payments) and [Paddle](paddle.md#failed-payments).

No other provider is supported for this yet. For these four, their docs say why it isn't simple:

| Provider | Why not |
| --- | --- |
| **Polar** | Its events say that a subscription is past due, but not for which order |
| **Creem** | Its events say that a subscription is past due, but not how much is open |
| **Razorpay** | Its events say that a subscription is pending or halted, but not how much is open |
| **Dodo Payments** | Every try is a new payment, so OpenRev can't tell a retry from a second problem |

| Column | What it says |
| --- | --- |
| **Bill failed** | People with a bill of a subscription that failed and wasn't paid within an hour. Someone whose card failed five times is one person |
| **Paid later** | Of those people, the ones who have paid every bill that failed |
| **Still open** | What people owe for those bills |
| **First purchase failed** | People who didn't get through their first purchase, and how many of them bought after all. They owe nothing, so they're never added to the bills |
| **Refunded** | Refunds ÷ sales in the period. A refund counts on the day it was made, so one of an older sale is in here too. Below it are the amount and how many refunds there were |

**To compare periods,** use the line that says how many paid within 14 days. **Paid later** counts up to today, so an older month always looks better than a new one. This line only has people whose bill failed at least 14 days ago, and gives everyone the same 14 days. Of someone with several bills, it looks at those that are old enough, and all of them have to be paid in time.

The most common reason is in plain words, from what the provider says. Failed payments are never part of revenue, MRR or customers. The period is about when a payment failed first. Share links with the Revenue tab show the card too: it has totals, and nobody's name.

## Attribution models

Choose per website in **Settings → General** (applies retroactively):

| Model | Credit goes to |
|---|---|
| **Last non-direct touch** (default) | The most recent visit before the payment that came from a real source (search, social, campaign, referral…). Direct visits — e.g. a customer typing your URL to log in — don't steal the credit. |
| **Last touch** | The most recent visit before the payment. |
| **First touch** | The visitor's very first visit. |

In every model, only visits that started before the payment get credit (with an hour of leeway for clock differences between your provider and the tracker).

The **Customer lifetime value** report always groups customers by their first touch.

## Money

- Amounts are stored in the original currency and converted to the website currency with daily exchange rates (European Central Bank via frankfurter.dev, with fallbacks).
- Revenue is the gross amount paid by the customer (including tax), consistently across providers. What a provider or an app store keeps isn't taken off. Only [RevenueCat](revenuecat.md#what-counts-as-revenue) has a setting for it.
- **New** = first purchases and first subscription payments; **Renewals** = recurring charges; **Refunds** are subtracted from net revenue and inherit the original payment's attribution.
- Every provider event is idempotent: retries and duplicate webhooks are recorded once.

## Providers

| Provider | Guide | Events | One key | Import history |
|---|---|---|---|---|
| Stripe | [stripe.md](stripe.md) | Checkout, Payment Links, subscriptions, PaymentIntents, refunds | ✅ | ✅ |
| Lemon Squeezy | [lemonsqueezy.md](lemonsqueezy.md) | Orders, subscription renewals, refunds | | ✅ |
| Polar | [polar.md](polar.md) | Orders, renewals, refunds | ✅ | ✅ (beta) |
| Paddle (Billing) | [paddle.md](paddle.md) | Transactions, renewals, refunds/chargebacks | ✅ | ✅ |
| Shopify | [shopify.md](shopify.md) | Paid orders, refunds | | |
| Dodo Payments | [dodo.md](dodo.md) | Payments, renewals, refunds | ✅ | ✅ (beta) |
| Creem | [creem.md](creem.md) | Checkouts, subscription payments, refunds | | |
| Gumroad | [gumroad.md](gumroad.md) | Sales, memberships, refunds | | |
| Paystack | [paystack.md](paystack.md) | Charges, refunds | | ✅ (beta) |
| Razorpay | [razorpay.md](razorpay.md) | Payments, subscriptions, invoices, refunds | | |
| WooCommerce | [woocommerce.md](woocommerce.md) | Orders, refunds | | |
| RevenueCat (beta) | [revenuecat.md](revenuecat.md) | App subscriptions, renewals, one-time purchases, refunds | | |
| **Any other system** | [custom-provider.md](custom-provider.md) | Configure JSON paths + signature for any webhook | | |
| **Your backend** | [Payments API](../api/README.md#payments) | `POST /api/v1/payments` | | |

You can connect several providers to the same website.

## Set it up

**With one key** (Stripe, Polar, Paddle, Dodo Payments):

1. **Settings → Revenue → Connect**, choose your provider and paste a key with the permissions listed there. OpenRev makes the webhook itself.
2. Pass the visitor id at checkout (see each guide).

**By hand** (every provider):

1. **Settings → Revenue → Connect** and choose your provider. The signing secret can be added after the webhook exists.
2. Copy the **webhook URL** into your provider's dashboard and subscribe to the listed events, then paste the signing secret into OpenRev.
3. Pass the visitor id at checkout (see each guide).

Both ways work equally well.

Disconnect your payment provider before you delete OpenRev itself, or delete the webhook there. Otherwise your provider keeps sending to an address that's gone.

Read the visitor id server-side from the `openrev_visitor_id` cookie, or client-side with `window.openrev.visitorId()`.

The integration shows its status (**Receiving events**, or the last error such as an invalid signature) so you can verify the setup immediately. The Dashboard's [checklist](../guides/check-your-setup.md) shows whether your checkout passes the visitor id. Get notified of every sale on Slack, Discord, Telegram or email with **Settings → Alerts**.

## Reserved goals

Some providers also emit lifecycle goals you can use in funnels and alerts: `free_trial`, `trial_started`, `trial_converted`, `subscription_cancel_scheduled`, `subscription_ended`.
