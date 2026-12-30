import type { Runtime } from "../context";
import { queriesLeft } from "../db/query-budget";
import type { SqlValue, Statement } from "../db/types";
import { fromMinor } from "../lib/currency";
import { formatLocalDate } from "../lib/time";
import { failedReason } from "../../shared/failed-reasons";
import { dashboardUrl, money, reserveSend, siteAlerts, trigger, type Message } from "./alerts";
import { getSite, type Site } from "./sites";

/**
 * The alert for a bill that nobody has paid after the provider's last try. Once per bill, whatever happens to it later.
 *
 * It's written down first, together with the bill's `alerted_at`, and sent then: a run can stop at any moment, or have
 * no queries left.
 */

/** Sent per alert and hour. */
export const FAILED_ALERTS_PER_HOUR = 30;
/** What sending one can take. */
const SEND_QUERIES = 12;
/** Older news than this isn't sent any more. */
const LATE_MS = 86_400_000;

const PREFIX = "failed-alert:";
/** The keys that begin with it. ";" comes right after ":". */
const WAITING = { sql: "FROM instance WHERE key >= ? AND key < ?", params: [PREFIX, "failed-alert;"] as SqlValue[] };
export const failedAlertsWaiting: Statement = { sql: `SELECT 1 ${WAITING.sql}`, params: WAITING.params };

interface Waiting {
  siteId: string;
  /** The alerts that still have to be sent. */
  ids: string[];
  at: number;
  /** One of them was taken already. */
  begun?: true;
}

/** Notes that a bill is lost unless someone does something, if it's still as `same` says. */
export async function announceFailed(rt: Runtime, site: Site, id: string, same: { sql: string; params: SqlValue[] }, now: number): Promise<void> {
  const alerts = (await siteAlerts(rt, site.id)).filter((a) => a.type === "failed_payment");
  const waiting: Waiting = { siteId: site.id, ids: alerts.map((a) => a.id), at: now };
  await rt.db.batch([
    // Without an alert too: one that's made later is about what fails later.
    { sql: `UPDATE failed_payments SET look_at = NULL, next_try_at = NULL, alerted_at = ? WHERE ${same.sql}`, params: [now, ...same.params] },
    ...(alerts.length
      ? [{ sql: "INSERT INTO instance (key, value) SELECT ?, ? FROM failed_payments WHERE id = ? AND status = 'open' AND alerted_at = ? ON CONFLICT (key) DO NOTHING", params: [PREFIX + id, JSON.stringify(waiting), id, now] }]
      : []),
  ]);
}

/** Sends what waits, each taken off before it's sent, so that nobody gets it twice. False when some are left. */
export async function sendFailedAlerts(rt: Runtime, now: number, until: number): Promise<boolean> {
  const { db } = rt;
  const rows = await db.all<{ key: string; value: string }>(`SELECT key, value ${WAITING.sql} ORDER BY key LIMIT 100`, WAITING.params);
  for (const { key, value } of rows) {
    const enough = () => queriesLeft(rt) >= SEND_QUERIES && Date.now() < until;
    if (!enough()) return false;
    const { siteId, ids, at, begun } = JSON.parse(value) as Waiting;
    const drop = () => db.run("DELETE FROM instance WHERE key = ?", [key]);
    const site = at > now - LATE_MS ? await getSite(db, siteId) : null;
    // Paid, erased or deleted meanwhile.
    const bill = site && (await db.first<Bill>("SELECT * FROM failed_payments WHERE id = ? AND site_id = ? AND status = 'open'", [key.slice(PREFIX.length), siteId]));
    // It failed once more since, or will be tried again: "no further try" isn't known any more. The job looks again, and
    // then it's announced anew, unless somebody was told already.
    if (bill && (bill.look_at !== null || bill.next_try_at !== null)) {
      await db.batch([
        { sql: "DELETE FROM instance WHERE key = ?", params: [key] },
        ...(begun ? [] : [{ sql: "UPDATE failed_payments SET alerted_at = NULL WHERE id = ? AND alerted_at = ?", params: [bill.id, bill.alerted_at] }]),
      ]);
      continue;
    }
    const alerts = bill ? (await siteAlerts(rt, siteId)).filter((a) => a.type === "failed_payment" && ids.includes(a.id)) : [];
    if (!site || !bill || !alerts.length) {
      await drop();
      continue;
    }
    const msg = await failedMessage(rt, site, bill);
    let written = value;
    while (alerts.length) {
      if (!enough()) return false;
      const alert = alerts.shift()!;
      const next = JSON.stringify({ siteId, ids: alerts.map((a) => a.id), at, begun: true } satisfies Waiting);
      const taken = await db.run("UPDATE instance SET value = ? WHERE key = ? AND value = ?", [next, key, written]);
      // Another run goes on with it.
      if (!taken.changes) break;
      written = next;
      const slot = await reserveSend(rt, alert, Date.now(), msg.title, 3_600_000, FAILED_ALERTS_PER_HOUR);
      if (!slot) continue;
      const last = `⏸ ${FAILED_ALERTS_PER_HOUR} alerts about unpaid bills in the last hour. Until the hour is up, no more are sent, and those bills get none later. The Revenue page has all of them.`;
      // Members who can't see revenue get none. An error is in the log of deliveries.
      await trigger(rt, alert, site, slot.last ? { ...msg, lines: [...msg.lines, last] } : msg, null, slot.id).catch(() => {});
    }
    if (!alerts.length) await drop();
  }
  return rows.length < 100;
}

interface Bill {
  id: string;
  provider: string;
  payment_id: string | null;
  amount: number;
  currency: string;
  value: number;
  value_currency: string;
  reason: string | null;
  attempts: number;
  first_failed_at: number;
  look_at: number | null;
  next_try_at: number | null;
  alerted_at: number;
  customer_id: string | null;
  subscription_id: string | null;
  visitor_id: string | null;
  channel: string | null;
  source: string | null;
  campaign: string | null;
}

export async function failedMessage(rt: Runtime, site: Site, b: Bill): Promise<Message> {
  const amount = money(Number(b.value), b.value_currency);
  const original = b.currency !== b.value_currency ? ` (${money(Number(b.amount), b.currency)})` : "";
  const since = new Date(`${formatLocalDate(site.timezone, Number(b.first_failed_at))}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  const tries = Number(b.attempts);
  // From their last payment: the failed one has no name.
  const who = b.customer_id
    ? await rt.db.first<{ name: string | null; email: string | null }>("SELECT name, email FROM payments WHERE site_id = ? AND customer_id = ? AND provider = ? ORDER BY ts DESC LIMIT 1", [site.id, b.customer_id, b.provider])
    : null;
  return {
    title: `⚠️ Bill still unpaid: ${amount}${original}`,
    lines: [
      `❓ Why: ${failedReason(b.reason)}`,
      `🔁 ${tries > 1 ? `Tried ${tries} times since ${since}` : `Tried once, on ${since}`}. No further try is planned.`,
      b.channel ? `📣 Source: ${b.source ?? "Direct"} (${b.channel})${b.campaign ? ` · campaign "${b.campaign}"` : ""}` : "📣 Source: unattributed (no visitor id found)",
      ...(who?.name || who?.email ? [`👤 ${[who.name, who.email].filter(Boolean).join(" · ")}`] : []),
      `💳 ${b.provider}`,
    ],
    url: dashboardUrl(rt, site, b.visitor_id ? `/visitors/${b.visitor_id}` : "/revenue"),
    event: "payment.failed",
    data: {
      id: b.id,
      provider: b.provider,
      transaction_id: b.payment_id,
      customer_id: b.customer_id,
      subscription_id: b.subscription_id,
      amount: fromMinor(Number(b.amount), b.currency),
      currency: b.currency,
      value: fromMinor(Number(b.value), b.value_currency),
      value_currency: b.value_currency,
      reason: b.reason,
      reason_text: failedReason(b.reason),
      attempts: tries,
      first_failed_at: Number(b.first_failed_at),
      visitor_id: b.visitor_id,
      email: who?.email ?? null,
      source: b.source,
      channel: b.channel,
      utm_campaign: b.campaign,
    },
  };
}
