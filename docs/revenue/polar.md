# Polar

OpenRev records Polar orders — one-time purchases, subscription first payments and renewals — and refunds, and attributes them to the visitor's traffic source.

## 1. Connect Polar in OpenRev

1. Open **Settings → Revenue → Connect → Polar** in OpenRev.
2. Polar generates the webhook secret in the next step. Leave it empty, click **Connect**, and copy the webhook URL:

   ```
   https://YOUR-OPENREV-DOMAIN/api/webhooks/<integration-id>
   ```

## 2. Create the webhook endpoint in Polar

1. In Polar open **Settings → Webhooks → Add Endpoint**.
2. URL: the OpenRev webhook URL. Format: **Raw**.
3. Select these events:

   | Event | Used for |
   | --- | --- |
   | `order.paid` | Every paid order (purchases, subscription creation and renewals) |
   | `order.refunded` | Full and partial refunds |
   | `subscription.created`, `subscription.canceled`, `subscription.revoked` | Goals: `trial_started`, `subscription_cancel_scheduled`, `subscription_ended` (optional). `subscription.created` also tells OpenRev about a free trial |

4. Copy the endpoint **secret** (`whsec_…`) and paste it into OpenRev (**Edit** on the integration). Paste it exactly as shown; both Polar signing schemes (secrets created before and after 8 September 2026) are supported.

Use a separate endpoint and OpenRev integration for the Polar sandbox. Mark the connection for the test account with **This is a test or sandbox account**, so that its payments [aren't counted as revenue](README.md#test-payments).

**Selling several products from one Polar organization?** Set **Products to count** on each website's integration, as
described in [Several products in one organization](#several-products-in-one-organization).

**Import past orders (optional, beta):** in Polar, create an organization access token (**Settings → General →
Organization access tokens**) with the `orders:read` scope. Paste it into OpenRev as **Organization access token**
(pick **Sandbox** under **Environment** for a sandbox token), then click **Import history**. OpenRev reads every paid
order, oldest first, with its refunds (only the listed products' orders when **Products to count** is set). Orders
keep the visitor id when it was in the checkout metadata; older orders
are matched by customer email when possible. The import follows the Polar API reference but hasn't run against a live
account yet: please [open an issue](https://github.com/CrowdLinker/OpenRev/issues) if its totals don't match your
Polar dashboard.

## 3. Pass the visitor id at checkout

Polar copies checkout `metadata` to the order and subscription, and `customer_metadata` to the customer. OpenRev looks for `openrev_visitor_id` in both.

### Checkout links (no code)

In **Products → Checkout Links**, set the **Success URL** to a page on your site that runs the OpenRev script, with Polar's placeholder:

```
https://example.com/thanks?checkout_id={CHECKOUT_ID}
```

The tracker reports the `checkout_id` when the buyer lands on that page, and OpenRev links the order (whose `checkout_id` matches) to the visitor. This works for renewals too, since they inherit the first order's attribution.

### Checkout sessions (API / SDK)

```ts
import { Polar } from "@polar-sh/sdk";
import { cookies } from "next/headers";

const polar = new Polar({ accessToken: process.env.POLAR_ACCESS_TOKEN! });
const jar = await cookies();

const checkout = await polar.checkouts.create({
  products: ["PRODUCT_ID"],
  successUrl: "https://example.com/thanks?checkout_id={CHECKOUT_ID}",
  metadata: {
    openrev_visitor_id: jar.get("openrev_visitor_id")?.value ?? "none",
    openrev_session_id: jar.get("openrev_session_id")?.value ?? "none",
  },
});
// redirect to checkout.url
```

With Express: `req.cookies.openrev_visitor_id`. In the browser: `window.openrev.visitorId()`.

### Embedded checkout

Embedded checkouts are created from the same checkout links or sessions, so use the success URL (or metadata) as above.

## Several products in one organization

A Polar organization often sells more than one product, two apps for example. Every OpenRev website whose webhook
endpoint belongs to that organization receives the orders of all of them, so without a filter one app's revenue shows
up on the other app's website. **Products to count** tells each website which products are its own:

1. In Polar, open **Products** and copy each product's id: the product's **⋯** menu → **Copy Product ID**. Ids look
   like `3f1c2a9e-1b2c-4d5e-8f90-123456789abc`.
2. In OpenRev, open **Settings → Revenue**, click **Edit** on the website's Polar integration and paste its product ids
   into **Products to count**, one per line or separated by commas (up to 50). List every product of that app: monthly
   and yearly plans, lifetime deals, add-ons.
3. Do the same on the other app's website. Each OpenRev integration has its own webhook URL, so each one gets its own
   endpoint in Polar (**Settings → Webhooks → Add Endpoint**) with its own secret.

With a list set:

- Orders, renewals, refunds, `free_trial` goals and subscription goals of other products are ignored. OpenRev still
  answers `200`, and its reply (shown in Polar's webhook delivery log) gives the reason, such as
  `order for product 2c8d…, which isn't in Products to count`.
- A Polar order is for one product: a checkout that offers several lets the buyer pick one, and the order's line items
  (base price, seats, metered usage, prorations) are prices of that product. An order whose product is listed counts
  in full; OpenRev doesn't split an order's amount between products, since its tax, discount and refunds are
  per order.
- Each order is judged by its own product, and a refund by its order's product. A subscription that moves to a product
  that isn't listed stops counting with its first order for that product.
- **Import history** only reads the orders of the listed products.
- An order without a product isn't counted.

Leave **Products to count** empty to count every product, which is how integrations created before this setting keep
working. If you manage products with Polar's Pricing as Code, a product gets a new id when a new catalog version changes
it: add the new id and keep the old one for older orders.

## How payments are counted

- Amount: `total_amount` (cents, after discounts, including tax) in the order currency, converted to your site currency.
- `billing_reason` `purchase` / `subscription_create` → **new**; `subscription_cycle`, `subscription_update`, `subscription_meter_cycle` → **renewal**. The first paid order after a free trial counts as **new** when OpenRev received the trial's `subscription.created`. Polar sends one `order.paid` per order, so nothing is counted twice.
- `ref` is the order's `checkout_id`, matched with the `checkout_id` the tracker sees on your success page.
- `order.refunded` carries the cumulative `refunded_amount` + `refunded_tax_amount`; the refund is updated, not duplicated, when more is refunded later.
- Zero-amount subscription orders (free trials) record a `free_trial` goal instead of a payment.
- With **Products to count** set, only orders of the listed products are counted (see above).
