import { describe, expect, it } from "vitest";
import { d1Db, sharedD1 } from "./d1";

const schema = "SELECT type, name, sql FROM sqlite_master ORDER BY type, name";

describe("one D1 for a file", () => {
  const next = sharedD1();
  const site = "INSERT INTO sites (id, domain, name, created_at) VALUES ('site', 'x.test', 'x', 0)";

  it("is as good as new for each test", async () => {
    const first = await next();
    await first.run(site);
    const second = await next();
    const own = await d1Db();
    expect(await second.all(schema)).toEqual(await own.all(schema));
    const tables = await own.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'");
    expect(tables.length).toBeGreaterThan(20);
    for (const { name } of tables) {
      const count = `SELECT COUNT(*) AS n FROM "${name}"`;
      expect(await second.first(count), name).toEqual(await own.first(count));
    }
    await own.close?.();
  }, 30_000);

  it("keeps what an earlier test left running out of the next", async () => {
    const first = await next();
    const late = first.run(site);
    const second = await next();
    await late;
    expect(await second.all("SELECT id FROM sites")).toEqual([]);
    await expect(first.run(site)).rejects.toThrow("closed");
    expect(await second.all("SELECT id FROM sites")).toEqual([]);
  }, 30_000);

  it.each([
    ["a new table", "CREATE TABLE extra (id INTEGER)"],
    ["a dropped index", "DROP INDEX error_visits_ts"],
    ["a trigger", "CREATE TRIGGER extra AFTER INSERT ON sites BEGIN DELETE FROM sites; END"],
  ])("starts a new one after %s", async (_what, sql) => {
    const first = await next();
    const before = await first.all(schema);
    await first.run(sql);
    expect(await first.all(schema)).not.toEqual(before);
    expect(await (await next()).all(schema)).toEqual(before);
  }, 30_000);
});
