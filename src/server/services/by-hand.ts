import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { classify } from "../lib/referrers";
import { linkCustomer } from "./link";
import { attributionSessions, type PaymentRow } from "./payments";
import type { Site } from "./sites";

/**
 * What the owner says about a sale that OpenRev couldn't trace: which visit it came from (picked from suggestions, see
 * suggestVisits), a source without a visit ("a podcast"), or that it wasn't sold on the website at all. The customer's
 * other payments without a source follow. All of it is marked (`payments.match_set_by`) and can be undone.
 */
export type ByHand = { visit: string } | { source: string } | { outside: true };

/**
 * A source without a visit is kept as a session, so that every report shows it like the others. It has a website id of
 * its own: nobody visited, so it must not count as a visit.
 */
export const handSiteId = (siteId: string) => `by-hand:${siteId}`;
const handSessionId = (paymentId: string) => `by-hand:${paymentId}`;

/** How a payment was linked before the owner said something about it (`payments.match_before`). */
interface Before {
  visitor: string | null;
  sessions: [string | null, string | null, string | null];
  method: string | null;
  reason: string | null;
}
export const linkedBefore = (p: PaymentRow): string =>
  JSON.stringify({ visitor: p.visitor_id, sessions: [p.first_session_id, p.last_session_id, p.touch_session_id], method: p.match_method, reason: p.match_reason } satisfies Before);

/** True for a payment that no visit gets credit for: it never had one, or the visit is deleted by now. */
const UNTRACED = "(last_session_id IS NULL OR NOT EXISTS (SELECT 1 FROM sessions gone WHERE gone.id = payments.last_session_id))";

const payment = (db: Database, siteId: string, id: string) => db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND id = ?", [siteId, id]);

/** Why it couldn't be set. The dashboard shows the message. */
export class ByHandError extends Error {}

/** Sets where a payment without a source came from. Returns how many other payments of the customer followed. */
export async function setByHand(rt: Runtime, site: Site, paymentId: string, say: ByHand): Promise<number> {
  const db = rt.db;
  let p = await payment(db, site.id, paymentId);
  if (!p) throw new ByHandError("Payment not found");
  if (p.match_set_by) {
    await undoByHand(rt, site, paymentId);
    p = (await payment(db, site.id, paymentId))!;
  }
  const before = linkedBefore(p);
  const update = (set: string, params: (string | null)[]): Statement => ({
    // Unless it was traced, or set by someone else, meanwhile.
    sql: `UPDATE payments SET ${set}, match_set_by = id, match_before = ? WHERE id = ? AND match_set_by IS NULL AND ${UNTRACED}`,
    params: [...params, before, p.id],
  });

  let changed: number;
  if ("outside" in say) {
    const s = update("first_session_id = NULL, last_session_id = NULL, touch_session_id = NULL, match_method = NULL, match_reason = 'outside_website'", []);
    changed = (await db.run(s.sql, s.params)).changes;
  } else if ("visit" in say) {
    const visit = await db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE id = ? AND site_id = ?", [say.visit, site.id]);
    if (!visit) throw new ByHandError("That visit no longer exists");
    const s = await attributionSessions(db, site.id, visit.visitor_id, Number(p.ts), say.visit);
    if (!s.last) throw new ByHandError("That visit was after the sale");
    const u = update("visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = 'chosen', match_reason = NULL", [visit.visitor_id, s.first, s.last, s.touch]);
    changed = (await db.run(u.sql, u.params)).changes;
  } else {
    const { source, channel } = classify({ utm: { source: say.source } });
    const id = handSessionId(p.id);
    const u = update("first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = 'by_hand', match_reason = NULL", [id, id, id]);
    await db.run(
      `INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET source = excluded.source, channel = excluded.channel`,
      [id, handSiteId(site.id), id, Number(p.ts), Number(p.ts), source, channel],
    );
    changed = (await db.run(u.sql, u.params)).changes;
  }
  if (!changed) throw new ByHandError("This payment has a source by now");
  const now = (await payment(db, site.id, paymentId))!;
  return "outside" in say ? followOutside(db, site.id, now) : linkCustomer(db, site.id, now);
}

/** The renewals and refunds of a sale that wasn't made on the website weren't either. Other sales of the customer may be. */
async function followOutside(db: Database, siteId: string, p: PaymentRow): Promise<number> {
  if (!p.subscription_id && !p.customer_id) return 0;
  const rows = await db.all<PaymentRow>(
    `SELECT * FROM payments
      WHERE site_id = ? AND provider = ? AND ${p.subscription_id ? "subscription_id" : "customer_id"} = ? AND type <> 'new' AND match_set_by IS NULL AND last_session_id IS NULL
      ORDER BY ts LIMIT 200`,
    [siteId, p.provider, (p.subscription_id ?? p.customer_id) as string],
  );
  return run(
    db,
    rows.map((r) => ({
      sql: "UPDATE payments SET match_reason = 'outside_website', match_set_by = ?, match_before = ? WHERE id = ? AND match_set_by IS NULL AND last_session_id IS NULL",
      params: [p.id, linkedBefore(r), r.id],
    })),
  );
}

/** Takes back what was set by hand, on this payment and on those that followed. Returns how many. */
export async function undoByHand(rt: Runtime, site: Site, paymentId: string): Promise<number> {
  const db = rt.db;
  const p = await payment(db, site.id, paymentId);
  if (!p?.match_set_by) return 0;
  const by = p.match_set_by;
  const rows = await db.all<PaymentRow>("SELECT * FROM payments WHERE match_set_by = ? AND site_id = ?", [by, site.id]);
  const undone = await run(
    db,
    rows.map((r) => {
      const b = JSON.parse(r.match_before ?? "null") as Before | null;
      return {
        sql: `UPDATE payments SET visitor_id = ?, first_session_id = ?, last_session_id = ?, touch_session_id = ?, match_method = ?, match_reason = ?,
                match_set_by = NULL, match_before = NULL WHERE id = ? AND match_set_by = ?`,
        params: [b?.visitor ?? null, ...(b?.sessions ?? [null, null, null]), b?.method ?? null, b?.reason ?? null, r.id, by],
      };
    }),
  );
  await db.batch([
    { sql: "DELETE FROM sessions WHERE id = ? AND site_id = ?", params: [handSessionId(by), handSiteId(site.id)] },
    // Renewals that came since took the reason over from it. The next run of explainOldPayments looks again.
    {
      sql: `UPDATE payments SET match_reason = NULL
             WHERE site_id = ? AND customer_id = ? AND provider = ? AND type <> 'new' AND last_session_id IS NULL AND match_set_by IS NULL AND match_reason = 'outside_website'`,
      params: [site.id, p.customer_id ?? "", p.provider],
    },
  ]);
  return undone;
}

/** In parts: D1 limits how much one batch does. */
async function run(db: Database, statements: Statement[]): Promise<number> {
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  return statements.length;
}
