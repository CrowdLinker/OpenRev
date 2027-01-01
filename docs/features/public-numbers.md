# Public numbers

Show what your website earns in 30 days, as a small image or as data for a page of your own. OpenRev reads it from your
payment provider with your key. It never uses the payments stored in OpenRev for the amount, because you could write
those yourself.

It's off until an owner of the website turns it on.

## Turn it on

You need Stripe, Polar or Paddle in **Settings → Revenue**, with an API key:

| Provider | The key needs |
| --- | --- |
| Stripe | Charges and Refunds: Read |
| Polar | `orders:read` |
| Paddle | Transactions: Read and Adjustments: Read |

Paddle's second permission is for refunds and chargebacks. It follows from
[Paddle's docs](https://developer.paddle.com/api-reference/about/permissions). We haven't tried it with a real key yet.

1. Open **Settings → General → Public numbers** and click **Read my numbers**. Only you see them.
2. Choose what to show:
   - the revenue of the last 30 days, as a range (**$10K to $25K**) or rounded to two digits (**about $12K**)
   - the growth against the 30 days before
   - the name of the channel that earns the most
3. Turn on **Public** and copy the image or the link. Both show exactly what the preview shows.

Turn **Public** off, and the link stops working. Copies of the image can live on for some minutes.

## What is counted

- **What customers paid and you kept**, tax included and before the provider's fees. A refund comes off the sale it
  belongs to. So does a chargeback at Paddle and any dispute at Stripe, also one you may still win. Polar doesn't list
  disputes with its orders, so those aren't taken off.
- **Everything in the provider's account**, unless you set
  [Products to count](../revenue/README.md#several-products-in-one-account). At Polar and Paddle, only sales of those
  products count then. A sale without a product doesn't. Stripe doesn't say in its list what was sold, so with products
  set there, no number is shown. When you change the products, the old number is gone at once.
- **Only real sales.** Test payments and test accounts don't count.
- **Other currencies** at today's rate.

The newest sales have had less time to be refunded than those of the 30 days before. That makes the growth look a little
better than it is.

### The channel

The provider doesn't know where a customer came from. OpenRev looks for the visit behind each sale it read, with your
website's [attribution model](../revenue/README.md#attribution-models). Only sales with a visit count for the channel. Sales whose source
you set by hand don't. It's named only when at least half of the money is linked to a visit, and at least five customers
came from that channel.

## When there's no number

- **No provider can be read:** none of the three is connected with an API key, or only in test mode. You see it as soon
  as you click **Read my numbers**.
- **Fewer than five customers** paid in the last 30 days. A number would tell what single people paid. Sales with
  the same customer id or email are one customer's. The growth also
  needs five in the 30 days before.
- **The key can't read sales.** You see which permission is missing. It never shows zero instead.
- **There are too many sales to read in one go.** OpenRev reads up to 100 pages a day: 10,000 charges at Stripe or
  orders at Polar in 60 days, or 3,000 at Paddle. On Cloudflare's Free plan it's 30 pages.
  Paddle can't list sales by when they were paid, so OpenRev asks for all that changed in 60 days. Old sales that
  changed lately count toward its limit too, but not toward your number.

OpenRev reads once a day. If that fails, the last number stays for up to seven days with its date, marked as not read
today. After you change the connection, you can try again at once.

## The data

`GET /api/numbers/<token>` can be read from any site:

```json
{
  "status": "ok",
  "website": "example.com",
  "as_of": "2026-12-30T08:00:00.000Z",
  "read_today": true,
  "source": ["Stripe"],
  "currency": "USD",
  "revenue": { "from": 10000, "to": 25000 },
  "growth": 12,
  "channel": "Organic Search"
}
```

- `status` is `ok`, `too_few_customers` or `not_read`. For the last two, the numbers are `null`.
- `revenue` is `{ "about": 12000 }` when you show the amount. In the highest range, `to` is `null`.
- `growth` is in percent. `growth` and `channel` are `null` when you don't show them, or when OpenRev can't tell.

`/api/numbers/<token>/badge.svg` is the image. Add `?theme=dark` for the dark version.

### Several websites

`GET /api/numbers` lists every website whose public numbers are public, for a page of your own about all of them. It
answers the same callers as [instance usage](../api/README.md#instance-usage): an instance admin, or
`Authorization: Bearer <PROVISIONING_SECRET>`.

Each entry of `websites` has the data above, the website's `id`, its public link as `url`, and `usd`: the amount, or
where the range starts, in US dollars. Use it to put websites with different currencies in order.

Websites that show the same payment account would show the same money twice. The list then has only the one that was
turned on first, and the settings of the others say so. OpenRev tells by a few of the sales it read, kept as hashes.
Websites that each count their own products of one account are all listed.

No names, emails, customers or single payments leave OpenRev.

## What it doesn't prove

You run OpenRev, so you could change its code. "Read from Stripe" says how the number got here. Nobody checked it.
