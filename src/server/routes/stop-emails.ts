import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { escapeHtml } from "../lib/html";
import { emailsName, readStop, stopEmails, stoppable } from "../services/stop-emails";

/**
 * The page behind the stop link in alert emails. Mail apps and virus scanners open links on their own, so opening it
 * changes nothing: only its button does, or a mail app's own unsubscribe button (RFC 8058), which sends the same POST.
 * No sign-in and no check of where the request comes from: the link itself is the permission.
 */
export function stopEmailRoutes() {
  const app = new Hono<AppEnv>();
  const page = (c: Context<AppEnv>, status: 200 | 400, title: string, body: string) =>
    c.html(
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;padding:48px 20px;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#18181b}
main{max-width:460px;margin:0 auto}
h1{font-size:21px;line-height:1.35;margin:0 0 10px}
p{margin:0 0 20px;overflow-wrap:anywhere}
button{font:inherit;font-weight:600;padding:10px 18px;border:0;border-radius:8px;background:#4338ca;color:#fff;cursor:pointer}
@media (prefers-color-scheme:dark){body{background:#18181b;color:#f4f4f5}}
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body>
</html>`,
      status,
      {
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    );
  const text = (s: string) => `<p>${escapeHtml(s)}</p>`;
  const invalid = (c: Context<AppEnv>) => page(c, 400, "This link doesn't work", text("Part of it may be missing. Open it again from the email, or ask whoever sent you the emails to take you off the list."));
  const gone = (c: Context<AppEnv>) => page(c, 200, "You don't get these emails any more", text("Your address isn't on the list for them."));

  app.get("/", async (c) => {
    const stop = await readStop(c.get("rt"), c.req.query("t") ?? "");
    if (!stop) return invalid(c);
    const alert = await stoppable(c.get("rt"), stop);
    if (!alert) return gone(c);
    // Without an action, the form goes to this same address, whatever path OpenRev is served under.
    return page(c, 200, "Stop these emails?", `${text(`${stop.email} will no longer get ${emailsName(alert)} for ${alert.domain}. Others on the list still get them.`)}<form method="post"><button>Stop these emails</button></form>`);
  });

  app.post("/", async (c) => {
    const stop = await readStop(c.get("rt"), c.req.query("t") ?? "");
    if (!stop) return invalid(c);
    return (await stopEmails(c.get("rt"), stop)) ? page(c, 200, "Done", text(`${stop.email} won't get these emails any more.`)) : gone(c);
  });
  return app;
}
