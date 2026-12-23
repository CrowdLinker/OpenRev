# Privacy

## Answers in App Store Connect

**Do you or your third-party partners collect data from this app?** Likely "No"; the label then says "Data Not Collected".

**The owner of the Apple account decides this one.** By [Apple's definition](https://developer.apple.com/app-store/app-privacy-details/), "collect" means sending data off the device in a way that lets you or your partners access it for longer than it takes to answer the request.

- For "No": the app has no analytics, ads, crash reporting or other third-party code, and no address built into it. It reads reports from the OpenRev address a person enters, with that person's key, and sends nothing to anyone else.
- To consider: if you run the OpenRev that someone connects to, your server receives their requests. What it keeps of them, for example in logs, and for how long, decides whether that counts.

Check this again if the app ever gets push notifications, crash reports, or any address built into it.

| What the app does | Where |
|---|---|
| keeps the key | the device's Keychain, not in backups or iCloud |
| keeps the last answers, for offline use | the app's caches, not in backups; deleted when the OpenRev is removed |
| uses the camera | only to scan the code that signs in; nothing is recorded |
| uses the local network | only when the OpenRev's address is on it |
| loads icons of websites | through that OpenRev, never from the websites |

`PrivacyInfo.xcprivacy` declares the two system interfaces the app uses that need a reason: its own settings (CA92.1) and the dates of its own files (C617.1).

## Policy to publish

App Store Connect needs a public page. This text fits the app as it is:

> **Privacy policy of the OpenRev app for iPhone and iPad**
>
> The app shows reports from an OpenRev that you connect. It talks only to that OpenRev, and sends nothing to anyone else. It contains no advertising, analytics or tracking.
>
> **On your device.** The app keeps the key you connect with in the Keychain, and the last reports it loaded so you can read them offline. These can include names and email addresses of a website's visitors and customers. Both are deleted when you remove the OpenRev from the app.
>
> **Your OpenRev.** Whoever runs that OpenRev receives what any server receives: your requests, your IP address, and, if you sign in with a code, whether it's an iPhone or an iPad. Their privacy policy covers that.
>
> **Camera.** The app uses the camera only when you scan a code to sign in. It doesn't record or send pictures.
>
> **Contact.** hello@crowdlinker.com
