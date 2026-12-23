import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { encryptString } from "../src/server/lib/crypto";
import { getSecret } from "../src/server/services/instance";
import type { IntegrationRow } from "../src/server/services/integrations";
import { setupSteps } from "../src/server/services/setup";
import { getSite, type Site } from "../src/server/services/sites";
import { checkoutLook, lastOpenedCheckout, simulateSale } from "../src/server/services/test-checkout";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

describe.each(DATABASES)("the test checkout (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let site: Site;
  let n = 0;
  const asked: string[] = [];

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
  });
  afterAll(async () => rt.db.close?.());
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(async () => {
    asked.length = 0;
    const id = `try-${++n}`;
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', 1)", [id]);
    site = (await getSite(rt.db, id))!;
    const at = Date.now() - 60_000;
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, 'visitor-first', ?, ?, 1)", [id, at, at]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, 'visitor-first', ?, ?, 'Hacker News', 'Organic Social')", [`s-${id}`, id, at, at]);
  });

  const connect = async (name: string, apiKey?: string) =>
    rt.db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at) VALUES (?, ?, 'stripe', ?, 1, 1)", [
      `${name}-${n}`, site.id, await encryptString(await getSecret(rt), JSON.stringify({ webhookSecret: "whsec_x", ...(apiKey ? { apiKey } : {}) })),
    ]);
  /** Stripe's answer per key: its Checkout Sessions, or a refusal. */
  const stripeHas = (byKey: Record<string, object[] | number>) =>
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      asked.push(url);
      const answer = byKey[(init.headers as Record<string, string>).Authorization.slice(7)];
      return typeof answer === "number" ? new Response("no access", { status: answer }) : Response.json({ data: answer, has_more: false });
    });
  const open = (id: string, extra: object = {}) => ({ id, mode: "payment", status: "open", payment_status: "unpaid", amount_total: 2900, currency: "usd", created: Math.floor(Date.now() / 1000), livemode: true, ...extra });
  const rows = () => rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ?", [site.id]);

  it("links a checkout that nobody paid to its visit, with live keys, and counts no revenue", async () => {
    await connect("live", "rk_live");
    stripeHas({ rk_live: [open("cs_setup", { mode: "setup" }), open("cs_1", { metadata: { openrev_visitor_id: "visitor-first" } })] });
    expect(await lastOpenedCheckout(rt, site)).toMatchObject({ provider: "stripe", test: false, source: "Hacker News", match_reason: null });
    expect(asked[0]).toContain("created[gte]=");
    expect(await rt.db.all("SELECT id FROM payments WHERE site_id = ?", [site.id])).toEqual([]);
    // The checkout works, but nothing shows yet that Stripe tells OpenRev about sales.
    const state = Object.fromEntries((await setupSteps(rt, site)).steps.map((s) => [s.id, s.state]));
    expect(state).toMatchObject({ provider: "waiting", checkout: "done", sale: "todo" });
    await rt.db.run("UPDATE integrations SET last_event_at = 5 WHERE site_id = ?", [site.id]);
    expect((await setupSteps(rt, site)).steps.at(-1)).toMatchObject({ state: "done", test: true });
  });

  it("says why a checkout isn't linked, and when there is none", async () => {
    await connect("live", "rk_live");
    stripeHas({ rk_live: [open("cs_1")] });
    expect(await lastOpenedCheckout(rt, site)).toMatchObject({ source: null, match_reason: "no_visitor_id" });
    stripeHas({ rk_live: [open("cs_2", { client_reference_id: "user_12345678" })] });
    expect(await lastOpenedCheckout(rt, site)).toMatchObject({ source: null, match_reason: "unknown_visitor_id" });
    stripeHas({ rk_live: [] });
    expect(await lastOpenedCheckout(rt, site)).toBeNull();
  });

  it("asks test and live, takes the newest, and doesn't call a failure an empty answer", async () => {
    await connect("live", "rk_live");
    await connect("test", "rk_test");
    stripeHas({ rk_live: [open("cs_1", { created: Math.floor(Date.now() / 1000) - 600 })], rk_test: [open("cs_2", { livemode: false, metadata: { openrev_visitor_id: "visitor-first" } })] });
    expect(await lastOpenedCheckout(rt, site)).toMatchObject({ test: true, source: "Hacker News" });
    stripeHas({ rk_live: [], rk_test: 403 });
    await expect(lastOpenedCheckout(rt, site)).rejects.toThrow("403");
  });

  it("needs a key", async () => {
    expect(await checkoutLook(rt, await rows())).toBeNull();
    await connect("live");
    expect(await checkoutLook(rt, await rows())).toEqual({ provider: "stripe", ready: false });
    await expect(lastOpenedCheckout(rt, site)).rejects.toThrow("API key");
    await connect("test", "rk_test");
    expect(await checkoutLook(rt, await rows())).toEqual({ provider: "stripe", ready: true });
  });

  it("simulates a sale without storing anything", async () => {
    expect(await simulateSale(rt, site, "paddle", "visitor-first")).toEqual({ source: "Hacker News", match_reason: null, match_method: "checkout" });
    expect(await simulateSale(rt, site, "paddle", "user_12345678")).toMatchObject({ source: null, match_reason: "unknown_visitor_id" });
    expect(await simulateSale(rt, site, "paddle", "none")).toMatchObject({ source: null, match_reason: "no_visitor_id" });
    for (const table of ["payments", "test_payments"]) expect(await rt.db.all(`SELECT * FROM ${table} WHERE site_id = ?`, [site.id])).toEqual([]);
    expect((await setupSteps(rt, site)).steps[3].state).toBe("todo");
  });

  it("says so when only the email tells who opened the checkout", async () => {
    await connect("live", "rk_live");
    await rt.db.run("UPDATE visitors SET email = 'a@example.com' WHERE site_id = ?", [site.id]);
    stripeHas({ rk_live: [open("cs_1", { customer_email: "a@example.com" })] });
    expect(await lastOpenedCheckout(rt, site)).toMatchObject({ source: "Hacker News", match_method: "email" });
    expect((await setupSteps(rt, site)).steps[3].state).toBe("todo");
  });

  it("names the visit that the website's attribution model credits", async () => {
    const at = Date.now() - 30_000;
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, 'visitor-first', ?, ?, 'Newsletter', 'Email')", [`n-${site.id}`, site.id, at, at]);
    expect((await simulateSale(rt, site, "paddle", "visitor-first")).source).toBe("Newsletter");
    expect((await simulateSale(rt, { ...site, settings: { ...site.settings, attribution: "first_touch" } }, "paddle", "visitor-first")).source).toBe("Hacker News");
  });
});
