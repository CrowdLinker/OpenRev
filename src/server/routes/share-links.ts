import { Hono, type Context } from "hono";
import { getPeerIp, publicUrl, type AppEnv } from "../context";
import type { Database } from "../db/types";
import { randomId, uuid } from "../lib/ids";
import { withoutPeople } from "../lib/link-privacy";
import { goodLinkPassword, hashLinkPassword, PASSWORD_RULE, tryLinkPassword } from "../lib/link-password";
import { proxyAuthEnabled } from "../lib/proxy-auth";
import { RateLimiter } from "../lib/rate-limit";
import { REVENUE_LINK } from "../lib/revenue";
import { cachedShareStats } from "../lib/share-cache";
import { clearBadgeCache } from "../services/badge";
import { countOpen, openLink, SHARE_KEY_HEADER, shareKey, shareKeyFits, siteThroughLink, type OpenLink, type ShareLinkRow } from "../services/share-links";
import { DEMO_ONLY, effectiveAccess, SHARE_SECTIONS, sharedSections, type AccessProfile, type Site } from "../services/sites";
import { fail, hidesPeople, readJson, requireUser, siteForUser } from "./helpers";

/** Links for clients per website. */
const MAX_LINKS = 200;
const MAX_NAME = 80;

/** Who shared a link, and what they may do today. A link keeps working without them, so the list says when they're gone. */
interface Maker {
  maker_name: string | null;
  maker_email: string | null;
  is_admin: number | null;
  proxy_role: string | null;
  proxy_revenue: number | null;
  role: string | null;
  can_see_revenue: number | null;
}
const WITH_MAKER = `SELECT l.*, u.name AS maker_name, u.email AS maker_email, u.is_admin, u.proxy_role, u.proxy_revenue, m.role, m.can_see_revenue
  FROM share_links l LEFT JOIN users u ON u.id = l.created_by LEFT JOIN site_members m ON m.site_id = l.site_id AND m.user_id = l.created_by`;

function makerOf(row: Maker, proxyAuth: boolean) {
  const access = row.maker_email === null ? null : effectiveAccess(row, row as AccessProfile, proxyAuth);
  return { name: row.maker_name || row.maker_email, on_team: !!access, sees_revenue: !!access?.canSeeRevenue };
}

interface Opens {
  link_id: string;
  opens: number;
  last_opened_at: number;
}

/** A link as an admin sees it. Whoever can't see revenue doesn't get the address of a link that shows it. */
function publicRow(row: ShareLinkRow & Maker, opened: Opens | undefined, canSeeRevenue: boolean, c: Context<AppEnv>) {
  const revenue = !!Number(row.show_revenue);
  const hidden = revenue && !canSeeRevenue;
  return {
    id: row.id,
    name: row.name,
    sections: JSON.parse(row.sections) as string[],
    revenue,
    costs: !!Number(row.show_costs),
    active: !!Number(row.active),
    has_password: !!row.password_hash,
    expires_at: row.expires_at === null ? null : Number(row.expires_at),
    opens: Number(opened?.opens ?? 0),
    last_opened_at: opened ? Number(opened.last_opened_at) : null,
    created_at: Number(row.created_at),
    token: hidden ? null : row.token,
    url: hidden ? null : `${publicUrl(c)}/share/${row.token}`,
    hidden,
    shared_by: makerOf(row, proxyAuthEnabled(c.get("rt").config)),
  };
}

const flag = (v: unknown, label: string): number => {
  if (typeof v !== "boolean") fail(400, `\`${label}\` must be true or false`);
  return v ? 1 : 0;
};

/** The columns that a request sets, checked. Only what was sent, so that two changes at once can't undo each other. */
async function columnsFrom(body: Record<string, unknown>, demoMode: boolean): Promise<Partial<ShareLinkRow>> {
  const next: Partial<ShareLinkRow> = {};
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > MAX_NAME) fail(400, `Give the link a name of up to ${MAX_NAME} characters. Only your team sees it.`);
    next.name = name;
  }
  if (body.sections !== undefined) {
    const picked = Array.isArray(body.sections) ? (body.sections as unknown[]) : [];
    const open = SHARE_SECTIONS.filter((s) => demoMode || !DEMO_ONLY.includes(s));
    const unknown = picked.find((s) => !(open as readonly unknown[]).includes(s));
    if (unknown !== undefined) fail(400, `"${String(unknown).slice(0, 40)}" isn't a tab that a link can show`);
    next.sections = JSON.stringify(open.filter((s) => picked.includes(s)));
  }
  if (body.revenue !== undefined) next.show_revenue = flag(body.revenue, "revenue");
  if (body.costs !== undefined) next.show_costs = flag(body.costs, "costs");
  if (body.active !== undefined) next.active = flag(body.active, "active");
  if (body.expires_at !== undefined) {
    if (body.expires_at !== null && !(typeof body.expires_at === "number" && Number.isSafeInteger(body.expires_at) && body.expires_at > Date.now())) fail(400, "The end date must be in the future");
    next.expires_at = body.expires_at as number | null;
  }
  if (body.password !== undefined) {
    if (body.password !== null && !goodLinkPassword(body.password)) fail(400, PASSWORD_RULE);
    next.password_hash = body.password === null ? null : await hashLinkPassword(body.password as string);
  }
  if (body.new_address === true) next.token = randomId(20);
  return next;
}

/** Links for clients: /api/sites/:siteId/share-links. For admins, since the names are the team's own. */
export function shareLinkRoutes() {
  const app = new Hono<AppEnv>();
  const access = (c: Context<AppEnv>) => siteForUser(c, c.req.param("siteId")!, "admin");
  const load = async (db: Database, siteId: string, id: string) => {
    const row = await db.first<ShareLinkRow>("SELECT * FROM share_links WHERE id = ? AND site_id = ?", [id, siteId]);
    if (!row) fail(404, "Link not found");
    return row;
  };
  const opensOf = (db: Database, siteId: string) => db.all<Opens>("SELECT link_id, opens, last_opened_at FROM share_opens WHERE site_id = ?", [siteId]);
  const answer = async (c: Context<AppEnv>, siteId: string, id: string, canSeeRevenue: boolean) => {
    const db = c.get("rt").db;
    const row = await db.first<ShareLinkRow & Maker>(`${WITH_MAKER} WHERE l.id = ? AND l.site_id = ?`, [id, siteId]);
    if (!row) fail(404, "Link not found");
    return { link: publicRow(row, (await opensOf(db, siteId)).find((o) => o.link_id === id), canSeeRevenue, c) };
  };
  /** A link that shows nothing helps nobody. */
  const checkTabs = (c: Context<AppEnv>, site: Site, row: Pick<ShareLinkRow, "sections" | "show_revenue" | "show_costs">) => {
    if (!sharedSections(siteThroughLink(site, row).settings, !!c.get("rt").config.demoMode).length) fail(400, "Pick at least one tab. Revenue and MRR need “Show revenue”.");
  };

  app.get("/", async (c) => {
    const { site, canSeeRevenue } = await access(c);
    const db = c.get("rt").db;
    const [rows, opens] = await Promise.all([db.all<ShareLinkRow & Maker>(`${WITH_MAKER} WHERE l.site_id = ? ORDER BY l.created_at DESC, l.id`, [site.id]), opensOf(db, site.id)]);
    const own = opens.find((o) => o.link_id === "");
    return c.json({
      links: rows.map((r) => publicRow(r, opens.find((o) => o.link_id === r.id), canSeeRevenue, c)),
      /** The website's own link, whose choices are in its settings. */
      own: { opens: Number(own?.opens ?? 0), last_opened_at: own ? Number(own.last_opened_at) : null },
    });
  });

  app.post("/", async (c) => {
    const { site, canSeeRevenue } = await access(c);
    const db = c.get("rt").db;
    const next = await columnsFrom({ name: "", sections: [], ...(await readJson(c)) }, !!c.get("rt").config.demoMode);
    const row = { show_revenue: 0, show_costs: 0, active: 1, password_hash: null, expires_at: null, ...next, token: randomId(20) } as ShareLinkRow;
    if (!canSeeRevenue && (row.show_revenue || row.show_costs)) fail(403, REVENUE_LINK);
    checkTabs(c, site, row);
    const n = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM share_links WHERE site_id = ?", [site.id]);
    if (Number(n?.n) >= MAX_LINKS) fail(409, `A website can have ${MAX_LINKS} links for clients. Delete one you no longer need.`);
    const id = uuid();
    await db.run(
      "INSERT INTO share_links (id, site_id, token, name, sections, show_revenue, show_costs, active, password_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, site.id, row.token, row.name, row.sections, row.show_revenue, row.show_costs, row.active, row.password_hash, row.expires_at, requireUser(c).id, Date.now()],
    );
    return c.json(await answer(c, site.id, id, canSeeRevenue), 201);
  });

  app.patch("/:id", async (c) => {
    const { site, canSeeRevenue } = await access(c);
    const db = c.get("rt").db;
    const body = await readJson(c);
    const next = await columnsFrom(body, !!c.get("rt").config.demoMode);
    const row = await load(db, site.id, c.req.param("id"));
    // Whoever turns revenue on is the one who shares it from then on.
    if (next.show_revenue && !Number(row.show_revenue)) next.created_by = requireUser(c).id;
    const columns = Object.keys(next) as (keyof ShareLinkRow)[];
    // Switching a link off is always allowed. Anything else on a link that shows revenue is for members who see it.
    const onlyOff = columns.length === 1 && next.active === 0;
    if (!canSeeRevenue && !onlyOff && (Number(row.show_revenue) || next.show_revenue || next.show_costs)) fail(403, REVENUE_LINK);
    if (next.sections !== undefined || next.show_revenue !== undefined) checkTabs(c, site, { ...row, ...next });
    if (columns.length) {
      // Someone may have turned revenue on since the row was read: then this member may not change it.
      const guard = canSeeRevenue || onlyOff ? "" : " AND show_revenue = 0";
      // And the tabs were checked together with revenue, so neither may have changed since.
      const checked = next.sections !== undefined || next.show_revenue !== undefined;
      const same = checked ? " AND sections = ? AND show_revenue = ?" : "";
      const saved = await db.run(`UPDATE share_links SET ${columns.map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND site_id = ?${guard}${same}`, [
        ...columns.map((k) => next[k] ?? null),
        row.id,
        site.id,
        ...(checked ? [row.sections, row.show_revenue] : []),
      ]);
      if (!saved.changes) fail(409, "The link changed while saving. Reload and try again.");
      clearBadgeCache();
    }
    return c.json(await answer(c, site.id, row.id, canSeeRevenue));
  });

  app.delete("/:id", async (c) => {
    const { site } = await access(c);
    const id = c.req.param("id");
    await c.get("rt").db.batch([
      { sql: "DELETE FROM share_links WHERE id = ? AND site_id = ?", params: [id, site.id] },
      // Never the count of the website's own link, which has no id.
      { sql: "DELETE FROM share_opens WHERE link_id = ? AND site_id = ? AND link_id <> ''", params: [id, site.id] },
    ]);
    clearBadgeCache();
    return c.json({ ok: true });
  });

  return app;
}

// ---- opening a link, without an account ------------------------------------------------------------------------------

/** One answer for a link that never existed, was switched off, was deleted or ended: it tells nobody which. */
const notFound = () => fail(404, "Dashboard not found");

const linkFrom = async (c: Context<AppEnv>): Promise<OpenLink> => (await openLink(c.get("rt").db, c.req.param("token") ?? "")) ?? notFound();

/** Everything under /api/share/:token goes through here: it finds the link, asks for its password, and sets what it shows. */
export async function throughLink(c: Context<AppEnv>, next: () => Promise<void>) {
  const link = await linkFrom(c);
  if (!(await shareKeyFits(link, c.req.header(SHARE_KEY_HEADER)))) return c.json({ error: "This dashboard needs a password", password: true }, 403);
  c.set("site", link.site);
  c.set("isPublic", true);
  c.set("shareLinkId", link.linkId);
  // The link's own choice: members follow their own "Can see revenue".
  c.set("canSeeRevenue", !link.site.settings.hideRevenue);
  // Share links are public and read-only: viewers of the same link share a briefly cached response (lib/share-cache.ts).
  const clean = async () => {
    await next();
    // All of it, whichever report it is: page addresses, campaign tags, goals, notes. Only a demo's visitors have names there.
    if (!hidesPeople(c) || !c.res.headers.get("content-type")?.startsWith("application/json")) return;
    const text = await c.res.clone().text();
    if (/@|%40/.test(text)) c.res = new Response(JSON.stringify(withoutPeople(JSON.parse(text))), c.res);
  };
  return cachedShareStats(c, clean, link.stored);
}

/** POST /api/share/:token/unlock: the password for a key that the browser sends from then on. No cookie, so it works in a frame too. */
export async function unlockLink(c: Context<AppEnv>) {
  const link = await linkFrom(c);
  if (!link.passwordHash) return c.json({ key: null });
  const { password } = await readJson(c);
  if (typeof password !== "string" || !password) return c.json({ error: "This dashboard needs a password", password: true }, 403);
  const refused = await tryLinkPassword(link.linkId, getPeerIp(c) ?? "", password, link.passwordHash);
  if (refused) return c.json({ error: refused.error, password: true }, refused.status);
  return c.json({ key: await shareKey(link) });
}

/** Openings counted per address in ten minutes. The address is only held in memory, for this. */
const OPENS = 30;
const opened = new RateLimiter(10 * 60_000);

/** POST /api/share/:token/open, once when the page has loaded. A POST, so link previews and prefetching don't count. */
export async function countLinkOpen(c: Context<AppEnv>) {
  const address = getPeerIp(c) ?? "";
  if (!opened.limited(address, OPENS)) {
    opened.record(address);
    await countOpen(c.get("rt").db, c.get("site").id, c.get("shareLinkId"));
  }
  return c.json({ ok: true });
}
