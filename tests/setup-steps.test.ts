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
import { setupSteps, type SetupStep } from "../src/server/services/setup";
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
  const steps = async () => Object.fromEntries((await setupSteps(rt, site)).map(({ id, ...s }) => [id, s])) as Record<SetupStep["id"], Omit<SetupStep, "id">>;
  const states = async () => (await setupSteps(rt, site)).map((s) => s.state).join(" ");

  it("goes from nothing to a traced sale", async () => {
    expect(await states()).toBe("todo todo todo todo todo");
    await send("https://example.com/");
    expect(await states()).toBe("done done todo todo todo");
    await connect({ webhookSecret: "whsec_x" });
    expect(await steps()).toMatchObject({ provider: { state: "waiting", provider: "stripe" }, checkout: { state: "todo", provider: "stripe" } });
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
});
