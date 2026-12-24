# Notes for the App Review

Paste this into "Notes" under App Review Information. Leave "Sign-in required" off: the demo needs no account.

If you also set up an OpenRev with made-up data for the reviewer, replace the two `<...>` below in App Store Connect, never in this file. Use an account token of a viewer who may see revenue. Without one, delete that section.

```
OpenRev is open-source web analytics (github.com/CrowdLinker/OpenRev). This app shows the reports of an OpenRev that its user already has.

HOW TO TEST WITHOUT AN ACCOUNT
On the first screen, tap "Look around in the demo". All features work in it, offline too: today's figures, all reports, filters, funnels, payments, visitors and widgets. Its websites, people and payments are made up.

HOW TO TEST WITH A REAL OPENREV
On the first screen, tap "Connect your OpenRev" and enter:
Address: <address>
Token: <token>
It has made-up data only, and the token can only read.

WIDGETS
Add the "Today" widget from the home or lock screen. In the demo, open the app once a day so that the widget has today's figures.

SIGNING IN
Users enter the address of their OpenRev and a token they create there, or scan a code it shows (that's what the camera is for). The app creates no accounts, so there's no account to delete in it. Removing an OpenRev in Settings deletes its key and saved reports from the device.

PERSONAL DATA
The app shows people the analytics of their own websites, as their OpenRev recorded them. It collects nothing about anyone itself. All people in the demo are made up.

LOCAL NETWORK
Some people run OpenRev on their own network. iOS asks for the permission only when someone enters such an address. Plain HTTP works for local addresses only.

PAYMENTS
The app sells nothing and links to no purchase. The payments it lists are sales on the user's own website, read-only.
```
