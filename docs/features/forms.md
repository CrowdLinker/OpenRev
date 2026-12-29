# Forms

A form asks your visitors a question on your website, such as "How did you hear about us?". The report shows each answer next to what these people paid. Everyone who uses OpenRev has forms, and your website's code stays as it is.

Clicks can't tell you everything. Someone hears about you in a podcast, searches for your name a week later and buys: the report says "Google". The answer says "Podcast".

## Make a form

1. Open **Forms** and pick one to start with, or start empty.
2. Change the questions, the look, and when and where it opens. The preview shows what visitors will see.
3. Choose **Go live**. Visitors get it within two minutes.

A form can have up to 10 questions: pick one, pick several, stars, a score from 0 to 10, or text. One question gets the most answers.

Don't ask for health, religion, passwords or card numbers. What people write is stored as it is.

### What opens it

| Opens | Good to know |
| --- | --- |
| After some seconds | Counted from when the page opens. |
| Down the page | At the percentage you set. |
| When someone leaves | When the mouse goes over the top of the page. Phones have no such sign, so it doesn't open there. |
| With a click | On a button or link of yours, by its CSS selector. |
| From your code | `openrev("showForm", "FORM_ID")` |

- At most one form opens by itself on a page, and none while someone is typing.
- It's shown again until someone answers or closes it, one time only, or in every visit. That's your choice.
- Visitors with Do Not Track or Global Privacy Control only get a form they click for.
- A page without a live form loads nothing more. With one, a file of at most 6 KB is loaded.

If you load OpenRev through [a proxy of your own](../tracking/proxy.md), it also has to forward `/js/script.forms.js` and `/api/forms`.

## Read the results

- **People:** everyone counts once, with their latest answer.
- **Customers:** how many of them ever paid.
- **Bought after:** how many bought something after they answered. Renewals don't count.
- **Revenue:** everything these people ever paid, less refunds, in your website's currency. As in the other reports, it only has payments that OpenRev could [link to a visitor](../revenue/README.md).

Someone who picks two options is in both rows, so the rows can add up to more than the total.

With fewer than 30 people, the page says that it's too early to compare. A few answers more or less can turn the order around.

An answer never changes the source that OpenRev measured.

**Single answers** has every answer with its page and source. You can delete one, or all from a time range after a wave of spam. **CSV** saves them as a file.

### Without cookies

With [cookieless tracking](../tracking/privacy-and-cookies.md), OpenRev knows someone for one day only. The same person can be asked, and counted, again on another day. A purchase on a later day isn't linked to the answer.

## Who sees what

| | Results | Single answers and text | Change and delete |
| --- | --- | --- | --- |
| Owners and admins | Yes | Yes | Yes |
| Viewers | Yes | Only if you turn it on in **Settings** | No |
| Share links | No | No | No |

Members who [can't see revenue](team-and-sharing.md) get no revenue, no customers and no "Bought after". If a form is only for buyers, the number of answers is a number of customers. They then get percentages only, and no single answers.

## Privacy

- **Written answers are deleted after 12 months.** What people picked stays. You can change the months in **Settings**; 0 keeps the text.
- [Erasing a person](dashboard.md#erasing-a-person) deletes what they answered. If someone else wrote their email in an answer, that text is deleted too.
- Resetting or deleting the website deletes all answers. So does `RETENTION_DAYS`, for answers older than that.
- Questions and answers are never in [session replays](session-replay.md) or [heatmaps](heatmaps.md).
- A form remembers in the browser that it was shown or answered. [What's stored, and when](../tracking/privacy-and-cookies.md).

## Spam

Anyone can send answers to a public form. OpenRev only takes an answer from a real visit to your website, limits how many come from one address, and stops at 2,000 answers a day for all your forms. You can change that in **Settings**.

Deleting spam doesn't make room on the same day. If real answers are refused, raise the limit.
