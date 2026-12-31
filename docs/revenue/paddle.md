# Paddle

OpenRev supports **Paddle Billing** (the current Paddle platform with `txn_…` / `sub_…` ids). It records completed transactions — one-time purchases, subscription first payments and renewals — plus approved refunds and chargebacks. Paddle Classic is not supported.

## 1. Connect with one key

Paste one API key, and OpenRev makes the webhook in Paddle itself (Paddle calls it a notification destination), with the right events and its secret key.

1. Open your website in OpenRev and go to **Settings → Revenue → Connect → Paddle → With one key**.
2. In [Paddle](https://vendors.paddle.com), open **Settings → Authentication → API keys**, click **New API key** and choose only these permissions:

   | Permission | Paddle's name for it | Needed for |
   | --- | --- | --- |
   | **Notification settings: Write** | `notification_setting.write` | Making the webhook |
   | **Transactions: Read** | `transaction.read` | Past payments (optional) |
   | **Adjustments: Read** | `adjustment.read` | Past refunds (optional) |
   | **Customers: Read** | `customer.read` | The buyers' emails, which can link past payments to visits (optional). An import needs all three |
   | **Products: Read** | `product.read` | Picking the [products to count](#products-to-count) by name (optional) |

3. Paste the key (`pdl_live_apikey_…`) and click **Connect**. OpenRev refuses Paddle's old keys without a prefix, because they have full access to your account.
4. Click **Import history** if you want your past payments too.

Then [pass the visitor id at checkout](#2-pass-the-visitor-id-at-checkout).

OpenRev has to run at a public `https` address for this, because Paddle has to reach it.

**What the permission allows.** With **Notification settings: Write**, a key could also make webhooks for other events, with your customers' data in them. OpenRev only makes the one. If you don't want a key like that to exist, remove it in OpenRev under **Edit → Remove key** and revoke it in Paddle once you're connected: the webhook keeps working. Or connect by hand.

**Expiry date.** When a key expires, sales still come in, but OpenRev can't import or look after the webhook any more. **Settings → Revenue** then says so. Paste a new key under **Change key**.

**Sandbox.** A sandbox key (`pdl_sdbx_apikey_…`) works too. It's a connection of its own, and its payments stay [out of your revenue](README.md#test-payments).

What OpenRev does with the key, going over from a webhook you made by hand, and moving OpenRev to another address: all of that works [as with Stripe](stripe.md#what-openrev-does-with-the-key). Paddle takes each address only once, so the address of OpenRev's own webhook ends with `?by=openrev`. An account can have 10 active webhooks.

## Connect by hand

You add the webhook in Paddle yourself, and OpenRev needs no key. This way works just as well.

1. Go to **Settings → Revenue → Connect → Paddle → By hand**, leave the **Webhook secret key** empty, click **Connect**, and copy the webhook URL:

   ```
   https://YOUR-OPENREV-DOMAIN/api/webhooks/<integration-id>
   ```

2. In Paddle go to **Events → Notifications → New destination** (or **Developer tools → Notifications**). Type: **Webhook**. URL: the OpenRev webhook URL. Usage type: platform (or both).
3. Select these events:

   | Event | Used for |
   | --- | --- |
   | `transaction.completed` | Every paid transaction (`origin` tells first purchases from renewals) |
   | `adjustment.created`, `adjustment.updated` | Refunds and chargebacks (counted once Paddle approves them) |
   | `subscription.created`, `subscription.canceled` | Goals: `trial_started`, `subscription_ended` (optional) |
   | `transaction.payment_failed`, `transaction.canceled` | [Failed payments](#failed-payments) (optional) |

4. Save, open the destination again and copy its **Secret key** (`pdl_ntfset_…`).
5. In OpenRev click **Edit** on the Paddle integration and paste the secret key.

Sandbox and live accounts have separate destinations and secrets; use one OpenRev integration per environment. Mark the connection for the test account with **This is a test or sandbox account**, so that its payments [aren't counted as revenue](README.md#test-payments).

**Import past transactions (optional):** in Paddle, create an API key (**Settings → Authentication → API
keys**) with read access to transactions, adjustments and customers. Paste it into OpenRev as **API key**, then click
**Import history**. OpenRev reads every completed transaction with its customer's email, then approved refunds and
chargebacks. Sandbox keys (`pdl_sdbx_…`) read the sandbox. Transactions keep the visitor id when it was in
`customData`; older ones are matched by email when possible.

## 2. Pass the visitor id at checkout

Paddle copies checkout **custom data** to the transaction (`custom_data`). OpenRev reads `openrev_visitor_id` and `openrev_session_id` from it.

### Paddle.js overlay or inline checkout

```js
Paddle.Checkout.open({
  items: [{ priceId: "pri_01h...", quantity: 1 }],
  customData: {
    openrev_visitor_id: window.openrev?.visitorId?.(),
    openrev_session_id: window.openrev?.sessionId?.(),
  },
});
```

Optionally report the transaction id when the checkout completes, which links the payment even if custom data is missing:

```js
Paddle.Initialize({
  token: "live_...",
  eventCallback(event) {
    if (event.name === "checkout.completed") {
      window.openrev?.("payment", { ref: event.data.transaction_id });
    }
  },
});
```

### HTML checkout buttons

Set the custom data attribute from JavaScript before the button is clicked:

```html
<a href="#" class="paddle_button" data-items='[{"priceId":"pri_01h...","quantity":1}]'>Buy</a>
<script>
  document.querySelectorAll(".paddle_button").forEach((el) => {
    el.setAttribute("data-custom-data", JSON.stringify({ openrev_visitor_id: window.openrev?.visitorId?.() }));
  });
</script>
```

### Transactions created with the API

```js
// Node — read the cookie set by the OpenRev script
const visitorId = req.cookies.openrev_visitor_id;

await fetch("https://api.paddle.com/transactions", {
  method: "POST",
  headers: { Authorization: `Bearer ${process.env.PADDLE_API_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    items: [{ price_id: "pri_01h...", quantity: 1 }],
    custom_data: { openrev_visitor_id: visitorId },
  }),
});
```

## Products to count

If one Paddle account sells for several websites, tell each website which products are its own. [How it works](README.md#several-products-in-one-account) is the same for every provider. This is special about Paddle:

- Paddle's sales name their products, so you don't need a key. With one, you can pick products by name.
- A refund names only its sale. If that sale isn't stored here, OpenRev looks it up with your key. Without a key, such a refund is left out.
- A subscription that moves to a product of another website ends here as soon as Paddle bills the change. If you don't bill it at once, that's the next renewal.
- Paddle's change lists only what changed. If a subscription has several of this website's products, and one of them is replaced by a product of another website, its [MRR](../features/mrr.md) ends here too. It's back with the next renewal. Revenue isn't affected.
- Something extra on a subscription, such as an add-on, is a product of its own. List it too.
- An id looks like `pro_01h1vjes1y163xfj1rh1tkfb65`. In Paddle, open **Catalog → Products**. The id of a price (`pri_…`) doesn't work.

## How payments are counted

- Amount: `details.totals.grand_total` (lowest currency unit, including tax) in the transaction currency, converted to your site currency.
- `origin` `web` / `api` → **new**; `subscription_recurring`, `subscription_update`, `subscription_charge` → **renewal**. Each transaction has its own id, so an event that arrives twice is counted once. Zero-value transactions (e.g. payment method updates) are not payments.
- The first paid charge after a free trial counts as a **new** payment, although Paddle bills it like a renewal. Paddle starts a trial with a zero-value transaction, which tells OpenRev about it.
- A change in the middle of a period is charged for the rest of that period. [MRR](../features/mrr.md) counts the plan's new price in full, also when the change or a renewal costs nothing because of a downgrade, a removed product or credit. Moving the billing date with proration doesn't change MRR. A change that Paddle doesn't bill at once (`do_not_bill` and the `next_billing_period` modes) shows in MRR at the next renewal. A product added with `full_immediately` looks like a new plan in Paddle's transaction, so MRR shows only that product until the next renewal.
- A one-time charge on a subscription (`subscription_charge` without a billing cycle) counts as revenue, not as MRR. One-time items on a subscription's first payment or on a renewal aren't in MRR either. A set-up fee paid with a free trial makes the customer a new one; the first charge after the trial is then a renewal.
- Renewal transactions are attributed through the Paddle customer id of the first payment when they carry no custom data.
- Refunds are adjustments with `action: refund` (or `chargeback`). Most refunds need Paddle's approval: they are recorded when `status` becomes `approved` and are linked to the original transaction.
- The `transaction.completed` webhook does not include the customer's email.

## Failed payments

OpenRev keeps payments that failed apart from sales, and [the Revenue page shows them](README.md#failed-payments-and-refunds). They never count in revenue, MRR or customers.

**Connected with one key?** OpenRev adds the two events to its webhook the next time someone opens **Settings → Revenue**. **By hand?** Add `transaction.payment_failed` and `transaction.canceled` to your destination in Paddle. Without them, sales come in as before.

- A try that fails again is the same problem, as long as it's for the same transaction. **Paid later** means that this transaction was paid.
- A payment that goes through within an hour is no problem and isn't kept.
- The reason is in Paddle's event, so OpenRev doesn't have to ask for it.
- With [Products to count](#products-to-count), only failed payments for your listed products are kept.
- Paddle doesn't say when it has stopped trying. So there's no [Payment failed for good](../features/alerts.md) alert for Paddle.

[What is kept about someone who never paid](../tracking/privacy-and-cookies.md#failed-payments) is little, and it goes after 30 days.
