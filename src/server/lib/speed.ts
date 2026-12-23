/**
 * Page speed metrics and how they're counted. A measurement isn't kept: it adds one to a counter of its day
 * (speed_stats), and percentiles are read from the counters.
 */

export const SPEED_METRICS = ["lcp", "inp", "cls", "fcp", "ttfb"] as const;
export type SpeedMetric = (typeof SPEED_METRICS)[number];

export const SPEED_BINS = 12;

interface MetricInfo {
  /** The letter its counters start with in speed_stats: l0 to l11 for LCP. */
  column: string;
  /**
   * The upper limits of the first eleven counters, each one included; the twelfth has no limit. In ms, and for CLS in
   * thousandths. Google's limits are among them, so the shares of good, needs work and poor are exact. Never change
   * them: rows already counted would mean something else.
   */
  limits: readonly number[];
  /** Google's limits: up to `good` is good, above `poor` is poor. */
  good: number;
  poor: number;
  /** Anything above is a broken measurement. */
  max: number;
}

export const SPEED_INFO: Record<SpeedMetric, MetricInfo> = {
  lcp: { column: "l", limits: [600, 1000, 1400, 1800, 2200, 2500, 3000, 3500, 4000, 6000, 10_000], good: 2500, poor: 4000, max: 600_000 },
  inp: { column: "i", limits: [25, 50, 75, 100, 150, 200, 300, 400, 500, 800, 1500], good: 200, poor: 500, max: 600_000 },
  cls: { column: "c", limits: [5, 10, 25, 50, 75, 100, 150, 200, 250, 400, 800], good: 100, poor: 250, max: 1_000_000 },
  fcp: { column: "f", limits: [300, 600, 900, 1200, 1500, 1800, 2200, 2600, 3000, 5000, 8000], good: 1800, poor: 3000, max: 600_000 },
  ttfb: { column: "t", limits: [100, 200, 300, 400, 600, 800, 1100, 1400, 1800, 3000, 6000], good: 800, poor: 1800, max: 600_000 },
};

/** Every counter column of speed_stats, in order. */
export const SPEED_COLUMNS = SPEED_METRICS.flatMap((m) => Array.from({ length: SPEED_BINS }, (_, i) => `${SPEED_INFO[m].column}${i}`));

/** The counter a measurement belongs to, or null when it isn't a plausible number. `value` in ms, CLS as the browser gives it. */
export function speedColumn(metric: SpeedMetric, value: unknown): string | null {
  const v = speedValue(metric, value);
  if (v === null) return null;
  const { column, limits } = SPEED_INFO[metric];
  const i = limits.findIndex((limit) => v <= limit);
  return `${column}${i < 0 ? limits.length : i}`;
}

/** A measurement as a whole number in the metric's unit (ms, thousandths for CLS), or null when it isn't plausible. */
export function speedValue(metric: SpeedMetric, value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const v = Math.round(metric === "cls" ? value * 1000 : value);
  return v <= SPEED_INFO[metric].max ? v : null;
}
