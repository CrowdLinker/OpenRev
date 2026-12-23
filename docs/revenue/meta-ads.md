# Meta Ads

Connect an ad account for Facebook and Instagram, and OpenRev reads what each campaign, ad set and ad cost every day, with link clicks and impressions. The costs stand next to the revenue they brought in, under **Profit** on the Revenue page. OpenRev only reads: it never changes your ads.

> **Beta.** Built from Meta's documentation and tested against a stand-in, not yet with a live account. If something doesn't match what you see, please [open an issue](https://github.com/CrowdLinker/OpenRev/issues).

## 1. Turn it on

Meta Ads is off by default. The person who runs the instance sets `META_ADS=1` ([configuration](../self-hosting/configuration.md)) and restarts it. On Cloudflare Workers, add it to `vars` in `wrangler.jsonc` and deploy. Without the setting, accounts that are already connected go on being read.

## 2. Make an access token

You make a token for your own business and paste it into OpenRev. Reading your own ad accounts doesn't need Meta's app review.

1. On [Meta for Developers](https://developers.facebook.com/apps/), create an app in the business portfolio that owns the ad account. Choose the use case **Measure ad performance data with Marketing API**. Nobody else will use the app.
2. In [Business settings](https://business.facebook.com/settings/), open **Users → System users** and add one. A regular system user is enough.
3. Assign two things to it: your ad account, with permission to view its performance only, and the app you made.
4. Select **Generate token**, choose the app and only the permission **ads_read**. Take the longest validity you're offered.

Copy the token right away: Meta shows it once. Leave **Require App Secret** off in the app's settings.

### If your token ends after 60 days

Meta offers some businesses only tokens that expire after 60 days. OpenRev can't renew them, so put a reminder in your calendar a few days before. You can paste a new one at any time: **Settings → Data → Meta Ads → Replace the access token**.

When a token has ended, **Settings → Data → Meta Ads** says "Last read failed: Meta no longer accepts the access token: it expired or was revoked. Paste a new one.", with a field for the new token. OpenRev doesn't send an email about it.

1. In **Business settings → Users → System users**, select the system user and **Generate token** again, with the same app and **ads_read**.
2. Paste it in OpenRev and select **Use this token**.

Everything that was read stays, and OpenRev reads the days it missed.

## 3. Connect the account

In OpenRev, open **Settings → Data → Meta Ads**, paste the token and select **Connect**. If the token can open several ad accounts, choose one: a website reads one Meta ad account. Only admins who can see revenue can connect one. The token is stored encrypted and never shown again.

## Tag your ads

Meta's links don't say which ad they are. Paste this into the **URL parameters** of each ad in Ads Manager (in the ad, under **Tracking**):

```
utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.name}}&campaign_id={{campaign.id}}&ad_group_id={{adset.id}}&ad_id={{ad.id}}
```

Meta fills in the ids. `ad_group_id` is the ad set: OpenRev uses the same names for every ad platform. If your links already have UTM tags, keep them and add the last three.

Without the ids, a `utm_campaign` with the campaign's name or id still matches the campaign. Settings lists campaigns that got link clicks in the last 30 days but have no visits. Ads that lead to a form, a chat or an app store never bring visits.

OpenRev leaves out Meta's click id (`fbclid`) on purpose. It points to one click of one person, and the campaign, ad set and ad are enough.

## What to know about the numbers

- **Corrections.** Meta can change its numbers for 28 days. OpenRev reads the last 3 days again every 6 hours, and the last 30 days once a day. **Read now** in Settings reads the last days right away.
- **Days** are your website's. If your ad account keeps another time, OpenRev reads by the hour what each campaign cost, and splits the days of its ads the same way. Meta keeps hours for 13 months, so older days are the ad account's own.
- **Currency.** Costs in another currency are converted at each day's rate.
- **History** goes back to when your website, its visits or its payments start, up to three years.
- **Facebook and Instagram** are one ad account at Meta, so their costs stand together under the source Facebook. Revenue from Instagram ads counts there too, when the ad's links have the ids.
- **Deleted and archived ads** count. What the account spent on ads Meta doesn't list shows as "Ads Meta doesn't list".
- **Very big accounts** are read by ad set, or only by campaign, when their ads have more than about 12,500 rows in 30 days (400 ads that run every day). **Profit** then shows the ad set or campaign as one row.
- **Old visits** that `RETENTION_DAYS` has deleted leave their ads with costs but without that revenue. How many visitors each campaign, ad set and ad brought on those days is lost too.
- **Costs you added by hand** for the same thing are [replaced on the days the account covers](costs.md#the-same-cost-never-counts-twice), as with Google Ads.

## If something doesn't work

| What you see | What to do |
|---|---|
| "The access token can't open any ad account" | Assign the ad account to the system user (step 3 of making the token), then try again. |
| "The access token can't read that ad account" | Generate the token with the permission **ads_read**, and check that the ad account is still assigned. |
| "Meta no longer accepts the access token" | It expired or was revoked. Generate a new one and paste it. |
| "Meta's limit on requests is used up for now" | OpenRev tries again within an hour or so. |
