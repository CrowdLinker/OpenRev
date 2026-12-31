// The first visit to a dashboard after a quiet spell: what's at the top is asked for first, and a report that the
// database refused ends in numbers for someone who stays. With the real build in a real browser.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { staticFiles } from "../src/runtime/node-static";
import { createApp } from "../src/server/app";
import { DatabaseBusyError, type Database } from "../src/server/db/types";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { testRuntime } from "./helpers";

const CHROME = [process.env.CHROME_PATH, "/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
const TOP = ["overview", "timeseries", "notes", "live"];
/** The main number of visitors. The lists show a 37 too, and can be there before it. */
const visitors = (page: Page) => page.locator("button", { hasText: /^Visitors\s*37/ });

// On GitHub a missing browser is a failure, not a reason to skip.
describe.skipIf(!CHROME && !process.env.CI)("the first visit to a dashboard", { timeout: 60_000 }, () => {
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

  /**
   * `refusals`: how many requests for the main numbers the database refuses. The first refusal reaches the page before
   * the answers to the rest of the top, or only once a list was asked for (`late`): on its own, that's up to the computer.
   */
  async function setup(refusals = 0, late = false) {
    const rt = await testRuntime();
    const { db } = rt;
    await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'a@example.com', 'A', 'x', 0)");
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES ('s1', 'shop.test', 'Shop', 'UTC', 'USD', '{}', 0, 'sharetoken1')");
    await db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES ('s1', 'u1', 'owner', 0)");
    const now = Date.now();
    for (let i = 0; i < 37; i++) await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, source, channel) VALUES (?, 's1', ?, ?, ?, 1, 'Direct', 'Direct')", [`session-${i}`, `visitor-${i}`, now - 2 * 86_400_000, now - 2 * 86_400_000]);
    await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name) VALUES ('e1', 's1', 'session-1', 'visitor-1', ?, 'goal', 'signup')", [now - 2 * 86_400_000]);
    let asks = 0;
    const first = async (sql: string, params?: unknown[]) => {
      if (sql.includes("AS new_visitors") && asks <= refusals) throw new DatabaseBusyError(new Error("D1 DB is overloaded"));
      return db.first(sql, params as never);
    };
    rt.db = { ...db, limitedQueries: true, busyMs: () => 1, first: first as Database["first"] };
    const app = createApp(() => rt, { staticHandler: staticFiles(built) });
    const asked: string[] = [];
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const server = serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req: Request) => {
        if (req.url.includes("/stats/overview")) asks++;
        const main = req.url.includes("/stats/overview");
        const res = await app.fetch(req);
        const waits = late ? main : !main && TOP.some((report) => req.url.includes(`/stats/${report}`));
        if (refusals && waits) await released;
        if (res.status === 503) {
          const sooner = new Response(res.body, res);
          sooner.headers.set("Retry-After", "1");
          return sooner;
        }
        return res;
      },
    }) as Server;
    if (!server.listening) await new Promise((r) => server.once("listening", r));
    ends.push(() => (server.closeAllConnections(), server.close()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addCookies([{ name: SESSION_COOKIE, value: await createSession(db, "u1"), url: origin }]);
    const page = await context.newPage();
    // As the browser sends them: over several connections, they can arrive in another order.
    page.on("request", (r) => {
      const report = /\/stats\/([^?]+)/.exec(r.url())?.[1];
      if (report) asked.push(report);
      if (late && report === "breakdown/channel") release();
    });
    // Once the page itself has read the refusal.
    page.on("requestfinished", async (r) => {
      if (!late && r.url().includes("/stats/overview")) await page.evaluate(() => new Promise((done) => setTimeout(done))).then(release, release);
    });
    return { page, origin, asked };
  }

  it.each(["/share/sharetoken1", "/sites/s1"])("asks for what's at the top first (%s)", async (path) => {
    const { page, origin, asked } = await setup();
    await page.goto(origin + path);
    await visitors(page).waitFor();
    await expect.poll(() => asked.includes("breakdown/goal")).toBe(true);
    expect(asked[0]).toBe("meta");
    expect(asked.slice(1, 5)).toEqual(TOP);
    // Only the pages that list goals ask for their names.
    expect(asked).not.toContain("goal-names");
  });

  it("asks again for numbers that were refused, before anything else that waits, and shows them", async () => {
    const { page, origin, asked } = await setup(2);
    await page.goto(`${origin}/share/sharetoken1`);
    await visitors(page).waitFor();
    expect(asked.filter((name) => name === "overview")).toHaveLength(3);
    // The lists waited with it.
    expect(asked.lastIndexOf("overview")).toBeLessThan(asked.indexOf("breakdown/channel"));
    await expect.poll(() => asked.includes("breakdown/goal")).toBe(true);
    expect(await page.getByText("The database is busy").count()).toBe(0);
  });

  it("asks again too when a list was asked for before the refusal came", async () => {
    const { page, origin, asked } = await setup(2, true);
    await page.goto(`${origin}/share/sharetoken1`);
    await visitors(page).waitFor();
    expect(asked.filter((name) => name === "overview")).toHaveLength(3);
    expect(asked.indexOf("breakdown/channel")).toBeLessThan(asked.indexOf("overview", asked.indexOf("overview") + 1));
    // From the refusal on, nothing goes before it.
    expect(asked.slice(asked.lastIndexOf("overview") - 1, asked.lastIndexOf("overview") + 1)).toEqual(["overview", "overview"]);
    await expect.poll(() => asked.includes("breakdown/goal")).toBe(true);
    expect(await page.getByText("The database is busy").count()).toBe(0);
  });

  it("still offers the goals where they're picked", async () => {
    const { page, origin } = await setup();
    await page.goto(`${origin}/sites/s1/visitors`);
    await page.locator("option", { hasText: "signup" }).waitFor({ state: "attached" });
    await page.goto(`${origin}/sites/s1/settings`);
    await page.locator('#kpi-goals option[value="signup"]').waitFor({ state: "attached" });
    await page.goto(`${origin}/sites/s1/funnels`);
    await page.getByRole("button", { name: "New funnel" }).first().click();
    await page.locator('#goal-names option[value="signup"]').waitFor({ state: "attached" });
  });
});
