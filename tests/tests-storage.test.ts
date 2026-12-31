import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { erasePerson } from "../src/server/services/erase";
import { ingestEvent } from "../src/server/services/ingest";
import { getSite } from "../src/server/services/sites";
import { eraseFromTests } from "../src/server/services/tests";
import { sharedD1 } from "./d1";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const meta = { ip: "203.0.113.7", userAgent: CHROME, geo: null };

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
] as [string, () => Promise<Database>][])("what's stored of tests (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;

  beforeEach(async () => {
    await db?.close?.();
    db = await makeDb();
    rt = await testRuntime(db);
    for (const site of ["one", "two"]) {
      await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, 'UTC', 'USD', '{}', 0)", [site, `${site}.com`, site]);
      await db.run(
        "INSERT INTO tests (id, site_id, key, name, kind, status, config, result, wrong, late, created_at, updated_at) VALUES (?, ?, 'pricing', 'Pricing', 'test', 'live', '{}', '{\"winner\":\"new\"}', 3, 4, 0, 0)",
        [`test-${site}`, site],
      );
    }
  });
  afterAll(async () => db?.close?.());

  const saw = (test: string, ...units: string[]) => db.batch(units.map((unit) => ({ sql: "INSERT INTO test_visitors (test_id, unit, version, first_at) VALUES (?, ?, 1, 5)", params: [test, unit] })));
  const units = async (test: string) => (await db.all<{ unit: string }>("SELECT unit FROM test_visitors WHERE test_id = ? ORDER BY unit", [test])).map((r) => r.unit);
  const visit = (visitorId: string | undefined, sessionId: string) => ingestEvent(rt, { type: "pageview", websiteId: "one", href: "https://one.com/", visitorId, sessionId }, meta);

  it("has a visitor once per test, and a key once per website", async () => {
    await saw("test-one", "visitor-jane");
    await expect(saw("test-one", "visitor-jane")).rejects.toThrow();
    await saw("test-two", "visitor-jane");
    const again = (id: string, key: string) => db.run("INSERT INTO tests (id, site_id, key, name, kind, status, config, created_at, updated_at) VALUES (?, 'one', ?, 'Again', 'test', 'draft', '{}', 0, 0)", [id, key]);
    await expect(again("x", "pricing")).rejects.toThrow();
    await again("y", "pricing-2");
  });

  it("goes with someone who is erased, also when only their visits are known", async () => {
    await visit("visitor-jane", "session-jane");
    // Without cookies the visitor's id is the server's, and a test knows the visit.
    const { visitorId } = (await visit(undefined, "session-nobody")) as { visitorId: string };
    await saw("test-one", "visitor-jane", "session-jane", "session-nobody", "visitor-bob");
    await saw("test-two", "visitor-jane", "session-jane");
    const site = (await getSite(db, "one"))!;
    await erasePerson(rt, site, { visitorId: "visitor-jane" });
    expect(await units("test-one")).toEqual(["session-nobody", "visitor-bob"]);
    await erasePerson(rt, site, { visitorId });
    expect(await units("test-one")).toEqual(["visitor-bob"]);
    // Another website's visitors can have the same id.
    expect(await units("test-two")).toEqual(["session-jane", "visitor-jane"]);
  });

  it("finds them by the key, without reading everyone who saw the test", async () => {
    if (db.dialect === "postgres") return;
    for (const { sql, params } of [eraseFromTests.byVisitor("one", ["visitor-jane"]), eraseFromTests.byVisit("one", ["visitor-jane"])]) {
      const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)).map((r) => r.detail).join("\n");
      expect(plan).toMatch(/SEARCH test_visitors USING PRIMARY KEY \(test_id=\? AND unit=\?\)/);
      expect(plan).not.toMatch(/SCAN (tests|test_visitors|sessions)/);
    }
  });

  it("stays without what was counted when a website is reset, and goes with the website", async () => {
    await saw("test-one", "visitor-jane");
    await saw("test-two", "visitor-jane");
    const tests = () => db.all<{ id: string; wrong: number; late: number; result: string | null }>("SELECT id, wrong, late, result FROM tests ORDER BY id");
    const other = { id: "test-two", wrong: 3, late: 4, result: '{"winner":"new"}' };
    await db.batch(deleteSiteStatements("one", false));
    expect(await tests()).toEqual([{ id: "test-one", wrong: 0, late: 0, result: null }, other]);
    expect([await units("test-one"), await units("test-two")]).toEqual([[], ["visitor-jane"]]);
    await saw("test-one", "visitor-bob");
    await db.batch(deleteSiteStatements("one", true));
    expect(await tests()).toEqual([other]);
    expect([await units("test-one"), await units("test-two")]).toEqual([[], ["visitor-jane"]]);
  });
});
