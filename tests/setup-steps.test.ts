import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { encryptString } from "../src/server/lib/crypto";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { setByHand } from "../src/server/services/by-hand";
import type { NormalizedPayment } from "../src/server/services/payments";
import { getSecret } from "../src/server/services/instance";
import { recordPayment } from "../src/server/services/payments";
import { noteRefusal, setupSteps, type SetupStep } from "../src/server/services/setup";
import { getSite, type Site } from "../src/server/services/sites";
import { recordTestPayment } from "../src/server/services/test-payments";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

describe.each(DATABASES)("the set-up checklist (%s)", (name, makeDb) => {
  let rt: Runtime;
  let site: Site;
  let n = 0;

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
  });
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    const id = `setup-${name}-${++n}`;
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', 1)", [id]);
    site = (await getSite(rt.db, id))!;
  });

  const send = (href: string, visitorId = "visitor-first") =>
    createApp(() => rt).request("http://openrev.test/api/event", {
      method: "POST",
      headers: { "user-agent": UA, "content-type": "application/json" },
      body: JSON.stringify({ type: "pageview", websiteId: site.id, visitorId, href }),
    });
  const connect = async (config: Record<string, string>, more: { enabled?: number; last_event_at?: number; last_error?: string } = {}) => {
    const row = { enabled: 1, last_event_at: null, last_error: null, ...more };
    await rt.db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at, last_event_at, last_error) VALUES (?, ?, 'stripe', ?, ?, 1, ?, ?)", [
      `int-${n}`, site.id, await encryptString(await getSecret(rt), JSON.stringify(config)), row.enabled, row.last_event_at, row.last_error,
    ]);
  };
  const pay = async (transactionId: string, more: Partial<NormalizedPayment> = {}) =>
    (await recordPayment(rt, site, { provider: "stripe", transactionId, type: "new", amount: 1000, currency: "USD", ...more })).payment;
  const steps = async () => Object.fromEntries((await setupSteps(rt, site)).steps.map(({ id, ...s }) => [id, s])) as Record<SetupStep["id"], Omit<SetupStep, "id">>;
  const states = async () => (await setupSteps(rt, site)).steps.map((s) => s.state).join(" ");

  it("goes from nothing to a traced sale", async () => {
    expect(await states()).toBe("todo todo todo todo todo");
    await send("https://example.com/");
    expect(await states()).toBe("done done todo todo todo");
    await connect({ webhookSecret: "whsec_x" });
    expect(await steps()).toMatchObject({ provider: { state: "waiting", provider: "stripe" }, checkout: { state: "todo", provider: "stripe" } });
    await rt.db.run("UPDATE integrations SET last_event_at = 5 WHERE site_id = ?", [site.id]);
    await pay("t1", { timestamp: Date.now() + 1000 });
    expect(await steps()).toMatchObject({ provider: { state: "done" }, checkout: { state: "problem", reason: "no_visitor_id" }, sale: { state: "todo" } });
    await pay("t2", { timestamp: Date.now() + 2000, visitorId: "visitor-first" });
    expect(await states()).toBe("done done done done done");
    expect((await steps()).sale.test).toBeUndefined();
  });

  it("says why the script's visits are refused, and forgets it with the first visit or the website", async () => {
    await send("https://staging.example.net/");
    // It's written after the answer.
    await vi.waitFor(async () =>
      expect(await steps()).toMatchObject({ script: { state: "done" }, visit: { state: "problem", reason: "hostname_not_allowed", detail: "staging.example.net" } }),
    );
    await send("https://example.com/");
    expect(await steps()).toMatchObject({ visit: { state: "done" } });
    await rt.db.batch(deleteSiteStatements(site.id, false));
    expect(await rt.db.all("SELECT key FROM instance WHERE key = ?", [`refused:${site.id}`])).toEqual([]);
  });

  it("says what's wrong with the connection", async () => {
    await connect({});
    expect((await steps()).provider).toMatchObject({ state: "problem", reason: "missing" });
    await rt.db.run("UPDATE integrations SET enabled = 0 WHERE site_id = ?", [site.id]);
    expect((await steps()).provider).toMatchObject({ state: "problem", reason: "paused" });
  });

  it("a test payment proves the checkout, and says that it was one", async () => {
    await send("https://example.com/");
    await connect({ webhookSecret: "whsec_x" }, { last_event_at: 5 });
    const row = (await rt.db.first<{ id: string }>("SELECT id FROM integrations WHERE site_id = ?", [site.id]))!;
    const test = (transactionId: string, visitorId?: string) =>
      recordTestPayment(rt, site, row.id, { provider: "stripe", transactionId, type: "new", amount: 1000, currency: "USD", timestamp: Date.now() + 1000, visitorId });
    await test("t1");
    expect(await steps()).toMatchObject({ checkout: { state: "problem", reason: "no_visitor_id", test: true }, sale: { state: "todo" } });
    await test("t2", "visitor-first");
    expect(await steps()).toMatchObject({ checkout: { state: "done" }, sale: { state: "done", test: true } });
  });

  it("doesn't take what the owner said, or a sale from elsewhere, for a working checkout", async () => {
    await send("https://example.com/");
    const p = await pay("t1", { timestamp: Date.now() + 1000 });
    await setByHand(rt, site, p.id, { source: "Podcast" });
    expect(await states()).toBe("done done todo todo todo");
  });

  it("stays done when old visits are deleted, and when many invoices follow", async () => {
    await send("https://example.com/");
    await connect({ webhookSecret: "whsec_x" }, { last_event_at: 5 });
    await pay("t1", { timestamp: Date.now() + 1000, visitorId: "visitor-first" });
    for (let i = 0; i < 25; i++) await pay(`inv-${i}`, { timestamp: Date.now() + 2000 + i, origin: "invoice" });
    expect(await states()).toBe("done done done done done");
    await rt.db.run("DELETE FROM sessions WHERE site_id = ?", [site.id]);
    expect(await states()).toBe("done done done done done");
  });

  it("doesn't start over when only daily totals are left of the visits", async () => {
    const totals = ["visitors", "new_visitors", "visits", "pageviews", "bounces", "duration", "views", "goals", "outbounds"];
    await rt.db.run(`INSERT INTO rollup_days (site_id, ts, ts_end, ${totals.join(", ")}, created_at) VALUES (?, 0, 86400000, ${totals.map(() => 1).join(", ")}, 1)`, [site.id]);
    await noteRefusal(rt.db, site.id, "hostname_not_allowed", "https://staging.example.net/");
    expect(await steps()).toMatchObject({ visit: { state: "done" } });
    expect(await rt.db.first("SELECT key FROM instance WHERE key LIKE ?", [`%${site.id}%`])).toBeFalsy();
  });

  it("a buyer found by email doesn't show that the checkout works, except without cookies", async () => {
    await send("https://example.com/");
    await rt.db.run("UPDATE visitors SET email = 'a@example.com' WHERE site_id = ?", [site.id]);
    await pay("t1", { timestamp: Date.now() + 1000, email: "a@example.com" });
    expect(await steps()).toMatchObject({ checkout: { state: "todo" }, sale: { state: "done" } });
    site.settings.cookieless = true;
    expect((await steps()).checkout.state).toBe("done");
  });

  it("a failing connection isn't hidden by imported sales, and API payments need no connection", async () => {
    await pay("t0", { provider: "acme", receivedVia: "api" });
    expect((await steps()).provider).toEqual({ state: "done", provider: "api" });
    await connect({ webhookSecret: "whsec_x" }, { last_event_at: 5, last_error: "Invalid webhook signature" });
    await rt.db.run("DELETE FROM payments WHERE site_id = ?", [site.id]);
    await pay("t1");
    expect((await steps()).provider).toMatchObject({ state: "problem", reason: "error" });
  });

  it("bots cost one query per website, not one per request", async () => {
    const run = vi.spyOn(rt.db, "run");
    for (let i = 0; i < 5; i++) await noteRefusal(rt.db, site.id, "bot", "https://example.com/");
    expect(run).toHaveBeenCalledTimes(1);
    // They don't use up the owner's turn.
    for (let i = 0; i < 5; i++) await noteRefusal(rt.db, site.id, "hostname_not_allowed", "https://other.example.net/");
    expect(run).toHaveBeenCalledTimes(2);
    run.mockRestore();
  });

  it("a bot doesn't hide what's wrong with the owner's visits", async () => {
    await noteRefusal(rt.db, site.id, "bot", "https://example.com/");
    await noteRefusal(rt.db, site.id, "hostname_not_allowed", "https://other.example.net/");
    await noteRefusal(rt.db, site.id, "bot", "https://example.com/");
    expect((await steps()).visit).toMatchObject({ reason: "hostname_not_allowed" });
  });

  it("doesn't turn up on an older website that sells nothing or already works, unless asked for", async () => {
    const shown = async (patch: Partial<Site> = {}) => (await setupSteps(rt, { ...site, ...patch })).shown;
    expect(await shown()).toBe(true);
    await send("https://example.com/");
    expect(await shown()).toBe(false);
    expect(await shown({ created_at: Date.now() })).toBe(true);
    expect(await shown({ settings: { hideSetup: false } as Site["settings"] })).toBe(true);
    await pay("t1", { timestamp: Date.now() + 1000 });
    expect(await shown()).toBe(true);
    await pay("t2", { timestamp: Date.now() + 2000, visitorId: "visitor-first" });
    expect(await shown()).toBe(false);
  });

  it("a test that worked doesn't hide real sales after it that aren't linked", async () => {
    await send("https://example.com/");
    await connect({ webhookSecret: "whsec_x" }, { last_event_at: 5 });
    const row = (await rt.db.first<{ id: string }>("SELECT id FROM integrations WHERE site_id = ?", [site.id]))!;
    const test = { provider: "stripe", type: "new" as const, amount: 1000, currency: "USD", visitorId: "visitor-first" };
    await recordTestPayment(rt, site, row.id, { ...test, transactionId: "test-1", timestamp: Date.now() + 1000 });
    expect(await states()).toBe("done done done done done");
    await pay("live", { timestamp: Date.now() + 60_000 });
    expect(await steps()).toMatchObject({ checkout: { state: "problem", reason: "no_visitor_id" }, sale: { state: "todo" } });
    expect((await steps()).checkout.test).toBeUndefined();
  });

  it("a test from before the script says nothing, and an older sale without a kept method does", async () => {
    await connect({ webhookSecret: "whsec_x" }, { last_event_at: 5 });
    const row = (await rt.db.first<{ id: string }>("SELECT id FROM integrations WHERE site_id = ?", [site.id]))!;
    await recordTestPayment(rt, site, row.id, { provider: "stripe", transactionId: "early", type: "new", amount: 1000, currency: "USD" });
    await send("https://example.com/");
    expect((await steps()).checkout.state).toBe("todo");
    await pay("old", { timestamp: Date.now() + 1000, visitorId: "visitor-first" });
    await rt.db.run("UPDATE payments SET match_method = 'unknown' WHERE site_id = ?", [site.id]);
    expect((await steps()).checkout.state).toBe("done");
  });

  it("old sales of a connection that was removed don't hide that the new one fails", async () => {
    await pay("t1", { provider: "paddle" });
    expect((await steps()).provider.state).toBe("todo");
    await pay("t2", { provider: "acme", receivedVia: "api" });
    await connect({ webhookSecret: "whsec_x" }, { last_event_at: 5, last_error: "Invalid webhook signature" });
    expect((await steps()).provider).toMatchObject({ state: "problem", reason: "error" });
  });
});
