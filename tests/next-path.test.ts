import { describe, expect, it } from "vitest";
import { nextPathFrom } from "../src/dashboard/lib/next-path";

describe("where to go after signing in", () => {
  const next = (value: string) => nextPathFrom(`?next=${encodeURIComponent(value)}`, "https://stats.example");

  it("keeps a page on this site, with everything after it", () => {
    for (const path of ["/account", "/oauth/authorize?client_id=https%3A%2F%2Fa.example%2Fc&state=a%26b", "/sites/1?x=1#y"]) expect(next(path)).toBe(path);
  });

  it("never leads to another site, or back to signing in", () => {
    for (const bad of ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/x/..//evil.example", "https://evil.example", "javascript:alert(1)", "account", "", "/login", "/login/", "/Login?next=/login"]) {
      expect(next(bad), JSON.stringify(bad)).toBe("/");
    }
    expect(nextPathFrom("", "https://stats.example")).toBe("/");
  });
});
