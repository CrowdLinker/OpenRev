# Forms in your app

Your app can show a [form](../features/forms.md) from your dashboard, for example after a purchase: "How did you hear about us?". The answers are in the same results as those of your website's forms, with the customers and the revenue behind each one.

It needs OpenRev 0.7.0, and one of these: version 0.5.0 of the SDK for React Native and Expo, version 0.7.0 of the Swift package, or version 0.3.0 of the Android library.

## Make the form

1. Make it in OpenRev under **Forms**. Under **When and where**, choose **In your app**. You see this choice when your website has an app under **Settings → Tracking code → Mobile apps**.
2. Copy the form's id from there, and click **Go live**.

Changes need no new version of your app: it gets the form from OpenRev each time. It can take a minute or two.

## React Native and Expo

Render `OpenRevForm` when you want to ask, and take it away in `onDone`:

```tsx
import { OpenRevForm } from "openrev-react-native";

const [asking, setAsking] = useState(false);

<Button title="Give feedback" onPress={() => setAsking(true)} />
{asking && <OpenRevForm id="FORM_ID" onDone={() => setAsking(false)} />}
```

The form opens in a sheet at the bottom, light or dark like the phone. `onDone` says what happened:

| Result | Meaning |
| --- | --- |
| `answered` | They got to the end |
| `closed` | They closed it. What they answered until then is sent |
| `already-answered` | They answered it before, so nothing was shown |
| `unavailable` | Nothing was shown: the form isn't live, there's no network, or they opted out |

### Draw it yourself

`getForm` gives you the questions, and `sendAnswers` takes the answers:

```tsx
const form = await OpenRev.getForm("FORM_ID"); // null if there is nothing to ask
if (form) {
  // Your own screen shows form.questions[0].title and its options. This one is a choice.
  await OpenRev.sendAnswers(form.id, [{ q: form.questions[0].id, choices: [form.questions[0].options[0].id] }]);
}
```

- `getForm` counts the form as shown, so call it when you are about to show it.
- An answer has the question's id as `q`. Beside it, a choice has `choices` with the ids of the options, stars (1 to 5) and scores (0 to 10) have `score`, and a text has `text`. For **Other**, the choice is `"other"`, and its text goes in `text`.
- For someone who stopped halfway, add `{ completed: false }` as the third argument.
- `sendAnswers` gives `false` if the answers weren't taken, for example because they answered before.

## iPhone, iPad and Mac

Set `asking` to true when you want to ask. It goes back to false by itself:

```swift
@State private var asking = false

Button("Give feedback") { asking = true }
    .openRevForm("FORM_ID", isPresented: $asking) { result in
        // .answered, .closed, .alreadyAnswered or .unavailable, as in the table above
    }
```

In an app without SwiftUI: `OpenRev.showForm("FORM_ID", from: viewController)`.

To draw it yourself:

```swift
if let form = await OpenRev.getForm("FORM_ID") {
    // Your own view shows form.questions[0].title and its options. This one is a choice.
    let question = form.questions[0]
    await OpenRev.sendAnswers(form.id, [.choices(question.id, [question.options[0].id])])
}
```

An answer is `.choices(question, [option])`, `.score(question, 4)` or `.text(question, "Dark mode")`. For someone who stopped halfway, add `completed: false`. The [rest](#draw-it-yourself) works as in React Native.

## Android

Call this on the main thread, with the activity that is open:

```kotlin
OpenRev.showForm(this, "FORM_ID") { result ->
    // ANSWERED, CLOSED, ALREADY_ANSWERED or UNAVAILABLE, as in the table above
}
```

In Compose, `LocalActivity.current` is the activity. When someone turns the phone, the form stays open, with everything they picked and wrote.

To draw it yourself, in a coroutine:

```kotlin
val form = OpenRev.getForm("FORM_ID")
if (form != null) {
    // Your own screen shows form.questions[0].title and its options. This one is a choice.
    val question = form.questions[0]
    OpenRev.sendAnswers(form.id, listOf(FormAnswer.choices(question.id, listOf(question.options[0].id))))
}
```

An answer is `FormAnswer.choices(question, options)`, `FormAnswer.score(question, 4)` or `FormAnswer.text(question, "Dark mode")`. For someone who stopped halfway, add `completed = false`. The [rest](#draw-it-yourself) works as in React Native.

## Good to know

- **A form never opens by itself.** Your code decides when to ask. That's also true for someone with a tracking choice on their phone: after `optOut`, no form opens. One that was just opening may still appear, but nothing is counted or sent.
- **Once per person.** After an answer, the form doesn't open again. With **One per visit**, it can be answered again after half an hour without the app. What someone left halfway, they can finish in the same visit.
- **Without a network, no form opens.** An answer given while the network is gone waits on the phone, and is sent later. OpenRev takes it up to a day after the visit.
- **Right after the app was away for half an hour,** a form begins a new visit, with the screen it's on.

## Privacy

An app that shows no form sends and stores nothing for forms. One that does sends what people pick and write, with the visitor id, and keeps on the phone which forms were answered. Opting out deletes that, and the answers that weren't sent yet.

Add this to the privacy details of your app in the stores:

| Store | Data type |
| --- | --- |
| App Store | User Content → Other User Content, for Analytics. Linked to the user if you use `identify`, or if your app knows in another way who it is |
| Google Play | App activity → Other user-generated content, collected, for Analytics |

If you ask for something more personal, such as an email address, name that too.
