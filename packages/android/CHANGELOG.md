# Changelog of openrev-android

## 0.2.0

New, and for OpenRev 0.6.0 and later:

- **A/B tests and feature flags:** `OpenRev.version("key")` gives the version of a test, `OpenRev.seen("key")` counts who
  sees it, and `OpenRev.isOn("key")` says whether a flag is on. `OpenRev.testsReady` waits for the first answer, a second
  at most, and `OpenRev.onTestsChange` tells you when something changes. See the
  [guide](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/tests-in-apps.md). An app that uses none of them
  sends and stores the same as before.
