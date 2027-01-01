// The key in the link that opens a page with the editor for a test: for one draft, for an hour, and only while its owner
// may change tests.
import { beforeEach, describe, expect, it } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { sha256Hex } from "../src/server/lib/crypto";
import { editKey, readEditKey } from "../src/server/services/test-edit";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const NOW = Date.UTC(2027, 0, 1);
const HOUR = 3_600_000;

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("the editor's key (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;

  beforeEach(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    for (const site of ["site", "another"]) await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, 'UTC', 'USD', '{}', 0)", [site, `${site}.com`, site]);
    for (const [who, role, revenue] of [["owner", "owner", 0], ["admin", "admin", 0], ["viewer", "viewer", 1]] as const) {
      await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'x', 0)", [who, `${who}@example.com`, who]);
      await db.run("INSERT INTO auth_sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 0)", [await sha256Hex(`cookie-${who}`), who, NOW + 24 * HOUR]);
      for (const site of ["site", "another"]) await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, ?, 0)", [site, who, role, revenue]);
    }
  });

  it("is for one draft, and says whether its owner sees revenue", async () => {
    expect(await readEditKey(rt, "site", await editKey(rt, "site", "draft", "owner", "cookie-owner", NOW), NOW)).toEqual({ testId: "draft", userId: "owner", revenue: true });
    expect(await readEditKey(rt, "site", await editKey(rt, "site", "draft", "admin", "cookie-admin", NOW), NOW)).toEqual({ testId: "draft", userId: "admin", revenue: false });
  });

  it("fits in the part of an address after the #", async () => {
    expect(await editKey(rt, "site", "draft", "owner", "cookie-owner", NOW)).toMatch(/^[\w.-]+$/);
  });

  it("is over after an hour", async () => {
    const key = await editKey(rt, "site", "draft", "owner", "cookie-owner", NOW);
    expect(await readEditKey(rt, "site", key, NOW + HOUR - 1)).not.toBeNull();
    expect(await readEditKey(rt, "site", key, NOW + HOUR)).toBeNull();
  });

  it("can't be changed, or used on another website", async () => {
    const key = await editKey(rt, "site", "draft", "admin", "cookie-admin", NOW);
    const [test, user, mark, until, signature] = key.split(".");
    const later = (NOW + 1000 * HOUR).toString(36);
    for (const wrong of [
      ["other", user, mark, until, signature],
      [test, "owner", mark, until, signature],
      [test, user, mark, later, signature],
      [test, user, "proxy", until, signature],
      [test, user, mark, until, "0".repeat(40)],
      [test, user, mark, until, ""],
      [test, user, mark, until],
      [test, user, mark, until, signature, "more"],
    ])
      expect(await readEditKey(rt, "site", wrong.join("."), NOW)).toBeNull();
    for (const wrong of [undefined, null, 7, "", "x".repeat(5000), {}]) expect(await readEditKey(rt, "site", wrong, NOW)).toBeNull();
    expect(await readEditKey(rt, "another", key, NOW)).toBeNull();
  });

  it("ends when its owner may not change tests any more", async () => {
    expect(await readEditKey(rt, "site", await editKey(rt, "site", "draft", "viewer", "cookie-viewer", NOW), NOW)).toBeNull();
    const key = await editKey(rt, "site", "draft", "admin", "cookie-admin", NOW);
    await db.run("UPDATE site_members SET role = 'viewer' WHERE user_id = 'admin' AND site_id = 'site'");
    expect(await readEditKey(rt, "site", key, NOW)).toBeNull();
    await db.run("DELETE FROM site_members WHERE user_id = 'admin' AND site_id = 'site'");
    expect(await readEditKey(rt, "site", key, NOW)).toBeNull();
  });

  it("ends when its owner signs out, and not when they do elsewhere", async () => {
    await db.run("INSERT INTO auth_sessions (id, user_id, expires_at, created_at) VALUES ('elsewhere', 'admin', ?, 0)", [NOW + 24 * HOUR]);
    const key = await editKey(rt, "site", "draft", "admin", "cookie-admin", NOW);
    await db.run("DELETE FROM auth_sessions WHERE id = 'elsewhere'");
    expect(await readEditKey(rt, "site", key, NOW)).not.toBeNull();
    await db.run("UPDATE auth_sessions SET id = 'elsewhere' WHERE user_id = 'admin'");
    expect(await readEditKey(rt, "site", key, NOW)).toBeNull();
    // Someone who isn't signed in gets one that's good for nothing.
    expect(await readEditKey(rt, "site", await editKey(rt, "site", "draft", "admin", "", NOW), NOW)).toBeNull();
  });

  it("is good for the hour with proxy sign-in, which has no sessions here", async () => {
    const before = await editKey(rt, "site", "draft", "admin", "cookie-admin", NOW);
    const proxied: Runtime = { ...rt, config: { ...rt.config, proxyAuth: { secret: "s".repeat(32) } } };
    const key = await editKey(proxied, "site", "draft", "admin", "", NOW);
    expect(await readEditKey(proxied, "site", key, NOW)).not.toBeNull();
    // Nor does a key outlive a change of how people sign in.
    expect([await readEditKey(rt, "site", key, NOW), await readEditKey(proxied, "site", before, NOW)]).toEqual([null, null]);
  });
});
