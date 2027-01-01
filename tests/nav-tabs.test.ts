// The tabs of a website: what fits is in the row, the rest in "More", and Settings is always in sight. With the real
// build in a real browser.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fitTabs } from "../src/dashboard/lib/fit-tabs";
import { staticFiles } from "../src/runtime/node-static";
import { createApp } from "../src/server/app";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { testRuntime } from "./helpers";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));

describe("how many tabs fit", () => {
  it("all of them, when there's room for all: no room is kept for More", () => {
    expect(fitTabs([100, 100, 100], 308, 50, 0)).toBe(3);
    expect(fitTabs([100, 100, 100], 412, 50, 100)).toBe(3);
    expect(fitTabs([], 100, 50, 0)).toBe(0);
  });

  it("else as many as leave room for More and what's always there", () => {
    // 100 + 4 + 100 + 4 + 50 (More)
    expect(fitTabs([100, 100, 100], 307, 50, 0)).toBe(2);
    expect(fitTabs([100, 100, 100], 258, 50, 0)).toBe(2);
    expect(fitTabs([100, 100, 100], 257, 50, 0)).toBe(1);
    expect(fitTabs([100, 100, 100], 411, 50, 100)).toBe(2);
    // In order: a short one after one that doesn't fit isn't taken before it.
    expect(fitTabs([100, 200, 10], 240, 50, 0)).toBe(1);
    expect(fitTabs([100, 100], 20, 50, 0)).toBe(0);
  });
});

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("the tabs of a website", { timeout: 60_000 }, () => {
  let browser: Browser;
  let built: string;
  let server: Server;
  let origin: string;
  let session: string;
  beforeAll(async () => {
    built = mkdtempSync(join(tmpdir(), "openrev-build-"));
    await build({ configFile: "vite.config.ts", logLevel: "error", build: { outDir: built, emptyOutDir: true } });
    browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
    const rt = await testRuntime();
    await rt.db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'a@example.com', 'A', 'x', 0)");
    const settings = JSON.stringify({ replay: { enabled: true, heatmaps: true } });
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES ('s1', 'shop.test', 'Shop', 'UTC', 'USD', ?, 0, 'sharetoken1')", [settings]);
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES ('s1', 'u1', 'owner', 0)");
    session = await createSession(rt.db, "u1");
    const app = createApp(() => rt, { staticHandler: staticFiles(built) });
    server = serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch }) as Server;
    if (!server.listening) await new Promise((r) => server.once("listening", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    server?.close();
    rmSync(built, { recursive: true, force: true });
  });

  async function open(path: string, width = 1280) {
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    await context.addCookies([{ name: SESSION_COOKIE, value: session, url: origin }]);
    const page = await context.newPage();
    // What the row looks like in each frame, from its first one on.
    await page.addInitScript(() => {
      const seen: string[] = ((window as never as { seen: string[] }).seen = []);
      const look = () => {
        const nav = document.querySelector("nav");
        const now = nav && [...nav.querySelectorAll<HTMLElement>("a, button")].filter((e) => getComputedStyle(e).visibility === "visible").map((e) => `${e.textContent} ${Math.round(e.getBoundingClientRect().left)}`).join(", ");
        if (now && now !== seen.at(-1)) seen.push(now);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await page.goto(origin + path);
    await page.locator("nav").waitFor();
    return page;
  }
  const inRow = (page: Page) => page.locator("nav > [data-row] > a:visible").allTextContents();
  const more = (page: Page) => page.locator("nav").getByRole("button", { name: /^More/ });
  const menu = (page: Page) => page.locator("nav .card a");
  const overflow = (page: Page) => page.locator("nav").evaluate((nav) => nav.scrollWidth - nav.clientWidth);
  const ALL = ["Dashboard", "Realtime", "Visitors", "Recordings", "Heatmaps", "Revenue", "MRR", "Funnels", "Forms", "Tests", "Social", "Crawlers", "Speed", "Health"];

  it.each([768, 1024, 1280, 1920])("keeps Settings in sight, with the rest in More, in the same order (%i px)", async (width) => {
    const page = await open("/sites/s1", width);
    const row = await inRow(page);
    expect(row.length).toBeGreaterThan(3);
    expect(row.length).toBeLessThan(ALL.length);
    await more(page).click();
    expect([...row, ...(await menu(page).allTextContents())]).toEqual(ALL);
    await expect.poll(() => page.getByRole("link", { name: "Settings", exact: true }).evaluate((e) => e.getBoundingClientRect().right <= innerWidth)).toBe(true);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    // Each tab is there once for a screen reader.
    expect(await page.locator("nav").getByRole("link", { name: "Health", exact: true }).count()).toBe(1);
    await page.context().close();
  });

  it("has no More when everything fits", async () => {
    const page = await open("/share/sharetoken1");
    expect(await inRow(page)).toEqual(["Dashboard", "Realtime", "Revenue", "MRR", "Funnels"]);
    expect(await page.locator("nav button").count()).toBe(0);
    await page.context().close();
  });

  it("shows the page you're on when it's in More, and the same tabs as on the others", async () => {
    const page = await open("/sites/s1");
    const row = await inRow(page);
    await more(page).click();
    await menu(page).filter({ hasText: "Health" }).click();
    await page.waitForURL("**/sites/s1/health");
    // Closed, and with the page's name.
    expect(await menu(page).count()).toBe(0);
    expect(await page.getByRole("button", { name: "More: Health" }).textContent()).toBe("Health");
    expect(await inRow(page)).toEqual(row);
    await more(page).click();
    expect(await page.locator('nav [aria-current="page"]:visible').allTextContents()).toEqual(["Health"]);
    await page.context().close();
  });

  it("doesn't move while the page loads", async () => {
    for (const path of ["/sites/s1", "/sites/s1/health"]) {
      const page = await open(path);
      await page.waitForLoadState("networkidle");
      expect(await page.evaluate(() => (window as never as { seen: string[] }).seen)).toHaveLength(1);
      await page.context().close();
    }
  });

  it("follows the window, and scrolls on a phone with Settings at the edge", async () => {
    const page = await open("/sites/s1");
    const wide = await inRow(page);
    await page.setViewportSize({ width: 900, height: 800 });
    await expect.poll(async () => (await inRow(page)).length).toBeLessThan(wide.length);
    await page.setViewportSize({ width: 390, height: 800 });
    await expect.poll(() => inRow(page)).toEqual(ALL);
    expect(await page.locator("nav button").count()).toBe(0);
    expect(await overflow(page)).toBeGreaterThan(500);
    const settings = page.getByRole("link", { name: "Settings", exact: true });
    expect(await settings.evaluate((e) => e.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await settings.click();
    await page.waitForURL("**/sites/s1/settings");
    // The page itself doesn't scroll sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect.poll(() => inRow(page)).toEqual(wide);
    await page.context().close();
  });

  it("has the open tab in sight on a phone", async () => {
    /** Where the open tab is: within the row, and not under Settings. */
    const place = (page: Page) =>
      page.evaluate(() => {
        const [nav, tab, end] = ["nav", 'nav [data-row] > [aria-current="page"]', "nav [data-pinned]"].map((q) => document.querySelector(q)!.getBoundingClientRect());
        return { seen: tab.left >= nav.left && tab.right <= end.left, row: document.querySelector("nav")!.scrollLeft, page: [scrollX, scrollY], focus: document.activeElement?.tagName };
      });
    for (const [path, scrolls] of [["", false], ["/realtime", false], ["/tests", true], ["/health", true]] as const) {
      const page = await open(`/sites/s1${path}`, 390);
      const got = await place(page);
      expect(got, path).toEqual({ seen: true, row: scrolls ? expect.any(Number) : 0, page: [0, 0], focus: "BODY" });
      expect(got.row > 0, path).toBe(scrolls);
      await page.context().close();
    }
    const page = await open("/sites/s1/health", 390);
    // Someone scrolls back and opens one that's in sight: the row stays where it is.
    await page.locator("nav").evaluate((e) => (e.scrollLeft = 0));
    await page.getByRole("link", { name: "Realtime", exact: true }).click();
    await page.waitForURL("**/sites/s1/realtime");
    expect(await place(page)).toMatchObject({ seen: true, row: 0 });
    await page.context().close();
    // Also when the window was wide before.
    const wide = await open("/sites/s1/health");
    await wide.setViewportSize({ width: 390, height: 800 });
    await expect.poll(async () => (await place(wide)).seen).toBe(true);
    await wide.context().close();
  });

  it("works with the keyboard", async () => {
    const page = await open("/sites/s1");
    const focused = () => page.evaluate(() => document.activeElement?.textContent);
    await more(page).focus();
    await page.keyboard.press("ArrowDown");
    const names = await menu(page).allTextContents();
    expect(await more(page).getAttribute("aria-expanded")).toBe("true");
    await expect.poll(focused).toBe(names[0]);
    await page.keyboard.press("ArrowDown");
    expect(await focused()).toBe(names[1]);
    await page.keyboard.press("End");
    expect(await focused()).toBe(names.at(-1));
    await page.keyboard.press("ArrowDown");
    expect(await focused()).toBe(names[0]);
    await page.keyboard.press("ArrowUp");
    expect(await focused()).toBe(names.at(-1));
    await page.keyboard.press("Escape");
    expect(await menu(page).count()).toBe(0);
    expect(await focused()).toBe("More");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.waitForURL("**/sites/s1/health");
    await page.context().close();
  });

  it("loads Heatmaps anew, in the row and in More", async () => {
    for (const width of [1280, 640]) {
      const page = await open("/sites/s1", width);
      await page.evaluate(() => ((window as never as { same: boolean }).same = true));
      const hidden = !(await inRow(page)).includes("Heatmaps");
      expect(hidden).toBe(width === 640);
      if (hidden) await more(page).click();
      await page.locator("nav").getByRole("link", { name: "Heatmaps", exact: true }).click();
      await page.waitForURL("**/sites/s1/heatmaps");
      await page.locator("nav").waitFor();
      expect(await page.evaluate(() => "same" in window)).toBe(false);
      await page.context().close();
    }
  });
});
