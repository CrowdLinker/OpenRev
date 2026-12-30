# Stripe

OpenRev records Stripe Checkout Sessions, Payment Links, subscriptions (first payment and every renewal), PaymentIntents from custom flows, and refunds. Each payment is attributed to the visitor's traffic source.

## 1. Connect with one key

Paste one key, and OpenRev makes the webhook in Stripe itself, with the right events and its signing secret.

1. Open your website in OpenRev and go to **Settings → Revenue → Connect → Stripe → With one key**.
2. Open [your API keys in Stripe](https://dashboard.stripe.com/apikeys) and click **Create secret key**. Choose custom permissions, and set only these:

   | Permission | Search for | Needed for |
   | --- | --- | --- |
   | **Webhook Endpoints: Write** | `webhook_write` | Making the webhook |
   | **Checkout Sessions: Read** | `checkout_session_read` | Past payments, and [testing your checkout](../guides/check-your-setup.md#test-your-checkout-before-the-first-sale) |
   | **Invoices: Read** | `invoice_read` | Past subscription payments |
   | **Charges and Refunds: Read** | `charge_read` | Past refunds, and why a payment failed |
   | **Products: Read** | `product_read` | Picking the [products to count](#products-to-count) by name |

   Only the first one is required. Without the others, new sales still come in.
3. Paste the key and click **Connect**. It starts with `rk_live_`, or with `rk_test_` for test mode. OpenRev refuses a key with full access (`sk_…`), because it doesn't need that.
4. Click **Import history** if you want your past payments too.

Then [pass the visitor id at checkout](#2-pass-the-visitor-id-at-checkout).

OpenRev has to run at a public `https` address for this, because Stripe only sends there. On a local address, OpenRev says so before it asks for a key.

### What OpenRev does with the key

- It stores the key encrypted, and never shows it again.
- It makes one webhook, and only ever changes or deletes that one. If a set-up stops halfway, press **Finish set-up**: OpenRev first looks for the webhook it already asked for, so there's never a second one.
- It looks now and then whether the webhook still works. **Settings → Revenue** and the [set-up list](../guides/check-your-setup.md) say when Stripe switched it off, or when someone deleted it, with a button that repairs it.
- When a new version of OpenRev needs another event, it adds that to its webhook and says so.
- When you disconnect, it deletes the webhook in Stripe. If it can't, it tells you which one is left and where to delete it.

**Remove the key** in **Edit → Remove key** if you don't want OpenRev to keep it. Sales still come in. What stops: importing, testing your checkout, noticing that Stripe switched the webhook off, and deleting the webhook for you. With [Products to count](#products-to-count) set, OpenRev needs the key and keeps it.

**Test mode** is a connection of its own: connect again with an `rk_test_` key. Payments made in test mode [aren't counted as revenue](README.md#test-payments).

**Already connected by hand?** Everything keeps working as it is. To let OpenRev look after the webhook, open **Edit → With one key**. OpenRev makes its own webhook next to yours and doesn't touch yours. Both may send: no sale is lost, and none counts twice. Once the new one has sent something, you can delete yours in Stripe.

**Moving OpenRev to another address?** Open it there and go to **Settings → Revenue**. OpenRev offers to move the webhook.

## Connect by hand

You add the webhook in Stripe yourself, and OpenRev needs no key. This way works just as well.

1. Go to **Settings → Revenue → Connect → Stripe → By hand**. Leave the **webhook signing secret** empty for now and click **Connect**.
2. Copy the webhook URL that OpenRev shows. It looks like `https://YOUR-OPENREV-DOMAIN/api/webhooks/<integration-id>`.
3. In the Stripe Dashboard, open **Developers → Webhooks** (Workbench) and add an endpoint (destination) for your account, with that URL.
4. Select these events:

   | Event | Used for |
   | --- | --- |
   | `checkout.session.completed` | Checkout and Payment Link purchases |
   | `checkout.session.async_payment_succeeded` | Delayed payment methods (SEPA, bank transfers…) |
   | `invoice.paid` | Subscription first payments and renewals |
   | `invoice_payment.paid` | Credits a subscription's refund to the visit that made the sale. Without it, on API version 2025-03-31 or later, the refund is credited to the customer's latest visit |
   | `payment_intent.succeeded` | Custom flows (Elements / PaymentIntents API), only when you pass a visitor id |
   | `charge.refunded` | Refunds (full and partial) |
   | `invoice.payment_failed`<br>`payment_intent.payment_failed`<br>`checkout.session.async_payment_failed` | [Failed payments](#failed-payments) |
   | `invoice.voided`<br>`invoice.marked_uncollectible` | Failed payments that you canceled or gave up |
   | `customer.subscription.created` / `updated` / `deleted` | Goals: `trial_started`, `subscription_cancel_scheduled`, `trial_converted`, `subscription_ended`. `updated` also tells which charge ends a trial, and the plan's price after an upgrade |

5. Reveal the endpoint's **Signing secret** (`whsec_…`) and paste it into OpenRev (**Edit** on the connection).

Optional: add a **restricted API key** with read access to Checkout Sessions, Invoices and Charges, then use **Import history** for past payments, or [test your checkout](../guides/check-your-setup.md#test-your-checkout-before-the-first-sale) without paying.

Use a separate connection for test mode and live mode: each Stripe endpoint has its own secret. Payments made in test mode [aren't counted as revenue](README.md#test-payments).

## 2. Pass the visitor id at checkout

The OpenRev script stores the visitor id in the `openrev_visitor_id` cookie (and `openrev_session_id` for the session). Attach them to the checkout so the payment can be attributed.

### Checkout Sessions (API)

```js
// Node / Express — read the cookies set by the OpenRev script
const visitorId = req.cookies.openrev_visitor_id;
const sessionId = req.cookies.openrev_session_id;

const session = await stripe.checkout.sessions.create({
  mode: "subscription", // or "payment"
  line_items: [{ price: "price_123", quantity: 1 }],
  success_url: "https://example.com/success?session_id={CHECKOUT_SESSION_ID}",
  cancel_url: "https://example.com/pricing",
  metadata: { openrev_visitor_id: visitorId, openrev_session_id: sessionId },
  // Recommended for subscriptions: renewal invoices then carry the visitor id too.
  subscription_data: { metadata: { openrev_visitor_id: visitorId } },
});
```

```ts
// Next.js (App Router, server action / route handler)
import { cookies } from "next/headers";
const jar = await cookies();
const visitorId = jar.get("openrev_visitor_id")?.value;
```

`client_reference_id: visitorId` works too. If `client_reference_id` already holds your own user id, keep it and pass the visitor id in `metadata.openrev_visitor_id`: OpenRev ignores an id it has never seen as a visitor, and falls back to the success page, the customer and the email.

### Payment Links

Nothing to do: the tracker adds `client_reference_id=<visitor id>` to every `buy.stripe.com` link on your site when it is clicked.

### Success page detection

If your success URL contains `?session_id={CHECKOUT_SESSION_ID}`, the tracker reports the `cs_…` id when the buyer lands on it, which links the payment to the visitor even without metadata.

### Custom flows (PaymentIntents / Elements)

```js
await stripe.paymentIntents.create({
  amount: 4900,
  currency: "usd",
  metadata: { openrev_visitor_id: visitorId },
});
```

`payment_intent.succeeded` is only recorded when this metadata is present (otherwise Checkout events already cover the payment).

In the browser, `window.openrev.visitorId()` returns the same id if you create checkouts from client-side code.

## Products to count

If one Stripe account sells for several websites, tell each website which products are its own. [How it works](README.md#several-products-in-one-account) is the same for every provider. This is special about Stripe:

- **It needs a key**, also when you connect by hand. Stripe's events don't say what a checkout sold, so OpenRev asks Stripe for each one. The key needs **Checkout Sessions: Read**, **Invoices: Read** and **Charges and Refunds: Read**. OpenRev checks that when you save the list, and names what's missing. To pick products by name, also add **Products: Read**.
- **If Stripe doesn't answer**, or the key stops working, OpenRev answers the webhook with an error. The connection shows it, and Stripe sends the sale again for up to three days, so fix the key by then. After that, **Import history** brings the sales in.
- **Use a product from your catalog.** If your code makes up a product for each checkout (`price_data` with `product_data`), each one gets a new id, and none can be listed. Pass `price_data.product` instead.
- **PaymentIntents** from your own payment form have no product. They count when they carry the visitor id of someone who has visited this website.
- An id looks like `prod_NWjs8kKbJWmuuc`. You find it in Stripe under **Product catalog**, on the product's page. The id of a price (`price_…`) doesn't work.

## How payments are counted

- Amount: `amount_total` for Checkout Sessions, `amount_paid` for invoices and `amount_received` for PaymentIntents, converted from the payment currency to your site currency.
- A subscription's first payment arrives as both `checkout.session.completed` and `invoice.paid`; both use the invoice id as the transaction id, so it is counted once. `invoice.paid` with `billing_reason=subscription_cycle` is a **renewal**.
- An invoice without a subscription isn't recorded. Checkout's own ones are already counted through Checkout, but one you send by hand isn't: add it with the [Payments API](../api/README.md).
- One-time Checkout payments are keyed by the PaymentIntent id, so `payment_intent.succeeded` for the same payment is not counted twice.
- `charge.refunded` reports the cumulative refunded amount; OpenRev updates the refund instead of adding a new one. Refunds inherit the original payment's attribution; for subscriptions on API version 2025-03-31 or later this needs `invoice_payment.paid`, received before the refund.
- The first paid charge after a free trial counts as a **new** payment, when `customer.subscription.updated` told OpenRev that the trial ended. A trial added later to a running subscription, to move its billing date, changes nothing.
- With Managed Payments, Stripe sends the same events, and the amount includes the tax that Stripe adds.
- Renewals without metadata are attributed through the Stripe customer id of the first payment.
- Zero-amount subscription checkouts (free trials) record a `free_trial` goal instead of a payment.

## Failed payments

OpenRev keeps payments that failed apart from sales, and [the Revenue page shows them](README.md#failed-payments-and-refunds). They never count in revenue, MRR or customers.

**Connected with one key?** OpenRev adds the events to its webhook the next time someone opens **Settings → Revenue**. **By hand?** Add the five events for failed payments from [the table above](#connect-by-hand) to your endpoint in Stripe. **Settings → Revenue** lists them too, until the first one has come. Without them, sales come in as before.

- **One bill, one problem.** Stripe tries a failed bill again. A try that fails too is the same problem, not a new one.
- **Paid within an hour is no problem.** Someone who mistypes a card number and gets it right two minutes later isn't kept, also when they opened a new checkout for it.
- **Paid later** means that this same bill was paid, or that you marked it as paid in Stripe. When a newer bill of the subscription is paid, the old one stays open. A failed first purchase also counts as paid when the same visitor buys with a new checkout.
- **The reason** is in Stripe's events for one-time payments, but not for a subscription's bills. An hour later, OpenRev asks Stripe for it with the key, if there is one with **Invoices: Read** and **Charges and Refunds: Read**.
- **Checkout** doesn't say in this event which visitor it was. OpenRev asks for that too, with **Checkout Sessions: Read**. Without a key, a failed one-time payment is only kept when it carries the visitor id in its own metadata (`payment_intent_data.metadata` for Checkout).
- **[Products to count](#products-to-count)** applies here too. If the event doesn't say what it was for, OpenRev waits until Stripe has said it.
- **Many at once:** when someone tries out stolen cards, hundreds of payments can fail in minutes. OpenRev keeps up to 200 failed first purchases per website and day, and only counts the rest. Failed bills have no limit.
- **An alert when Stripe has stopped trying:** [Payment failed for good](../features/alerts.md) in **Settings → Alerts**. It's sent once for each bill, an hour after the last try. OpenRev asks Stripe first whether the bill is still open and whether another try is planned. If Stripe doesn't answer, OpenRev sends nothing and asks again: five times an hour apart, then once a day. Without a key, it goes by Stripe's event. If you use [automations](https://docs.stripe.com/billing/automations) for the tries, that event doesn't say when the next one is, so add a key: without one, the alert comes after the first try. OpenRev never writes to your customers.
- Test payments are left out where [test sales](README.md#test-payments) are.

[What is kept about someone who never paid](../tracking/privacy-and-cookies.md#failed-payments) is little, and it goes after 30 days.

## Troubleshooting

- **The key lacks a permission**: edit the key in Stripe and add the permission that OpenRev names. You don't have to make a new key.
- **No room for another webhook**: Stripe allows 16 webhooks in an account. Delete one you no longer use, then connect again.
- **This key belongs to another Stripe account**: a connection stays with its account. To count both, connect the other one as a new connection.
- **Invalid webhook signature** on the connection in **Settings → Revenue** (Stripe sees a `401`): the signing secret does not match the endpoint (test vs live), or a proxy modified the request body.
- **Payments without a source**: make sure the OpenRev script runs on the page that starts checkout and that you pass `openrev_visitor_id` (or use a Payment Link / `session_id` success URL).
