import type { Database } from "../db/types";
import { FALLBACK_RATES, FETCH_TIMEOUT_MS, getRates, type Rates } from "./currency";

/**
 * Exchange rates of past days, for amounts that belong to a day other than today (a cost of last March). Days without
 * rates (weekends, holidays) use the last day before them that has some. Currencies the daily rates don't cover, and
 * days no rates can be fetched for, use today's rates. `exact` is false for a day whose request failed: what's
 * converted with it has to be converted again.
 */
export async function ratesOn(db: Database, days: string[], fetchFn: typeof fetch = fetch, now = Date.now()): Promise<((day: string) => Rates) & { exact: (day: string) => boolean }> {
  const current = await getRates(db, now);
  const today = new Date(now).toISOString().slice(0, 10);
  const past = [...new Set(days)].filter((d) => d < today).sort();
  const failed: [string, string][] = [];
  const exact = (day: string) => !failed.some(([a, b]) => a <= day && day <= b);
  if (!past.length) return Object.assign(() => current, { exact });

  const byDay = new Map<string, Rates>();
  // Start a week early: the first day may be a holiday. One request a year keeps the answers daily and small.
  let from = addDays(past[0], -7);
  const last = past[past.length - 1];
  while (from <= last) {
    const to = addDays(from, 365) < last ? addDays(from, 365) : last;
    if (past.some((d) => d >= from && d <= to)) {
      try {
        const res = await fetchFn(`https://api.frankfurter.dev/v1/${from}..${to}?base=USD`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { rates?: Record<string, Rates> };
        for (const [day, rates] of Object.entries(body.rates ?? {})) byDay.set(day, rates);
      } catch {
        failed.push([from, to]);
      }
    }
    from = addDays(to, 1);
  }
  const known = [...byDay.keys()].sort();
  const rates = (day: string): Rates => {
    if (day >= today) return current;
    let found: string | null = null;
    for (const k of known) {
      if (k > day) break;
      found = k;
    }
    // More than ten days without rates isn't a holiday but a gap in what was fetched.
    if (!found || addDays(found, 10) < day) return current;
    return { ...FALLBACK_RATES, ...current, ...byDay.get(found), USD: 1 };
  };
  return Object.assign(rates, { exact });
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
