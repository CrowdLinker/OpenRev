# Connect with Google: set up an OAuth client

With an OAuth client, your OpenRev instance shows a **Connect with Google** button for
[importing Google Analytics 4 history](../guides/import-history.md#google-analytics-4) and for
[Google Search Console](../features/search-console.md). A website's admin signs in with Google, allows read-only
access, and picks the property. Nobody has to create a service account or handle a JSON key.

Without an OAuth client, both features still work with a service account key. With one, the key stays available under
**Use a service account key instead**.

> **Beta.** Tested against the flow and responses Google documents, not yet with a live OAuth client. If a step below
> doesn't match what you see, please [open an issue](https://github.com/CrowdLinker/OpenRev/issues).

## What OpenRev asks Google for

| Feature | Scope | Google calls it |
| --- | --- | --- |
| Import Google Analytics 4 history | `https://www.googleapis.com/auth/analytics.readonly` | See and download your Google Analytics data |
| Search Console | `https://www.googleapis.com/auth/webmasters.readonly` | View Search Console data for your verified sites |
| Google Ads (only with `GOOGLE_ADS_CONNECT`) | `https://www.googleapis.com/auth/adwords` | See, edit, create and delete your Google Ads accounts and data |

Each sign-in asks for one of these scopes only. Google has no read-only scope for Ads: OpenRev reads with it and never changes anything. OpenRev keeps the refresh token Google
returns, encrypted with `OPENREV_SECRET` like payment-provider keys. Tokens never reach the browser. **Disconnect**
asks Google to revoke the token, then deletes it, also when Google can't be reached (the account's
[connections page](https://myaccount.google.com/connections) shows whether access is gone).

## 1. Create a Google Cloud project and enable the APIs

1. Open the [Google Cloud console](https://console.cloud.google.com/) and create a project, for example `openrev`. Use
   one project for the instance: every website on it signs in through the same OAuth client.
2. Go to **APIs & Services → Library** and enable the APIs for the features you want:
   - **Google Analytics Data API** (reads the reports) and **Google Analytics Admin API** (lists the properties to pick
     from), for GA4 imports;
   - **Google Search Console API**, for Search Console;
   - **Google Ads API**, for Google Ads. It also needs [Explorer access](../revenue/ad-accounts.md#1-get-access-to-the-google-ads-api).

## 2. Configure the OAuth consent screen

Go to **APIs & Services → OAuth consent screen** (in newer consoles, **Google Auth Platform → Branding**, **Audience**
and **Data Access**).

1. **App name**: what users see on Google's page, for example `OpenRev (Acme)`. Add a support email, and your
   OpenRev domain under **Authorized domains**.
2. **Audience (user type)**:
   - **Internal**, if everyone who connects Google uses an account in your Google Workspace organization. Internal apps
     need no verification, and Google doesn't ask for test users.
   - **External**, for any Google account. See [Testing or production](#3-testing-or-production) below.
3. **Data access (scopes)**: add the scopes above for the features you enabled. Google lists both as **sensitive**.

## 3. Testing or production

An **External** app starts in **Testing**:

- Only the **test users** you add (**Audience → Test users**, up to 100 Google accounts) can sign in. Add the Google
  account of each person who will connect Google.
- Google shows a "Google hasn't verified this app" warning, which test users can click through.
- **Refresh tokens expire after 7 days.** A GA4 import usually finishes well before, but Search Console's background
  sync stops after a week, and the dashboard asks to connect again. Testing is fine for trying it out, not for keeping
  Search Console connected.

To lift those limits, select **Publish app** to move it to **In production**. These scopes are sensitive, so an
External app in production should be **verified** by Google: until it is, people see the "Google hasn't verified this
app" warning, and only a limited number of accounts (100) can connect. Verification asks for a homepage and a privacy
policy on your authorized domain, why each scope is needed, and a video of the sign-in; it takes from a few days to a
few weeks. An **Internal** app needs no verification: it works for your Workspace accounts right away, and its tokens
don't expire after 7 days.

In short: use **Internal** if you can. Otherwise use **External** in Testing to try it, then publish and verify it.

## 4. Create the OAuth client

1. Go to **APIs & Services → Credentials → Create credentials → OAuth client ID** (or **Google Auth Platform →
   Clients → Create client**).
2. **Application type**: **Web application**. Name it, for example `OpenRev`.
3. **Authorized redirect URIs**: add exactly

   ```
   https://analytics.example.com/api/google/callback
   ```

   with your instance's public address instead of `https://analytics.example.com`: the value of `PUBLIC_URL`, without a
   trailing slash. Without `PUBLIC_URL`, OpenRev uses the address the dashboard is opened at, so set `PUBLIC_URL` to be
   sure the two match. Google compares the whole URI, including `https` and the port. Leave **Authorized JavaScript
   origins** empty.
4. Select **Create**, then copy the **Client ID** and the **Client secret**.

## 5. Give them to OpenRev

**Node.js / Docker**: add to `.env` (or the container's environment) and restart:

```bash
GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-...
PUBLIC_URL=https://analytics.example.com
```

**Cloudflare Workers**: the client ID is a var, the secret a secret:

```bash
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

```jsonc
// wrangler.jsonc
"vars": {
  "PUBLIC_URL": "https://analytics.example.com",
  "GOOGLE_CLIENT_ID": "1234567890-abc.apps.googleusercontent.com"
}
```

then `npm run deploy`. Both values are needed: with only one, OpenRev behaves as if neither were set.

## Sharing one Google client between instances

A Google client lists every redirect URI it may use, and whoever holds its secret can use it. If you run several
instances, or instances whose addresses change, you can put one service of your own, an OAuth proxy, between them and
Google. The proxy holds the Google client. Each instance only has its own ID and secret at the proxy.

```bash
GOOGLE_OAUTH_PROXY_URL=https://auth.example.com/google
GOOGLE_OAUTH_PROXY_CLIENT_ID=marketing
GOOGLE_OAUTH_PROXY_CLIENT_SECRET=...
```

All three are needed. The URL must be https (http works for `localhost`). If `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET` are also set, OpenRev uses those and talks to Google itself.

OpenRev doesn't include a proxy. It has to answer these addresses under `GOOGLE_OAUTH_PROXY_URL`, with the parameters
and JSON answers of Google's own [OAuth endpoints](https://developers.google.com/identity/protocols/oauth2/web-server):

| Address | What OpenRev sends |
| --- | --- |
| `GET /authorize` | The browser, with `client_id`, `redirect_uri` (the instance's `/api/google/callback`), `response_type=code`, `scope`, `access_type`, `prompt`, `include_granted_scopes`, `state`, `code_challenge` and `code_challenge_method=S256`. The proxy sends it to Google, then back to `redirect_uri` with `state` and a `code` (or an `error`). |
| `POST /token` | A form with `client_id`, `client_secret` and `grant_type`: `authorization_code` (with `code`, `redirect_uri`, `code_verifier`) or `refresh_token` (with `refresh_token`). The answer to a code needs `access_token`, `expires_in`, `refresh_token` and `scope`. |
| `POST /revoke` | A form with `token` (the refresh token), `client_id` and `client_secret`. |

The proxy decides which instance gets which tokens, so it must:

- know each instance's exact `redirect_uri`, and refuse any other;
- give a code only to the instance it was made for, and check `code_verifier` against `code_challenge`;
- answer `invalid_grant` only when a connection is really over: OpenRev then asks the user to connect again. For a
  problem that passes, answer 429 or 503, and OpenRev tries again later.

OpenRev sends the access tokens it gets straight to Google's APIs, so reports never pass through the proxy.
Connections don't carry over: after you add or remove a proxy, connect Google again on each website.
Before you change or remove the proxy, disconnect Google on each website, so that the proxy ends its tokens; then
connect again.

## Using it

Website admins and owners find **Connect with Google** in **Settings → General → Google Search Console** and in
**Settings → Data → Import history → Google Analytics**. After signing in on Google's page, they come back to the same
page and choose the property; OpenRev suggests the one that matches the website's domain.

Each website keeps its own connection per feature. One Google account can connect several websites.

- **Disconnect** (Search Console's **Disconnect**, or **Disconnect Google** under the GA4 import) asks Google to revoke
  the token, then deletes it, also when Google can't be reached. Google may then end OpenRev's access to that Google
  account as a whole, so other websites on the instance connected with the same account can ask to connect again.
  **Cancel** on the property choice right after signing in only deletes the new connection, without revoking it.
- Anyone can also remove OpenRev's access from their Google account, at
  [myaccount.google.com/connections](https://myaccount.google.com/connections). The connections that used it then say
  **Google access was revoked or has expired. Connect with Google again.**
- A GA4 import that loses access waits instead of failing, also when the account loses its role on the property:
  connect again (or get the role back), then select **Continue the import**.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| Google's page says **Error 400: redirect_uri_mismatch** | The redirect URI on the OAuth client must be exactly `PUBLIC_URL` + `/api/google/callback`. Check `https` and the domain, and set `PUBLIC_URL`. |
| **Access blocked: … has not completed the Google verification process** | The app is External and in Testing: add the account as a test user, or publish the app. |
| "Its OAuth client was rejected" | `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is wrong, or the client was deleted. With an OAuth proxy, check `GOOGLE_OAUTH_PROXY_CLIENT_ID` and its secret. |
| "Google didn't give OpenRev read access" | The box for the scope was left unticked on Google's page. Connect again and tick it. |
| "Google access was revoked or has expired" | Connect again. In Testing mode, this happens every 7 days. |
| "The API isn't enabled in the Google Cloud project of this OpenRev instance's OAuth client" | Enable the API named in step 1 in the OAuth client's project. |
| "That Google sign-in expired or was already used" | A sign-in is valid for 10 minutes and works once. Start again from the settings page. |
