import type { Database } from "../db/types";
import type { PaymentRow } from "./payments";

/** What speaks for a visit. Never enough to link the payment without asking. */
export type Evidence =
  /** The visitor was identified with the buyer's email. */
  | { kind: "email" }
  /** The checkout sent the user id this visitor was identified with. */
  | { kind: "user_id" }
  /** On the website when the sale was made: how many minutes before it the visitor was last seen, and the pages around it. */
  | { kind: "time"; minutes: number; page_before: string | null; page_after: string | null };

export interface SuggestedVisit {
  /** The visit's id, for setting it. */
  visit: string;
  visitor_id: string;
  visitor_name: string | null;
  started_at: number;
  source: string | null;
  channel: string;
  country: string | null;
  city: string | null;
  evidence: Evidence[];
}

const MINUTE = 60_000;
/** How long before a sale someone who paid was last seen on the website, and how long a visit goes on. */
const JUST_BEFORE = 20 * MINUTE;
const VISIT = 3 * 60 * MINUTE;
/** With more people than this around the time of the sale, the time says nothing about any of them. */
const FEW = 3;

/** Visits that may have led to a payment without a source, most likely first, each with what speaks for it. */
export async function suggestVisits(db: Database, siteId: string, p: PaymentRow): Promise<SuggestedVisit[]> {
  const ts = Number(p.ts);
  const found = new Map<string, Evidence[]>();
  const add = (visitor: string, e: Evidence) => found.set(visitor, [...(found.get(visitor) ?? []), e]);

  if (p.visitor_id) {
    const rows = await db.all<{ id: string }>("SELECT id FROM visitors WHERE site_id = ? AND user_id = ? LIMIT 5", [siteId, p.visitor_id]);
    for (const v of rows) add(v.id, { kind: "user_id" });
  }
  if (p.email) {
    const rows = await db.all<{ id: string }>(
      // Not UNION: SQLite would read all the website's visitors for it.
      "SELECT id FROM visitors WHERE site_id = ? AND email = ? UNION ALL SELECT id FROM visitors WHERE site_id = ? AND user_id = ? AND COALESCE(email, '') <> ? LIMIT 5",
      [siteId, p.email, siteId, p.email, p.email],
    );
    for (const v of rows) add(v.id, { kind: "email" });
  }
  // Nobody has to be on the website when a subscription renews or a sale is given back.
  if (p.type === "new") {
    const around = await db.all<{ visitor_id: string }>(
      `SELECT DISTINCT s.visitor_id FROM sessions s
        WHERE s.site_id = ? AND s.started_at > ? AND s.started_at <= ? AND s.last_seen_at >= ?
          AND NOT EXISTS (SELECT 1 FROM payments o WHERE o.site_id = s.site_id AND o.visitor_id = s.visitor_id AND o.type = 'new' AND o.ts > ? AND o.ts < ?)
        LIMIT ${FEW + 1}`,
      [siteId, ts - VISIT, ts, ts - JUST_BEFORE, ts - VISIT, ts + VISIT],
    );
    if (around.length <= FEW) {
      for (const { visitor_id: v } of around) {
        const page = await db.first<{ seen: number | null; before: string | null; after: string | null }>(
          `SELECT
            (SELECT MAX(ts) FROM events WHERE site_id = ? AND visitor_id = ? AND ts <= ? AND ts > ?) AS seen,
            (SELECT path FROM events WHERE site_id = ? AND visitor_id = ? AND ts <= ? AND ts > ? AND type = 'pageview' ORDER BY ts DESC LIMIT 1) AS before,
            (SELECT path FROM events WHERE site_id = ? AND visitor_id = ? AND ts > ? AND ts < ? AND type = 'pageview' ORDER BY ts LIMIT 1) AS after`,
          [siteId, v, ts, ts - VISIT, siteId, v, ts, ts - VISIT, siteId, v, ts, ts + JUST_BEFORE],
        );
        add(v, { kind: "time", minutes: page?.seen == null ? 0 : Math.round((ts - Number(page.seen)) / MINUTE), page_before: page?.before ?? null, page_after: page?.after ?? null });
      }
    }
  }

  const out: SuggestedVisit[] = [];
  for (const [visitor, evidence] of found) {
    // The visit that would get the credit (attributionSessions).
    const s = await db.first<Omit<SuggestedVisit, "evidence">>(
      `SELECT s.id AS visit, s.visitor_id, v.name AS visitor_name, s.started_at, s.source, s.channel, s.country, s.city
         FROM sessions s LEFT JOIN visitors v ON v.site_id = s.site_id AND v.id = s.visitor_id
        WHERE s.site_id = ? AND s.visitor_id = ? AND s.started_at <= ? ORDER BY s.started_at DESC LIMIT 1`,
      [siteId, visitor, ts],
    );
    if (s) out.push({ ...s, started_at: Number(s.started_at), evidence });
  }
  const minutes = (s: SuggestedVisit) => s.evidence.reduce((m, e) => (e.kind === "time" ? e.minutes : m), Infinity);
  return out.sort((a, b) => b.evidence.length - a.evidence.length || (minutes(a) === minutes(b) ? 0 : minutes(a) - minutes(b)) || b.started_at - a.started_at).slice(0, 5);
}
