import type { Runtime } from "../context";
import { alertChanged, deliver, digestMessage, digestPreview, invalidateAlerts, sendLogged, type AlertRow } from "./alerts";
import type { Site } from "./sites";
import { stopEmails } from "./stop-emails";

/**
 * "Email me every Monday": the weekly digest for the person asking, to the address of their own account. It's an alert
 * like any other, so everything about alerts goes for it too: the version without revenue for whoever can't see it, and
 * the address follows the account when it changes or leaves.
 */

interface Person {
  id: string;
  email: string;
}

const recipients = (config: { email?: unknown }) => String(config.email ?? "").split(",").map((e) => e.trim()).filter(Boolean);
const weekly = (a: AlertRow) => a.type === "digest" && a.channel === "email" && (JSON.parse(a.config || "{}") as { frequency?: string }).frequency === "weekly";
const has = (a: AlertRow, email: string) => recipients(JSON.parse(a.config || "{}")).some((e) => e.toLowerCase() === email.toLowerCase());

const allAlerts = (rt: Runtime, site: Site) => rt.db.all<AlertRow>("SELECT * FROM alerts WHERE site_id = ? ORDER BY created_at ASC", [site.id]);
const weeklyAlerts = async (rt: Runtime, site: Site) => (await allAlerts(rt, site)).filter(weekly);

/** Whether the person gets the weekly digest already, from this or from an alert someone else set up. */
export async function getsWeekly(rt: Runtime, site: Site, person: Person): Promise<boolean> {
  return (await weeklyAlerts(rt, site)).some((a) => a.enabled && has(a, person.email));
}

/** Turns it on. Asked twice, also at the same moment, it's still one email: the alert's id is made from who and where. */
export async function startWeekly(rt: Runtime, site: Site, person: Person): Promise<void> {
  const base = `weekly-${site.id}-${person.id}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const all = await allAlerts(rt, site);
    const alerts = all.filter(weekly);
    if (alerts.some((a) => a.enabled && has(a, person.email))) return;
    // Someone may have made another alert out of theirs, which stays as it is. The next id is again the same for everyone
    // who asks at this moment, so only one of them can take it.
    let id = base;
    for (let n = 2; all.some((a) => a.id === id && !weekly(a)); n++) id = `${base}-${n}`;
    const own = alerts.find((a) => a.id === id);
    if (!own) {
      const config = JSON.stringify({ email: person.email, frequency: "weekly", hour: 8 });
      const res = await rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'digest', 'email', ?, 1, ?) ON CONFLICT (id) DO NOTHING", [id, site.id, config, Date.now()]);
      if (!res.changes) continue;
    } else {
      const config = JSON.parse(own.config || "{}") as Record<string, unknown>;
      // Paused, or stopped from an email. Turning it on again is for the person asking only: whoever else was on a
      // paused alert didn't ask for it.
      const others = own.enabled ? recipients(config).filter((e) => e.toLowerCase() !== person.email.toLowerCase()) : [];
      const res = await rt.db.run("UPDATE alerts SET config = ?, enabled = 1 WHERE id = ? AND config = ? AND enabled = ?", [JSON.stringify({ ...config, email: [...others, person.email].join(", ") }), id, own.config, own.enabled]);
      if (!res.changes) continue;
      await alertChanged(rt.db, id);
    }
    invalidateAlerts(site.id);
    return;
  }
  throw new Error("This changed while saving. Try again.");
}

/** Takes the person out of every weekly digest of the website. The others on them go on getting them. */
export async function stopWeekly(rt: Runtime, site: Site, person: Person): Promise<void> {
  for (const a of await weeklyAlerts(rt, site)) if (has(a, person.email)) await stopEmails(rt, { alertId: a.id, email: person.email.toLowerCase() });
}

/** The email about the last week as the person would get it. Nothing is sent. */
export async function previewWeekly(rt: Runtime, site: Site, revenue: boolean): Promise<{ subject: string; html: string }> {
  return digestPreview(await digestMessage(rt, site, "weekly", Date.now(), { revenue }), site);
}

/** Sends it once, now. False when they had `limit` of these in the last `windowMs`. */
export async function testWeekly(rt: Runtime, site: Site, person: Person, revenue: boolean, limit: number, windowMs: number): Promise<boolean> {
  return sendLogged(rt, { id: `weekly-test-${person.id}`, site_id: site.id }, limit, windowMs, async () => {
    const msg = await digestMessage(rt, site, "weekly", Date.now(), { revenue });
    await deliver(rt, "email", { email: person.email }, msg, site, { note: "You asked for this one. It only comes every Monday if you turn it on." });
    return msg.title;
  });
}
