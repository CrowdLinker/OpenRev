# Sign in through a proxy

You can let a proxy in front of OpenRev sign people in. This suits a team that already has a sign-in page, such as a
company portal or an identity-aware proxy, and wants OpenRev to use it instead of its own accounts.

## How it works

1. Someone opens the dashboard. The request reaches your proxy first.
2. The proxy signs them in, the way it does for your other apps.
3. The proxy adds a short-lived token to the request, in the `X-Proxy-Identity` header, and forwards it to OpenRev.
4. OpenRev checks the token with a secret that only the proxy and OpenRev know. A valid token says who the person is
   and what their role is.
5. OpenRev finds that person's account, or links it by email, or creates it. Then it answers as that person.

People who aren't signed in go to your login page. OpenRev's own sign-in, sign-up, password and invitation pages are
off.

## Settings

| Variable | Description |
| --- | --- |
| `PROXY_AUTH_SECRET` | Turns proxy sign-in on. The HMAC key the proxy signs tokens with. Use at least 32 random characters (`openssl rand -hex 32`). A shorter value is ignored and the startup log says so. |
| `PROXY_AUTH_HEADER` | The header that carries the token. Default `X-Proxy-Identity`. |
| `PROXY_AUTH_ISSUER` | Optional. When set, a token's `iss` must equal it. |
| `PROXY_AUTH_AUDIENCE` | Optional. When set, a token's `aud` must equal it, or be a list that contains it. |
| `PROXY_LOGIN_URL` | Your login page. People who aren't signed in go there, with `next` set to the full address of the page they wanted. |
| `PROXY_LOGOUT_URL` | Your logout page. **Sign out** in the dashboard goes there. Without it, the dashboard has no **Sign out**. |
| `PROXY_ACCOUNT_URL` | Optional. A page where people manage their account and their team. The user menu links to it as **Account and workspaces**, and **Settings → Team** sends people there to add or remove someone. |

The three URLs must be full `http` or `https` addresses, such as `https://login.example.com/login`. Others are ignored.

On Cloudflare Workers, set `PROXY_AUTH_SECRET` with `npx wrangler secret put PROXY_AUTH_SECRET` and the others in
`wrangler.jsonc` → `vars`.

## The token

The token is a JWT signed with HS256. It has these claims:

| Claim | Required | Description |
| --- | --- | --- |
| `sub` | yes | The person's id in your proxy. It never changes, even when their email does. Up to 255 characters. |
| `email` | yes | Their email address. |
| `name` | no | Their name. |
| `role` | yes | `owner`, `admin` or `member` (see [Roles](#roles)). |
| `revenue` | no | `true` when a member may see revenue. Anything else counts as `false`. |
| `iat` | yes | When the token was signed, in seconds since 1970. |
| `exp` | yes | When it expires. At most 300 seconds after `iat`. |
| `version` | no | The person's version in your proxy. See [Keep syncs in order](#keep-syncs-in-order). A token with a `version` that isn't a whole number from 1 to 2^53 - 1 is refused. |
| `iss` | when `PROXY_AUTH_ISSUER` is set | Who signed it. |
| `aud` | when `PROXY_AUTH_AUDIENCE` is set | Which OpenRev it's for. |

OpenRev refuses a token when:

- its header's `alg` isn't `HS256` (so `none` and every other algorithm are refused), or the header has `crit`,
- the signature doesn't match (it's compared in constant time),
- it has expired, or `iat` or `nbf` is in the future, with 30 seconds of clock difference allowed,
- `exp - iat` is more than 300 seconds,
- a required claim is missing or invalid, or `iss` or `aud` don't match.

A refused token counts as no token: the request is signed out. OpenRev logs only `invalid proxy identity`, at most once
a minute. It never logs or sends back what a token contains.

## Roles

- **owner** and **admin** are instance admins. They own every website.
- **member** is a viewer of every website. They see revenue when the token has `revenue: true`.

To give a member more or less on one website, change their role or **Can see revenue** in **Settings → Team**. That
setting wins over the default for that website. **Reset** puts them back to the default. When that default would show
them revenue the setting hides, only people who see revenue can reset it. Owners and admins of the proxy can't be
changed there: change their role in your proxy.

Roles and names follow the token. OpenRev saves a change the first time it sees it. A request whose token matches what
OpenRev already has writes nothing to the database.

## What changes

With `PROXY_AUTH_SECRET` set:

- The dashboard signs people in with the token only. The `openrev_auth` session cookie is ignored.
- These are off and answer 404: sign-in, sign-up, sign-out and password reset (`/api/auth/*`, except `/api/auth/me`),
  owner set-up (`POST /api/setup/owner`), profile and password changes, password links, and invitations.
- Loading `/login`, `/signup`, `/forgot-password`, `/reset-password` or an invitation link goes to `PROXY_LOGIN_URL`
  (404 without it).
- When the login page sends someone back still signed out, the dashboard shows a **Sign in** button instead of
  sending them to it again within the same minute. Check the proxy's header and secret if that happens. A browser
  that blocks session storage always gets the button, since the dashboard can't tell it was just there.
- Admins can't make someone an admin or remove it, for people the proxy signed in.

These work as before: API keys and account tokens, the MCP server, public share links,
[seller's reports](../features/seller-report.md) (`/report/*`, `/api/report/*`, `/assets/*` and `/favicon.svg`), the tracking script, events,
badges, payment webhooks, and the page behind [Stop these emails](../features/alerts.md#stopping-the-emails). For
that link to work without signing in, let `/api/stop-emails` through your proxy.

An existing account is linked the first time someone with its email signs in through the proxy. It keeps its websites
and settings. New accounts have no password.

## Sync people from your proxy

With `PROVISIONING_SECRET` also set, your proxy can tell OpenRev about people before they sign in, and when they leave:

```bash
curl -X POST https://analytics.example.com/api/setup/proxy-users \
  -H "Authorization: Bearer $PROVISIONING_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"sub": "user_123", "email": "pat@example.com", "name": "Pat", "role": "member", "revenue": false}'
```

`role` can also be `"removed"` (then `email` can be left out). A removed person:

- loses their API keys, sessions and per-website roles,
- is no longer an admin,
- can't sign in with a token, even one signed before the removal. Only a later call with a role lets them in again.

Their account stays, so names in history still read. Calling the endpoint again with the same values changes nothing.
The answer is `{ "ok": true, "user": { ... }, "changed": true }`. `user` is null when you remove someone OpenRev
never knew. OpenRev still keeps a note of that removal, so a token signed before it can't create their account. An
email that belongs to another person's account answers 409.

### Erase a person

Send `forget: true` with the role `"removed"` when someone deletes their account in your proxy, or asks you to erase
their data:

```bash
curl -X POST https://analytics.example.com/api/setup/proxy-users \
  -H "Authorization: Bearer $PROVISIONING_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"sub": "user_123", "role": "removed", "forget": true}'
```

Besides removing them, OpenRev then:

- erases their name and email address. Their account stays as `removed:<id>`, for the records that point at it,
- takes their address out of every email alert, and turns off an alert with no one left,
- disconnects the Google accounts they connected, and asks Google to revoke the access. Websites that used them ask to
  connect again. OpenRev asks Google once. When Google doesn't confirm, the log says so, and the person can remove the
  access themselves in their Google Account. When a saved connection can't be read (`OPENREV_SECRET` changed), it's
  deleted without asking Google.

Their address is free again: another person can have it. You can send it for someone you removed before. It can't be
undone. If you let them in again later, they get their account back with the name and address you send then.

The endpoint only exists when both `PROVISIONING_SECRET` and `PROXY_AUTH_SECRET` are set.

### Keep syncs in order

A call can arrive late. Your proxy may retry it, or a queue may send two calls for one person out of order. Then an
older call could put back an old role, or let in someone you removed. To stop that, send a `version` with each call:

```bash
curl -X POST https://analytics.example.com/api/setup/proxy-users \
  -H "Authorization: Bearer $PROVISIONING_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"sub": "user_123", "email": "pat@example.com", "role": "admin", "version": 42}'
```

`version` is a whole number from 1 to 9007199254740991 (2^53 - 1). Raise it every time you change the person in your
proxy. Use a counter on the person. A timestamp of the change works only if it strictly increases for each person,
across every process that changes them: two changes in the same millisecond, or a clock that moves back, make a later
change look stale. Don't use the time you send the call: a retry of an old change would look new. Nanoseconds don't
fit.

OpenRev keeps the highest version it applied for each `sub`. That includes removals, also of people it never knew.

- A call with a **lower** version is stale. It changes nothing and answers 200 with
  `{ "ok": true, "user": { ... }, "changed": false, "stale": true, "version": 43 }`. `user` is the account as it is
  now (null if there is none), and `version` is the one OpenRev has.
- A call with the **same** version applies again. A resend of the same change changes nothing. If a call without a
  version changed the person since, the resend puts its values back.
- A call with a **higher** version applies, and OpenRev keeps its version.
- A call **without** a version works as before. It isn't put in order, and it leaves the stored version alone. Send
  `version` with every call for a person, or with none.

With `version`, the answer also has `stale` (`false` when the call applied) and `version`. A `version` outside that
range, or not a number, answers 400. `null` counts as no version. A call that answers 409 (its email belongs to another
account) changes nothing, and OpenRev doesn't keep its version. A stale call answers stale, also when its email belongs
to another account by then.

This holds when calls for one person arrive at the same moment too, on SQLite, D1 and PostgreSQL: the higher version
wins, whichever call finishes first.

Tokens can carry the same `version` claim. A token never raises the stored version: only syncs do. Whatever its
version, a token never lets in someone you removed: only a sync with a role does. This is checked before the version.
If the removal isn't finished on the person's account yet, the token finishes it, and is refused. Otherwise, a token
with a lower version than OpenRev has signs in as the account as it is, and changes nothing. If that person has no
account (an admin deleted it), the token is refused.

## Sign a token

This Node.js function signs a token. Your proxy calls it for each request it forwards to OpenRev.

```js
import { createHmac } from "node:crypto";

const b64url = (value) => Buffer.from(value).toString("base64url");

export function proxyIdentity(person, secret) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({
      sub: person.id,
      email: person.email,
      name: person.name,
      role: person.role, // "owner", "admin" or "member"
      revenue: person.canSeeRevenue === true,
      version: person.version, // optional: see "Keep syncs in order"
      iat: now,
      exp: now + 60,
    }),
  );
  const signature = createHmac("sha256", secret).update(`${header}.${claims}`).digest("base64url");
  return `${header}.${claims}.${signature}`;
}

// When forwarding a request to OpenRev:
//   headers.delete("x-proxy-identity");  // never pass on the client's copy
//   headers.set("x-proxy-identity", proxyIdentity(person, process.env.PROXY_AUTH_SECRET));
```

## Under a path

Proxy sign-in works with [Serve OpenRev under a path](sub-path.md). The `next` address includes the path, such as
`https://example.com/analytics/sites/abc`. Cookies aren't involved.

## Assistants

People can still [connect ChatGPT, Claude and other assistants](../guides/assistants.md). They sign in through the proxy
on the way. For that:

- Let `/mcp`, `/api/oauth/*` and `/.well-known/oauth-*` through without a sign-in, with their `Authorization` header. The
  assistants call them from their own servers. With OpenRev under a path, that's `/analytics/mcp` and so on, and also the
  [addresses at the root of the domain](sub-path.md#assistants).
- Send people back to the full `next` address after they sign in, with everything after its `?`.

Someone the proxy removes loses their assistants too.

## Security notes

- **Only the proxy may set the header.** The proxy must remove any `X-Proxy-Identity` header the client sent before it
  adds its own. OpenRev must only be reachable through the proxy. Otherwise, anyone who gets hold of a token can use it
  directly.
- **The secret stays on the proxy and on OpenRev.** Don't put it in a browser, a mobile app or a URL. Anyone with the
  secret can sign in as anyone, as an admin.
- **Tokens are short-lived.** Sign a new one for each request, or reuse one for a few seconds. Keep `exp` close to
  `iat`: a minute is plenty.
- **Set `PROXY_AUTH_ISSUER` and `PROXY_AUTH_AUDIENCE`** when one proxy signs tokens for several apps or several
  OpenRev instances. Then a token for one can't be used on another.
- **A changed secret signs everyone out** until the proxy uses the new one too.

## Turn it off

Remove `PROXY_AUTH_SECRET` and restart. OpenRev's own sign-in works again. People who joined through the proxy have no
password. They can set one with **Forgot password?** when the instance can send email. An admin with a password can
also send them a link (**Account → Instance administration → Password link**).
