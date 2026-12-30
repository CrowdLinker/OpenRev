# Check your set-up

The Dashboard shows a **Set up OpenRev** list to a website's owner and admins until every step works. It checks itself every few seconds, and says what's wrong and how to fix it:

| Step | Done when | What can go wrong |
|---|---|---|
| **OpenRev's script is on your website** | OpenRev got a request from it. | |
| **First visit** | A visit is counted. | The last visit came from another domain, from localhost, from an app that isn't on your list, from a visitor you exclude, or from an automated browser. |
| **Payment provider connected** | Your provider sent an event, or a payment came in over the [API](../api/README.md#post-payments). | The connection is paused, a setting is missing, or the last event failed, for example because of a wrong signing secret. If OpenRev [made the webhook with your key](../revenue/stripe.md#1-connect-with-one-key): the set-up stopped halfway, your provider switched the webhook off, or someone deleted it there. |
| **Your checkout tells OpenRev who buys** | A payment named a visitor of your website. | [The reason](../revenue/README.md#why-a-payment-has-no-source) your last sale wasn't linked, with the code for your provider and framework. |
| **A sale is traced to its visit** | A payment was linked to a visit. | The same. |

## Test your checkout before the first sale

Open the **Your checkout tells OpenRev who buys** step. None of these tests count as revenue.

- **Without paying (Stripe)**: go to your checkout from your website, stop before you pay, and click **Check the last checkout**. OpenRev asks Stripe for the checkout opened last, in the last 30 minutes, and says which visit it would be linked to. It works with live and test keys, and needs a [restricted API key](../revenue/stripe.md#1-connect-with-one-key) on the connection. It doesn't check your webhook: that shows in **Payment provider connected**.
- **In test mode**: buy something in your payment provider's test mode, if it has one. This checks the webhook too, and [stays out of your reports](../revenue/README.md#test-payments). In Stripe, test mode has its own webhook and key, so add it as a second connection.
- **Simulated (other providers)**: paste the visitor id that your checkout sent, which you find in your provider's dashboard or in your code's log. OpenRev says which visit a sale with this id would be linked to. It only checks the id, not your checkout, so no step turns green.

On a busy website, the checkout opened last may be someone else's. That shows just as well whether your checkout passes the visitor.

A website that has been in OpenRev for 30 days and sells nothing, or whose sales are traced, doesn't show it unless you turn it on.

**Hide** closes the list for everyone. You can bring it back in **Settings → General → Show the set-up checklist**. Members who aren't admins and share links never show it, and it shows no amounts.

## Let your AI coding tool do it

**Copy message** gives you a message for Claude Code, Cursor, Copilot, Lovable, v0 or another AI coding tool. It asks for exactly what your website needs: the script with your website's id, the code for your payment provider and framework, and how to check the result. It holds no keys or passwords. Read what the tool changed before you publish it.

You find it in the list, and beside a sale without a source when the checkout is the cause.
