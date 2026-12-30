import type { Runtime } from "../context";
import { configBasePath, configuredPublicUrl } from "../lib/base-path";
import { decryptString, encryptString } from "../lib/crypto";
import { uuid } from "../lib/ids";
import { alertKeys, invalidateAlerts, type AlertRow } from "./alerts";

/**
 * The link in every alert email that takes the reader's address out of that alert, without signing in. It has the alert
 * and the address, encrypted with the instance's secret: nobody can make one for another address, and an address in a
 * link doesn't end up in the logs of servers it passes. It doesn't expire, since a stop link in an old email must work.
 */

const PREFIX = "enc:v1:";
const PURPOSE = "stop-emails";
export const STOP_PATH = "/api/stop-emails";

const urlSafe = (b64: string) => b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** One link per address, or null when PUBLIC_URL isn't set: there's no request here to know the address from. */
export async function stopLinks(rt: Runtime, alertId: string, emails: string[]): Promise<Map<string, string> | null> {
  const base = configuredPublicUrl(rt.config.publicUrl, configBasePath(rt.config));
  if (!base) return null;
  const key = await alertKeys(rt).current();
  const links = new Map<string, string>();
  for (const email of emails) {
    const sealed = await encryptString(key, JSON.stringify([PURPOSE, alertId, email.toLowerCase()]));
    links.set(email, `${base}${STOP_PATH}?t=${sealed.slice(PREFIX.length).split(":").map(urlSafe).join(".")}`);
  }
  return links;
}

export interface Stop {
  alertId: string;
  email: string;
}

/** What a link is about, or null when it isn't one of ours. */
export async function readStop(rt: Runtime, token: string): Promise<Stop | null> {
  const parts = /^([\w-]{16})\.([\w-]{20,1000})$/.exec(token);
  if (!parts) return null;
  const keys = alertKeys(rt);
  // Links from before OPENREV_SECRET was set are encrypted with the secret the instance made itself.
  for (const key of [keys.current, keys.generated]) {
    const secret = await key();
    if (!secret) continue;
    try {
      const [purpose, alertId, email] = JSON.parse(await decryptString(secret, `${PREFIX}${parts[1]}:${parts[2]}`)) as unknown[];
      if (purpose === PURPOSE && typeof alertId === "string" && typeof email === "string") return { alertId, email };
    } catch {
      /* another key's, or not ours */
    }
  }
  return null;
}

const recipients = (config: { email?: unknown }) => String(config.email ?? "").split(",").map((e) => e.trim()).filter(Boolean);

type Found = Pick<AlertRow, "id" | "site_id" | "type" | "config"> & { domain: string };

/** The alert, while it still sends emails to that address. */
export async function stoppable(rt: Runtime, stop: Stop): Promise<Found | null> {
  const row = await rt.db.first<Found & { channel: string }>(
    "SELECT a.id, a.site_id, a.type, a.channel, a.config, s.domain FROM alerts a JOIN sites s ON s.id = a.site_id WHERE a.id = ?",
    [stop.alertId],
  );
  return row?.channel === "email" && recipients(JSON.parse(row.config || "{}")).some((e) => e.toLowerCase() === stop.email) ? row : null;
}

/**
 * Takes the address out of the alert. The others go on getting it, and an alert with no one left is turned off. Returns
 * false when the address wasn't in it any more.
 */
export async function stopEmails(rt: Runtime, stop: Stop): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await stoppable(rt, stop);
    if (!row) return false;
    const config = JSON.parse(row.config || "{}") as Record<string, unknown>;
    const left = recipients(config).filter((e) => e.toLowerCase() !== stop.email);
    // Only if nobody changed the alert since: an old list isn't written back, and one that's a webhook by now stays on.
    const res = await rt.db.run(`UPDATE alerts SET config = ?${left.length ? "" : ", enabled = 0"} WHERE id = ? AND channel = 'email' AND config = ?`, [JSON.stringify({ ...config, email: left.join(", ") }), row.id, row.config]);
    if (!res.changes) continue;
    invalidateAlerts(row.site_id);
    // Whoever looks after the alerts sees why an address is gone. Without the address: this log outlives accounts.
    await rt.db.run("INSERT INTO alert_history (id, alert_id, site_id, ts, status, message) VALUES (?, ?, ?, ?, 'stopped', ?)", [uuid(), row.id, row.site_id, Date.now(), `Someone stopped getting ${emailsName(row)}`]);
    return true;
  }
  throw new Error("The alert kept changing. Try again.");
}

/** "the weekly digest emails", for the page and the log. */
export function emailsName(alert: Pick<AlertRow, "type" | "config">): string {
  if (alert.type === "digest") return `the ${(JSON.parse(alert.config || "{}") as { frequency?: string }).frequency === "weekly" ? "weekly" : "daily"} digest emails`;
  return { payment: "the emails about sales", goal: "the emails about a goal", traffic_spike: "the emails about traffic spikes", health: "the emails about new problems", answer: "the emails about new answers" }[alert.type as string] ?? "these emails";
}
