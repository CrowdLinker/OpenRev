# Submitting to Google Play

Every click in the [Play Console](https://play.google.com/console), in order, with each value ready to paste. Checked against Google's help pages on January 1, 2027. The Play Console changes more often than they do, so a button may have another name or place.

The values come from [texts.json](texts.json). To change one, change it there and run `node apps/android/scripts/store-texts.mjs page`, which puts it in here.

You need the account owner, or somebody with the Admin permission. Step 1 can take days, or weeks without a D-U-N-S number, so begin with it. Nobody sees the app before step 9.

## 1. Your account, once

If you have an account that works, go to [Check an account](#check-an-account). If Google closed yours because nobody used it, you need a new one. Google says that [such a closing doesn't keep you from making another account](https://support.google.com/googleplay/android-developer/answer/9899234). It doesn't say whether the same Google account can do it, so try yours first. The old fee isn't paid back.

### Make a new one

Have these ready. The name and address have to be **exactly the same** everywhere: at Dun & Bradstreet, in the Google payments profile and on the documents.

- **The D-U-N-S number** of the company. [Look it up, or ask for one](https://www.dnb.com/duns/get-a-duns.html). It's free, and a new one can take 30 days or more. Without it there's no organization account.
- **A document that shows the company is registered**, such as its certificate of incorporation. [Google's list](https://support.google.com/googleplay/android-developer/answer/15633622) depends on the country: choose yours at the bottom of that page.
- **A photo ID** of somebody who may act for the company: valid, in color, and a photo of the document itself, not of a copy.
- **A credit or debit card** for 25 US dollars, once. Prepaid cards don't work.
- **An email address on the company's own domain and a phone number that people may see**, and both again for Google, which stay private.
- **The company's website and its public phone number.**

Then, in this order:

1. **The website.** Add it to [Search Console](https://search.google.com/search-console) with the same Google account that you'll use for Google Play. Google then [confirms it by itself](https://support.google.com/googleplay/android-developer/answer/13205715). With another account, the website's owner there gets an email and has to agree. That can be somebody else.
2. **Sign up** at https://play.google.com/console/signup. Accept the agreement and pay. The Google login that signs up owns the account. We found no page that says this can be changed later, so take one that stays with the company.

   If Google sends you back to an old account instead, sign up in a private window with another Google login that belongs to the company. Then invite your usual one: **Users and permissions**, add its email address, **Invite user**, with [Admin (all permissions)](https://support.google.com/googleplay/android-developer/answer/9844686).
3. **Account type: Organization.** It can't be changed later. Only [personal accounts](https://support.google.com/googleplay/android-developer/answer/14151465) from after November 13, 2023 need a closed test with 12 testers for 14 days first. An organization doesn't.
4. **Payments profile:** choose the company's, or make one of the type Organization with the D-U-N-S number.
5. **Documents:** upload what the Play Console's home page asks for. Google says that checking them may take a few days, and writes an email when it's done.
6. **Website:** in **Manage account**, **Account details**, send the request to confirm it. Google [asks this of new organization accounts](https://support.google.com/googleplay/android-developer/answer/10841920) since February 2024.
7. **Phone numbers:** they can be confirmed [only after the documents and the website](https://support.google.com/googleplay/android-developer/answer/10841920). A code comes by text message or call.

**What everybody can see on Google Play afterwards:** the developer name, which you choose, and the company's legal name, address, D-U-N-S number, developer email and developer phone number. In the EU and the UK also whether you're a trader.

Sign in now and then, also after the app is out. Google closes accounts that nobody uses.

### Check an account

Open **Manage account**, **Account details**:

1. **Account type** says Organization. If it says Personal, [read this first](https://support.google.com/googleplay/android-developer/answer/13634885).
2. **Legal name, address and D-U-N-S number** of the company are right.
3. **Contact email and phone** are confirmed, both those for Google and those that Google Play shows.
4. **Nothing is open** on the home page. Without what it asks for, Google may remove the developer profile and its apps.
5. **Trader status.** A company that publishes an app as part of its business is most likely a trader in the EU, but you decide that yourself.

## 2. The privacy policy

Open https://openrev.si/privacy/app without being signed in to anything. It must load and say that it's for the Android app too. Google reads it during the review.

## 3. Create the app

**Home**, **Create app**:

App name:

<!-- name -->

```
OpenRev: Revenue Analytics
```

Package name. **It can never change, and no other app can ever have it:**

```
com.crowdlinker.openrev
```

- Default language: **English (United States)**
- App or game: **App**
- Free or paid: **Free**. A free app can't become a paid one later.
- Contact email:

<!-- supportEmail -->

```
hello@crowdlinker.com
```

- Declarations: read and tick them, and accept the terms of Play App Signing.

**Create app**.

## 4. App content

**Monitor and improve**, **Policy and programs**, **App content**. Each item has a **Start declaration** button. Save each.

**Privacy policy:**

<!-- privacyUrl -->

```
https://openrev.si/privacy/app
```

**Ads:** No, the app contains no ads.

**Sign-in details:** all or some functionality is restricted. Click **+ Add new instructions** twice. Never put the real address and token into the repository.

First instructions. Name:

```
Demo, no account needed
```

Username and password: leave them empty, or write `none` if Google wants something. Any other instructions:

<!-- signInDemo -->

```
No account needed: on the first screen, tap "Look around in the demo". All data is made up, and it works offline too.
Today: revenue, who is online, latest sales. Tap a sale to see that visitor's journey.
Reports, Revenue, Visitors: change the period, drag across a chart.
More (on tablets the sidebar): Health, Speed, Recordings, Heatmaps, Tests, Funnels, Forms and others.
More, Tests, "Shorter sign-up form": you can stop it. The app asks first.
```

Second instructions. Name:

```
With a real OpenRev
```

- Username: the address of an OpenRev with made-up data for the reviewer, such as `https://...`
- Password: `<token>`, which you get separately. It must work from every country, at any time, and not expire.

Any other instructions:

<!-- signInServer -->

```
Don't open the address in a browser: it's for the app only. There is no username.
In the app, tap "Connect your OpenRev". Address: the "username" given here, then Continue. Token: the "password" given here, then Connect.
The app shows reports of an OpenRev (web analytics) its user already has. It creates no accounts. All data is made up. You can stop a test and change the flag.
The camera only scans a code that connects the app.
It sells nothing. The payments are sales on the user's website.
```

If that OpenRev adds sections: a third set, which you get separately.

**Content ratings:** Start. Email: the contact email from above. Category: the one for all other apps, not games or social. Then:

| Google asks about | Answer | Why |
|---|---|---|
| Violence, fear, sexuality, gambling, drugs, crude language | No | it has none |
| Content that isn't in the download, but can be opened in the app | Yes | reports, recordings of the user's own website, and posts from X and Hacker News that link to it |
| Users who talk to each other or share content | No | nobody meets anybody in the app |
| Sharing where somebody is with other users | No | the app doesn't know it |
| Buying digital goods | No | it sells nothing |
| Cash rewards, tokens, a web browser or search engine, news | No | |

If a "Yes" opens further questions, none of that content is violent, sexual or about drugs. Save, Next, **Submit**. The result should be the lowest rating of each country.

**Target audience and content:** only **18 and over**. Don't tick "Restrict Minor Access". It doesn't appeal to children.

**Data safety:** the answers are in [data-safety.md](data-safety.md), in Google's order, each with the reason.

**Advertising ID:** No, the app doesn't use one.

**Government apps:** No.

**Financial features:** My app doesn't provide any financial features. It shows sales, and moves no money.

**App-level trader status and Terms of Service:** yes, a trader, if you said so for the account. Leave the field for terms of service empty: the app has none of its own.

**Health apps:** My app doesn't have any health features. "Health" in the app is about a website.

**News apps:** No.

Google may ask more once the bundle is uploaded. The app has no permission that needs a form of its own: it asks only for the camera.

## 5. Store settings

**Grow users**, **Store presence**, **Store settings**:

- App or game: App. Category: **Business**.
- Tags: **Manage tags**, then those that fit best, such as analytics. None is fine too.
- Contact details. Email:

<!-- supportEmail -->

```
hello@crowdlinker.com
```

Website:

<!-- website -->

```
https://openrev.si
```

Phone: leave it empty.

- External marketing: as you like.

## 6. The listing

**Grow users**, **Store presence**, **Store listings** or **Main store listing**, the default one.

App name:

<!-- name -->

```
OpenRev: Revenue Analytics
```

Short description:

<!-- shortDescription -->

```
See what makes you money: visitors, sales and where each one came from.
```

Full description:

<!-- description -->

```
OpenRev shows which channels, pages and campaigns actually bring in money. This app puts your OpenRev on your phone and tablet.

HOW IS TODAY GOING?
Open the app and you know: revenue, visitors, conversion and revenue per visitor, next to yesterday at the same time. See who's on your website right now, and the latest sales with where each one came from. If something needs you, such as a website that's down, it comes first.

WHAT EARNS MONEY
• Revenue by channel, source, campaign, page and country, with ads told apart from other visits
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

ON YOUR HOME SCREEN
A widget shows a website's day, in any size. Hold the app's icon to jump straight to a website, or to find a visitor.

MADE FOR TABLETS TOO
A sidebar with all your websites, reports side by side, and keyboard shortcuts.

CONNECT IN A MINUTE
Scan the code your OpenRev shows under Account, or type its address and a token. The app shows your reports. Owners and admins who allow it can also stop an A/B test, and turn a feature flag on or off.

ALL YOUR WEBSITES
Connect more than one OpenRev and switch between websites with a tap. Every website keeps its own currency and time zone.

PRIVATE BY DESIGN
The app sends your data only to your OpenRev. When you watch a recording, the recorded page's pictures, styles and fonts load from that website and the services it uses. No tracking, no ads, no analytics in the app. Your key is encrypted on this device. What your account can't see, such as revenue, the app doesn't show.

NO OPENREV YET?
Choose the demo and look around. It works without an account and without a connection.

The app needs OpenRev 0.2.0 or later. Some reports need a newer one: with OpenRev 0.6.0 you see them all.
```

**Pictures.** All are in [screenshots](screenshots). Keep the order of their numbers. Each has a field for alternative text, which people hear who can't see it: the texts are [below](#texts-for-the-pictures).

| Field | Files |
|---|---|
| App icon | `icon-512.png` |
| Feature graphic | `feature-1024x500.jpg` |
| Phone screenshots | the eight that start with `phone-` |
| 7-inch tablet screenshots | the seven that start with `tablet-` |
| 10-inch tablet screenshots | the same seven again |
| Video, Chromebook, foldables, others | nothing |

**Save**.

## 7. The bundle, for testers first

Get `OpenRev.aab` as [release.md](release.md) says. Then:

1. **Test and release**, **Testing**, **Internal testing**. Under **Testers**, create a list with your own Google address, tick it and save.
2. **Create new release**. If it asks for the signing key, keep the one that Google makes.
3. **Upload**: `OpenRev.aab`. The release name fills itself in.
4. Release notes:

<!-- releaseNotes -->

```
The first version. Tell us what you miss: hello@crowdlinker.com
```

5. **Next**. Warnings are fine, errors are not: note the whole text and stop. Then **Save and publish**, or **Start rollout to Internal testing**.
6. On your phone, open the link under **Testers**, **How testers join your test**, accept, and install the app from Google Play.
7. Do the [five minutes on a real phone](#five-minutes-on-a-real-phone).

## 8. Countries

**Test and release**, **Production**, **Countries / regions**, **Add countries / regions**: all of them, unless you have a reason not to.

## 9. Submit

1. **Publishing overview**: turn on **Managed publishing**. Google then reviews the app, and you choose the moment it appears.
2. **Test and release**, **Production**, **Create new release**, **Add from library**: the bundle you tested. The release notes from above. **Next**, **Save**.
3. **Publishing overview**: look over what's listed, then **Send for review**. This is the click that submits.

It takes up to seven days, sometimes longer. Google answers by email. If it asks something, or refuses the app, keep the whole text: it says what to change.

When it's approved: **Publishing overview**, **Publish changes**. Then put the app's address into the dashboard's account page (`src/dashboard/pages/Account.tsx`), next to the App Store's:

```
https://play.google.com/store/apps/details?id=com.crowdlinker.openrev
```

## Five minutes on a real phone

An emulator can't show these.

1. **Scan the code.** In the dashboard: Account, the phone section, tick both boxes. Scan the code with the app. Your websites appear.
2. **Today.** Compare revenue and visitors with the dashboard. Pull down to refresh.
3. **Recordings.** More, Recordings: play one to its end, also faster, and zoom with two fingers. Go to the home screen and come back after a minute: it's paused where it was. The list of recent apps doesn't show it.
4. **Heatmaps.** Zoom in and out, and move around. The dots stay on what was clicked.
5. **Tests.** Turn a flag that nobody uses on and off again, and look at it in the dashboard.
6. **Widget.** Put it on the home screen. Look again the next morning: it should have the new day.
7. **Offline.** Turn on airplane mode and open the app. The last figures are there, and it says that they're old.
8. **TalkBack.** Turn it on, scroll through Today, and check that it reads what's on the screen. Then open a heatmap and switch to Computers and back to Phones: it should still read the buttons below the page, such as "Scrolling". Do this with a few heatmaps. If one of them is silent, go back and open it again: that's a [known limit](release.md#known-limit-some-heatmaps-are-silent-for-talkback).

## Later versions

Raise `versionName` in `app/build.gradle.kts`, get a new bundle, and create a release with new notes. Every August Google asks for a newer target API level. 36 is enough until then. For 37, read "Later" in the [README](../README.md).

## Texts for the pictures

<!-- alt -->

```
feature-1024x500.jpg
See what makes you money: the app's Today and A/B test screens.

phone-1-today.jpg
Today: revenue so far next to yesterday, visitors, conversion and sign-ups.

phone-2-journey.jpg
One customer's journey, from the page they came to first to the payment.

phone-3-test.jpg
An A/B test that the new version won, with both versions' figures.

phone-4-recording.jpg
The recording of a visit to a sign-up page, with a timeline and a pause button.

phone-5-revenue.jpg
Revenue of the last 30 days as a chart, with new sales, renewals and refunds.

phone-6-profit.jpg
Profit: what each advertising channel cost and what it earned.

phone-7-visitors.jpg
Who is on the website right now, on a world map and as a list.

phone-8-health.jpg
Problems of a website, the worst first, each with what to do about it.

tablet-1-today.jpg
Today on a tablet: revenue, latest sales, sources and pages side by side.

tablet-2-journey.jpg
One customer's details next to their journey to the payment.

tablet-3-test.jpg
An A/B test with both versions side by side, and the winner marked.

tablet-5-revenue.jpg
Revenue, profit and monthly recurring revenue side by side.

tablet-6-profit.jpg
Profit by channel, with costs and return.

tablet-7-visitors.jpg
Visitors who are online, on a large world map.

tablet-8-health.jpg
Problems of a website and its uptime.
```
