# Lemon Squeezy

> **Lemon Squeezy is closing.** It takes no new sellers, and [stops processing payments on March 31, 2027](https://docs.lemonsqueezy.com/migration), renewals too. Sales that OpenRev has recorded stay in OpenRev.
>
> **Moving to another provider?** Connect that one too, and keep Lemon Squeezy connected until its last payment or refund. OpenRev counts the payments of both. In [MRR](../features/mrr.md), someone who moves shows up as one canceled and one new subscription, because the new provider gives the subscription a new id. The new one counts from its first payment there, and the old one until the period it was paid for ends, plus 7 days for a late renewal. So for a while, both can count.
>
> **Import your history before that day,** if you haven't yet: OpenRev reads past orders from Lemon Squeezy.

OpenRev records Lemon Squeezy orders, subscription renewals and refunds, and attributes them to the visitor's traffic source.

## 1. Connect Lemon Squeezy in OpenRev

1. Choose a signing secret: any random string of 6–40 characters (for example the output of `openssl rand -hex 16`).
2. In OpenRev open **Settings → Revenue → Connect → Lemon Squeezy** and paste that secret as **Webhook signing secret**.
3. Copy the webhook URL OpenRev shows:

   ```
   https://YOUR-OPENREV-DOMAIN/api/webhooks/<integration-id>
   ```

Optional: add an **API key** (Lemon Squeezy → Settings → API) and click **Import history** to backfill past orders and renewals. Set **Store ID** if the key has access to several stores. Imported orders have no visitor id (Lemon Squeezy does not return checkout custom data from the API), so they are matched by customer email when possible.

## 2. Create the webhook in Lemon Squeezy

1. Go to **Settings → Webhooks** and click **+**.
2. **Callback URL**: the OpenRev webhook URL.
3. **Signing secret**: the same secret you entered in OpenRev.
4. Select these events:

   | Event | Used for |
   | --- | --- |
   | `order_created` | One-time purchases and the first payment of a subscription |
   | `order_refunded` | Order refunds (full and partial) |
   | `subscription_payment_success` | Subscription renewals |
   | `subscription_payment_refunded` | Refunds of renewal payments |
   | `subscription_created` | Puts a subscription's first payment in [MRR](../features/mrr.md); tells OpenRev about a free trial, and is the `trial_started` goal |
   | `subscription_cancelled`, `subscription_expired` | Goals: `subscription_cancel_scheduled`, `subscription_ended` (optional) |

5. Save. Webhooks created in test mode only receive test-mode events — create a separate webhook (and OpenRev integration) for live mode. Payments made in test mode [aren't counted as revenue](README.md#test-payments).

## 3. Pass the visitor id at checkout

Lemon Squeezy forwards checkout **custom data** to webhooks as `meta.custom_data`. OpenRev looks for `openrev_visitor_id` (and `openrev_session_id`) there.

### Checkout links and the Lemon.js overlay

Nothing to do. When a visitor clicks a `https://<store>.lemonsqueezy.com/checkout/…` link (including `lemonsqueezy-button` overlay links), the tracker appends:

```
?checkout[custom][openrev_visitor_id]=<visitor id>&checkout[custom][openrev_session_id]=<session id>
```

Links aren't tagged when `data-disable-payments` is set, or in [cookieless mode](../tracking/privacy-and-cookies.md#cookieless-mode), where there is no visitor id. With those exceptions, `/checkout/buy/…` links on a custom checkout domain are tagged too, unless that domain is your site's own domain or one of its subdomains (e.g. `pay.example.com` when you track `example.com`). In that case, or if you open checkouts from JavaScript (`LemonSqueezy.Url.Open(url)`), add the parameters yourself:

```js
const url = new URL("https://yourstore.lemonsqueezy.com/checkout/buy/VARIANT_ID");
const vid = window.openrev?.visitorId?.();
const sid = window.openrev?.sessionId?.();
if (vid) url.searchParams.set("checkout[custom][openrev_visitor_id]", vid);
if (sid) url.searchParams.set("checkout[custom][openrev_session_id]", sid);
LemonSqueezy.Url.Open(url.toString());
```

### Checkouts created with the API

```js
// Node — read the cookie set by the OpenRev script
const visitorId = req.cookies.openrev_visitor_id;

await fetch("https://api.lemonsqueezy.com/v1/checkouts", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.LEMONSQUEEZY_API_KEY}`,
    Accept: "application/vnd.api+json",
    "Content-Type": "application/vnd.api+json",
  },
  body: JSON.stringify({
    data: {
      type: "checkouts",
      attributes: { checkout_data: { custom: { openrev_visitor_id: visitorId } } },
      relationships: {
        store: { data: { type: "stores", id: "STORE_ID" } },
        variant: { data: { type: "variants", id: "VARIANT_ID" } },
      },
    },
  }),
});
```

## How payments are counted

- Amount: the order/invoice `total` (cents, including tax) in the order currency, converted to your site currency.
- A subscription's first payment triggers both `order_created` and `subscription_payment_success` (`billing_reason: initial`). OpenRev counts the order and skips the initial invoice, so nothing is double counted. Invoices with `billing_reason` `renewal` or `updated` are **renewals**.
- The first paid charge after a free trial counts as **new**, when OpenRev received `subscription_created` for it or imported it during the trial. Checked against Lemon Squeezy's documentation, not yet with a real sale.
- The order doesn't say which subscription it started; `subscription_created` does. With that event selected, the first payment counts toward MRR from the day it was paid, whichever of the two webhooks arrives first. Without it, MRR starts at the first renewal.
- How often a subscription bills comes from its first period (`created_at` to `renews_at`) in `subscription_created`, and in **Import history** from the plan's variant. So a yearly plan's first payment is spread over twelve months. When neither tells (a subscription that starts with a trial, or a variant without an interval), the first payment counts toward MRR once a renewal shows the gap between payments; until then it is revenue only.
- Subscriptions that started before you upgraded to 0.2.3 are linked when you click **Import history** again: the import reads subscriptions too.
- Renewals usually carry the same custom data; if not, they inherit the attribution of the customer's first order (same Lemon Squeezy `customer_id`).
- `refunded_amount` is cumulative, so partial refunds followed by a full refund are handled correctly. Refunds link to the original order or invoice.
- Only orders with status `paid` (or later `refunded` / `partial_refund`) are recorded; `pending` and `failed` orders are ignored.

## Limitations

- A refund of the *initial* subscription payment is taken from `order_refunded`; the matching `subscription_payment_refunded` (billing reason `initial`) is ignored to avoid counting it twice.
