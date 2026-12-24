// The Content-Security-Policy of the dashboard's HTML (src/server/lib/page-policy.ts), on every runtime.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { staticFiles } from "../src/runtime/node-static";
import { createVercelHandler } from "../src/runtime/vercel";
import { createApp } from "../src/server/app";
import { pagePolicy } from "../src/server/lib/page-policy";
import { testRuntime } from "./helpers";

// The Worker entry imports cloudflare:sockets for SMTP, which only exists on Workers.
vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));
const { default: worker } = await import("../src/runtime/cloudflare");

const HTML = readFileSync(new URL("../src/dashboard/index.html", import.meta.url), "utf8");
const directive = (policy: string | null, name: string) => (policy ?? "").split("; ").find((d) => d.startsWith(`${name} `));

const RUNTIMES: [string, () => Promise<(path: string) => Promise<Response>>][] = [
  [
    "Node",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "openrev-"));
      writeFileSync(join(dir, "index.html"), HTML);
      const rt = await testRuntime();
      const app = createApp(() => rt, { staticHandler: staticFiles(dir) });
      return async (path) => app.request(`http://openrev.test${path}`);
    },
  ],
  [
    "Cloudflare",
    async () => {
      const ASSETS = { fetch: async () => new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } }) };
      const env = { DB: {} as never, ASSETS, OPENREV_SECRET: "test-secret", BASE_PATH: "/analytics" };
      return async (path) => worker.fetch(new Request(`https://openrev.example${path}`), env, { waitUntil: () => {} });
    },
  ],
  [
    "Vercel",
    async () => {
      const handler = createVercelHandler({ env: { BASE_PATH: "/analytics" }, indexHtml: HTML });
      return async (path) => handler.fetch(new Request(`https://openrev.vercel.app${path}`));
    },
  ],
];

describe.each(RUNTIMES)("the dashboard's page policy (%s)", (_name, makeGet) => {
  it("keeps a seller's report out of caches, search engines and frames", async () => {
    const get = await makeGet();
    const res = await get(`/report/${"a".repeat(32)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect((await get("/sites/abc")).headers.get("x-robots-tag")).toBeNull();
  });

  it("runs the build's own scripts only, in no other site's frame", async () => {
    const get = await makeGet();
    const res = await get("/sites/abc");
    expect(res.status).toBe(200);
    const policy = res.headers.get("content-security-policy");
    // The page's one inline script (the theme) is allowed by its hash, as sent.
    const inline = [...(await res.text()).matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    expect(inline).toHaveLength(1);
    expect(directive(policy, "script-src")).toBe(`script-src 'self' 'sha256-${createHash("sha256").update(inline[0]).digest("base64")}'`);
    expect(directive(policy, "connect-src")).toBe("connect-src 'self'");
    expect(directive(policy, "object-src")).toBe("object-src 'none'");
    expect(directive(policy, "base-uri")).toBe("base-uri 'self'");
    expect(directive(policy, "frame-ancestors")).toBe("frame-ancestors 'none'");
  });

  it("lets a recording load its page's styles and fonts, and no more than that", async () => {
    const get = await makeGet();
    const usual = (await get("/sites/abc/recordings")).headers.get("content-security-policy");
    const policy = (await get("/sites/abc/recordings/def")).headers.get("content-security-policy");
    expect(directive(usual, "style-src")).toBe("style-src 'self' 'unsafe-inline'");
    expect(directive(policy, "style-src")).toBe("style-src 'self' 'unsafe-inline' https:");
    expect(directive(policy, "font-src")).toBe("font-src 'self' data: https:");
    for (const name of ["default-src", "script-src", "connect-src", "object-src", "base-uri", "frame-ancestors"]) expect(directive(policy, name)).toBe(directive(usual, name));
  });

  it("keeps the page that connects assistants out of frames, where someone could be tricked into pressing Allow", async () => {
    const get = await makeGet();
    // With an app's address in the query, and in the forms a proxy or a browser may send the path.
    for (const path of ["/oauth/authorize?client_id=https%3A%2F%2Fchat.example%2Fclient.json&redirect_uri=x", "/oauth/authorize", "/oauth/authorize/"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("x-frame-options"), path).toBe("DENY");
      expect(directive(res.headers.get("content-security-policy"), "frame-ancestors"), path).toBe("frame-ancestors 'none'");
      // The app's request is in the address: no other site gets it as a referrer.
      expect(res.headers.get("referrer-policy"), path).toBe("strict-origin-when-cross-origin");
    }
  });

  it("lets other sites embed public share pages", async () => {
    const get = await makeGet();
    const policy = (await get("/share/abcdefghij")).headers.get("content-security-policy");
    expect(directive(policy, "script-src")).toContain("script-src 'self'");
    expect(directive(policy, "frame-ancestors")).toBeUndefined();
  });
});

describe("pagePolicy", () => {
  it("allows no inline script when the page has none, and never a script with a src", async () => {
    expect(directive(await pagePolicy('<script type="module" crossorigin src="./assets/index.js"></script>', "/"), "script-src")).toBe("script-src 'self'");
    expect(directive(await pagePolicy(HTML, "/"), "script-src")).toContain("'sha256-");
  });
});
