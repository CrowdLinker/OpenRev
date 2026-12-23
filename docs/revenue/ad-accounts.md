# Google Ads

Connect a Google Ads account, and OpenRev reads what each campaign and ad group cost every day, with clicks and impressions. The costs stand next to the revenue they brought in, under **Profit** on the Revenue page. OpenRev only reads: it never changes your ads.

> **Beta.** Built from Google's documentation and tested against a stand-in, not yet with a live account. If something doesn't match what you see, please [open an issue](https://github.com/CrowdLinker/OpenRev/issues).

## 1. Get access to the Google Ads API

Google gives access to a Google Cloud project. You don't need a developer token.

1. In the [Google Cloud console](https://console.cloud.google.com/), pick or create a project. Under **APIs & Services → Library**, enable the **Google Ads API**.
2. Open the Google Ads API's **Overview** page. It shows the access level **Test**, which only reads test accounts.
3. Expand **Upgrade access level** and select **Apply for access** to get **Explorer**. Google approves most requests automatically.

Explorer allows 2,880 requests a day on real accounts. OpenRev needs about 10 a day for an account, and some more on the first day.

## 2. Connect the account

**With a service account key.** This works on every instance.

1. In the same project, open **IAM & Admin → Service accounts** and create one. It needs no roles. Under **Keys**, add a JSON key.
2. In Google Ads, open **Admin → Access and security** and add the service account's email with **Read only** access.
3. In OpenRev, open **Settings → Data → Google Ads**, choose the key file and select **Connect**.

**With Connect with Google.** The person who runs the instance sets up [an OAuth client](../self-hosting/google-oauth.md) in a project with Explorer access, adds the scope `https://www.googleapis.com/auth/adwords`, and sets `GOOGLE_ADS_CONNECT=1`. Admins then sign in with Google and pick the account. Google's page asks to manage your campaigns, as Google has no read-only choice for Ads.

If you use a manager account, you can pick any account under it. A website reads one Google Ads account. Only admins who can see revenue can connect one.

## Tag your links

OpenRev has to recognise the visits an ad brought.

- **Campaigns:** turn on **auto-tagging** in Google Ads (**Admin → Account settings → Auto-tagging**). Google then adds the campaign's id to every link, as `gad_campaignid`. A `utm_campaign` with the campaign's name or id works too.
- **Ad groups:** auto-tagging doesn't add these. Under **Admin → Account settings → Tracking Template**, paste this as the **Final URL suffix**:

  ```
  campaign_id={campaignid}&ad_group_id={adgroupid}&ad_id={creative}
  ```

  It also keeps which ad each visit came from. Performance Max campaigns have no ad groups, so their costs stand on a row of their own.

Settings lists campaigns that got clicks in the last 30 days but have no visits, with what to check. Visits from before you tagged your links, or before this version of OpenRev, can only be matched by their `utm_campaign`.

OpenRev leaves out Google's click id (`gclid`) on purpose. It points to one click of one person, and the campaign, ad group and ad are enough.

## What to know about the numbers

- **Corrections.** Google changes its numbers for a while, for example when it takes invalid clicks off. OpenRev reads the last 3 days again every 6 hours, and the last 30 days once a day. Changes to older days aren't picked up. **Read now** in Settings reads the last days right away.
- **Days** are your website's. If your ad account keeps another time, OpenRev reads it by the hour and puts each hour on the right day.
- **Currency.** Costs in another currency are converted at each day's rate.
- **History** goes back to when your website, its visits or its payments start, up to three years.
- **Costs you added by hand** for the same source or campaign (its name, its id or the `utm_campaign` of its links) don't count on the days the account covers. They stay in the list, marked **Replaced by Google Ads**, and count again when you disconnect. A cost with a name of its own, such as "Agency fee", always counts. So does one for a campaign the account doesn't have.
- **Taxes, fees and credits** that aren't part of a campaign's cost aren't included.
- **Old visits** that `RETENTION_DAYS` has deleted leave their campaigns with costs but without that revenue. The Profit card says how much revenue it is.
  How many visitors each campaign and ad group brought on those days is lost too.

## If something doesn't work

| What you see | What to do |
|---|---|
| "Google only lets … read test accounts so far" | The project still has Test access: apply for Explorer (step 1). |
| "The API isn't enabled" | Enable the Google Ads API in the project of the key or the OAuth client. |
| "… can't open any Google Ads account" | Add the service account, or the Google account you signed in with, under **Admin → Access and security** in Google Ads. |
| Your account isn't in the list | OpenRev looks at the first 40 accounts your sign-in opens directly. Use a service account that only this account has added. |
| "Google's daily limit … is used up" | Many websites share the project. OpenRev goes on the next day; Basic access allows more. |
