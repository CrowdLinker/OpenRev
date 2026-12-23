# Check your set-up

The Dashboard shows a **Set up OpenRev** list to a website's owner and admins until every step works. It checks itself every few seconds, and says what's wrong and how to fix it:

| Step | Done when | What can go wrong |
|---|---|---|
| **OpenRev's script is on your website** | OpenRev got a request from it. | |
| **First visit** | A visit is counted. | The last visit came from another domain, from localhost, from an app that isn't on your list, from a visitor you exclude, or from an automated browser. |
| **Payment provider connected** | Your provider sent an event, or a payment came in over the [API](../api/README.md#post-payments). | The connection is paused, a setting is missing, or the last event failed, for example because of a wrong signing secret. |
| **Your checkout tells OpenRev who buys** | A payment named a visitor of your website. | [The reason](../revenue/README.md#why-a-payment-has-no-source) your last sale wasn't linked, with the code for your provider and framework. |
| **A sale is traced to its visit** | A payment was linked to a visit. | The same. |

You don't have to wait for a real sale: make a purchase in your payment provider's test mode, if it has one. It shows here whether your checkout works, and [stays out of your reports](../revenue/README.md#test-payments).

A website that has been in OpenRev for 30 days and sells nothing, or whose sales are traced, doesn't show it unless you turn it on.

**Hide** closes the list for everyone. You can bring it back in **Settings → General → Show the set-up checklist**. Members who aren't admins and share links never show it, and it shows no amounts.

## Let your AI coding tool do it

**Copy message** gives you a message for Claude Code, Cursor, Copilot, Lovable, v0 or another AI coding tool. It asks for exactly what your website needs: the script with your website's id, the code for your payment provider and framework, and how to check the result. It holds no keys or passwords. Read what the tool changed before you publish it.

You find it in the list, and beside a sale without a source when the checkout is the cause.
