import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { classify } from "../lib/referrers";
import { leaveToJob, linkCustomer, linkLikeCustomer } from "./link";
import { keepReason } from "./match";
import { attributionSessions, type PaymentRow } from "./payments";
import type { Site } from "./sites";
import { attributionColumn } from "./stats";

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
const untraced = (site: Site) => `NOT EXISTS (SELECT 1 FROM sessions kept WHERE kept.id = payments.${attributionColumn(site)})`;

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
    sql: `UPDATE payments SET ${set}, match_set_by = id, match_before = ? WHERE id = ? AND match_set_by IS NULL AND ${untraced(site)}`,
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
    const res = await db.batch([
      u,
      {
        // Only if the payment took it, and never over the source someone else named at the same moment.
        sql: `INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel)
              SELECT last_session_id, ?, last_session_id, ts, ts, ?, ? FROM payments WHERE id = ? AND last_session_id = ?
              ON CONFLICT (id) DO NOTHING`,
        params: [handSiteId(site.id), source, channel, p.id, id],
      },
    ]);
    changed = res[0].changes;
  }
  if (!changed) throw new ByHandError("This payment has a source by now");
  const now = (await payment(db, site.id, paymentId))!;
  return linkCustomer(db, site.id, now);
}

/** Payments looked at again at once after undoing. The job does the rest. */
const LOOK_AGAIN = 50;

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
  await db.run("DELETE FROM sessions WHERE id = ? AND site_id = ?", [handSessionId(by), handSiteId(site.id)]);
  // Something may have come in since that traces them. Those stored after it never had a reason of their own.
  const ids = rows.slice(0, LOOK_AGAIN).map((r) => r.id);
  const again = await db.all<PaymentRow>(
    `SELECT * FROM payments WHERE site_id = ? AND id IN (${ids.map(() => "?").join(",")}) AND last_session_id IS NULL AND match_set_by IS NULL ORDER BY ts`,
    [site.id, ...ids],
  );
  for (const r of again) if (!(await linkLikeCustomer(db, site.id, r, null, r.id === by)) && !r.match_reason) await keepReason(rt, site, r);
  if (rows.length > LOOK_AGAIN) await db.batch([leaveToJob(site.id, p)]);
  return undone;
}

/** In parts: D1 limits how much one batch does. */
async function run(db: Database, statements: Statement[]): Promise<number> {
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  return statements.length;
}
