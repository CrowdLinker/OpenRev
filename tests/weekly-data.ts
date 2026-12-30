import type { Database, Statement } from "../src/server/db/types";
import { getSite, type Site } from "../src/server/services/sites";

/** Made-up weeks whose explanation is known. Weeks count back from the one the digest is about: 0 is that one, 1 the one before. */

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** A Monday morning. The digest is about December 14 to 20, 2026. */
export const MONDAY = Date.UTC(2026, 11, 21, 8, 5);
const START = Date.UTC(2026, 11, 14);

export interface Sales {
  week: number;
  /** Null: no known source. */
  source: string | null;
  n: number;
  /** In cents, each. */
  amount?: number;
  type?: "new" | "renewal" | "refund";
  country?: string;
  page?: string;
  currency?: string;
  /** What it was in its own currency, when that isn't the website's. */
  original?: number;
  reason?: string;
  byHand?: boolean;
  channel?: string;
  description?: string;
}
export interface Visits {
  week: number;
  source: string;
  n: number;
}

let made = 0;

/** A website with visits for 20 weeks, unless `since` says it's newer: weeks before the digest's with a visit. */
export async function makeWeeks(db: Database, opts: { sales?: Sales[]; visits?: Visits[]; since?: number; site?: Partial<Record<"name" | "currency" | "timezone" | "settings", string>>; start?: number }): Promise<Site> {
  const id = `weekly-${++made}`;
  const start = opts.start ?? START;
  const rows: Statement[] = [];
  const insert = (table: string, row: Record<string, string | number | null>) =>
    rows.push({ sql: `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, params: Object.values(row) });
  const currency = opts.site?.currency ?? "USD";
  insert("sites", { id, domain: "shop.example", name: "Shop", timezone: "UTC", settings: "{}", created_at: 0, ...opts.site, currency });
  let i = 0;
  const visit = (at: number, source: string, extra: { country?: string; page?: string; channel?: string } = {}, site = id) => {
    const key = `${id}-${++i}`;
    insert("sessions", {
      id: key, site_id: site, visitor_id: `v-${key}`, started_at: at, last_seen_at: at, source, channel: extra.channel ?? "Referral", is_new: 1, pageviews: 1, country: extra.country ?? "US", entry_page: extra.page ?? "/", hostname: "shop.example",
    });
    return key;
  };
  visit(start - (opts.since ?? 20) * 7 * DAY + HOUR, "first");
  const at = (week: number, k: number) => start - week * 7 * DAY + (k % 7) * DAY + 10 * HOUR + k * 1000;
  for (const v of opts.visits ?? []) for (let k = 0; k < v.n; k++) visit(at(v.week, k), v.source);
  for (const s of opts.sales ?? []) {
    for (let k = 0; k < s.n; k++) {
      const amount = (s.amount ?? 5000) * (s.type === "refund" ? -1 : 1);
      // A source set by hand hangs on a visit of no website.
      const session = s.source === null ? null : visit(at(s.week, k) - HOUR, s.source, s, s.byHand ? `by-hand-${id}` : id);
      const key = `${id}-p${++i}`;
      insert("payments", {
        id: key, site_id: id, provider: "stripe", transaction_id: key, type: s.type ?? "new", amount: s.original ?? amount, currency: s.currency ?? currency, revenue: amount, revenue_currency: currency,
        ts: at(s.week, k), visitor_id: session && !s.byHand ? `v-${session}` : null, first_session_id: session, last_session_id: session, touch_session_id: session, customer_id: `c-${key}`,
        email: `buyer-${key}@example.net`, description: s.description ?? null, match_reason: s.reason ?? (session ? null : "no_visitor_id"), match_set_by: s.byHand ? "someone" : null, created_at: at(s.week, k),
      });
    }
  }
  for (let k = 0; k < rows.length; k += 50) await db.batch(rows.slice(k, k + 50));
  return (await getSite(db, id))!;
}
