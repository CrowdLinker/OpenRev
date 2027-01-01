import type { Database } from "../src/server/db/types";
import { CRAWLER_LISTS } from "../src/server/lib/crawlers";

/** Something to do for each scheduled job that otherwise doesn't start (services/scheduled-work.ts). */
export async function giveWork(db: Database): Promise<void> {
  const settings = JSON.stringify({ siteCheck: true, uptime: true });
  await db.batch([
    { sql: "INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES ('work', 'work.test', 'Work', 'UTC', 'USD', ?, 0, 'work-share-token')", params: [settings] },
    { sql: "INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES ('work', 'work', 'traffic_spike', 'webhook', '{}', 1, 0)" },
    // Connected by websites that are gone, so there's nothing to ask anyone.
    { sql: "INSERT INTO search_console (site_id, property, config, created_at) VALUES ('gone', 'x', '{}', 0)" },
    { sql: "INSERT INTO social_config (site_id, created_at) VALUES ('gone', 0)" },
    { sql: "INSERT INTO ad_accounts (site_id, ad_platform, account_id, currency, timezone, config, created_at) VALUES ('gone', 'google_ads', '1', 'USD', 'UTC', '{}', 0)" },
    { sql: "INSERT INTO installs (site_id, id, visitor_id, ts, app_id, kind, basis, try_at) VALUES ('gone', 'i', 'v', 0, 'app', 'install', 'none', 1)" },
    { sql: "INSERT INTO replay_days (site_id, day) VALUES ('gone', '2999-01-01')" },
    { sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at) VALUES ('work', 'work', 'stripe', 'work', 0, 'new', 1, 'USD', 1, 'USD', 0)" },
    { sql: "INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, loads, left_out, different, shared) VALUES ('gone', '2999-01-01', '', '', '', '', '', '', 0, 0, 0, 1)" },
    { sql: "INSERT INTO heat_views (session_id, view_id, site_id, visitor_id, path, device, day, ts, data) VALUES ('x', 'v', 'gone', 'v', '/', 'desktop', 0, 0, '{}')" },
    // Fetched later than any test's clock, so nobody is asked for a list.
    { sql: "INSERT INTO instance (key, value) VALUES ('crawler-lists:wanted', '1')" },
    ...Object.keys(CRAWLER_LISTS).map((id) => ({ sql: "INSERT INTO instance (key, value) VALUES (?, ?)", params: [`crawler-list:${id}`, '{"at":99999999999999,"prefixes":[]}'] })),
  ]);
}

/** A database that Cloudflare takes away at the `nth` trip: what comes after it never answers. */
export function takenAway(db: Database, nth: number, after: boolean): { db: Database; trips: () => number; gone: Promise<void> } {
  let trips = 0;
  let end = () => {};
  const gone = new Promise<void>((done) => (end = done));
  const never = new Promise<never>(() => {});
  const on = <F extends (...a: never[]) => Promise<unknown>>(f: F) =>
    (async (...a: never[]) => {
      const n = ++trips;
      if (n > nth || (n === nth && !after)) return end(), never;
      const res = await f.apply(db, a);
      return n === nth ? (end(), never) : res;
    }) as unknown as F;
  return { db: { ...db, all: on(db.all), first: on(db.first), run: on(db.run), batch: on(db.batch) } as Database, trips: () => trips, gone };
}
