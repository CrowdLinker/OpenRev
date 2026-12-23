# Privacy

## Answers in App Store Connect

**Do you or your third-party partners collect data from this app?** No. The label then says "Data Not Collected".

Why that's right: Apple means data sent off the device to the developer or its partners. This app only reads reports from the OpenRev address a person enters, with that person's key. It has no analytics, ads, crash reporting or other third-party code, and the developer receives nothing from it.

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
> The app shows reports from an OpenRev that you connect. It talks only to that OpenRev, and we receive no data from the app.
>
> **On your device.** The app keeps the key you connect with in the Keychain, and the last reports it loaded so you can read them offline. These can include names and email addresses of your website's visitors and customers, if your OpenRev has them. Both are deleted when you remove the OpenRev from the app.
>
> **Camera.** The app uses the camera only when you scan a code to sign in. It doesn't record or send pictures.
>
> **Tracking.** The app contains no advertising, analytics or tracking.
>
> **Your OpenRev.** What it stores about the visitors of a website is decided by whoever runs it. Ask them about it.
>
> **Contact.** Questions: *(add an address)*
