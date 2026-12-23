# Shared SDK test cases

`cases.json` describes what an app does and what OpenRev must receive. The React Native, Swift and Kotlin SDKs each run
every case, so they can't drift apart: change a behaviour here first, then in all three.

| SDK | Runner |
| --- | --- |
| React Native | `tests/sdk-cases.test.ts` (`npm test`) |
| Swift | `packages/swift/Tests/OpenRevTests/SharedCases.swift` (`swift test`) |
| Kotlin | `packages/android/openrev/src/test/.../SharedCasesTest.kt` (`./gradlew test`) |

Every case starts on a new install of `com.example.app` with a virtual clock, and runs its `steps` in order:

| Step | What happens |
| --- | --- |
| `["screen", name]`, `["track", name, props]`, `["identify", user]`, `["payment", hint]`, `["optOut", bool]` | The SDK call |
| `["link", url]`, `["installReferrer", text]` | A link opens the app, or Google Play hands over the referrer |
| `["launchURL", url]` | Only as the first step, or right after `restart`: the link that launched the app |
| `["wait", ms]` | Time passes |
| `["background"]`, `["foreground"]` | The app leaves the screen, or comes back. iOS also reports coming back after Control Center, without having left |
| `["restart"]` | Android or iOS kills the app, and the user opens it again |
| `["network", mode]` | `ok`, `offline` (nothing gets through), `lost` (the event arrives, the answer doesn't), `html` (a Wi-Fi sign-in page answers), or an HTTP status such as `503` |
| `["poison", name, status]` | From now on the goal `name` gets an error page with this `status`, or `500` |

`expect` lists the events OpenRev counts, in order, as `"<visitor> <session> <type> <href without app://com.example.app>"`,
or as `[that, fields]` to check other fields too. `v1`, `v2`… are the visitor ids the SDK made and `s1`, `s2`… its
session ids, numbered as they appear; ids from links are written as they are. The fake server counts an event `id` once,
as OpenRev does. `skip` names the SDKs a case doesn't apply to, and why.
