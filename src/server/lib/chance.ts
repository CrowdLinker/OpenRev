/** When a difference between two groups says something, and when it can be chance. The same limits for every report. */

/**
 * To compare two shares: visits (or visitors) in each group, and the conversions each would have if there were no
 * difference. With fewer, one conversion more or less decides, and a comparison would name a winner by chance.
 */
export const MIN_VISITS = 100;
export const MIN_EXPECTED = 5;
/** Only a difference that chance gives less than once in a hundred times counts. */
export const SURE = 2.58;

export interface Share {
  of: number;
  conversions: number;
}

/** How far apart two shares are, in standard errors: above 0 when `a` is larger. Null when there's too little to tell. */
export function shareDistance(a: Share, b: Share): number | null {
  const share = (a.conversions + b.conversions) / (a.of + b.of || 1);
  const least = Math.min(a.of, b.of);
  if (least < MIN_VISITS || least * share < MIN_EXPECTED) return null;
  const error = Math.sqrt(share * (1 - share) * (1 / a.of + 1 / b.of));
  return error ? (a.conversions / a.of - b.conversions / b.of) / error : 0;
}

/** The same for two counts from equally long times. */
export function countDistance(a: number, b: number): number | null {
  return a + b < 2 * MIN_EXPECTED ? null : (a - b) / Math.sqrt(a + b);
}
