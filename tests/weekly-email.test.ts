import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { moveAccountEmail, memberAlertScope } from "../src/server/services/account-email";
import { runScheduledAlerts, type AlertRow } from "../src/server/services/alerts";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { getSite } from "../src/server/services/sites";
import { startWeekly } from "../src/server/services/weekly-email";
import { sharedD1 } from "./d1";
import { pgliteDb } from "./pglite";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { makeWeeks, MONDAY } from "./weekly-data";

type Mail = { to: string[]; subject: string; html: string; text: string };
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe.each([["sqlite", testDb], ["pglite", pgliteDb], ["d1", sharedD1()], ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : [])] as [string, () => Promise<Database>][])("the weekly email for yourself (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let path: string;
  let siteId: string;
  let mails: Mail[];
  let as: (who: string, method?: string, sub?: string) => Promise<{ status: number; json: Json }>;
  beforeEach(async () => {
    vi.useFakeTimers({ now: MONDAY, toFake: ["Date"] });
    rt = await testRuntime(await makeDb());
    Object.assign(rt.config, { publicUrl: "https://openrev.test", resendApiKey: "k" });
    const app = createApp(() => rt);
    const sale = { source: "Google", amount: 5000 };
    siteId = (await makeWeeks(rt.db, { sales: [{ ...sale, week: 4, n: 1 }, { ...sale, week: 1, n: 12 }, { ...sale, week: 0, n: 5 }], visits: [0, 1].map((week) => ({ week, source: "Google", n: 60 })) })).id;
    path = `/api/sites/${siteId}/weekly-email`;
    const cookies = new Map<string, string>();
    for (const [who, role, revenue] of [["owner", "owner", 1], ["admin", "admin", 0], ["viewer", "viewer", 1]] as const) {
      await rt.db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [who, `${who}@example.net`]);
      await rt.db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, ?, 0)", [siteId, who, role, revenue]);
      cookies.set(who, `${SESSION_COOKIE}=${await createSession(rt.db, who)}`);
    }
    as = async (who, method = "GET", sub = "") => {
      const res = await app.request(path + sub, { method, headers: { Cookie: cookies.get(who) ?? "" } });
      return { status: res.status, json: await res.json() };
    };
    mails = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      mails.push(...(Array.isArray(body) ? body : [body]));
      return new Response("{}");
    });
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await rt.db.close?.();
  });
  const alerts = async () => (await rt.db.all<AlertRow>("SELECT * FROM alerts ORDER BY id")).map((a) => ({ id: a.id, on: Number(a.enabled), ...JSON.parse(a.config) }));

  it("is off until someone asks, is one email however often they do, and comes on Monday", async () => {
    expect((await as("owner")).json).toEqual({ on: false, email: "owner@example.net", emailEnabled: true, stopLink: true });
    await runScheduledAlerts(rt, MONDAY);
    expect(mails).toEqual([]);
    const answers = await Promise.all([1, 2, 3].map(() => as("owner", "POST")));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    await as("owner", "POST");
    expect(await alerts()).toEqual([{ id: `weekly-${siteId}-owner`, on: 1, email: "owner@example.net", frequency: "weekly", hour: 8 }]);
    expect((await as("owner")).json.on).toBe(true);
    // Not somebody else's.
    expect((await as("admin")).json.on).toBe(false);
    vi.setSystemTime(MONDAY + 7 * 86_400_000);
    await runScheduledAlerts(rt, MONDAY + 7 * 86_400_000);
    expect(mails.map((m) => m.to)).toEqual([["owner@example.net"]]);
    expect(mails[0].text).toContain("Stop these emails: https://openrev.test/api/stop-emails?t=");
  });

  it("is one email when a second click comes between looking and saving, also when the first id is another alert's", async () => {
    const site = (await getSite(rt.db, siteId))!;
    const owner = { id: "owner", email: "owner@example.net" };
    const first = `weekly-${siteId}-owner`;
    const twice = async () => {
      let clicked = false;
      const all = (async (sql: string, params?: never[]) => {
        const rows = await rt.db.all(sql, params);
        if (!clicked) {
          clicked = true;
          await startWeekly(rt, site, owner);
        }
        return rows;
      }) as Database["all"];
      await startWeekly({ ...rt, db: { ...rt.db, all, first: rt.db.first.bind(rt.db), run: rt.db.run.bind(rt.db) } as Database }, site, owner);
    };
    await twice();
    expect((await alerts()).map((a) => a.id)).toEqual([first]);
    await rt.db.run("UPDATE alerts SET channel = 'webhook' WHERE id = ?", [first]);
    await twice();
    expect((await alerts()).map((a) => a.id)).toEqual([first, `${first}-2`]);
    await as("owner", "DELETE");
    await twice();
    expect((await alerts()).map((a) => [a.id, a.on])).toEqual([[first, 1], [`${first}-2`, 1]]);
  });

  it("stops and starts again, for that person only", async () => {
    await as("owner", "POST");
    const id = `weekly-${siteId}-owner`;
    await rt.db.run("UPDATE alerts SET config = ? WHERE id = ?", [JSON.stringify({ email: "owner@example.net, friend@example.org", frequency: "weekly", hour: 9 }), id]);
    await as("owner", "DELETE");
    expect(await alerts()).toEqual([{ id, on: 1, email: "friend@example.org", frequency: "weekly", hour: 9 }]);
    await as("owner", "POST");
    expect((await alerts())[0].email).toBe("friend@example.org, owner@example.net");
    // Turning on what was paused doesn't sign up whoever else was on it.
    await rt.db.run("UPDATE alerts SET enabled = 0");
    await as("owner", "POST");
    expect(await alerts()).toEqual([{ id, on: 1, email: "owner@example.net", frequency: "weekly", hour: 9 }]);
    // Made into something else by hand, it stays that.
    await rt.db.run("UPDATE alerts SET channel = 'webhook', config = '{}'");
    expect((await as("owner", "POST")).status).toBe(200);
    expect(await alerts()).toHaveLength(2);
  });

  it("follows the person's own permission, in the preview, the test and on Monday", async () => {
    const [full, less] = [await as("owner", "GET", "/preview"), await as("admin", "GET", "/preview")];
    expect(full.json.subject).toBe("Shop: revenue fell $350 to $250 last week");
    expect(full.json.html).toContain("$250");
    await as("admin", "POST", "/test");
    await as("admin", "POST");
    await as("owner", "POST");
    vi.setSystemTime(MONDAY);
    await rt.db.run("UPDATE alerts SET created_at = 0");
    await runScheduledAlerts(rt, MONDAY);
    const adminMails = mails.filter((m) => m.to[0] === "admin@example.net");
    expect(adminMails).toHaveLength(2);
    // Without the links, whose letters are by chance.
    for (const text of [JSON.stringify(less.json), ...adminMails.map((m) => JSON.stringify([m.subject, m.html, m.text]).replace(/stop-emails\?t=[\w.-]+/g, ""))]) {
      expect(text).toContain("Google");
      expect(text).not.toMatch(/revenue|payment|customer|conversion|sales|refund|\$\d|unattributed/i);
    }
    expect(mails.find((m) => m.to[0] === "owner@example.net")!.text).toContain("Revenue fell $350");
    // Their new address is still theirs, not an outsider's who gets it in full.
    await moveAccountEmail(rt.db, { id: "admin", email: "admin@example.net" }, "new@example.net", { scope: memberAlertScope("admin") });
    expect((await alerts()).map((a) => a.email).sort()).toEqual(["new@example.net", "owner@example.net"]);
  });

  it("works on a website with no visits and no sales, for people with and without revenue", async () => {
    for (const table of ["payments", "events", "sessions", "rollup_days"]) await rt.db.run(`DELETE FROM ${table} WHERE site_id = ?`, [siteId]);
    for (const who of ["owner", "admin"]) {
      expect((await as(who, "GET", "/preview")).status).toBe(200);
      expect((await as(who, "POST", "/test")).status).toBe(200);
      await as(who, "POST");
    }
    await rt.db.run("UPDATE alerts SET created_at = 0");
    await runScheduledAlerts(rt, MONDAY);
    expect(mails.map((m) => m.to[0]).sort()).toEqual(["admin@example.net", "admin@example.net", "owner@example.net", "owner@example.net"]);
  });

  it("sends a test to the person asking only, a few times, without turning anything on", async () => {
    for (let i = 0; i < 5; i++) expect((await as("owner", "POST", "/test")).status).toBe(200);
    expect((await as("owner", "POST", "/test")).status).toBe(429);
    expect(mails).toHaveLength(5);
    expect(new Set(mails.flatMap((m) => m.to))).toEqual(new Set(["owner@example.net"]));
    expect(mails[0].text).toContain("You asked for this one.");
    expect(await alerts()).toEqual([]);
    // Others have their own count.
    expect((await as("admin", "POST", "/test")).status).toBe(200);
  });

  it("is for owners and admins, and says when there's no email", async () => {
    for (const [method, sub] of [["GET", ""], ["POST", ""], ["DELETE", ""], ["GET", "/preview"], ["POST", "/test"]]) {
      expect((await as("viewer", method, sub)).status).toBe(403);
      expect((await as("nobody", method, sub)).status).toBe(401);
    }
    rt.config.resendApiKey = undefined;
    expect((await as("owner")).json.emailEnabled).toBe(false);
    expect((await as("owner", "POST")).status).toBe(400);
    expect((await as("owner", "POST", "/test")).status).toBe(400);
    expect((await as("owner", "GET", "/preview")).status).toBe(200);
    expect(await alerts()).toEqual([]);
  });
});
