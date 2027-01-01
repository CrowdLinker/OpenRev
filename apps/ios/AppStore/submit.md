# Submitting to the App Store

Every click in [App Store Connect](https://appstoreconnect.apple.com), in order, with each value ready to paste. Checked against Apple's pages on January 1, 2027. You need the Account Holder or Admin role.

The values come from [texts.json](texts.json) and [review-notes.txt](review-notes.txt). To change one, change it there and run `node apps/ios/scripts/store-texts.mjs page`, which puts it in here.

Before you start, the build must be in TestFlight ([testflight.md](testflight.md)) and tried on a real phone. What to try is [at the end](#five-minutes-on-a-real-phone).

## 1. Your account, once

1. **Business**, at the top. Under Agreements, the Free Apps agreement must be active. Accept it if it asks.
2. On the same page, next to Digital Services Act, click **Complete Compliance Requirements**. Apple [asks every account](https://developer.apple.com/help/app-store-connect/manage-compliance-information/manage-european-union-digital-services-act-trader-requirements/), also those that don't sell in the EU. A company that publishes an app as part of its business is most likely a trader, but you decide that yourself. A trader's address, phone number and email show on the app's page in the EU, so enter ones that may be public. Apple checks the phone and email with a code, and wants a document with the company's name and address. Do this first, because it can take days.

## 2. App Information

**Apps**, your app, then under General **App Information**.

Name:

<!-- name -->

```
OpenRev: Revenue Analytics
```

Subtitle:

<!-- subtitle -->

```
See what makes you money
```

- Primary category: **Business**. Secondary category: **Productivity**.
- Content Rights, Edit: **Yes**, it shows third-party content, and you have the rights or are permitted to use it. The Social screen shows posts from X and Hacker News that link to the user's website. Confirm this only if you agree.
- Age Ratings, **Set Up Age Ratings**: answer **No** or **None** to everything, and keep "Not Applicable" for the age category and override. The result is 4+.

| Apple asks about | Answer | Why |
|---|---|---|
| Parental controls, age assurance | No | it has neither |
| Unrestricted web access | No | links open in Safari, not in the app |
| User-generated content, social media | No | answers to a form are seen only by the website's own team |
| Messaging and chat, shared location, advertising | No | it has none |
| Mature themes, sexuality, violence | None | |
| Medical or treatment information, health topics | None, No | "Health" in the app is about a website |
| Gambling, contests, loot boxes | No, None | |

If the name is taken: `OpenRev Web Analytics`, or `OpenRev for Websites`. The name under the icon stays OpenRev.

## 3. Price and countries

**Pricing and Availability**:

1. Price: **0.00**. There are no in-app purchases.
2. Availability: all countries. Consider leaving out China mainland: Chinese law asks some apps for [an ICP number](https://developer.apple.com/help/app-store-connect/reference/app-information/app-information/).

## 4. Privacy

**App Privacy**, Edit next to Privacy Policy:

<!-- privacyUrl -->

```
https://openrev.si/privacy/app
```

Then **Get Started**. [privacy.md](privacy.md) has the answers and the reasons. In short:

1. "Do you or your third-party partners collect data from this app?" **Yes**.
2. Tick **User ID** and **Other Usage Data**, nothing else.
3. For both: **App Functionality**, linked to the person **Yes**, tracking **No**.
4. **Publish**.

## 5. Accessibility

**Accessibility**. Apple's [labels](https://developer.apple.com/help/app-store-connect/manage-app-accessibility/overview-of-accessibility-nutrition-labels/) are voluntary for now. Tick **Dark Interface** for iPhone and iPad. The app follows the system's dark mode on every screen.

Tick VoiceOver, Voice Control, Larger Text and the others only after somebody has done the app's common tasks with them on a device, as Apple asks. They can be added at any time.

## 6. The version

Under iOS App, **1.0 Prepare for Submission**.

**Pictures**, from [screenshots](screenshots). Keep their order:

| Files that start with | Where | Size |
|---|---|---|
| `iphone-medium` | iPhone with Dynamic Island (medium display), the tab that opens first. Apple wants this one | 1206 × 2622 |
| `ipad-13` | iPad, 13" display | 2752 × 2064 |
| `iphone-large` | **View All Sizes in Media Manager**, then iPhone with Dynamic Island (large display). Optional, and sharper on large iPhones | 1320 × 2868 |

"File dimensions are invalid" means that a picture is on the wrong display. Apple scales these for all other devices. iPhone Duo is optional: it becomes required in April 2027, and only for apps built with the iOS 27.1 SDK.

**Videos** (App Previews), optional. They play without sound, and always stand before the pictures. Drag them onto the same displays, in this order:

| File in [previews](previews) | Where | Poster frame |
|---|---|---|
| `iphone-1-money.mp4` | iPhone with Dynamic Island (medium display), and once more in Media Manager on the large display | 0:05, today's revenue |
| `iphone-2-earns.mp4` | iPhone with Dynamic Island (medium display), and once more in Media Manager on the large display | 0:05, the finger on the chart |
| `iphone-3-stuck.mp4` | iPhone with Dynamic Island (medium display), and once more in Media Manager on the large display | **0:10**, the red error |
| `ipad-1-money.mp4` | iPad, 13" display | 0:05, today's revenue |
| `ipad-2-earns.mp4` | iPad, 13" display | 0:05, the finger on the chart |
| `ipad-3-stuck.mp4` | iPad, 13" display | **0:11**, the red error |

The iPhone's are 886 × 1920, the iPad's 1600 × 1200. Next to each is a sheet (`.png`) with one frame a second.

Apple needs some time for each. Then point at a video and choose its **poster frame**, the picture shown where videos don't play by themselves. Apple takes the one at 5 seconds, so only the two third videos need a change. A poster frame of an approved version can only be changed with a new version.

To make them again, for a new look: change [film](film) and push, download what the workflow "iOS videos" filmed, and run `node apps/ios/scripts/store-previews.mjs` with its folder.

**Header and Search Results**, its own tab beside **App Previews and Screenshots**. Optional, and only shown by iOS and iPadOS 27. The same picture goes into both places: [`header.png`](header.png), 5244 × 2950. Look at App Store Connect's preview before you save, because Apple crops it. It can be added or changed without a new version.

`node apps/ios/scripts/store-header.mjs` makes it from the large iPhone's pictures.

Promotional text:

<!-- promotionalText -->

```
See how today is going at a glance: revenue, visitors and who's on your website right now. And know where each sale came from, down to the page and the campaign.
```

Description:

<!-- description -->

```
OpenRev shows which channels, pages and campaigns actually bring in money. This app puts your OpenRev on your iPhone and iPad.

HOW IS TODAY GOING?
Open the app and you know: revenue, visitors, conversion and revenue per visitor, next to yesterday at the same time. See who's on your website right now, and the latest sales with where each one came from. If something needs you, such as a website that's down, it's at the top.

WHAT EARNS MONEY
• Revenue by channel, source, campaign, page and country, with ads told apart from free visits
• Profit: what each channel costs, and what's left
• MRR, subscribers, churn and customer lifetime value
• Whether customers stay, and which sources bring the ones who do
• Payments, renewals, refunds and failed payments
• Visitors one by one, with their whole journey from the first visit to the sale

WHAT YOUR VISITORS DO
• Recordings of visits, and heatmaps of what people click and how far they scroll
• A/B tests, with the result in a plain sentence
• Funnels: where people drop out on the way to paying
• Forms: what people answered, and what came of it
• When people come and when they buy, and what changed after a note on your chart

HOW YOUR WEBSITE IS DOING
• Whether it's up, errors on your pages, and what to fix first
• How fast your pages are for the people who open them
• Google searches, posts about you, and which pages AI reads

MADE FOR TOUCH
Drag across any chart to read a day or an hour. Choose any period, compare it with the one before, and combine filters with one thumb.

WIDGETS AND SIRI
Put a website's day on your home screen or lock screen. Ask Siri for your visitors or revenue, or use them in your own shortcuts.

MADE FOR IPAD TOO
A sidebar with all your websites, reports side by side, keyboard shortcuts, and several windows at once.

CONNECT IN A MINUTE
Scan the code your OpenRev shows under Account, or type its address and a token. The app shows your reports. Owners and admins who allow it can also stop an A/B test, and turn a feature flag on or off.

ALL YOUR WEBSITES
Connect more than one OpenRev and switch between websites with a tap. Every website keeps its own currency and time zone.

PRIVATE BY DESIGN
The app sends your data only to your OpenRev. When you watch a recording, the recorded page's pictures, styles and fonts load from that website and the services it uses. No tracking, no ads, no analytics in the app. Your key stays in this device's Keychain. What your account can't see, such as revenue, the app doesn't show.

NO OPENREV YET?
Choose the demo and look around. It works without an account and without a connection.

The app needs OpenRev 0.2.0 or later. Some reports need a newer one: with OpenRev 0.6.0 you see them all.
```

Keywords:

<!-- keywords -->

```
website,visitors,traffic,stats,sales,mrr,saas,startup,conversion,attribution,funnel,profit,widget
```

Support URL. Apple wants it to lead to real contact details; this page has the email address:

<!-- supportUrl -->

```
https://openrev.si/docs/help
```

Marketing URL:

<!-- marketingUrl -->

```
https://openrev.si
```

Version: `1.0`. Copyright:

<!-- copyright -->

```
2027 Crowdlinker Inc.
```

"What's New" doesn't exist for a first version.

**Build**: the plus sign, then the newest one. Apple asks nothing about encryption, because the app says itself that it only uses the system's HTTPS.

**App Review Information**:

- **Sign-in required**: leave it off. The demo needs no account.
- Contact: a name, a phone number and an email of somebody who answers within a day. Only Apple sees them.
- Notes. Replace the lines with `<...>` in App Store Connect, never in the repository. If you have no OpenRev with made-up data for the reviewer, delete that section.

<!-- notes -->

```
OpenRev is web analytics for website owners. This app shows the reports of an OpenRev that its user already has. It has no account of its own.

HOW TO TEST WITHOUT AN ACCOUNT
On the first screen, tap "Look around in the demo". Everything works in it, offline too. Its websites, people and payments are made up.
1. Today: revenue, who is online, the latest sales. A card at the top tells about an A/B test that is decided. Tap it to see the result.
2. Tap a sale under "Latest sales" to see that visitor's journey.
3. Reports and Revenue: change the period at the top, drag across a chart, tap "See all" on a card.
4. More (on iPad: the sidebar): Health, Speed, Recordings, Heatmaps, Tests, Funnels, Forms, Searches, Social, Crawlers.
5. More, Recordings: tap one to play a visit. More, Heatmaps: tap a page to see where people click. Both are on phones first; the picker shows computers and tablets.
6. More, Tests: open "Shorter sign-up form" and stop it, or turn a feature flag on or off. The app asks first. In the demo, these are the only two things the app can change.

HOW TO TEST WITH A REAL OPENREV
On the first screen, tap "Connect your OpenRev" and enter:
Address: <address>
Token: <token>
It has made-up data only. <what the token may do>

PERMISSIONS
Camera: only to scan the code that connects the app to an OpenRev. Nothing is recorded. Typing an address and a token works instead.
Local network: some people run OpenRev on their own network. iOS asks only when someone enters such an address. Plain HTTP works for local addresses only.
The app asks for nothing else: no location, no notifications, no tracking.

WIDGETS AND SIRI
Add the "Today" widget from the home or lock screen. In the demo, open the app once a day so that the widget has today's figures. Shortcuts has the same figures under OpenRev.

SIGNING IN
Users enter the address of their OpenRev and a token they make there, or scan a code it shows. The app creates no accounts, so there is none to delete in it. Disconnecting an OpenRev in Settings deletes its key and saved reports from the device.

PAYMENTS
The app is free and sells nothing. It shows no prices or plans, unlocks nothing, and has no button or text that leads to a purchase. The payments in it are sales on the user's own website.
<how people get an OpenRev>

PERSONAL DATA
The app shows people the analytics of their own websites, as their OpenRev recorded them. It collects nothing about anyone itself.
```

**Version Release**: **Manually release this version**. You then choose the moment yourself.

## 7. Submit

**Add for Review**, then **Submit for Review**. Apple answers by email. If it asks something, answer under App Review.

When it's approved: **Release This Version**. Then put the app's address into `APP_STORE_URL` in `src/dashboard/pages/Account.tsx`. The dashboard then shows people the app and the code to sign in with.

## Or let GitHub fill it in

The workflow `.github/workflows/store-texts.yml` does parts 2 and 6 for you: name, subtitle, categories, privacy address, copyright, all texts and all pictures. It doesn't do the age rating, price, privacy answers, build or review notes, and it never submits.

It needs a key of its own with the **App Manager** role: [Apple's picture library](https://developer.apple.com/documentation/appstoreconnectapi/understanding-the-app-asset-library) takes no smaller one. Such a key works for all apps of the account, and can also change prices and submit. So for a first version, pasting is the better way. If you update the texts often:

1. App Store Connect, [Users and Access, Integrations](https://appstoreconnect.apple.com/access/integrations/api), Team Keys, **+**. Name `OpenRev texts`, access **App Manager**.
2. GitHub, Settings, Environments, New environment, `app-store-texts`. Deployment branches: only `ios-app`. Required reviewers: yourself.
3. Add the secrets `APP_STORE_CONNECT_KEY`, `APP_STORE_CONNECT_KEY_ID` and `APP_STORE_CONNECT_ISSUER_ID` to that environment.
4. Change the file `apps/ios/AppStore/texts-upload` on `ios-app` and push it. It has one line, a number and what's new. Then approve the run under Actions.

The pictures on the version's page are replaced. Nothing else of yours is deleted.

## Five minutes on a real phone

These are the things a simulator can't show.

1. **Scan the code.** In the dashboard: Account, the phone section, tick the box that lets the device stop tests and turn flags on or off. Scan the code with the app. Your websites appear.
2. **Today.** Compare revenue and visitors with the dashboard. Pull down to refresh.
3. **A sale.** Tap one, and check that the journey is right.
4. **More.** Open Health, Tests and Forms. Turn a flag that nobody uses on and off again, and look at it in the dashboard.
5. **Widget.** Add "Today" to the home screen and to the lock screen. Look again the next morning: it should have the new day.
6. **Siri.** Say "Get my revenue from OpenRev".
7. **Offline.** Turn on airplane mode and open the app. The last figures are there, and it says that they're old.
8. **iPad**, if you have one: open two windows side by side.

## Later versions

Raise `MARKETING_VERSION` in `Config/App.xcconfig`. "What's New" is then required.

**By April 2027: Xcode 27.** From then on, Apple only takes uploads built with the iOS 27 SDK or later. Until then the iOS 26.5 SDK is fine, with a warning. The workflows choose their Mac with `runs-on: macos-26`: move them to one that has Xcode 27, and look at all screens again, because a new SDK can change how they look. Apps built with the iOS 27.1 SDK also need pictures for iPhone Duo.
