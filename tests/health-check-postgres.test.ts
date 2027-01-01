import { expect, it } from "vitest";
import { realPostgresDb, testDb } from "./helpers";
import { onlyPostgres, split } from "./split";

onlyPostgres();
await import("./health-check.test");

it("leaves the other databases to health-check.test.ts", () => {
  expect(split([["sqlite", testDb], ["postgres", realPostgresDb]]).map(([name]) => name)).toEqual(["postgres"]);
});
