# Show the versions of a test in your own code

An [A/B test](../features/tests.md) can change more than text and pictures: another checkout, another order of things, another price table. Then your website's own code shows the right version. The same goes for what a feature flag turns on.

One small file does the work. It has no dependencies and runs in the browser, in Node.js 20 or later, and at the edge.

In a phone app, the SDK does it: [A/B tests and feature flags in your app](tests-in-apps.md).

## Set it up

Download the file from your own OpenRev and keep it next to your code. The second one has the types for TypeScript.

```bash
curl -O https://YOUR-OPENREV/js/openrev-tests.mjs
curl -O https://YOUR-OPENREV/js/openrev-tests.d.mts
```

Tell it where your OpenRev is, once for the whole website:

```js
import { openrevTests } from "./openrev-tests.mjs";

export const openrev = openrevTests({ url: "https://YOUR-OPENREV", website: "YOUR-WEBSITE-ID" });
```

Then your page asks two things, with the key that's on the test's page in OpenRev:

- `tests.on("pricing-headline")` is `true` for whoever gets the new version, or has the flag on.
- `tests.mark("pricing-headline")` goes in the attribute `data-openrev-test`, on the part that differs. That's how a visitor counts.

**Put the mark on both versions.** If only the new one has it, the visitors of the original are missing and the result is worth nothing. The mark is empty for whoever doesn't count. A flag has no result, so it needs none.

The [tracking script](install.md) must be on the page too: it tells OpenRev who saw the mark.

## On a server

```js
app.get("/pricing", async (req, res) => {
  const tests = await openrev.forRequest(req);
  res.set("Cache-Control", "private, no-store");
  res.send(`<h1 data-openrev-test="${tests.mark("pricing-headline")}">
    ${tests.on("pricing-headline") ? "Know what makes you money" : "Pricing"}
  </h1>`);
});
```

`forRequest` takes the request of Express, Node.js, Hono (`c.req.raw`) and everything else that uses the web's `Request`. If the address your code sees isn't the one the visitor sees, say which page it is: `forRequest({ headers: req.headers, path: "/pricing", query: req.query })`.

**Such a page can't be cached for everyone.** A cache in front of your website would give all visitors the version of the first one. `Cache-Control: private, no-store` prevents that.

### Next.js

In a server component:

```jsx
import { headers } from "next/headers";
import { openrev } from "@/lib/openrev";

export default async function Pricing({ searchParams }) {
  const tests = await openrev.forRequest({ headers: await headers(), path: "/pricing", query: await searchParams });
  return (
    <h1 data-openrev-test={tests.mark("pricing-headline")}>
      {tests.on("pricing-headline") ? "Know what makes you money" : "Pricing"}
    </h1>
  );
}
```

Next.js makes a page that reads `headers()` for every visitor, so you don't need to turn its cache off.

### At the edge

With static pages, the edge picks the page and sets the mark. This is a Cloudflare Worker in front of a website that has a `/pricing` and a `/pricing-b`:

```js
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/pricing") return env.ASSETS.fetch(request);

    const tests = await openrev.forRequest(request);
    if (tests.on("pricing-page")) url.pathname = "/pricing-b";
    const page = await env.ASSETS.fetch(new Request(url, request));
    const marked = new HTMLRewriter()
      .on("body", { element: (body) => void body.setAttribute("data-openrev-test", tests.mark("pricing-page")) })
      .transform(page);
    const response = new Response(marked.body, marked);
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.delete("ETag");
    return response;
  },
};
```

The visitor's address stays `/pricing`.

### Let first visits count

The tracking script gives visitors their id in the browser. So your server doesn't know anyone on their first page: they get the original there and don't count. From the second page on, they do. If most of your visitors see one page only, that's most of them.

Your server can give them the id itself:

```js
export const openrev = openrevTests({ url: "https://YOUR-OPENREV", website: "YOUR-WEBSITE-ID", setCookie: true });

// On every page that shows a version:
if (tests.cookie) res.append("Set-Cookie", tests.cookie);
```

It's the same cookie that the tracking script sets, for a year. **Only use this where you may set it without asking first.** If your website [asks for consent](privacy-and-cookies.md), leave it out.

In Next.js, a page can't set a cookie. `proxy.js` can (`middleware.js` and `middleware()` before Next.js 16), and tells the page:

```js
import { NextResponse } from "next/server";
import { openrev } from "@/lib/openrev";

export async function proxy(request) {
  const { cookie } = await openrev.forRequest(request);
  if (!cookie) return NextResponse.next();
  const headers = new Headers(request.headers);
  headers.set("cookie", [cookie.split(";")[0], headers.get("cookie")].filter(Boolean).join("; "));
  const response = NextResponse.next({ request: { headers } });
  response.headers.append("Set-Cookie", cookie);
  return response;
}

export const config = { matcher: "/pricing" };
```

### A flag for certain people

A [flag](../features/tests.md#feature-flags) can have a list of user ids that always have it. Only your server can use it, because it knows who's signed in, and because nobody else should see the list. It needs two things: an API key of your website (**Settings → API & MCP**), and the id of whoever is signed in.

```js
export const openrev = openrevTests({ url: "https://YOUR-OPENREV", website: "YOUR-WEBSITE-ID", serverKey: process.env.OPENREV_API_KEY });

const tests = await openrev.forRequest(req, { user: session.userId });
tests.on("new-checkout"); // true for everyone on the list, and for the flag's share of everyone else
```

- Use the same id that you give to [`identify`](identify.md). Capital letters count. Ids like `usr_123` are better than email addresses: whoever reads the list then learns nobody's address.
- **Take the id from your own session,** never from the address or from what a visitor sends. Otherwise anyone could say they're someone else.
- **Keep the key on the server.** A key made by a viewer is enough, but it can read your website's numbers. An account token (`ort_…`) doesn't work here.
- `forPage`, for the browser, doesn't know the list: people on it only have the flag if they're in its share. Let your server decide, and hand the answer to your page. With a `serverKey`, `forPage` throws an error, because every visitor could read the key.
- If the key doesn't work, the list doesn't either, and your server's log says so. The flag's share still works.

## In the browser

For apps that draw their pages in the browser, such as React with Vite:

```jsx
import { useEffect, useState } from "react";
import { openrev } from "./openrev";

function Headline() {
  const [tests, setTests] = useState(null);
  useEffect(() => void openrev.forPage().then(setTests), []);
  if (!tests) return <h1>&nbsp;</h1>;
  return (
    <h1 data-openrev-test={tests.mark("pricing-headline")}>
      {tests.on("pricing-headline") ? "Know what makes you money" : "Pricing"}
    </h1>
  );
}
```

Show nothing until the answer is there. Otherwise visitors see the original first, and then the new version in its place.

A page that stays open keeps its versions until it's loaded again, so a test doesn't change before a visitor's eyes. For a flag that you may have to turn off in a hurry, ask again once a minute:

```jsx
useEffect(() => {
  let gone = false;
  const again = setInterval(() => void openrev.forPage().then((tests) => gone || setTests(tests)), 60_000);
  return () => {
    gone = true;
    clearInterval(again);
  };
}, []);
```

`forPage` waits up to a second for the tracking script, because that's where the visitor's id comes from. It waits up to a second for OpenRev too.

If the page's HTML is there before your code runs, change its text in OpenRev instead of in your code.

## Look at a version

The test's page in OpenRev has a link for each version, for drafts too. It shows the version on that page without counting you. On a server, the link's `?openrev_test=…` says which one, so `forRequest` needs the request's address or its `query`.

## Good to know

- **Without cookies, only the browser can do it.** On a [cookieless](privacy-and-cookies.md) website a version holds for a visit, and a server can't tell visits apart. There, `forRequest` gives everyone the original and nobody counts. Use `forPage`.
- **When OpenRev doesn't answer,** the page goes on after a second. The last answer stays in use until the test's end. If there's none, everyone gets the original and nobody counts. `timeout` changes how long it waits, in milliseconds.
- **A test that you stop** is gone from your website within about 90 seconds. A page that's already open keeps it until it's loaded again or asks again.
- **The test's pages count.** On other pages, `on` is `false` even if your code asks.
- **OpenRev checks what you show.** It works out each visitor's version itself. If your pages say something else, the test's page tells you not to trust the result.
- **A page without the tracking script,** or an email, can't use the mark. There your server says [who saw a test](../api/README.md#who-saw-a-test).
