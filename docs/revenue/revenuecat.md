# RevenueCat (beta)

OpenRev records what your app earns through [RevenueCat](https://www.revenuecat.com): subscriptions, renewals, one-time purchases and refunds from the App Store, Google Play and the other stores RevenueCat supports. Each sale is credited to the ad or link that brought the person to your app.

**Beta** means: built from RevenueCat's documentation, and not yet used with a real account. Compare the first sales with RevenueCat's customer history, and [open an issue](https://github.com/CrowdLinker/OpenRev/issues) if something is off.

You need:

- OpenRev's SDK in your app: [React Native](../tracking/mobile-apps.md), [Swift](../tracking/ios-and-mac.md) or [Android](../tracking/android.md).
- A RevenueCat plan with webhooks. This may be a paid plan: RevenueCat's documentation says webhooks need its Pro plan.

## 1. Connect the webhook

1. In OpenRev, go to **Settings → Revenue → Connect → RevenueCat**. Leave the **Webhook signing secret** empty, choose [what revenue counts](#what-counts-as-revenue), click **Connect**, and copy the webhook URL.
2. In RevenueCat, open your project, go to **Integrations → Webhooks** and add a webhook with that URL. Leave the environment on both production and sandbox. Select all events, or at least these:

   | Event | Used for |
   | --- | --- |
   | `INITIAL_PURCHASE` | First payments, and the start of a trial |
   | `RENEWAL` | Renewals, and the first payment after a trial |
   | `NON_RENEWING_PURCHASE` | Lifetime and one-time purchases |
   | `CANCELLATION` | Refunds, and people who turn off renewal |
   | `REFUND_REVERSED` | Refunds the App Store takes back |
   | `EXPIRATION` | Subscriptions that ended |
   | `SUBSCRIPTION_EXTENDED` | Subscriptions that got extra time |

3. Turn on **HMAC webhook signing** on the webhook. RevenueCat shows the signing secret once.
4. In OpenRev, click **Edit** on the connection and paste the secret.
5. In RevenueCat, send a test event. The connection in OpenRev then says **Receiving events**.

OpenRev refuses every request that isn't signed with this secret, or whose signature is more than ten minutes old. RevenueCat's **Authorization header** isn't enough, because it's the same text each time. You can leave it empty.

## 2. Add one line to your app

It gives RevenueCat the id of OpenRev's visitor, as a [customer attribute](https://www.revenuecat.com/docs/customers/customer-attributes). Put it after the lines that start OpenRev and RevenueCat, so that it runs at every start.

Swift:

```swift
Task { Purchases.shared.attribution.setAttributes(["openrev_visitor_id": await OpenRev.visitorId() ?? ""]) }
```

Kotlin:

```kotlin
OpenRev.visitorId { id -> Purchases.sharedInstance.setAttributes(mapOf("openrev_visitor_id" to (id ?: ""))) }
```

React Native:

```js
OpenRev.visitorId().then((id) => Purchases.setAttributes({ openrev_visitor_id: id ?? "" }));
```

The SDKs send attributes to RevenueCat by the time someone buys. If people sign in with `Purchases.logIn`, run the line after it too: RevenueCat may switch to another customer then, who doesn't have the attribute yet.

### People you know from your website

Use the same user id everywhere: in `Purchases.logIn`, in [`identify`](../tracking/identify.md) on your website and in `identify` in your app. OpenRev then shows the website visits, the app and the sales in one profile.

It also finds buyers without the line above, by RevenueCat's user ids or the `$email` attribute. This only works if one visitor alone was identified with that user id or email. With two, such as a phone and a laptop, OpenRev doesn't guess, and the sale has no source.

### Ids that change

RevenueCat starts with an anonymous id, and connects it with your own once someone signs in. That changes nothing in OpenRev: the attribute stays with the customer, and RevenueCat sends all ids of a customer with each event.

A renewal always goes to the visitor who made the subscription's first payment, also after they installed the app again. If a purchase moves to another user of your app, it stays with who bought it.

## What counts as revenue

By default, revenue is **what customers paid**, with taxes and with the share that Apple, Google or another store keeps. OpenRev counts this way for every payment provider, so you can compare them. It's more than what the store pays out to you.

To see what's left for you, set **Revenue counts** to **What's left after the store's share and taxes**. OpenRev then takes off the two percentages RevenueCat sends with each sale. RevenueCat [estimates them](https://www.revenuecat.com/docs/dashboard-and-metrics/taxes-and-commissions). If it doesn't know one, nothing is taken off for it.

A change only applies to later sales. A refund always takes back the same part that its sale was counted with.

**Sales from the web.** RevenueCat also sends sales from Stripe, Paddle and its own web checkout. If you connected Stripe or Paddle to OpenRev as well, set **Sales to count** to **Only app stores**. Those sales would count twice otherwise. If another provider is connected already, OpenRev selects this for you. If you connect one later, **Settings → Revenue** tells you.

## Products to count

If one RevenueCat project sells for several apps, and each has its own website in OpenRev, list each website's products in **Products to count**. OpenRev leaves out all others. [How it counts](README.md#several-products-in-one-account) is the same for every provider.

- Use the store's identifier, as RevenueCat shows it under **Product catalog → Products**, such as `com.example.app.monthly`.
- On **Google Play**, the id includes the plan, such as `premium:monthly`. List each plan.
- The App Store and Google Play have ids of their own, so list both.

If something is missing, **Settings → Revenue** shows the last sale that was left out, with a button that adds its product.

RevenueCat can also limit a webhook to one app of the project. If each website has its own app there, you can do that instead.

## How each event counts

| Event | In OpenRev |
| --- | --- |
| `INITIAL_PURCHASE` | A new sale. A free trial is the goal `trial_started` and no sale. |
| `RENEWAL` | A renewal. The first payment after a trial is a new sale, also when someone comes back long after it. |
| `NON_RENEWING_PURCHASE` | A new sale, without [MRR](../features/mrr.md). |
| `CANCELLATION` | With money given back, a refund. When someone turns off renewal, the goal `subscription_cancel_scheduled`. After a failed payment, nothing. |
| `REFUND_REVERSED` | The refund goes back to 0. |
| `EXPIRATION` | The goal `subscription_ended`, unless the subscription is paused. |
| `SUBSCRIPTION_EXTENDED` | No money. The subscription counts in MRR until the new date. |
| `BILLING_ISSUE`, `PRODUCT_CHANGE`, `SUBSCRIPTION_PAUSED`, `UNCANCELLATION`, `TRANSFER` and all others | Nothing. If they lead to a payment, RevenueCat sends it as an event of its own. |

- **Sandbox and Test Store purchases** are [test payments](README.md#test-payments): they stay out of your reports, and **Settings → Revenue** shows whether the last one was linked to a visit.
- **Family sharing and free grants** aren't sales.
- **Currencies**: the price in the buyer's currency, converted like every other payment.
- **Events that arrive twice or in another order** give the same result.

### MRR

- A renewal up to 7 days late doesn't count as churn. If the store gives people longer to fix their payment, they show as churned after the 7 days. Once they pay, the history is corrected.
- A changed plan counts from its first charge. On **Google Play**, a plan changed right away counts as a new sale, and MRR can hold both plans until the old one's period is over, plus up to 7 days.
- A plan change that's charged for only a part of a period counts with that amount until the next renewal.

### What RevenueCat doesn't tell

- For subscriptions, RevenueCat only reports a refund of the **latest** period.
- If a webhook is switched off, its events are lost. RevenueCat tries again for about 80 minutes when OpenRev can't be reached. After that, click **Retry** on the event in RevenueCat.

## What isn't there

- **Connecting with one key.** RevenueCat's API can create a webhook, but its documentation doesn't say how to get the signing secret with it. OpenRev couldn't tell real sales from made-up ones.
- **Importing past sales.** The API lists transactions one subscription at a time, only for the App Store and Google Play. It doesn't say which ones were refunded, or which were renewals.

## Try it without a published app

Every RevenueCat project has a [Test Store](https://www.revenuecat.com/docs/test-and-launch/sandbox/test-store). It needs no account at Apple or Google.

1. In RevenueCat, under **Product catalog → Products**, make a product in the Test Store and add it to an offering.
2. Use the Test Store's API key in a **debug** build of your app. RevenueCat's SDK stops a release build with this key.
3. Buy the product. **Settings → Revenue** shows the test payment and whether it was linked to a visit.

A month lasts 5 minutes in the Test Store, and a subscription renews up to 5 times.
