# A/B tests and feature flags

An A/B test shows half of your visitors a new version of a page. After a few weeks, you know which version brings more buyers. A feature flag turns something on for a share of your visitors, and for everyone once it works. Both are under **Tests**.

![A test that's over: the new version won](../assets/screenshots/test-result.png)

## Make a test

1. Choose **New test**. Say what's different, and on which pages.
2. Pick **what decides**: purchases, or one of your goals.
3. Read **Can this website test that?** It uses the last four weeks of that goal on that page, and says how many weeks the test needs. If it says "Too long", look for a bigger change, or for something that more people do, such as a signup.
4. Save it as a draft. Two links show you each version. Visitors don't see a draft.
5. Choose **Start**. The owners of the website get an email.

![The form for a new test](../assets/screenshots/test-new.png)

A test runs 2 to 8 whole weeks, because weekdays differ. You set the length before it starts, and nothing about a running test can change. Only one test can run on a page: two would disturb each other. Pages that you leave out are left out in every spelling, so `/checkout` leaves out `/Checkout/` too.

### Show the versions in your code

OpenRev can change texts and pictures on your page by itself. For anything else, your own code asks which version a visitor gets: [on a server, in Next.js, at the edge or in the browser](../tracking/tests-in-code.md), or [in your app](../tracking/tests-in-apps.md).

### Pick something that people do within a week

Safari often forgets a website's visitors after 7 days, and after one day when they come from some ads. Someone who comes back later counts as a new visitor and may see the other version. A real difference then looks smaller than it is, never larger. So a signup is a safer choice than a purchase that people think about for weeks.

On a website [without cookies](../tracking/privacy-and-cookies.md), a version holds for one visit only. Whoever comes back may see the other one. Test what people decide in one visit.

## Change the page without a developer

You can change texts and pictures, hide or show a part, or send visitors to a second page. It works on any website where you can add code to the head, such as one made with Webflow, Framer, WordPress or Shopify, and also on websites made with React or Vue. The draft's page takes you through it:

1. **Add the line.** Copy it from **Changes on the page** and put it in the head of your website, right after OpenRev's tracking script. The line names the pages of your tests. When you add a test on another page, copy it again and replace the old one.
2. **Choose "Open the page".** Your own page opens with a bar at the bottom. Click a text or a picture and say what should be there. To close a cookie banner or open a menu, choose **Use the page** first.
3. **Look at it in both sizes.** **Phone** and **Laptop** open the new version in a window of that size, and check for 5 seconds that the change is there and stays.
4. **Go back and start.** The draft's page shows everything that's saved: the old and the new text, the picture's address, and where it is. A test only starts with what you've seen there.

Everything you enter is text. OpenRev never puts code or HTML on your website, so nobody can do that with a stolen login either. That's why a new text can't have characters that some websites read as code, such as `{`, `}`, `[[` or `<b>`. If you need them, use a second page.

There's one exception: websites made with Vue or AngularJS can pick their own signs for code. OpenRev refuses the usual ones, but it can't know unusual ones, such as `//`. If your developer picked such signs, and the page's own HTML is the template, someone with a stolen login could run code there. Then don't use tests in the browser on that website.

### What it costs

On the pages of a test, the browser waits until it knows the version, for half a second at most. Otherwise, visitors would see the old text for a moment. The answer is kept for a minute, so the next page hardly waits. Other pages don't wait.

If it takes longer, the visitor sees the original and doesn't count. The test's page shows how often that happened. If OpenRev can't be reached, or a browser blocks it, everyone sees the original.

When you have no more tests like this, take the line out.

### What it can't do

- **Parts in a frame,** such as an embedded video or a booking form, and parts made with web components (shadow DOM).
- **A text that the page keeps changing itself,** such as a countdown. The check says that the change didn't stay.
- **Headlines that a script animates,** for example letter by letter. On websites made with React or Vue, the old text can come back, and the check doesn't always see it. Use a second page for these, or change another part.
- **Pages with a strict content policy** need the line's address in it, and its nonce if the policy asks for one. Ask your developer.
- **It hasn't been tried on a real iPhone yet.** It's tested with the engines of Chrome, Safari and Firefox.

On a website made with Vue, the browser's console may say once that the page "contains mismatches". Visitors don't notice.

For anything larger, use a second page. Give it a canonical link to the first one, so that search engines don't show both.

## While it runs

The page shows how many visitors saw each version, and how many bought in both together. It doesn't say which version is ahead. In the first days, one version is nearly always ahead by chance. Whoever stops on a good day picks a winner that isn't one.

That's also why "it looks like it's winning" is no reason to stop. A test that someone stops early has no result.

**If the new version does much worse,** the test stops by itself. OpenRev looks once a day, from day 7. Everyone gets the original again, and the owners get an email. That's a precaution, not a result. To go on, make a new test. One case is different: the new version also has far more visitors than chance explains, or the test counts a goal and either version has. Then the numbers may be made up. So the test goes on, and the owners get an email.

### When the new version is a page of its own

A test can send the visitors of the new version to a second page, such as from `/pricing` to `/pricing-b`. OpenRev makes sure that nobody ends up at an error:

- **Before it starts,** OpenRev opens the second page once. If the page doesn't exist, shows an error or leads somewhere else, the test doesn't start.
- **While it runs,** OpenRev opens it once an hour, and right away when three visitors get an error there within an hour. If the page is gone twice, at least 5 minutes apart, the test stops. So a short outage, such as during an update of your website, doesn't end it. Everyone gets the original again, and the owners get an email. That test has no result.
- **No other test can use that page,** neither as its own nor as its second page.

OpenRev looks at the address where most visitors saw the first page. It opens the second page also when your robots.txt keeps search engines away from it, because you named that page yourself. When your whole website is down, the test goes on. If the test doesn't start because OpenRev looks at an old or unused subdomain, exclude that one under **Hostnames** in the website's [exclusions](../tracking/exclusions.md).

**When OpenRev can't tell,** the test's page says so. A firewall may turn it away, or this server never opens websites ([`SITE_CHECKS=off`](../self-hosting/configuration.md)). Then OpenRev only knows what visitors report. When three of them get an error within an hour while other pages work, the owners get an email, at most one a day. The test goes on, because anyone can send OpenRev made-up visits. Look at the page yourself, and stop the test if it's broken.

The same look comes before the new version is shown to everyone, and goes on for as long as it is. Until you've built the new page in and stopped that, no new test can run on either of the two pages.

### Tests by an assistant

An [assistant](../guides/assistants.md#let-an-assistant-run-ab-tests) can make and start tests too, if you allow it when you connect it. You choose the pages, how many at a time, and for how long. The list says which tests an assistant started, and one button stops them all.

## The result

A day after the end, OpenRev decides once:

| The page says | It means |
| --- | --- |
| The new version won | More visitors bought, and chance doesn't explain it. Build the change into your website |
| The original won | Fewer bought with the new version. Keep what you have |
| No winner | The difference could be chance. Keep the version you like |
| Too few to tell | There weren't enough buyers in both versions |
| Don't trust this result | Something went wrong while it ran. The page says what, and what to check |

How it counts:

- **The share of visitors who bought decides.** With two versions that are the same, a test names a winner in at most 5% of cases.
- **Money can take a winner away, but never make one.** A few large orders can turn it around. If more people buy the new version but each visitor clearly brings less, there's no winner.
- **Only new sales after a visitor saw the test count.** Renewals don't.
- **Refunds come off for 30 days.** Until then the page says the result is early. Refunds can take a winner away, but not make one.
- **Everyone counts once,** in the version they saw first. If a sale is matched to a visitor later, it counts for the version that this visitor saw.
- Known bots don't count.

Members who can't see revenue see only the visitors of a test on purchases.

### Show the new version to everyone

When the new version won, or there's no winner, **Show the new version to everyone** does that until you've built it into your website. After 14 days the page reminds you. [Google asks websites](https://developers.google.com/search/docs/crawling-indexing/website-testing) to remove what belongs to a test soon after it's over, and may act on one that runs for much longer than it needs to. Your page also loads faster without it. OpenRev doesn't turn it off by itself.

### When you can't trust it

- **One version has far more visitors.** Half should see each. Often one version is slower, sends some visitors away, or isn't reported everywhere.
- **Pages showed another version than they should.** Check how your website picks it.
- **The versions came too late.** On a slow connection, OpenRev shows the original instead of changing the page before the visitor's eyes. These visits don't count. The page shows how many there were. On a website without cookies, it also warns above one in ten.
- **Someone sends made-up visits on purpose.** Your website reports visits from the browser, so anyone who tries can send OpenRev visits that never happened. That's true for every tool that counts in the browser. A few dozen can be enough to turn around a test on a goal. A test on purchases is much harder to distort: sales come from your payment provider, so nobody can make those up this way. Extra visitors only lower the share who bought, and when one version gets too many of them, the page says not to trust the result. So for a decision that costs a lot, test purchases.

## Feature flags

1. Choose **New flag** and give it a name.
2. Set the share of visitors who have it, from 0 to 100%.
3. Choose **Turn on**.

**For certain people:** put their user ids on the flag's list, such as your own team or a few customers who want to try something first. They have it whatever the share is, so 0% with a list means only them. It works where [your own server asks](../tracking/tests-in-code.md#a-flag-for-certain-people). At most 500 people can be on a list. Better use ids than email addresses.

A change reaches your website within about 90 seconds. With a larger share, everyone who has it keeps it. Turned off, nobody has it. At most 20 tests and flags can be on at the same time.

Your code asks [whether a visitor has the flag](../tracking/tests-in-code.md). A flag has no result. To know what a change brings, make a test.

## On a share link

A [share link](team-and-sharing.md#what-the-link-shows) can show your tests: turn on **Tests** under **What the link shows**. It's off until you do, also for links you already have. The link only reads. Whoever has it sees:

- **The list:** the name of each test and flag that is or was on, its pages (when the link also shows the Dashboard), what decides, its dates, and what came of it.
- **A test's page:** the same result that you see, or how long it still runs and how many visitors saw each version.
- **A flag's page:** the share of visitors who have it.

The result of a test on a goal is only there when the link also shows the Dashboard, because that's where goals are. The result of a test on purchases, and all amounts, are only there when the link shows revenue. Without them, the link says how many visitors saw each version.

A link never shows drafts, flags that are off, what you wrote about a test, what it changes on the page, its key, its links, or who started it. It does show the names, so look at them before you turn this on.

## What visitors and others can see

While a test or flag is on, its key, its pages, its shares and what it changes on the page are public, because your website needs them. The key is a short form of the name, so don't put a secret in a name. What you wrote about it, the goal, the numbers and a flag's list of people aren't public. A draft can only be seen with its link.

Whoever [asks you to delete their data](../tracking/privacy-and-cookies.md) is also deleted from your tests and taken off the lists of your flags. 30 days after its end, a test keeps only totals.
