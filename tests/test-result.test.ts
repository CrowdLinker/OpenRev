import { describe, expect, it } from "vitest";
import { decide, distance, isHarm, moneyDifference, problemOf, shareDifference, verdictText, type Numbers, type Side } from "../src/server/lib/test-result";

/** Always the same numbers, so a run can't fail by chance. */
function random(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  /** How many of `n` do what each does with the chance `p`. */
  const hits = (n: number, p: number) => {
    if (n * p > 60) return Math.max(0, Math.min(n, Math.round(n * p + normal() * Math.sqrt(n * p * (1 - p)))));
    let k = 0;
    for (let i = Math.floor(Math.log(1 - next()) / Math.log(1 - p)); i < n; i += Math.floor(Math.log(1 - next()) / Math.log(1 - p)) + 1) k++;
    return k;
  };
  return { normal, hits };
}

const side = (visitors: number, conversions: number, each = 50): Side => ({ visitors, conversions, buyers: conversions, money: conversions * each, squares: conversions * each * each });
const numbers = (a: Side, b: Side, wrong = 0): Numbers => ({ original: a, new: b, wrong });

describe("two versions that are the same", () => {
  it.each([
    [500, 0.02],
    [2000, 0.01],
    [5000, 0.02],
    [20_000, 0.02],
    [3000, 0.2],
  ])("find a winner in at most 5%% of tests: %i visitors each, a share of %f", (visitors, share) => {
    const { hits, normal } = random(12_345);
    const TESTS = 20_000;
    let won = 0;
    for (let i = 0; i < TESTS; i++) {
      // The split is by chance too, as with real visitors. What people pay differs a lot.
      const a = hits(2 * visitors, 0.5);
      const [x, y] = [a, 2 * visitors - a].map((n) => side(n, hits(n, share), 50 * Math.exp(normal() / 4)));
      if (["new", "original"].includes(decide(numbers(x, y), true))) won++;
    }
    expect(won / TESTS).toBeLessThanOrEqual(0.05);
    // And not because nothing ever wins.
    expect(won / TESTS).toBeGreaterThan(0.01);
  });

  it("are stopped for harm in less than 1% of tests, and a much worse version almost always", () => {
    const { hits } = random(777);
    const stopped = (times: number) => {
      const TESTS = 3000;
      let n = 0;
      for (let i = 0; i < TESTS; i++) {
        const sums = [0, 0];
        for (let day = 1; day <= 35; day++) {
          sums[0] += hits(657, 0.02);
          sums[1] += hits(657, 0.02 * times);
          if (day >= 7 && isHarm(numbers(side(657 * day, sums[0]), side(657 * day, sums[1])))) {
            n++;
            break;
          }
        }
      }
      return n / TESTS;
    };
    expect(stopped(1)).toBeLessThan(0.01);
    expect(stopped(1.2)).toBe(0);
    expect(stopped(0.5)).toBeGreaterThan(0.99);
  });
});

describe("a result", () => {
  it("names the version with the larger share, when chance doesn't explain it", () => {
    expect(decide(numbers(side(10_000, 200), side(10_000, 260)), true)).toBe("new");
    expect(decide(numbers(side(10_000, 260), side(10_000, 200)), true)).toBe("original");
    expect(decide(numbers(side(10_000, 200), side(10_000, 220)), true)).toBe("none");
  });

  it("says when there's too little to tell", () => {
    for (const [a, b] of [[side(0, 0), side(0, 0)], [side(100, 0), side(100, 0)], [side(300, 0), side(300, 9)], [side(0, 0), side(5, 5)]]) expect(decide(numbers(a, b), true)).toBe("too_few");
  });

  it("isn't trusted when the split is off, or pages showed another version", () => {
    expect(problemOf(numbers(side(10_000, 1), side(10_400, 1)))).toBeNull();
    expect(problemOf(numbers(side(10_000, 1), side(10_500, 1)))).toBe("split");
    expect(problemOf(numbers(side(1000, 1), side(1000, 1), 20))).toBeNull();
    expect(problemOf(numbers(side(1000, 1), side(1000, 1), 21))).toBe("wrong");
    expect(problemOf(numbers(side(20, 1), side(20, 1), 2))).toBeNull();
    expect(decide(numbers(side(10_000, 200), side(10_500, 400)), true)).toBe("untrusted");
    expect(verdictText("untrusted", numbers(side(1000, 1), side(1000, 1), 50), null).advice).toMatch(/another version/);
  });

  it("loses its winner when the money clearly says otherwise, and never gets one from it", () => {
    const [a, b] = [side(10_000, 200, 500), side(10_000, 260, 50)];
    expect(decide(numbers(a, b), true)).toBe("mixed");
    expect(decide(numbers(b, a), true)).toBe("mixed");
    // Not known, or left out: the share alone.
    expect(decide(numbers(a, b), false)).toBe("new");
    expect(decide(numbers(side(10_000, 200, 50), side(10_000, 205, 500)), true)).toBe("none");
    expect(verdictText("mixed", numbers(b, a), null).advice).toMatch(/^The original had more visitors who bought/);
  });

  it("has ranges, where there's enough to have one", () => {
    const more = shareDifference(side(10_000, 200), side(10_000, 260))!;
    expect(more.change).toBeCloseTo(0.3, 5);
    expect([more.low, more.high].map((v) => Number(v.toFixed(2)))).toEqual([0.08, 0.56]);
    expect(shareDifference(side(100, 0), side(100, 5))).toBeNull();
    const money = moneyDifference(side(10_000, 200), side(10_000, 260))!;
    expect(money.change).toBeCloseTo(0.3, 5);
    expect(money.low).toBeLessThan(money.change);
    expect(money.high).toBeGreaterThan(money.change);
    expect(moneyDifference(side(10_000, 9), side(10_000, 260))).toBeNull();
    // Of a goal that many reached, only the buyers say something about money.
    expect(decide(numbers({ ...side(3000, 60), buyers: 5, money: 25_000, squares: 5 * 5000 ** 2 }, { ...side(3000, 99), buyers: 0, money: 0, squares: 0 }), true)).toBe("new");
    // Everyone buys the same: no error, and nothing that isn't a number.
    expect(distance(side(10, 10), side(10, 10))).toBe(0);
    expect(moneyDifference(side(10, 10), side(10, 10))).toEqual({ change: 0, low: 0, high: 0 });
  });

  it("is said in plain words", () => {
    const n = numbers(side(10_000, 200), side(10_000, 260));
    expect(verdictText("new", n, null)).toMatchObject({ answer: "The new version won", advice: expect.stringContaining("More visitors bought: 2.60% against 2.00%.") });
    expect(verdictText("original", n, "signup").advice).toContain("fewer visitors reached “signup”");
    for (const verdict of ["none", "too_few"] as const) expect(verdictText(verdict, n, null).answer).not.toMatch(/won/);
  });
});
