import { expect, it } from "vitest";
import { realPostgresDb, testDb } from "./helpers";
import { onlyPostgres, split } from "./split";

onlyPostgres();
await import("./erase-steps.test");

it("leaves the other databases to erase-steps.test.ts", () => {
  expect(split([["sqlite", testDb], ["postgres", realPostgresDb]]).map(([name]) => name)).toEqual(["postgres"]);
});
