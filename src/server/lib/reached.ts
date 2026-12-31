/**
 * The share that saw each tenth of a page, from how many page views ended in which tenth (`target`: 1 to 10). For the
 * heatmap in the dashboard, and its totals in the API.
 */
export function reachedTenths<T extends { target: string }>(depth: T[], count: (d: T) => number): number[] {
  const ended = Array.from({ length: 10 }, (_, i) => depth.filter((d) => Number(d.target) === i + 1).reduce((sum, d) => sum + count(d), 0));
  const all = ended.reduce((a, b) => a + b, 0);
  let left = all;
  return ended.map((n) => {
    const share = all ? left / all : 0;
    left -= n;
    return share;
  });
}
