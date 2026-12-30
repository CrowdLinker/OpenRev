/**
 * Static files for the Node.js server: the dashboard (a single-page app) and the tracking scripts. The dashboard's
 * HTML gets a <base href> for the path OpenRev is served under (src/server/lib/base-path.ts).
 */
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context, MiddlewareHandler } from "hono";
import { publicUrl, type AppEnv } from "../server/context";
import { isDashboardRoute, withBaseHref } from "../server/lib/base-path";
import { withDemoPage } from "../server/lib/demo-page";
import { pagePolicy } from "../server/lib/page-policy";

export function staticFiles(root: string): MiddlewareHandler<AppEnv> {
  const assets = serveStatic({
    root,
    onFound: (path, c) => {
      if (/\/assets\//.test(path)) c.header("Cache-Control", "public, max-age=31536000, immutable");
      else if (/\/js\/(script|badge)/.test(path)) {
        c.header("Cache-Control", "public, max-age=3600");
        c.header("Access-Control-Allow-Origin", "*");
      }
    },
  });
  const indexPath = join(root, "index.html");
  const dashboard = async (c: Context<AppEnv>) => {
    if (!existsSync(indexPath)) return c.text("Not found", 404);
    const html = readFileSync(indexPath, "utf8");
    c.header("Content-Security-Policy", await pagePolicy(html, c.req.path));
    const demo = c.get("rt")?.config.demoPage;
    return c.html(withBaseHref(demo ? withDemoPage(html, demo, publicUrl(c)) : html, c.get("basePath") ?? ""));
  };
  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    // Cloudflare's header rules for the same files, not something to serve.
    if (c.req.path === "/_headers") return c.text("Not found", 404);
    // The HTML depends on the prefix, so it never comes straight from the file.
    if (c.req.path === "/" || c.req.path === "/index.html") return dashboard(c);
    const res = await assets(c, async () => {});
    if (res) return res;
    // SPA fallback
    if (isDashboardRoute(c.req.path)) return dashboard(c);
    return c.text("Not found", 404);
  };
}
