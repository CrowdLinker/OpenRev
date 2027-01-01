import { Hono, type Context } from "hono";
import { publicUrl, type AppEnv } from "../context";
import type { Database } from "../db/types";
import { getRates } from "../lib/currency";
import { randomId } from "../lib/ids";
import { growthText, inDollars, publicNumbers, revenueText, type PublicNumbers } from "../lib/public-numbers";
import { labelSvg } from "../services/badge";
import { asksProvider, look, lookOf, mayLook, problemOf, repeatedNumbers, settingsOf, type NumbersRow } from "../services/public-numbers";
import type { Site } from "../services/sites";
import { fail, readJson, siteForUser } from "./helpers";

const rowOf = (db: Database, siteId: string) => db.first<NumbersRow>("SELECT * FROM public_numbers WHERE site_id = ?", [siteId]);
const shown = (row: NumbersRow, domain: string, now: number): PublicNumbers => publicNumbers(domain, settingsOf(row), lookOf(row), !!row.problem, now);

/** The public ones, the first that was turned on first. */
const sharedRows = (db: Database) =>
  db.all<NumbersRow & { domain: string }>(
    "SELECT n.*, s.domain FROM public_numbers n JOIN sites s ON s.id = n.site_id WHERE n.enabled = 1 AND n.shared = 1 ORDER BY n.created_at, n.site_id",
  );

/** Turning public numbers on and off, and what they show. For owners only: it publishes what the website earns. */
export function publicNumberRoutes() {
  const app = new Hono<AppEnv>();
  const owned = async (c: Context<AppEnv>) => (await siteForUser(c, c.req.param("siteId")!, "owner")).site;

  const answer = async (c: Context<AppEnv>, site: Site) => {
    const rt = c.get("rt");
    const now = Date.now();
    const row = await rowOf(rt.db, site.id);
    if (!row || !Number(row.enabled)) return c.json({ on: false, shared: false });
    const found = lookOf(row);
    const base = `${publicUrl(c)}/api/numbers/${row.token}`;
    return c.json({
      on: true,
      shared: !!Number(row.shared),
      ...settingsOf(row),
      /** Exactly what the public link answers. */
      public: shown(row, site.domain, now),
      waiting: row.tried_at === null,
      problem: problemOf(row),
      may_look: !!row.problem && (await mayLook(rt, row, now)),
      left_out: found?.leftOut ?? [],
      /** Another website shows the same sales already, so the list of all websites leaves this one out. */
      repeated: !!Number(row.shared) && repeatedNumbers(await sharedRows(rt.db)).has(site.id),
      best_channel: found?.channel ?? null,
      url: base,
      badge_url: `${base}/badge.svg`,
    });
  };

  app.get("/", async (c) => answer(c, await owned(c)));

  app.patch("/", async (c) => {
    const site = await owned(c);
    const { db } = c.get("rt");
    const body = await readJson(c);
    for (const key of ["on", "shared", "exact", "growth", "channel"]) if (body[key] !== undefined && typeof body[key] !== "boolean") fail(400, `\`${key}\` must be true or false`);
    let row = await rowOf(db, site.id);
    if (body.on && !row) {
      await db.run("INSERT INTO public_numbers (site_id, token, enabled, shared, settings, created_at) VALUES (?, ?, 1, 0, '{}', ?) ON CONFLICT (site_id) DO NOTHING", [site.id, randomId(24), Date.now()]);
      row = await rowOf(db, site.id);
    }
    for (let tries = 0; row; tries++) {
      const on = (body.on as boolean | undefined) ?? !!Number(row.enabled);
      const shared = on && ((body.shared as boolean | undefined) ?? !!Number(row.shared));
      // Nothing goes public before its owner could see it.
      if (shared && !Number(row.shared) && !row.look) fail(409, "There's nothing to show yet: OpenRev hasn't read your numbers.");
      const settings = settingsOf(row);
      for (const key of ["exact", "growth", "channel"] as const) if (body[key] !== undefined) settings[key] = body[key] as boolean;
      // Only over what was read: someone else may have turned it off meanwhile, and that has to stay.
      const saved = await db.run("UPDATE public_numbers SET enabled = ?, shared = ?, settings = ? WHERE site_id = ? AND enabled = ? AND shared = ? AND settings = ?", [
        on ? 1 : 0, shared ? 1 : 0, JSON.stringify(settings), site.id, Number(row.enabled), Number(row.shared), row.settings,
      ]);
      if (saved.changes) break;
      if (tries === 3) fail(409, "The settings were changed meanwhile. Reload the page and try again.");
      row = await rowOf(db, site.id);
    }
    return answer(c, site);
  });

  /**
   * Reads the numbers now, if a look is due. On Cloudflare the scheduled job does it: there a request may ask others too
   * little. When no provider has to be asked, as with none connected, the reason is known and said at once there too.
   */
  app.post("/read", async (c) => {
    const site = await owned(c);
    const rt = c.get("rt");
    const row = await rowOf(rt.db, site.id);
    if (!row || !Number(row.enabled)) fail(409, "Public numbers are off");
    if (await mayLook(rt, row)) {
      if (!rt.db.limitedQueries || !(await asksProvider(rt, site.id))) await look(rt, row);
      else await rt.db.run("UPDATE public_numbers SET tried_at = NULL WHERE site_id = ?", [site.id]);
    }
    return answer(c, site);
  });

  return app;
}

/** Only what the websites' own links show already, and one website for the same sales. `usd` puts currencies in order. */
export async function allNumbers(c: Context<AppEnv>) {
  const { db } = c.get("rt");
  const now = Date.now();
  const rates = await getRates(db);
  const rows = await sharedRows(db);
  const repeated = repeatedNumbers(rows);
  return rows.filter((row) => !repeated.has(row.site_id)).map((row) => {
    const n = shown(row, row.domain, now);
    return { id: row.site_id, url: `${publicUrl(c)}/api/numbers/${row.token}`, ...n, usd: inDollars(n, rates) };
  });
}

const HEADERS = { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" };

async function sharedNumbers(c: Context<AppEnv>): Promise<PublicNumbers | null> {
  const token = c.req.param("token") ?? "";
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = await c.get("rt").db.first<NumbersRow & { domain: string }>(
    "SELECT n.*, s.domain FROM public_numbers n JOIN sites s ON s.id = n.site_id WHERE n.token = ? AND n.enabled = 1 AND n.shared = 1",
    [token],
  );
  return row && shown(row, row.domain, Date.now());
}

/** GET /api/numbers/:token */
export async function openNumbers(c: Context<AppEnv>) {
  const n = await sharedNumbers(c);
  return n ? c.json(n, 200, HEADERS) : c.json({ error: "Not found" }, 404, HEADERS);
}

/** GET /api/numbers/:token/badge.svg */
export async function numbersBadge(c: Context<AppEnv>) {
  const n = await sharedNumbers(c);
  if (!n) return c.text("Not found", 404, HEADERS);
  const parts = n.status === "ok" ? ["in 30 days", ...(n.growth === null ? [] : [growthText(n.growth)]), ...(n.channel ? [`most from ${n.channel}`] : []), `read from ${n.source.join(", ")}${n.read_today ? "" : ` on ${n.as_of!.slice(0, 10)}, not today`}`] : [n.status === "not_read" ? "couldn't be read" : "too few customers to show"];
  const strong = n.status === "ok" ? revenueText(n).replace(/^./, (l) => l.toUpperCase()) : "Revenue";
  return c.body(labelSvg(strong, ` ${parts.join(" · ")}`, c.req.query("theme") === "dark" ? "dark" : "light"), 200, {
    ...HEADERS,
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
}
