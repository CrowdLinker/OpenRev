import { describe, expect, it } from "vitest";
import { matchesPage } from "../src/shared/forms";
import { cleanTest, cleanTestKey, cleanTestName, DEFAULT_TEST, keyFrom, patternsMeet, sharedPage, TestError, versionsOf } from "../src/shared/test-rules";
import { type LiveTest, pickVersion, readPreview } from "../src/shared/tests";
import { sanitizeGoalName } from "../src/server/lib/validate";

const clean = (kind: "test" | "flag", input: Record<string, unknown>) => cleanTest(kind, input, DEFAULT_TEST, sanitizeGoalName);

describe("a test's checks", () => {
  it("make a key from the name", () => {
    for (const [name, key] of [["New pricing headline!", "new-pricing-headline"], ["  Čudovit gumb  ", "cudovit-gumb"], ["50% off / now", "50-off-now"], ["日本", ""], ["x".repeat(60), "x".repeat(40)], [`${"x".repeat(39)} y`, "x".repeat(39)]]) expect(keyFrom(name), name).toBe(key);
  });

  it("refuse what can't work, and say why", () => {
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ weeks: 1 }, /weeks must be a whole number from 2 to 8/],
      [{ weeks: 9 }, /from 2 to 8/],
      [{ weeks: "3" }, /whole number/],
      [{ improvement: 0 }, /improvement/],
      [{ pages: ["pricing"] }, /start with a slash/],
      [{ pages: "/pricing" }, /list of pages/],
      [{ goal: "???" }, /goal's name, or null/],
      [{ goal: 5 }, /goal's name, or null/],
      [{ about: 5 }, /must be text/],
      [{ about: "x".repeat(1001) }, /at most 1000/],
    ];
    for (const [input, why] of refused) expect(() => clean("test", input), JSON.stringify(input)).toThrow(why);
    for (const share of [-1, 10_001, 0.5, "10"]) expect(() => clean("flag", { share })).toThrow(/share must be a whole number/);
    for (const name of [undefined, "", "  ", "x".repeat(101), 5]) expect(() => cleanTestName(name)).toThrow(TestError);
    for (const key of ["", "A", "a b", "x".repeat(41), null]) expect(() => cleanTestKey(key)).toThrow(/small letters/);
  });

  it("keep what isn't given, and leave out what the kind doesn't have", () => {
    const test = clean("test", { pages: ["/pricing", "/pricing"], goal: "Sign Up", weeks: 4, share: 5000, evil: 1, about: " A\u0000 B " });
    expect(test).toEqual({ ...DEFAULT_TEST, pages: ["/pricing"], goal: "sign_up", weeks: 4, about: "A B" });
    expect(cleanTest("test", { goal: null }, test, sanitizeGoalName)).toEqual({ ...test, goal: null });
    expect(clean("flag", { share: 1000, pages: ["/x"], goal: "a" })).toEqual({ ...DEFAULT_TEST, share: 1000 });
  });

  it("give a test two halves, and everyone the new version when it's kept", () => {
    expect(versionsOf("test", "live", 0)).toEqual({ versions: [["original", 5000], ["new", 5000]], otherwise: "original" });
    expect(versionsOf("test", "kept", 0).versions).toEqual([["original", 0], ["new", 10_000]]);
    expect(versionsOf("flag", "live", 1000)).toEqual({ versions: [["on", 1000], ["off", 9000]], otherwise: "off" });
  });
});

describe("two tests on one page", () => {
  it("are found where two patterns meet", () => {
    const yes = [["/", "/"], ["*", "/x"], ["*", "*"], ["/blog/*", "/blog/a"], ["/blog/*", "*/a"], ["/a*c", "/*bc"], ["/*/thanks", "/shop/*"], ["/a*", "/a"], ["/a**b", "/a*b"], ["/*a*b", "/*b*a*"]];
    const no = [["/", "/x"], ["/blog/*", "/blog"], ["/blog/*", "/shop/*"], ["*/a", "*/b"], ["/a*a", "/a"], ["/a*b", "/a*c"]];
    for (const [a, b] of yes) expect([a, b, patternsMeet(a, b), patternsMeet(b, a)]).toEqual([a, b, true, true]);
    for (const [a, b] of no) expect([a, b, patternsMeet(a, b), patternsMeet(b, a)]).toEqual([a, b, false, false]);
  });

  it("are found by trying every short page", () => {
    const letters = ["", "a", "b", "*"];
    const patterns = letters.flatMap((x) => letters.flatMap((y) => letters.map((z) => `/${x}${y}${z}`)));
    const pages = [""].concat(...Array.from({ length: 4 }, (_, n) => Array.from({ length: 2 ** (n + 1) }, (_x, i) => i.toString(2).padStart(n + 1, "0").replace(/0/g, "a").replace(/1/g, "b")))).map((p) => `/${p}`);
    for (const a of patterns) for (const b of patterns) expect([a, b, patternsMeet(a, b)]).toEqual([a, b, pages.some((p) => matchesPage(a, p) && matchesPage(b, p))]);
  });

  it("don't count where one of them is left out", () => {
    expect(sharedPage({}, {})).toBe("*");
    expect(sharedPage({ pages: ["/pricing"] }, {})).toBe("/pricing");
    expect(sharedPage({ pages: ["/shop/*"] }, { pages: ["/shop/cart", "/x"] })).toBe("/shop/cart");
    expect(sharedPage({ pages: ["/shop/*"], not: ["/shop/cart"] }, { pages: ["/shop/cart"] })).toBeNull();
    expect(sharedPage({ pages: ["/pricing"] }, { not: ["/pri*"] })).toBeNull();
    expect(sharedPage({ pages: ["/shop/*"] }, { not: ["/shop/*"] })).toBeNull();
    // Only a part of them is left out.
    expect(sharedPage({ pages: ["/shop/*"] }, { not: ["/shop/a*"] })).toBe("/shop/*");
    expect(sharedPage({ pages: ["/a", "/b"] }, { pages: ["/c"] })).toBeNull();
  });

  it("are found quickly, whatever the patterns", () => {
    const began = Date.now();
    patternsMeet("/" + "*a".repeat(99), "/" + "*b".repeat(99));
    expect(Date.now() - began).toBeLessThan(100);
  });
});

describe("a preview link", () => {
  const test: LiveTest = { key: "pricing", kind: "test", versions: [["original", 5000], ["new", 5000]], otherwise: "original", until: 1000 };

  it("names a test and a version, and for a draft its secret", () => {
    expect(readPreview("pricing:new")).toEqual({ key: "pricing", version: "new", secret: null });
    expect(readPreview(`pricing:original:${"s".repeat(22)}`)).toEqual({ key: "pricing", version: "original", secret: "s".repeat(22) });
    for (const bad of [null, "", "pricing", "pricing:", ":new", "Pricing:new", "pricing:new:short", "pricing:new:<script>alert(1)", "pricing:new\n", "a:b:c:d"]) expect(readPreview(bad), String(bad)).toBeNull();
  });

  it("shows the version to anyone, and doesn't count it", () => {
    for (const unit of ["visitor-0001", "visitor-0002", null]) {
      expect(pickVersion(test, unit, 0, readPreview("pricing:new"))).toEqual({ version: "new", counted: false });
      expect(pickVersion(test, unit, 0, readPreview("pricing:original"))).toEqual({ version: "original", counted: false });
    }
    // Another test, or a version there isn't: as without a link.
    for (const other of ["hero:new", "pricing:blue"]) expect(pickVersion(test, "visitor-0001", 0, readPreview(other))).toEqual(pickVersion(test, "visitor-0001", 0));
  });
});
