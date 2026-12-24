# Seller's report

A private link for someone who may buy your business. It shows your revenue by month and where it comes from, frozen on
the day you make it, and says for every number what stands behind it. The buyer opens it without an account.

## Make one

Open **Settings → Seller's report**. You need to be an owner or admin who [can see revenue](team-and-sharing.md#who-sees-revenue).

1. Choose the first and last month. The last 12 full months are chosen for you. A report covers up to 120 months.
2. Choose what it shows. Revenue by month and the evidence are always there. The report names the parts you leave out.
3. Click **Make the report**. OpenRev looks up your payments at each provider again, with the API key you saved in
   **Settings → Revenue**. It only reads there, so a read-only key is enough. Keep the page open: a long history can
   take some minutes.
4. If a provider can't be asked, or has payments that OpenRev doesn't, you see it before the report is made. You can fix
   it first ([import past payments](../revenue/README.md)), or make the report as it is. A look-up is good for one day.
5. Read the report. The buyer sees exactly this. Then turn on **Share with a link** and send the whole link.

You can set a last day and a password, see how often the link was opened, turn it off and delete the report. Opening the
report in your own dashboard doesn't count.

A report never changes, whatever happens to your data later. For newer numbers, make a new one. Deleting the website
deletes its reports.

## What stands behind the numbers

| In the report | What it means |
|---|---|
| **Found again at the provider** | When the report was made, OpenRev asked the provider and got the same payment: the same amount in the provider's currency, a date within 3 days, and the same customer and subscription where both have them |
| **Read from the provider** | **Import past payments** brought it. Not found again |
| **Came with the provider's signature** | A signed webhook brought it. Not found again. You have the secret for that signature, and it doesn't show whether the payment was a test, so a buyer can't rely on it alone |
| **Sent to a secret address** | It came to an address only the provider should know, without a signature (Gumroad) |
| **Sent by the seller's own systems** | The Payments API, a custom webhook or your own WooCommerce shop. No payment provider confirms it |
| **Not known** | OpenRev can't tell how it came in, or whether it's from the provider's test mode |
| **Test payments** | The provider was in test mode. No real money moved. The report warns about it at the top. When the website is set to count test payments as revenue, it also says "Includes test payments" next to the total. Tests counted before you turned that off stay in your revenue, and OpenRev can't tell them from payments you sent under that provider's name, so it then says "May include test payments" |

The report also lists what was asked at each provider: when, which account (Stripe tells its name), and how many payments
are there but not in OpenRev, aren't the same, or are in OpenRev but weren't in the list. It can only find payments that
**Import past payments** reads: for Stripe, that is Checkout, subscription invoices and refunds. Amounts converted from another currency are only roughly checked.

To get the strongest evidence, connect your provider with an API key and import past payments before you make the report.

## What it can't prove

The report says this to the buyer too:

- **That nobody changed the data first.** You run OpenRev, so you could change its database or its code. Nothing on the
  page can rule that out.
- **That the channels are right.** A provider knows who paid, not where they came from. Only the script on your website
  saw that. The report shows how much of the money is linked to a visit, how much could never have been (from
  before the first visit, or sold elsewhere), and for how much you [set the source by hand](../revenue/README.md#set-a-source-by-hand) (**Set by the seller** in the tables, whatever source you named), as **Revenue traced** on the dashboard has it, and for how much of it the provider holds the same visitor id.
- **That customers are independent of you**, and anything about profit.

So a buyer should still look at the provider's own dashboard with you, and ask for bank statements, tax returns and a
viewer's login to the analytics. The report has a table per provider, in the provider's own currency, with an
exact total for the whole period to compare.

### The fingerprint

The link ends with `#` and a long code: the SHA-256 of the report's data. The page works it out again in the buyer's
browser and warns when it isn't the same. The buyer can also download the data and check the file with any tool:

```bash
sha256sum openrev-report-example.com-2025-12-2026-11.json
```

It shows that the numbers are the same as when they got the link. It doesn't show that they are true, or when they were
made. Browsers only work it out on `https` addresses.

## No customers in it

A report has no names, emails, ids or single payments. No amount rests on fewer than 5 customers:

- Channels, sources, campaigns and months with fewer are put together.
- Providers and currencies with fewer are put together too. If that is still too few, their money is left out of the
  whole report, and the report names them. The same goes for a provider whose payments don't say who paid, when too few
  of them do.
- Payments that don't say who paid (no customer id, email or visit) count as no customer.
- Revenue by channel, source and campaign is rounded, by at most 1% of all revenue, and customers there are counted in
  fives. Two exact numbers side by side, like a channel and a campaign, could give one payment away.
- Months and MRR are rounded, by at most 2% of the highest month. Only the totals of the whole period are exact.
- The shares of your biggest customers are whole percents, without names.
- Sources and campaigns whose name looks like an email address, a phone number or an id are never shown by name.

A buyer who compares numbers can still guess roughly what one customer who came or left paid, or how much one very big
customer or a payment without evidence comes to. If they know what everyone else pays, for example because you have one
public price, they can work out that customer's payment exactly. They can't see who it is. Two reports for almost the
same period have two exact totals, and the difference can be a single payment: don't give a buyer both.

Other campaign names are shown as they are, so check them before you share. A period with fewer than 5 paying customers
gets no report.

## Good to know

- Revenue is what customers paid, minus refunds. Taxes and the provider's fees are still in it.
- MRR counts as on the [MRR page](mrr.md). In **How long customers stay**, a yearly plan counts as going on until its year
  ends, even if it was cancelled.
- The link isn't in search engines and isn't cached. Whoever has it can open it, so use a password when it matters, and
  send it another way than the link.
- To get a PDF, print the page. A PDF can be edited by anyone, so send the link with it.
- Traffic starts with the first month that has visits, and the report says from which day on it counts. If you delete
  old visits (`RETENTION_DAYS`), the months before that aren't in the report, and their payments count as linked to a
  deleted visit.
- With daily totals ([`RAW_MAX_GB`](../self-hosting/configuration.md)), traffic covers the whole period. Visitors are
  then an estimate, and the report says **Visitors (about)**. Visits, pageviews and all sales stay exact.
- When a provider lists payments from before the period that OpenRev doesn't have, old customers look new. The report
  warns about it. Import past payments first.
- Behind a [sign-in proxy](../self-hosting/proxy-sign-in.md), let `/report/*`, `/api/report/*`, `/assets/*` and
  `/favicon.svg` through.
