# App installs: which ad or link led to them

OpenRev can say where the installs of your mobile app came from, and what those people have paid since. You find it on
the **Dashboard**, under **App installs**, once your app has reported its first install.

It only repeats what a store, an ad platform or your own website says. When nobody says anything, the source is
**Unknown**. OpenRev never guesses, and it doesn't use the advertising id, anything that needs Apple's tracking
prompt, the clipboard, or a device's fingerprint.

The SDKs report installs by themselves: [React Native and Expo](mobile-apps.md#installs) from version 0.3,
[Android](android.md#installs) and [Swift](ios-and-mac.md#installs). Another app can
[send the event itself](#the-install-event).

## What it can and can't know

| Where the person came from | Android | iPhone |
| --- | --- | --- |
| A link with [campaign parameters](channels.md) to your store page | The source and the campaign | Unknown |
| A link on your website that [carries the visitor](mobile-apps.md#from-the-website-to-the-app) | The visit that led to it | Only once such a link opens the app, within a day of the first time it was opened |
| Meta ads (Facebook, Instagram) | The campaign, ad set and ad, with [Meta's key](#meta-ads-on-android) | Only [Apple's totals](#totals-from-apple) |
| Google Ads | "Google Ads". Google's app campaigns don't say which campaign | Only Apple's totals |
| Apple Ads | – | The campaign, ad group and ad, once [turned on](#apple-ads) in the app |
| TikTok and other ad networks | What they put on the link, if anything | Only Apple's totals |
| Searching the store | "Google Play (organic)": Google Play named no ad or link | Unknown |

- **Your own ads' links to Google Play** can name the ad: put the platform and its ids in the `referrer`, for example
  `utm_source=facebook&campaign_id=123&ad_group_id=45&ad_id=6`. The install then stands next to that ad's costs.
- **An install counts when the app is first opened**, not when it's downloaded.
- **Updates aren't installs.** When you add the SDK to an app people already have, they aren't counted. Someone who
  got an update before opening the app for the first time isn't either: the two look the same.
- **Reinstalls** have their own column and aren't in the installs. On an iPhone, Apple says when a person first got the
  app, also on another device. On Android nothing says it for certain, so a reinstall there can count as an install. Clearing the app's data can too.
- **Revenue since** is what these people have paid after the install, up to today, not only in the period you chose.
  Refunds of these payments are taken off, once OpenRev also has the payment they're for.
  It needs payments that are [linked to the app's visitor](mobile-apps.md#revenue). With **cookieless mode** on, the
  visitor's id changes every day, so later payments can't be linked.
- **What an install cost** is on the Revenue page, once you've [connected the ad account](../revenue/costs.md#app-installs).
- **After a view** are installs of people who saw the ad and didn't tap it. Only Apple tells the two apart.
- People who opted out, and visits you [exclude](exclusions.md), aren't counted.

## Meta ads on Android

Meta puts the name of the ad on the install, but encrypts it. To read it, OpenRev needs your app's key:

1. In [Meta's App Dashboard](https://developers.facebook.com/apps/), open your app, then **App settings → Basic**.
2. Under **Android**, copy the **Install Referrer Decryption Key**: 64 characters.
3. In OpenRev, open **Settings → Tracking code → App installs**, paste it and save. With several apps, put one key on
   each line.

OpenRev stores the key encrypted and never shows it again. Installs from before you added the key get their names too,
for up to 90 days back. Until then they show as "Meta Ads", with a note.

Meta still uses old words in this data. OpenRev shows them as Ads Manager does: campaign, ad set (in the **Ad groups**
tab) and ad.

## Apple Ads

An iPhone app can ask Apple which of its own ads led to the install, without the tracking prompt. It's off until the
app turns it on with `appleAds: true`, in [Swift](ios-and-mac.md#installs) or [React Native](mobile-apps.md#installs). The app then gets a code from Apple and hands it to OpenRev. Your OpenRev server asks Apple at
`api-adservices.apple.com`, so it must be able to reach that address, and deletes the code after the answer.

- Apple gives numbers, not names: the campaign shows as "Campaign 542370539".
- For ad groups that target an age or a gender, Apple always says there was no ad.
- Apple can need some time. OpenRev asks again for up to 24 hours, so an install can start as Unknown.
- While an iPhone is in developer mode, Apple answers with test data. OpenRev ignores it.

## Totals from Apple

For ads in other apps, such as Meta's or Google's, iPhones report installs without saying who installed the app. Apple
calls these reports postbacks (SKAdNetwork and AdAttributionKit), and you can get a copy. OpenRev checks Apple's
signature on each, counts it once, and shows them as **Totals from Apple**.

They are totals only. They arrive a day or more after the install, can't be linked to a person or to revenue, and some of the
same installs are in the table above too. So don't add the two up. The code beside an ad network is the number that
network gave to the campaign. The network's own reports say what it stands for.

To get them:

1. In OpenRev, open **Settings → Tracking code → App installs** and add your **App Store id**: the number after `id` in
   your app's App Store link. OpenRev ignores reports about other apps.
2. Add two keys to your app's `Info.plist`, with your website's address:

   ```xml
   <key>NSAdvertisingAttributionReportEndpoint</key>
   <string>https://example.com</string>
   <key>AttributionCopyEndpoint</key>
   <string>https://example.com</string>
   ```

   Apple uses the main domain only: `https://app.example.com` becomes `https://example.com`.
3. On that domain, forward these two paths to the address shown in the same settings,
   `https://analytics.example.com/api/postbacks/<website id>`:

   - `/.well-known/skadnetwork/report-attribution/`
   - `/.well-known/appattribution/report-attribution/`

   With nginx:

   ```nginx
   location = /.well-known/skadnetwork/report-attribution/ {
     proxy_pass https://analytics.example.com/api/postbacks/your-website-id;
     proxy_set_header Host analytics.example.com;
     proxy_ssl_server_name on;
   }
   location = /.well-known/appattribution/report-attribution/ {
     proxy_pass https://analytics.example.com/api/postbacks/your-website-id;
     proxy_set_header Host analytics.example.com;
     proxy_ssl_server_name on;
   }
   ```

   Use a proxy or a rewrite, not a redirect: Apple doesn't say that iPhones follow redirects for these.
4. The app has to set a "conversion value" at least once after the install, or the iPhone sends no report. Many ad
   networks' SDKs do that already. Leave it to them if you use one. Otherwise pass
   `applePostbacks: true`, in [Swift](ios-and-mac.md#installs) or [React Native](mobile-apps.md#installs).

## The install event

What the SDKs send to `POST /api/events`, once per install:

```json
{
  "type": "install",
  "id": "3f0c0c1e-6f0e-4b43-9b0e-0b7f3f6f2a11",
  "websiteId": "your-website-id",
  "href": "app://com.example.app/",
  "visitorId": "the visitor id",
  "sessionId": "the session id",
  "app": { "os": "android", "version": "1.4.0" },
  "install": {
    "id": "a random id the app makes once and keeps",
    "installedAt": 1798020000000,
    "updatedAt": 1798020000000,
    "referrer": "utm_source=newsletter&utm_campaign=june",
    "clickedAt": 1798019900000
  }
}
```

| Field of `install` | |
| --- | --- |
| `id` | Required. The same install counts once, however often it's sent. Send it again, with a new event `id`, when a link gave the app another visitor, or Google Play answered late: within two days. |
| `installedAt`, `updatedAt` | When this app was installed and last updated, in milliseconds. If the update is more than 10 minutes later, it isn't counted. An app that checks this itself can leave them out, as the SDKs for iPhone do. |
| `reinstall` | `true` if this person had the app before. On an iPhone, Apple's original purchase date tells: the SDKs compare it with the time of the install, unless it was a pre-order. |
| `referrer`, `clickedAt` | Android: Google Play's install referrer as it is, and the time of the click. |
| `appleToken` | iPhone: the token from `AAAttribution.attributionToken()`. |

The report is in the API too: [`GET /analytics/installs`](../api/README.md#get-analyticsinstalls).

## Privacy

OpenRev stores one row per install: the visitor's random id, the time, the app, and the source, campaign and ad above.
It doesn't store click ids. Apple's code is deleted once Apple answered, or after 24 hours, and Meta's encrypted part
once it's read, or after 90 days. Installs stay when `RETENTION_DAYS` deletes old visits, as payments do.

On the phone, Google Play's referrer can have a click id in it. The SDKs delete it once OpenRev has the install: React Native in
versions after 0.3.1, Android in versions after 0.1.0.

If you use this, say so in your privacy policy, and in the App Store's and Google Play's privacy forms: the app sends
which ad or link led to the install.
