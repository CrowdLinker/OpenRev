// The dashboard is open while OpenRev is updated: the parts it loads later have new names then, and the old ones are gone.
// With the real build in a real browser, under a sub-path.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isOther, mayReload } from "../src/dashboard/lib/renew";
import { staticFiles } from "../src/runtime/node-static";
import { createApp } from "../src/server/app";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { testRuntime } from "./helpers";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
const MINUTE = 60_000;
const SAYS = "This part couldn't be loaded";

describe("reloading by itself", () => {
  it("happens once in ten minutes at most", () => {
    const now = Date.UTC(2026, 5, 10);
    expect(mayReload(null, now)).toBe(true);
    expect(mayReload("nonsense", now)).toBe(true);
    for (const ago of [0, 1, 9 * MINUTE, -MINUTE]) expect(mayReload(String(now - ago), now), String(ago)).toBe(false);
    expect(mayReload(String(now - 10 * MINUTE), now)).toBe(true);
  });

  it("needs another version of the dashboard", () => {
    const page = (name: string) => `<head><script type="module" crossorigin src="./assets/${name}"></script></head>`;
    expect(isOther(page("index-b.js"), "index-a.js")).toBe(true);
    expect(isOther(page("index-a.js"), "index-a.js")).toBe(false);
    expect(isOther("<h1>Sign in to the hotel's Wi-Fi</h1>", "index-a.js")).toBe(false);
    expect(isOther(page("index-b.js"), undefined)).toBe(false);
  });
});

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("a dashboard that's open during an update", { timeout: 60_000 }, () => {
  let browser: Browser;
  let built: string;
  const ends: (() => unknown)[] = [];
  beforeAll(async () => {
    built = mkdtempSync(join(tmpdir(), "openrev-build-"));
    await build({ configFile: "vite.config.ts", logLevel: "error", build: { outDir: built, emptyOutDir: true } });
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    for (const end of ends) await end();
    rmSync(built, { recursive: true, force: true });
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "openrev-dashboard-"));
    cpSync(built, dir, { recursive: true });
    const rt = await testRuntime();
    rt.config.basePath = "/analytics";
    await rt.db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'a@example.com', 'A', 'x', 0)");
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES ('s1', 'shop.test', 'Shop', 'UTC', 'USD', '{}', 0, 'sharetoken1')");
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES ('s1', 'u1', 'owner', 0)");
    const app = createApp(() => rt, { staticHandler: staticFiles(dir) });
    /** Files that are answered with the dashboard's HTML, as Cloudflare does with those it doesn't have. */
    const asHtml = new Set<string>();
    const server = serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req: Request) => {
        const url = new URL(req.url);
        url.pathname = url.pathname.replace(/^\/analytics/, "") || "/";
        if (url.pathname === "/frame") return new Response(`<iframe src="/analytics/share/sharetoken1" style="width:1200px;height:900px"></iframe>`, { headers: { "Content-Type": "text/html" } });
        if ([...asHtml].some((name) => url.pathname.includes(name))) return new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
        return app.fetch(new Request(url, req));
      },
    }) as Server;
    if (!server.listening) await new Promise((r) => server.once("listening", r));
    ends.push(() => (server.closeAllConnections(), server.close(), rmSync(dir, { recursive: true, force: true })));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addCookies([{ name: SESSION_COOKIE, value: await createSession(rt.db, "u1"), url: origin }]);
    const page = await context.newPage();
    let loads = 0;
    page.on("request", (r) => void (r.isNavigationRequest() && !r.url().endsWith("/frame") && loads++));
    /** A new build: all files have new names, except that `without` is missing. */
    const update = (without?: string) => {
      const assets = join(dir, "assets");
      const names = readdirSync(assets);
      const renamed = (text: string) => names.reduce((t, name) => t.replaceAll(name, name.replace(/(\.\w+)$/, "2$1")), text);
      for (const name of names) {
        if (!name.endsWith(".map")) writeFileSync(join(assets, name), renamed(readFileSync(join(assets, name), "utf8")));
        renameSync(join(assets, name), join(assets, renamed(name)));
      }
      writeFileSync(join(dir, "index.html"), renamed(readFileSync(join(dir, "index.html"), "utf8")));
      if (without) for (const name of readdirSync(assets)) if (name.startsWith(without)) rmSync(join(assets, name));
    };
    const open = async (path: string) => {
      await page.goto(origin + path);
      loads = 0;
    };
    return { rt, dir, page, open, update, asHtml, loads: () => loads };
  }
  const realtime = (page: Page) => page.getByRole("link", { name: "Realtime" }).click();

  it("is loaded again by itself, at the same address, and has the part then", async () => {
    const { page, open, update, loads } = await setup();
    await open("/analytics/sites/s1/funnels");
    await page.getByRole("link", { name: "Realtime" }).waitFor();
    update();
    await realtime(page);
    await page.locator("canvas").waitFor();
    expect([loads(), new URL(page.url()).pathname, await page.getByText(SAYS).count()]).toEqual([1, "/analytics/sites/s1/realtime", 0]);
  });

  it("isn't loaded again and again when the part stays away: it says so, and the rest of the page stays", async () => {
    const { page, open, update, loads } = await setup();
    await open("/analytics/sites/s1/funnels");
    await page.getByRole("link", { name: "Realtime" }).waitFor();
    update("Globe");
    await realtime(page);
    await page.getByText(SAYS).waitFor();
    await vi.waitFor(() => expect(loads()).toBe(1));
    await page.waitForTimeout(1500);
    expect([loads(), await page.getByText(SAYS).count(), await page.getByText("Live visitors").count()]).toEqual([1, 1, 1]);
    // Another update brings nothing by itself so soon. The button does it.
    await page.getByRole("button", { name: "Reload" }).click();
    await vi.waitFor(() => expect(loads()).toBe(2));
    // The other pages still work.
    await page.getByRole("link", { name: "Funnels" }).click();
    await page.waitForURL(/\/funnels$/);
    expect(await page.getByText(SAYS).count()).toBe(0);
  });

  it("keeps what was typed: it says so instead", async () => {
    const { page, open, update, loads } = await setup();
    // Opened with the list of countries, so the browser doesn't have the map yet.
    await page.addInitScript(() => localStorage.setItem("openrev_tab_locations", '"country"'));
    await open("/analytics/sites/s1");
    await page.getByTitle("Add a note to the chart").click();
    const note = page.locator("form input:not([type=date])").last();
    await note.fill("Launched the summer sale");
    update();
    await page.getByRole("button", { name: "Map", exact: true }).dispatchEvent("click");
    await page.getByText(SAYS).waitFor();
    await page.waitForTimeout(500);
    expect([loads(), await note.inputValue()]).toEqual([0, "Launched the summer sale"]);
  });

  it("stays as it is when there's no new version: the file is blocked, or the connection is gone", async () => {
    const { page, open, loads } = await setup();
    await open("/analytics/sites/s1/funnels");
    await page.route("**/assets/Globe*", (r) => r.abort());
    await realtime(page);
    await page.getByText(SAYS).waitFor();
    expect([loads(), await page.getByText("Live visitors").count()]).toEqual([0, 1]);
  });

  it("does the same for the map's data, on a share page, and in another website's frame", async () => {
    const { page, open, update, loads } = await setup();
    await open("/frame");
    const frame = page.frameLocator("iframe");
    await frame.getByRole("link", { name: "Realtime" }).waitFor();
    await frame.locator("svg path.stroke-white").first().waitFor();
    update();
    await frame.getByRole("link", { name: "Realtime" }).click();
    await frame.locator("canvas").waitFor();
    expect(loads()).toBe(1);
    const other = await setup();
    await other.page.route("**/assets/countries*", (r) => r.abort());
    await other.open("/analytics/share/sharetoken1");
    await other.page.getByText(SAYS).waitFor();
    expect([other.loads(), await other.page.getByText("Devices").count()]).toEqual([0, 1]);
  });

  it("keeps the navigation when a page can't be drawn", async () => {
    const { page, open, loads } = await setup();
    await page.route("**/stats/realtime*", (r) => r.fulfill({ json: { sessions: 5 } }));
    await open("/analytics/sites/s1/realtime");
    await page.getByText(SAYS).waitFor();
    await page.getByRole("link", { name: "Funnels" }).click();
    await vi.waitFor(async () => expect(await page.getByText(SAYS).count()).toBe(0));
    expect([loads(), await page.getByRole("link", { name: "Realtime" }).count()]).toEqual([0, 1]);
  });

  it("is loaded once more when it came before its files", async () => {
    const { page, open, asHtml, loads } = await setup();
    asHtml.add("/assets/index-");
    await open("/analytics/sites/s1/funnels");
    asHtml.clear();
    await page.getByRole("link", { name: "Realtime" }).waitFor({ timeout: 10_000 });
    expect(loads()).toBe(1);
    // Once: when they stay away, it doesn't go on.
    asHtml.add("/assets/index-");
    await page.reload();
    await page.waitForTimeout(4500);
    expect(loads()).toBe(2);
  });
});
