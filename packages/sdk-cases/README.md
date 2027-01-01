# Shared SDK test cases

`cases.json` describes what an app does and what OpenRev must receive, `tests.json` does the same for A/B tests and feature
flags, and `forms.json` for forms. The React Native, Swift and Kotlin SDKs each run every case, so they can't drift apart: change a behaviour
here first, then in all three.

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
| `["poison", name, status]` | From now on the goal `name`, or each event of that type, gets an error page with this `status`, or `500` |

`expect` lists the events OpenRev counts, in order, as `"<visitor> <session> <type> <href without app://com.example.app>"`,
or as `[that, fields]` to check other fields too. `v1`, `v2`… are the visitor ids the SDK made and `s1`, `s2`… its
session ids, numbered as they appear; ids from links are written as they are. The fake server counts an event `id` once,
as OpenRev does, except for `shown`, which OpenRev counts each time. `skip` names the SDKs a case doesn't apply to, and why.

## A/B tests and feature flags

`places` in `tests.json` says which place from 0 to 9,999 a visitor has in a test. `npm test` compares them with the
server's own (`src/shared/tests.ts`), so a visitor gets the same version everywhere. `cases` have these steps too:

| Step | What happens |
| --- | --- |
| `["tests", list, visits]` | What `/api/tests` answers from now on. `endsIn` becomes `until`, that many milliseconds from now. With `visits`, versions hold for a visit |
| `["draft", secret, test]` | A test that only a preview with this secret gets |
| `["testsReady"]` | The app waits for the first answer, a second at most |
| `["version", key, expected]`, `["on", key, expected]` | The SDK call, and what it must answer |
| `["seen", key]` | The person sees the test |

`asked` is how often the SDK must have asked for the list, here or for forms. `versionOf` checks that the last event's version is the one of
its visit.

## Forms

`answers` in `forms.json` says which answer comes from what someone picked and wrote, and `options` what a question offers.
`cases` have these steps too:

| Step | What happens |
| --- | --- |
| `["forms", list]` | What `/api/forms` answers from now on |
| `["showForm", id, expected]` | The app asks for the form: `shown`, or why not: `answered` or `unavailable` |
| `["dropForm", id]` | The app asks for the form, but its screen is gone before the answer, so it never opens |
| `["answer", id, answers, how]` | Somebody answers. `how`: `halfway` if they closed it before the end, `refused` if the SDK must not take it, `fast` if the app waits a second for it |
