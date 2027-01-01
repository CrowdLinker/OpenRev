import type { Runtime } from "../context";
import { dashboardUrl, deliver } from "./alerts";
import { emailEnabled } from "./email";
import { nameText } from "../lib/plain";
import type { Site } from "./sites";
import type { Test } from "./tests";

/**
 * Emails about tests, to the website's owners: one started, or stopped itself. Half of the visitors see something else
 * from then on, so an owner should know, whoever did it. It's no alert that somebody has to set up first.
 */
export async function tellOwners(rt: Runtime, site: Site, about: { title: string; lines: string[]; path: string }): Promise<void> {
  if (rt.config.demoMode || !emailEnabled(rt)) return;
  const owners = await rt.db.all<{ email: string | null }>(
    "SELECT u.email FROM site_members m JOIN users u ON u.id = m.user_id WHERE m.site_id = ? AND m.role = 'owner' AND COALESCE(u.proxy_role, '') <> 'removed' ORDER BY u.id LIMIT 20",
    [site.id],
  );
  const msg = { title: about.title, lines: about.lines, url: dashboardUrl(rt, site, about.path), event: "test", data: {} };
  for (const { email } of owners) {
    if (!email) continue;
    // One that doesn't get through doesn't keep the others from theirs.
    await deliver(rt, "email", { email }, msg, site, { note: "You get this because you're an owner of the website." }).catch((err) => console.error("[openrev] an email about a test failed:", err));
  }
}

/** A test has started: `who` is the person's name, or the assistant's. Apps choose their names, and those of the tests they make, themselves. */
export function tellStarted(rt: Runtime, site: Site, test: Test, who: string): void {
  const until = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: site.timezone }).format(test.ends_at!);
  const by = test.app ? `${nameText(who)}, a connected assistant,` : who;
  const name = test.app ? nameText(test.name, 100) : test.name;
  rt.waitUntil(tellOwners(rt, site, { title: `The test “${name}” has started`, lines: [`${by} started it. Until ${until}, half of the visitors see the new version. You can stop it at any time.`], path: `/tests/${test.id}` }).catch((err) => console.error("[openrev] telling the owners about a test failed:", err)));
}

/** An assistant stopped a test it had started. */
export function tellStopped(rt: Runtime, site: Site, test: Test, who: string, why: string): void {
  rt.waitUntil(tellOwners(rt, site, { title: `The test “${nameText(test.name, 100)}” was stopped`, lines: [`${nameText(who)}, a connected assistant, stopped it before its end. ${why}.`, "Everyone gets the original again. The test has no result."], path: `/tests/${test.id}` }).catch((err) => console.error("[openrev] telling the owners about a test failed:", err)));
}
