# Dodo Payments

OpenRev records Dodo Payments one-time payments, subscription payments (first charge and renewals) and refunds, and attributes them to the visitor's traffic source.

## 1. Connect with one key

Paste one API key, and OpenRev makes the webhook in Dodo Payments itself, with the right events and its signing secret.

1. Open your website in OpenRev and go to **Settings → Revenue → Connect → Dodo Payments → With one key**.
2. In the Dodo Payments dashboard, open **Developer → API Keys**, click **Create API key** and set only this access. Everything else stays on **None**:

   | Resource | Access | Needed for |
   | --- | --- | --- |
   | **Webhooks** | **Write** | Making the webhook |
   | **Payments** | **Read** | Past payments (optional) |
   | **Refunds** | **Read** | Past refunds (optional) |
   | **Subscriptions** | **Read** | How often past subscriptions bill, for [MRR](README.md) (optional) |
   | **Products** | **Read** | Picking the [products to count](#products-to-count) by name (optional) |

3. Leave **IP Allowlist** empty, unless your OpenRev always has the same address on the internet.
4. Paste the key (`dodo_live_…`) and click **Connect**.
5. Click **Import history** if you want your past payments too. The import needs **Payments**, **Refunds** and **Subscriptions**.

Then [pass the visitor id at checkout](#2-pass-the-visitor-id-at-checkout).

OpenRev has to run at a public `https` address for this, because Dodo Payments has to reach it.

**Keys OpenRev refuses.** A key that can also change payments, refunds, subscriptions or customers, and an old key without `dodo_live_` or `dodo_test_` at the start. OpenRev doesn't need that much access. Make a key with only the access above.

**Expiration.** When a key expires, sales still come in, but OpenRev can't import or look after the webhook any more. **Settings → Revenue** then says so. Paste a new key under **Change key**.

**Test mode.** A key of test mode (`dodo_test_…`) works too. It's a connection of its own, and its payments stay [out of your revenue](README.md#test-payments).

What OpenRev does with the key, removing it, going over from a webhook you made by hand, and moving OpenRev to another address: all of that works [as with Stripe](stripe.md#what-openrev-does-with-the-key).

## Connect by hand

You add the webhook in Dodo Payments yourself, and OpenRev needs no key. This way works just as well.

1. Go to **Settings → Revenue → Connect → Dodo Payments → By hand**, leave the **Webhook signing secret** empty, click **Connect**, and copy the webhook URL:

   ```
   https://YOUR-OPENREV-DOMAIN/api/webhooks/<integration-id>
   ```

2. In the Dodo Payments dashboard go to **Developer → Webhooks → Add endpoint**. Endpoint URL: the OpenRev webhook URL.
3. Subscribe to:

   | Event | Used for |
   | --- | --- |
   | `payment.succeeded` | Every successful payment (one-time, first subscription charge, renewals) |
   | `refund.succeeded` | Refunds |

4. Click **Create endpoint**, then copy the **Signing secret** (`whsec_…`) from the endpoint's **Overview** tab and paste it into OpenRev (**Edit** on the integration).

Test mode and live mode have separate endpoints and secrets; use one OpenRev integration for each. Mark the connection for the test account with **This is a test or sandbox account**, so that its payments [aren't counted as revenue](README.md#test-payments).

**Import past payments (optional, beta):** in Dodo Payments, create an API key (**Developer → API keys**). Paste it
into OpenRev as **API key**, choose its mode under **Environment**, then click **Import history**. OpenRev reads every
successful payment (with its subscription's billing interval, for MRR), then refunds, which inherit the attribution of
the payment they refund. Payments keep the visitor id when it was in the checkout metadata; older ones are matched by
customer email when possible. The import follows the Dodo Payments API reference but hasn't run against a live account
yet: please [open an issue](https://github.com/CrowdLinker/OpenRev/issues) if its totals don't match your Dodo
Payments dashboard.

## 2. Pass the visitor id at checkout

Dodo stores checkout `metadata` on the resulting payment. OpenRev reads `openrev_visitor_id` (and `openrev_session_id`) from the payment metadata or the customer metadata. The DataFast key `datafast_visitor_id` is accepted too, so an existing DataFast setup keeps working.

### Checkout sessions (API / SDK)

```ts
import DodoPayments from "dodopayments";
import { cookies } from "next/headers";

const dodo = new DodoPayments({ bearerToken: process.env.DODO_PAYMENTS_API_KEY });
const jar = await cookies();

const session = await dodo.checkoutSessions.create({
  product_cart: [{ product_id: "pdt_123", quantity: 1 }],
  return_url: "https://example.com/thanks",
  metadata: {
    openrev_visitor_id: jar.get("openrev_visitor_id")?.value ?? "none",
    openrev_session_id: jar.get("openrev_session_id")?.value ?? "none",
  },
});
// redirect to session.checkout_url (or open it with the overlay checkout SDK)
```

With Express: `req.cookies.openrev_visitor_id`.

### Static payment links

Payment links accept `metadata_*` query parameters. Add the visitor id before sending the buyer to the link:

```html
<a id="buy" href="https://checkout.dodopayments.com/buy/pdt_123?quantity=1&redirect_url=https://example.com/thanks">Buy</a>
<script>
  document.getElementById("buy").addEventListener("click", (e) => {
    const vid = window.openrev?.visitorId?.();
    if (vid) {
      const url = new URL(e.currentTarget.href);
      url.searchParams.set("metadata_openrev_visitor_id", vid);
      e.currentTarget.href = url.toString();
    }
  });
</script>
```

### Overlay and inline checkout

Overlay/inline checkout opens a checkout session created on your server, so pass `metadata` when creating the session as shown above.

### Success page detection

Dodo appends `?payment_id=…&status=succeeded` to your return/redirect URL. If that page runs the OpenRev script, the tracker reports the payment id and OpenRev links the payment to the visitor even without metadata.

## Products to count

If one Dodo Payments account sells for several websites, tell each website which products are its own. [How it works](README.md#several-products-in-one-account) is the same for every provider. This is special about Dodo Payments:

- **It needs a key**, also when you connect by hand. A one-time sale names its products, but a subscription's payment doesn't, so OpenRev asks which product the subscription is for. The key needs **Payments: Read** and **Subscriptions: Read**. OpenRev checks that when you save the list. To pick products by name, also add **Products: Read**.
- **If Dodo Payments doesn't answer**, or the key stops working, OpenRev answers the webhook with an error. The connection shows it, and Dodo Payments sends the sale again.
- A subscription that moves to a product of another website ends here with its first payment for that product. Dodo Payments may change the plan just after that payment, so OpenRev waits three seconds before it asks which product it is.
- **Import history** goes by the product a subscription has today, also for its older payments. Payments that are stored already stay.
- An id looks like `pdt_0NbHLBjcDnVvJwBsLhGQj`. In Dodo Payments, open **Products**.

## How payments are counted

- Amount: `total_amount` (smallest currency unit, including tax) in the payment currency, converted to your site currency.
- `charge_type` `renewal`, `plan_change` and `on_demand` → **renewal**; everything else (one-time carts, first subscription payment) → **new**. Dodo sends one `payment.succeeded` per payment, so first payments are never double counted. Payments made only to update a payment method are ignored.
- Renewals without metadata inherit the attribution of the customer's first payment (same Dodo `customer_id`).
- Refunds are linked to the original `payment_id`; partial refunds are recorded individually.
