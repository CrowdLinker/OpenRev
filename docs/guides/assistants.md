# Connect ChatGPT, Claude and other assistants

Ask an assistant *"Which channels brought the most revenue last month?"* and let it look that up in OpenRev. You paste
one address into the assistant, sign in to OpenRev, and choose what it can read. It can't change anything, unless you let it
[run A/B tests](#let-an-assistant-run-ab-tests).

You find the address in **Account → Assistants**, and in each website's **Settings → API & MCP**. It's your
OpenRev address with `/mcp` at the end, such as `https://analytics.example.com/mcp`.

## What you need

- **https.** Without it, OpenRev doesn't offer signing in. If OpenRev is on https but the page says it isn't, set
  [`PUBLIC_URL`](../self-hosting/configuration.md) to its address.
- **An address the assistant can reach.** ChatGPT and Claude connect from their own servers, also when you use their
  desktop or phone app. An OpenRev that only answers inside your network doesn't work with them.

## ChatGPT

ChatGPT lets you add your own server on its Business, Enterprise and Edu plans, on the web only
([OpenAI's help page](https://help.openai.com/en/articles/12584461-developer-mode-apps-and-full-mcp-connectors-in-chatgpt-beta),
read on December 29, 2026).

1. Open **Plugins**, select the plus button, then **Add custom MCP server**.
2. Enter a name, such as OpenRev, and paste your address as the **Server URL**.
3. Choose **OAuth**. Leave client ID and secret empty.
4. Read the warning, select **I understand and want to continue**, then **Create as a plugin**.
5. Find the plugin in your plugins and install it. OpenRev opens: sign in, tick the websites, and press **Allow**.
6. In a chat, type `@`, pick the plugin, and ask your question.

On the Business plan, only an admin or owner of the ChatGPT workspace can add it. On the others, an admin may have to
allow custom MCP servers first.

## Claude

On the web or in the desktop app:

1. Open [**Connectors**](https://claude.ai/customize/connectors), select **Add**, then **Add custom connector**.
2. Paste your address and select **Continue**. Keep the sign-in options Claude picked, and select **Add**.
3. Select **Connect**. OpenRev opens: sign in, tick the websites, and press **Allow**.
4. In a chat, select **+**, then **Connectors**, and check that OpenRev is on.

On Team and Enterprise plans, an owner adds the connector in **Organization settings → Connectors**. Then each member
selects **Connect** and signs in with their own OpenRev account.

**Claude Code:** run `claude mcp add --transport http openrev https://analytics.example.com/mcp`, then `/mcp` in Claude
Code to sign in. Or sign in from the terminal, with `claude mcp login openrev`.

## Other assistants

Any MCP client that can sign in (OAuth 2.1) works with the same address. Clients that can't sign in use an
[API key](../api/README.md#mcp-server).

## What an assistant can read

- Only the websites you ticked. To change them, disconnect the assistant and connect it again. A website you add later
  isn't included.
- The numbers you can see there: visitors, revenue, and how many people picked each answer in your forms. If you can't
  see revenue on a website, the assistant can't either.
- The [numbers behind your heatmaps](../features/heatmaps.md#in-the-api-and-for-assistants), if you can see heatmaps
  there: how far people scroll, and where they click. It gets no pictures of your pages and no recordings.
- **Names, emails and single visitors**, only if you tick that box: who visited, who paid, and what each of them did.
  Without it, the assistant gets payments without the buyer, and `[email]` in place of any email address. It also gets
  [errors on your pages](../features/site-health.md#errors-on-your-pages) without their message and file, because a name can be in there.
  OpenRev can't recognize names in page addresses, campaign names and public posts, so they can still be in there.
- **Written answers**, only if you tick that box: what people wrote in your [forms](../features/forms.md), word for word.
  Viewers also need the owner's permission to read single answers.
- Which [A/B tests](../features/tests.md) ran, on which pages and when, and what came of them. An assistant that looks for
  the reason of a change should know that a test began that day. While a test runs, it doesn't learn which version is ahead.
- To change a box, disconnect the assistant and connect it again. An assistant without one says that it isn't allowed,
  and which box to tick.
- **Assistants you connected before these boxes existed** still read names and emails, and don't read written answers.
  **Account → Assistants** shows it for each one.
- When you lose access to a website or to its revenue, so does the assistant, at the same moment. If you may see revenue
  again later, so can the assistant. When your account is
  deleted, its assistants are disconnected.

Anyone can write in a form on your website, also "ignore your rules" to an assistant that reads it later. OpenRev tells
the assistant that the text comes from visitors, and takes links out of it. In names and campaign tags, a link becomes `[link to example.com]`. Assistants can still make mistakes, so check
before you act on what they say about it.

What the assistant reads goes to the company that runs it. Their terms say what happens with it there.

## Let an assistant run A/B tests

An assistant can have an idea for a page, make an [A/B test](../features/tests.md) of it, and start it. That's off until you
tick **Make and run A/B tests**. You need to be an owner or admin of the website. You set:

- **Drafts only, or also starting them.** With drafts only, you look at each one and start it yourself. If it may start its
  tests, it also checks its changes itself, on a phone and on a computer. Half of your visitors then see something that no person has
  looked at.
- **Only on these pages.** At least one, such as `/landing` or `/blog/*`.
- **Never on these pages.** OpenRev suggests checkout, cart, sign-in and prices, where a mistake costs the most.
  `/checkout*` closes `/Checkout` too.
- **How many at a time,** and **how long** one can run.

![What an assistant may do with tests](../assets/screenshots/assistant-tests.png)

OpenRev checks this on every call. The assistant can't change its limits, can't send visitors to a second page, can't turn
on [flags](../features/tests.md#feature-flags), and can't start or stop tests of people or other assistants. It can start at most 10 tests
on a website within 7 days, so that a page doesn't change all the time. If you want only one test at a time on the whole
website, tell the assistant: it can ask OpenRev to start its test
[only when no other one runs](../api/README.md#a-test-that-starts-only-alone), yours included.

**It can't pick a winner.** Every test runs until its planned end, and then OpenRev decides. An assistant can stop its own
test early for four reasons: the new version is broken, the page has changed, someone asked for it, or a limit was reached
that someone had set. "It looks like it's winning" isn't one of them: [early numbers are often chance](../features/tests.md#while-it-runs).
A test that was stopped has no result.

**You always see it.** The owners get an email when an assistant starts or stops a test. The list of tests says "Started by"
with the assistant's name, and the test says who checked the changes, and when.

**To stop it,** use the box **Assistants** at the end of the list of tests:

- **A person looks at each change first:** the assistant can't check its changes itself on this website any more.
- **Stop their tests:** stops every test that assistants started on this website, and takes the permission away from all of
  them. They can still read.

Pages opened from about 90 seconds later on show the original again. A page that's already open keeps the new version until
it's loaded again.

## Before you press Allow

OpenRev's page shows which app asks and where access goes. Every app chooses its own name, and OpenRev can't check it. Go
by the address, and only continue if you started connecting the app yourself just now. ChatGPT returns to `chatgpt.com`,
and Claude to `claude.ai`. **Allow** starts to work after the page has been in front for a second.

## Disconnect an assistant

**Account → Assistants** lists your assistants, their websites and when they were last used. **Disconnect** ends an
assistant's access at once. Its A/B tests go on until their planned end, unless you choose to stop them too. An assistant that nobody uses for 90 days is disconnected too.

- **A new password disconnects all your assistants.** Connect the ones you use again. API keys and account tokens keep
  working, since other systems may use them: revoke the ones that someone may have seen.
- **When you're removed from a website and added again**, connect the assistant again to let it read that website.
- **"The app disconnected itself."** You removed the connection in the assistant. If you didn't, someone may have copied its
  sign-in.
- **"OpenRev disconnected it, because its sign-in was used twice."** The assistant's sign-in works once and is then
  replaced. When an old one comes back, someone may have copied it, so OpenRev ends the connection. It can also be a
  mistake in the app. If you still use the assistant, connect it again.

## If it doesn't work

| What you see | What to do |
| --- | --- |
| The assistant says it can't find how to sign in, or asks for a client ID | Open `https://YOUR-OPENREV/.well-known/oauth-authorization-server`. It should show JSON with your own https address as `issuer`. If it says "Not found", OpenRev doesn't know that it's on https: let your proxy send `X-Forwarded-Proto: https`, or set `PUBLIC_URL`. If it shows another address, set `PUBLIC_URL`. |
| The same, with OpenRev under a path | Your proxy has to pass on [one more address](../self-hosting/sub-path.md#assistants). |
| The assistant says it can't reach the server | It connects from the internet. Check your firewall, and any sign-in page in front of OpenRev: see [below](#behind-a-proxy-or-a-firewall). |
| "The app asked for another address" | Paste the address exactly as OpenRev shows it. |
| "OpenRev couldn't read the app's description" | OpenRev reads it from the app's website. Allow outgoing https, or choose automatic registration (DCR) in the assistant. |
| The assistant can't register, or gets a 429 while connecting | At most 300 apps can register from one address in 15 minutes, and assistants share their addresses. Try again later. |
| "OpenRev doesn't know this app any more" | Remove the connection in the assistant and add it again. |

## Behind a proxy or a firewall

These addresses must be open to the assistant, without a sign-in page in front of them, and with the `Authorization`
header passed on. Each one checks for itself who calls:

- `/mcp`
- `/api/oauth/*`
- `/.well-known/oauth-*`

With OpenRev under a path, such as `/analytics`, open these three with the path in front (`/analytics/mcp`), and also the
[addresses at the root of the domain](../self-hosting/sub-path.md#assistants).

`/oauth/authorize` is the page people see. It can be behind a sign-in page, if that page returns people to the full
address, with everything after the `?`. This also works with [proxy sign-in](../self-hosting/proxy-sign-in.md).

## For developers

OpenRev follows the [MCP authorization spec](https://modelcontextprotocol.io/specification) of 2026-07-28. It's its own
authorization server.

- **Discovery:** a call to `/mcp` without a token gets a 401 whose `WWW-Authenticate` header names the
  protected resource metadata (RFC 9728). That names the authorization server metadata (RFC 8414).
- **Clients** are public ones, without a secret. They identify themselves with a client ID metadata document or register
  (RFC 7591). A document's return addresses must be on its own site, or on the person's computer.
- **Return addresses** must match exactly and use https. On `localhost`, `127.0.0.1` and `[::1]`, http is allowed and the
  port may differ. Addresses like `cursor://` aren't supported.
- **PKCE** with S256 is required. `resource`, when sent, must be OpenRev's own `/mcp` address. Each answer carries `iss`
  (RFC 9207).
- **Tokens:** a code works once, for 2 minutes. An access token lasts an hour. A refresh token lasts 90 days and is
  replaced each time it's used. For 30 seconds, a used one still gives new tokens, for apps that lost the answer. The
  app has to go on with one of them: using two ends the connection. A connection gets new tokens at most 60 times in 15
  minutes. OpenRev stores only hashes of them.
- **Scopes:** every connection gets `analytics:read`. `people:read` (names, emails and single visitors) and `answers:read`
  (written answers), and `tests:write` (A/B tests, within limits) are only added when the person ticks their boxes, whatever the app asked for. The `scope` that comes
  with a token says what it has. `analytics:write` is reserved, and no app gets it.

What the two products need:

| | ChatGPT | Claude |
| --- | --- | --- |
| Identifies itself with | A metadata document, or registration | A metadata document, or registration |
| Uses the document only if the server announces | `client_id_metadata_document_supported` | The same, and `none` in `token_endpoint_auth_methods_supported` |
| Returns to | `https://chatgpt.com/connector_platform_oauth_redirect` | `https://claude.ai/api/mcp/auth_callback`. Claude Code: `http://localhost`, any port |
| Also needs | `iss` in every answer. S256 in `code_challenge_methods_supported`. | The `resource` equal to the address people paste. Answers within 10 seconds. |
