import { describe, expect, it } from "vitest";
import { loose, isTestKey, isUnit, isOnPage, type LiveTest, murmur3, pickVersion, placeOf, type Version, versionAt, WHOLE } from "../src/shared/tests";

const HALF: Version[] = [["original", 5000], ["new", 5000]];
const test: LiveTest = { key: "pricing-headline", kind: "test", versions: HALF, otherwise: "original" };
/** Ids as the tracker makes them, the same in every run. */
const ids = (count: number, from = 1) => Array.from({ length: count }, (_, i) => {
  let x = Math.imul(i + from, 0x9e3779b1) >>> 0;
  const next = () => ((x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0), x.toString(16).padStart(8, "0"));
  const hex = next() + next() + next() + next();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
});

describe("the pages of a test", () => {
  it("are the ones it names, except those that are left out in any spelling", () => {
    const shop = { pages: ["/shop*", "/Sale"], not: ["/shop/checkout*", "/shop/caf\u00e9/"] };
    for (const [path, on] of [["/shop", true], ["/shop/a", true], ["/Sale", true], ["/sale", false], ["/", false], ["/shop/checkout", false], ["/shop/Checkout/pay", false], ["/shop/CAF\u00c9", false], ["/shop/check", true]] as const) expect(isOnPage(shop, path), path).toBe(on);
    expect(isOnPage({}, "/anything")).toBe(true);
    expect(isOnPage({ not: ["/checkout"] }, "/Checkout/")).toBe(false);
    // An address after a # is a second path of the same page.
    expect(isOnPage({ pages: ["/#/plans"] }, "/", "/#/plans")).toBe(true);
    expect(isOnPage({ not: ["/#/Plans"] }, "/", "/#/plans")).toBe(false);
  });
});

describe("the calculation of a version", () => {
  it("is MurmurHash3, as published", () => {
    for (const [text, hash] of [["", 0], ["test", 0xba6bd213], ["Hello, world!", 0xc0363e43], ["The quick brown fox jumps over the lazy dog", 0x2e4ff723]] as const) expect(murmur3(text), text).toBe(hash);
  });

  // For whoever writes this in another language. They must never change: visitors would see another version.
  it.each([
    ["pricing-headline", "3f0c6a52-8d1e-4b7a-9c55-0e2f7a1b4d90", 353650748, 823, "original"],
    ["pricing-headline", "a1b2c3d4-0000-4000-8000-000000000004", 3094414202, 7204, "new"],
    ["pricing-headline", "a1b2c3d4-0000-4000-8000-000000000005", 2168843147, 5049, "new"],
    ["new-checkout", "3f0c6a52-8d1e-4b7a-9c55-0e2f7a1b4d90", 2098529574, 4886, "original"],
    // Texts of every length after a multiple of four.
    ["a", "12345678", 1141383149, 2657, "original"],
    ["a", "123456789", 2163076441, 5036, "new"],
    ["a", "ABC_def-12", 4107909402, 9564, "new"],
    ["a", "ABC_def-123", 847418915, 1973, "original"],
  ])("%s for %s", (key, unit, hash, place, version) => {
    expect(murmur3(`${key}:${unit}`)).toBe(hash);
    expect(placeOf(key, unit)).toBe(place);
    expect(pickVersion({ ...test, key }, unit, 0)).toEqual({ version, counted: true });
  });

  it("splits evenly, and each test on its own", () => {
    const units = ids(20_000);
    expect(new Set(units).size).toBe(units.length);
    const keys = ["pricing", "pricing-2", "hero", "checkout", "a", "b"];
    const second = keys.map((key) => units.map((unit) => placeOf(key, unit) >= WHOLE / 2));
    // Four standard deviations of a fair coin.
    const fair = (n: number) => Math.abs(n - units.length / 2) < 4 * Math.sqrt(units.length / 4);
    second.forEach((list, i) => {
      expect(fair(list.filter(Boolean).length), keys[i]).toBe(true);
      for (let j = 0; j < i; j++) expect(fair(list.filter((v, n) => v === second[j][n]).length), `${keys[i]} and ${keys[j]}`).toBe(true);
    });
  });

  it("only adds people when a flag's share grows", () => {
    const on = (share: number) => new Set(ids(5000).filter((unit) => versionAt([["on", share], ["off", WHOLE - share]], placeOf("beta", unit)) === "on"));
    const [few, more] = [on(1000), on(2000)];
    expect(few.size).toBeGreaterThan(400);
    expect(more.size).toBeGreaterThan(few.size * 1.7);
    for (const unit of few) expect(more.has(unit)).toBe(true);
  });

  it("has a version for every place, up to the last", () => {
    expect([0, 4999, 5000, 9999].map((place) => versionAt(HALF, place))).toEqual(["original", "original", "new", "new"]);
    expect(versionAt([["original", 0], ["new", WHOLE]], 0)).toBe("new");
    // Shares that don't add up leave a gap: then it's the original.
    expect(versionAt([["original", 10]], 10)).toBeNull();
  });
});

describe("who gets which version", () => {
  const [NEW, ORIGINAL] = ["a1b2c3d4-0000-4000-8000-000000000004", "3f0c6a52-8d1e-4b7a-9c55-0e2f7a1b4d90"];

  it("is the original for everyone who can't be told apart, and they don't count", () => {
    for (const unit of [null, undefined, "", "short", "with space", "é".repeat(10), "a".repeat(65)]) expect(pickVersion(test, unit, 0), String(unit)).toEqual({ version: "original", counted: false });
  });

  it("is the original from the end on, also with an old answer", () => {
    const ends = { ...test, until: 1000 };
    expect(pickVersion(ends, NEW, 999)).toEqual({ version: "new", counted: true });
    for (const now of [1000, 2000]) expect(pickVersion(ends, NEW, now)).toEqual({ version: "original", counted: false });
  });

  it("is the original when a rule isn't known", () => {
    expect(pickVersion({ ...test, needs: [] }, NEW, 0).version).toBe("new");
    expect(pickVersion({ ...test, needs: ["people"] }, NEW, 0)).toEqual({ version: "original", counted: false });
    expect(pickVersion({ ...test, versions: [["original", 0], ["new", WHOLE]], needs: ["people"] }, NEW, 0).version).toBe("original");
  });

  it("isn't counted for a flag", () => {
    const flag: LiveTest = { key: "pricing-headline", kind: "flag", versions: [["on", 5000], ["off", 5000]], otherwise: "off" };
    expect(pickVersion(flag, ORIGINAL, 0)).toEqual({ version: "on", counted: false });
    expect(pickVersion(flag, NEW, 0)).toEqual({ version: "off", counted: false });
    expect(pickVersion(flag, null, 0)).toEqual({ version: "off", counted: false });
  });

  it("is the only one there is, also without an id", () => {
    const kept: LiveTest = { ...test, kind: "flag", versions: [["original", 0], ["new", WHOLE]] };
    for (const unit of [NEW, ORIGINAL, null]) expect(pickVersion(kept, unit, 0)).toEqual({ version: "new", counted: false });
  });
});

it("knows a key and an id when it sees one", () => {
  for (const good of ["a", "pricing-headline", "2026", "x".repeat(40)]) expect(isTestKey(good), good).toBe(true);
  for (const bad of ["", "Pricing", "a b", "a_b", "a:b", "é", "x".repeat(41), 5, null]) expect(isTestKey(bad), String(bad)).toBe(false);
  for (const good of ["12345678", "h0123456789abcdef0123456789abcde", "A_b-c_d-"]) expect(isUnit(good), good).toBe(true);
  for (const bad of ["1234567", "1234 5678", "12345678\n", 12345678, null]) expect(isUnit(bad), String(bad)).toBe(false);
});

describe("pages that are left out", () => {
  it("are left out in every spelling", () => {
    for (const [page, plain] of [["/", "/"], ["///", "/"], ["/A/", "/a"], ["/a///", "/a"], ["/a//b/", "/a//b"], ["", ""]]) expect(loose(page), page).toBe(plain);
  });

  it("don't hold a server up, however long an address a visitor sends", () => {
    const start = performance.now();
    loose(`/a${"/".repeat(300_000)}x`);
    // It takes a millisecond. A pattern that begins again at each slash takes half a minute.
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
