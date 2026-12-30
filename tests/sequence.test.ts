import { existsSync, globSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SECONDS } from "./seconds";
import { longestFirst, parts } from "./sequence";

const files = globSync("tests/**/*.test.ts").map((f) => f.replaceAll("\\", "/"));

describe("the parts that GitHub runs at once", () => {
  it.each([1, 2, 5, 6, 7])("have every file exactly once, with %i of them", (count) => {
    const list = parts([...files, "tests/brand-new.test.ts"], count);
    expect(list).toHaveLength(count);
    expect(list.flat().sort()).toEqual([...files, "tests/brand-new.test.ts"].sort());
    // Each machine works it out for itself, and may list the files in another order.
    expect(parts([...files].reverse(), count)).toEqual(parts(files, count));
  });

  it("begin with the files that take longest", () => {
    expect(longestFirst(["tests/a.test.ts", ...Object.keys(SECONDS)])[0]).toBe(Object.entries(SECONDS).sort((a, b) => b[1] - a[1])[0]![0]);
  });

  it("knows no files that are gone", () => {
    expect(Object.keys(SECONDS).filter((f) => !existsSync(f))).toEqual([]);
  });
});
