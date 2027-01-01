# A/B tests and feature flags in your app

Your app's own code can show the versions of an [A/B test](../features/tests.md), or what a feature flag turns on. Someone gets the same version in the app as on your website, as long as [a link brought them over](mobile-apps.md#from-the-website-to-the-app).

It needs OpenRev 0.6.0, and version 0.4.0 of the SDK for React Native and Expo or 0.6.0 of the Swift package.

## Make the test

Make it in OpenRev under **Tests**, like one for a website. Two things are different:

- **Pages:** enter the screen, as in the **Pages** report, such as `/Paywall`. Always fill it in: a test without pages counts as one on every page, and then no other test can start. It doesn't decide who gets the test, because your code already says where it is.
- **What it changes:** leave that out. A text that OpenRev changes on a page of your website stays as it is in your app.

Then copy the test's key from its page.

## React Native and Expo

Wait for OpenRev's answer once, before the first screen that has a test. It takes a second at most. When the app was used before, the last answer is on the device and there's hardly a wait.

```tsx
import OpenRev from "openrev-react-native";

OpenRev.init({ host: "https://analytics.example.com", websiteId: "your-website-id", appId: "com.example.app" });

export default function App() {
  const [ready, setReady] = useState(false);
  useEffect(() => void OpenRev.testsReady().then(() => setReady(true)), []);
  if (!ready) return null; // or your splash screen
  return <Navigation />;
}
```

A test that's asked for before that shows the original until the app is started again, so nobody sees it change.

In a component:

```tsx
import { useFlag, useTest } from "openrev-react-native";

function Paywall() {
  const version = useTest("paywall-headline"); // whoever gets to see this component counts
  return <Text>{version === "new" ? "Read as much as you like" : "Subscribe"}</Text>;
}

function Library() {
  const newSearch = useFlag("new-search"); // true or false, and up to date
  return newSearch ? <NewSearch /> : <Search />;
}
```

**Use `useTest` in the component that differs, for both versions.** If it's in a part that's there all the time, people count who never saw the difference.

Everywhere else:

| Call | What it does |
| --- | --- |
| `OpenRev.version("paywall-headline")` | The version's name: `"original"` or `"new"` |
| `OpenRev.on("new-search")` | `true` if the flag is on, or if they get the new version of a test |
| `OpenRev.seen("paywall-headline")` | They see it now, whichever version. Call it where it's shown. Someone counts once |
| `await OpenRev.testsReady()` | Waits for the first answer, a second at most. Another limit: `testsReady(300)` |
| `OpenRev.onTestsChange(listener)` | Calls back when something may have changed. Gives a function that ends it |

`version` and `on` answer at once and never throw. A screen must be recorded too (`OpenRev.screen` or the navigation), because someone only counts in a visit that OpenRev knows.

## iPhone, iPad and Mac (Swift)

Wait for OpenRev's answer once, before the first screen that has a test:

```swift
import OpenRev
import SwiftUI

struct RootView: View {
    @State private var ready = false

    var body: some View {
        Group {
            if ready { ContentView() } else { ProgressView() }
        }
        .task {
            await OpenRev.testsReady()  // a second at most, and hardly a wait after the first launch
            ready = true
        }
    }
}
```

Then show the version, and count who sees it:

```swift
struct Paywall: View {
    var body: some View {
        Text(OpenRev.version(of: "paywall-headline") == "new" ? "Read as much as you like" : "Subscribe")
            .openRevSeen("paywall-headline")  // on the part that differs, for both versions
    }
}

struct Library: View {
    @OpenRevFlag("new-search") private var newSearch  // true or false, and up to date

    var body: some View {
        if newSearch { NewSearch() } else { Search() }
    }
}
```

In UIKit and AppKit:

| Call | What it does |
| --- | --- |
| `OpenRev.version(of: "paywall-headline")` | The version's name: `"original"` or `"new"` |
| `OpenRev.isOn("new-search")` | `true` if the flag is on, or if they get the new version of a test |
| `OpenRev.seen("paywall-headline")` | They see it now, whichever version. Call it in `viewDidAppear`. Someone counts once |
| `await OpenRev.testsReady()` | Waits for the first answer, a second at most. Another limit: `testsReady(within: 0.3)` |
| `OpenRev.testsChanged` | The name of a notification, sent on the main thread when something may have changed |

Record the screen too (`openRevScreen` or `OpenRev.screen`), because someone only counts in a visit that OpenRev knows.

## See a version yourself

The test's page has a link for each version. Take the part that starts with `openrev_test=` and put it on a link that opens your app:

```text
myapp://open?openrev_test=paywall-headline:new
```

In React Native, the link reaches the SDK by itself. In Swift, hand it over with [`OpenRev.handleURL`](ios-and-mac.md#from-the-website-to-the-app). The app shows that version until it's closed, and you don't count. It works for drafts too.

## Good to know

- **A version stays while the app is open,** also when you stop the test. People get the original at the next start, or when they come back after half an hour. If you want to be able to turn something off right away, use a flag.
- **A flag that you turn off** is off in an open app after about 4 minutes at most, or when someone comes back to the app.
- **Without a network,** the last answer stays in use until the test's end. If there never was one, everybody gets the original and nobody counts.
- **Someone who opted out** gets the original and doesn't count. A flag that's on for everybody is on for them too.
- **With [cookieless mode](privacy-and-cookies.md)** on, a version holds for one visit.
- **What's sent:** the app asks OpenRev for the website's tests, and that request names nobody. When someone sees a test, the app sends its key and version with the visitor's id. That's product interaction, which your [App Store and Google Play answers](mobile-apps.md#privacy) already name. The list of tests is kept on the device.
- **An app that doesn't use tests** never asks for them.
- **A flag is no secret.** The keys of all running tests and flags are in the answer, and anyone can ask for it.
