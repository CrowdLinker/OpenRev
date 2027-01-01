// All the way without a developer: a key from the dashboard, the change on the shop's page, the look at it in both sizes, the
// start, and a visitor who sees it and is counted. With the real server at one address and the shop at another.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { buildSync } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { invalidateSite } from "../src/server/services/sites";
import { testsLine, WAIT_MS } from "../src/shared/tests-line";
import { testDb, testRuntime } from "./helpers";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
const until = <T>(get: () => T | Promise<T>, check: (got: T) => void, timeout = 12_000) => vi.waitFor(async () => check(await get()), { timeout, interval: 50 });

describe.skipIf(!CHROME && !process.env.CI)("a test without a developer", () => {
  it("goes from the dashboard to the page, and from there to visitors", async () => {
    const files = Object.fromEntries(["script", "tests-head", "tests-edit", "tests"].map((name) => [name === "script" ? "/js/script.js" : `/js/script.${name}.js`, buildSync({ entryPoints: [`src/tracker/${name}.ts`], bundle: true, write: false, format: "iife", target: ["es2020"], minify: true, define: { __HASH_MODE__: "false", __COOKIELESS__: "false", __CONSENT__: "false" } }).outputFiles[0].text]));
    const db = await testDb();
    const rt = await testRuntime(db);
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('site', 'localhost', 'Shop', 'UTC', 'USD', '{}', 0)");
    await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('owner', 'owner@example.com', 'Owner', 'x', 0)");
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', 'owner', 'owner', 1, 0)");
    const cookie = `${SESSION_COOKIE}=${await createSession(db, "owner")}`;
    const app = createApp(() => rt);
    const openrev = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const server = serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (files[new URL(req.url).pathname] ? new Response(files[new URL(req.url).pathname], { headers: { "Content-Type": "text/javascript" } }) : app.fetch(req)) }, () => resolve(server));
    });
    const base = `http://127.0.0.1:${(openrev.address() as AddressInfo).port}`;
    let pages: string[] = [];
    const shop = createServer((req, res) => {
      const line = testsLine(base, "site", pages).replace(`${WAIT_MS});`, "8000);");
      res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop</title><script defer src="${base}/js/script.js" data-website-id="site" data-domain="localhost" data-allow-localhost="true"></script>${line}</head><body><h1>Old headline</h1><p>Text</p></body></html>`);
    });
    await new Promise<void>((resolve) => shop.listen(0, "localhost", resolve));
    const page = `http://localhost:${(shop.address() as AddressInfo).port}/pricing`;
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
      const call = async (method: string, path = "", body?: unknown) => {
        const res = await fetch(`${base}/api/sites/site/tests${path}`, { method, headers: { Origin: base, Cookie: cookie, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
        const json = (await res.json()) as any;
        expect([res.ok, json.error]).toEqual([true, undefined]);
        return json;
      };
      const { id } = (await call("POST", "", { name: "Headline", pages: ["/pricing"] })).test;
      pages = (await call("GET", `/${id}`)).line;
      expect(pages).toEqual(["/pricing"]);

      const owner = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      owner.setDefaultTimeout(12_000);
      const tab = await owner.newPage();
      await tab.goto(`${page}#openrev_edit=${(await call("POST", `/${id}/edit`)).key}`);
      const bar = tab.locator("openrev-editor .bar");
      await bar.getByText("Changing").waitFor();
      await tab.locator("h1").click();
      await tab.locator("openrev-editor textarea").fill("New headline");
      await tab.locator("openrev-editor").getByRole("button", { name: "Change", exact: true }).click();
      for (const [size, width] of [["Phone", 390], ["Laptop", 1280]] as const) {
        const [win] = await Promise.all([tab.waitForEvent("popup"), tab.locator("openrev-editor").getByRole("button", { name: new RegExp(`^${size}`) }).click()]);
        await win.setViewportSize({ width, height: 800 });
        await win.locator("h1").getByText("New headline").waitFor();
        await until(() => bar.textContent(), (text) => expect(text).toContain(`${size} ✓`));
      }
      await until(async () => (await call("GET", `/${id}`)).test.config, (config) => expect(config).toMatchObject({ checked: expect.any(Number), changes: { parts: [{ is: "text", was: "Old headline", to: "New headline" }] } }));
      // The owner's looks at the page weren't visits.
      expect(await db.all("SELECT * FROM events")).toEqual([]);

      const { test } = await call("GET", `/${id}`);
      await call("POST", `/${id}/start`, { updated_at: test.updated_at });
      invalidateSite("site");
      const saw: number[] = [];
      for (let i = 0; i < 30 && new Set(saw).size < 2; i++) {
        const visitor = await browser.newContext({ userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
        await visitor.addInitScript("Object.defineProperty(navigator, 'webdriver', { value: false })");
        const visit = await visitor.newPage();
        await visit.goto(page);
        await until(() => visit.evaluate("getComputedStyle(document.documentElement).opacity"), (opacity) => expect(opacity).toBe("1"));
        const headline = await visit.innerText("h1");
        saw.push(headline === "New headline" ? 1 : 0);
        // The server has worked out the same version by itself: its place in the list.
        await until(() => db.all<{ version: number }>("SELECT version FROM test_visitors ORDER BY first_at"), (rows) => expect(rows.map((row) => Number(row.version))).toEqual(saw));
        await visitor.close();
      }
      expect(new Set(saw).size).toBe(2);
      expect((await call("GET", `/${id}`)).test.wrong).toBe(0);
    } finally {
      await browser?.close();
      shop.close();
      openrev.close();
      await db.close?.();
    }
  }, 60_000);
});
