import type { Runtime } from "../context";
import { dashboardUrl, deliver } from "./alerts";
import { emailEnabled } from "./email";
import type { Site } from "./sites";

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
