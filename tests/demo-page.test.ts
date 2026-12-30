// What DEMO_MODE adds to the dashboard's HTML: the bar, the title and the picture of shared links. On every runtime, and
// nothing at all without DEMO_MODE.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { staticFiles } from "../src/runtime/node-static";
import { createVercelHandler } from "../src/runtime/vercel";
import { createApp } from "../src/server/app";
import { demoPageFromEnv, demoPageProblems, withDemoPage } from "../src/server/lib/demo-page";
import { testRuntime } from "./helpers";

vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));
const { default: worker } = await import("../src/runtime/cloudflare");

const HTML = `<!doctype html>
<html lang="en">
  <head>
    <base href="/" />
    <title>OpenRev</title>
    <script>var theme = 1;</script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;
const BASE = "https://demo.example";
const LINKS = { DEMO_LINK: "Start free | https://example.com/start?a=1&b=2", DEMO_LINK_2: "Our website | https://example.com" };

/** The page at `path` with these variables, from each runtime. */
const runtimes: Record<string, (env: Record<string, string>, path: string) => Promise<Response>> = {
  node: async (env, path) => {
    const dir = mkdtempSync(join(tmpdir(), "demo-page-"));
    writeFileSync(join(dir, "index.html"), HTML);
    const rt = await testRuntime();
    rt.config.demoPage = demoPageFromEnv(env);
    return createApp(() => rt, { staticHandler: staticFiles(dir) }).request(BASE + path);
  },
  cloudflare: async (env, path) => {
    const assets = { fetch: async () => new Response(HTML, { headers: { "Content-Type": "text/html" } }) };
    return worker.fetch(new Request(BASE + path), { ...env, ASSETS: assets, DB: {} } as never, { waitUntil() {}, passThroughOnException() {} } as never);
  },
  vercel: async (env, path) => createVercelHandler({ env, indexHtml: HTML, waitUntil: () => {} }).fetch(new Request(BASE + path)),
};

describe("settings", () => {
  it("are nothing without DEMO_MODE, whatever else is set", () => {
    for (const mode of [undefined, "", "false", "1", "TRUE"]) {
      expect(demoPageFromEnv({ ...LINKS, DEMO_TITLE: "x", DEMO_MODE: mode })).toBeUndefined();
      expect(demoPageProblems({ DEMO_LINK: "bad", DEMO_MODE: mode })).toEqual([]);
    }
    expect(withDemoPage(HTML, undefined, BASE)).toBe(HTML);
  });

  it("have neutral defaults and no links", () => {
    const demo = demoPageFromEnv({ DEMO_MODE: "true" })!;
    expect(demo.links).toEqual([]);
    expect(demo.title).toBe("OpenRev demo");
    const page = withDemoPage(HTML, demo, BASE);
    expect(page).toContain("This is a demo with made-up data.");
    expect(page).not.toContain("<a ");
    expect(page).toContain(`<meta property="og:image" content="${BASE}/demo-card.png" />`);
  });

  it("leave out links that aren't a text and a web address, and say so", () => {
    for (const bad of ["Start", "https://example.com", " | https://example.com", "Start | example.com", "Start | javascript:alert(1)", "Start | data:text/html,x"]) {
      expect(demoPageFromEnv({ DEMO_MODE: "true", DEMO_LINK: bad })!.links).toEqual([]);
      expect(demoPageProblems({ DEMO_MODE: "true", DEMO_LINK: bad })).toHaveLength(1);
    }
    expect(demoPageFromEnv({ DEMO_MODE: "true", DEMO_IMAGE: "javascript:alert(1)" })!.image).toBeUndefined();
    expect(demoPageProblems({ DEMO_MODE: "true", DEMO_IMAGE: "nope" })).toHaveLength(1);
    expect(demoPageProblems({ DEMO_MODE: "true", ...LINKS })).toEqual([]);
  });

  it("are text in the page, never markup", () => {
    const page = withDemoPage(HTML, demoPageFromEnv({ DEMO_MODE: "true", DEMO_TITLE: `</title><script>x</script>"$&`, DEMO_LINK: `<img src=x> | https://example.com/"onclick="x` })!, BASE);
    expect(page.match(/<script/g)).toHaveLength(1);
    expect(page).not.toContain("<img");
    expect(page).not.toContain('"onclick');
    expect(page).toContain("$&#38;");
  });
});

describe.each(Object.keys(runtimes))("the page on %s", (name) => {
  const get = async (env: Record<string, string>, path = "/share/abc") => {
    const res = await runtimes[name](env, path);
    expect(res.status).toBe(200);
    return { html: await res.text(), policy: res.headers.get("content-security-policy") };
  };

  it("has no trace of a demo without DEMO_MODE", async () => {
    const { html } = await get({ ...LINKS, DEMO_TITLE: "My demo" });
    expect(html).toBe(HTML);
  });

  it("has the bar before the app, the title and the picture with it", async () => {
    const plain = await get({});
    const { html, policy } = await get({ DEMO_MODE: "true", ...LINKS, DEMO_TITLE: "My demo", DEMO_IMAGE: "https://example.com/card.png" });
    expect(html.indexOf('id="demo-bar"')).toBeLessThan(html.indexOf('id="root"'));
    expect(html).toContain('<a href="https://example.com/start?a=1&#38;b=2" target="_top">Start free</a><a href="https://example.com/" target="_top">Our website</a>');
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html).toContain("<title>My demo</title>");
    expect(html).toContain('<meta property="og:image" content="https://example.com/card.png" />');
    // Nothing in it needs a wider content policy.
    expect(policy).toBe(plain.policy);
  });

  it("points at the picture with the instance's address", async () => {
    expect((await get({ DEMO_MODE: "true" })).html).toContain(`content="${BASE}/demo-card.png"`);
  });
});
