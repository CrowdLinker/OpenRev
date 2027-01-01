# Changelog of openrev-android

## 0.3.0, not released yet

New, and for OpenRev 0.7.0 and later:

- **Forms:** `OpenRev.showForm(activity, "FORM_ID")` asks people a question in a sheet, when your code says so. With
  `OpenRev.getForm` and `OpenRev.sendAnswers` you draw it yourself. See the
  [guide](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/forms-in-apps.md). An app that shows no form
  sends and stores the same as before.

## 0.2.0

New, and for OpenRev 0.6.0 and later:

- **A/B tests and feature flags:** `OpenRev.version("key")` gives the version of a test, `OpenRev.seen("key")` counts who
  sees it, and `OpenRev.isOn("key")` says whether a flag is on. `OpenRev.testsReady` waits for the first answer, a second
  at most, and `OpenRev.onTestsChange` tells you when something changes. See the
  [guide](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/tests-in-apps.md). An app that uses none of them
  sends and stores the same as before.
