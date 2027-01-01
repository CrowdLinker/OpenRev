import { describe, expect, it } from "vitest";
import type { Database } from "../src/server/db/types";
import { realPostgresDb, TEST_DATABASE_URL, testDb } from "./helpers";
import { openPglite, pgliteDb } from "./pglite";
import { remembered, reused } from "./reuse";

const SITE = "INSERT INTO sites (id, domain, name, created_at) VALUES ('site', 'x.test', 'x', 0)";
const sites = (db: Database) => db.all("SELECT id FROM sites");
/** Which database it is: a comment on a table isn't looked at when one is used again. */
const mark = (db: Database, text: string) => db.exec(`COMMENT ON TABLE sites IS '${text}'`);
const marked = async (db: Database) => (await db.first<{ text: string | null }>("SELECT obj_description('sites'::regclass) AS text"))!.text;

describe.each([
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("databases that tests use one after the other (%s)", (_name, make) => {
  it("have no rows of an earlier test", async () => {
    const first = await make();
    const tables = (await first.all<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_migrations'")).map((t) => t.name);
    expect(tables.length).toBeGreaterThan(50);
    await mark(first, "first");
    await first.run(SITE);
    await first.run("INSERT INTO jobs (name, last_run_at) VALUES ('x', 1)");
    await first.close!();
    const second = await make();
    expect(await marked(second)).toBe("first");
    for (const name of tables) expect(await second.all(`SELECT * FROM "${name}"`), name).toEqual([]);
    expect((await second.all("SELECT id FROM _migrations")).length).toBeGreaterThan(20);
  });

  it("are two when a test needs two", async () => {
    const [one, two] = [await make(), await make()];
    await one.run(SITE);
    expect([(await sites(one)).length, (await sites(two)).length]).toEqual([1, 0]);
  });

  it("take nothing more from a test that's over, and wait for what it left running", async () => {
    const first = await make();
    await mark(first, "left running");
    const late = first.run(SITE);
    await first.close!();
    const second = await make();
    await late;
    expect(await marked(second)).toBe("left running");
    expect(await sites(second)).toEqual([]);
    for (const call of [() => first.run(SITE), () => first.batch([{ sql: SITE }]), () => first.exec(SITE), () => first.transaction!((tx) => tx.run(SITE))]) await expect(call()).rejects.toThrow("closed");
    expect(await sites(second)).toEqual([]);
  });

  it("keep nothing that a test changed on the object", async () => {
    const first = await make();
    first.all = async () => { throw new Error("broken on purpose"); };
    await first.close!();
    expect(await sites(await make())).toEqual([]);
  });

  it.each([
    ["a new table", "CREATE TABLE extra (id INTEGER)"],
    ["a dropped table", "DROP TABLE error_days"],
    ["a new column", "ALTER TABLE sites ADD COLUMN extra TEXT"],
    ["a dropped index", "DROP INDEX error_visits_ts"],
    ["a trigger", "CREATE FUNCTION nothing() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$; CREATE TRIGGER nothing AFTER INSERT ON sites FOR EACH ROW EXECUTE FUNCTION nothing()"],
    ["a function", "CREATE FUNCTION one() RETURNS INTEGER LANGUAGE sql AS 'SELECT 1'"],
    ["a migration that's gone", "DELETE FROM _migrations WHERE id = 1"],
  ])("are thrown away after %s", async (_what, sql) => {
    const first = await make();
    await mark(first, "changed");
    await first.exec(sql);
    await first.close!();
    expect(await marked(await make())).not.toBe("changed");
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("data that's made once (%s)", (_name, make) => {
  it("is the same each time, whatever a test did to it", async () => {
    let made = 0;
    const next = remembered(make, async (db) => {
      made++;
      for (let i = 0; i < 300; i++) await db.run("INSERT INTO sites (id, domain, name, settings, created_at) VALUES (?, 'x.test', ?, ?, ?)", [`site-${i}`, i % 2 ? "It's \"ž\" \\ 😀" : "", i % 3 ? "{}" : '{"a":"b"}', 1_780_000_000_000 + i]);
    });
    const rows = (db: Database) => db.all("SELECT * FROM sites ORDER BY id");
    const first = await next();
    const before = await rows(first);
    expect(before).toHaveLength(300);
    await first.run("UPDATE sites SET name = 'changed'");
    await first.close?.();
    expect(await rows(await next())).toEqual(before);
    expect(made).toBe(1);
  });
});

it("a database made outside of a test isn't shared", () => {
  expect(outside.dialect).toBe("postgres");
  expect(made).toBe(1);
});
let made = 0;
const own = reused(async () => (made++, openPglite().db));
const outside = await own();
