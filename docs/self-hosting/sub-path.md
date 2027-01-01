# Serve OpenRev under a path

You can run OpenRev at a path of a domain, such as `https://example.com/analytics`, instead of on its own domain.
Put nginx, Caddy or another reverse proxy in front of it.

## How it works

The proxy removes the path before it forwards a request. A browser asks for
`https://example.com/analytics/api/health`, and OpenRev gets `/api/health`. OpenRev then adds the path back to what it
sends:

- the dashboard page (its links, scripts and styles),
- redirects (`Location` headers),
- the sign-in cookie, which gets `Path=/analytics/`,
- links in emails, alerts and the dashboard, and the redirect URI of [Connect with Google](google-oauth.md).

The path is read on every request, so one build works under any path.

## Settings

| Variable | Description |
| --- | --- |
| `BASE_PATH` | The path OpenRev is served under, such as `/analytics`. |
| `TRUST_FORWARDED_PREFIX` | `true`: read the path from each request's `X-Forwarded-Prefix` header. A valid header wins over `BASE_PATH`. Only set it when your proxy sets this header and replaces any value the client sent. |
| `PUBLIC_URL` | Can include the path: `https://example.com/analytics`. Emails, alerts and Connect with Google use it. A `PUBLIC_URL` without a path gets `BASE_PATH` added. |
| `TRACKER_URL` | Optional. The address websites load the tracking script from, when it isn't the dashboard's, such as `https://cdn.example.com/openrev`. The dashboard's snippets use it. By default they use the dashboard's own address, path included. |

A valid path is one or more segments of letters, digits, `.`, `_`, `~` and `-`, like `/analytics` or `/t/abc_123`.
Trailing slashes are removed. Anything else is ignored: an invalid header falls back to `BASE_PATH` (or no path), and
is never copied into a page, a cookie or a redirect.

Without these settings, OpenRev works at the root of its domain, as before.

## nginx

```nginx
server {
  server_name example.com;

  location = /analytics {
    return 301 /analytics/;
  }

  location /analytics/ {
    # The trailing slash removes /analytics from the path.
    proxy_pass http://127.0.0.1:3000/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Then start OpenRev with:

```bash
BASE_PATH=/analytics
PUBLIC_URL=https://example.com/analytics
```

To send the path in a header instead, add `proxy_set_header X-Forwarded-Prefix /analytics;` and set
`TRUST_FORWARDED_PREFIX=true` instead of `BASE_PATH`. `proxy_set_header` replaces the value a client sent.

## Caddy

```caddy
example.com {
  redir /analytics /analytics/

  # handle_path removes /analytics from the path.
  handle_path /analytics/* {
    reverse_proxy localhost:3000
  }
}
```

Use the same `BASE_PATH` and `PUBLIC_URL` as above. For the header instead, write the proxy as:

```caddy
  handle_path /analytics/* {
    reverse_proxy localhost:3000 {
      header_up X-Forwarded-Prefix /analytics
    }
  }
```

and set `TRUST_FORWARDED_PREFIX=true`. `header_up` replaces the value a client sent.

## Assistants

[ChatGPT, Claude and other assistants](../guides/assistants.md) connect by signing in. They look up how to do that at the
root of the domain, outside OpenRev's path, with the path at the end. Pass this address on to OpenRev, or they can't
connect:

- `/.well-known/oauth-authorization-server/analytics`

Some look here first, so pass it on too:

- `/.well-known/oauth-protected-resource/analytics/mcp`

Leave the address as it is. With nginx, add this inside `server`:

```nginx
  location ~ ^/\.well-known/oauth-(authorization-server|protected-resource)/analytics(/mcp)?$ {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
```

With Caddy, add this inside the site:

```caddy
  handle /.well-known/oauth-authorization-server/analytics {
    reverse_proxy localhost:3000
  }
  handle /.well-known/oauth-protected-resource/analytics/mcp {
    reverse_proxy localhost:3000
  }
```

If you use `X-Forwarded-Prefix`, send it with these addresses too. To check, open
`https://example.com/.well-known/oauth-authorization-server/analytics`: it should show JSON with
`https://example.com/analytics` as `issuer`.

## Docker, Cloudflare and Vercel

The settings are the same everywhere:

- Docker and Node.js: environment variables.
- Cloudflare Workers: `vars` in `wrangler.jsonc`.
- Vercel: the project's environment variables. Redeploy after you change them.

## The tracking script

Websites load the script from the dashboard's address: `https://example.com/analytics/js/script.js`. The script sends
events to its own address, up to `/js/`: here `https://example.com/analytics/api/events`. The live badge works the same
way. The snippets in **Settings → Tracking code** already include the path.

## Good to know

- **Same domain, shared trust.** Browsers don't keep the pages of one domain apart by path. A script on another page of
  `example.com` can reach the dashboard and the API as the signed-in user. Only serve OpenRev under a path of a domain
  whose other pages you trust. Otherwise give it its own subdomain.
- **Keep OpenRev behind the proxy.** With `TRUST_FORWARDED_PREFIX=true`, anyone who reaches OpenRev directly can pick the
  path for their own requests. It can only be a path on the same host, so it can't send anyone to another site, but
  keep the port private anyway.
- **Changing the path later.** Webhook URLs, API examples and share links include the path. Payment providers don't
  follow redirects, so update the webhook URL in each provider when the path changes. For webhooks that
  OpenRev made with a key, open **Settings → Revenue** at the new address and press **Move the webhook here**.
