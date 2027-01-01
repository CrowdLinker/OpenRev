import type { Context, Hono } from "hono";
import { rightMissing } from "../../shared/phone-rights";
import type { AppEnv } from "../context";
import { HIDDEN_EMAIL, withoutPeople } from "../lib/link-privacy";
import { readPicture, type Device } from "../services/heat-pictures";
import { FEW_VIEWS, heatAnswer, OFF, pageOfId } from "../services/heatmap";
import { listRecordings, PAGE, recordingDetails, SHOWS } from "../services/recordings";
import { mayWatch, replaySettings } from "../services/replay";
import type { Role, Site } from "../services/sites";
import { DEVICES } from "./heatmaps";
import { buildStatsQuery, fail, rangeInfo } from "./helpers";
import { hostileFile, partFile } from "./replay";

/**
 * Recordings and the pictures of heatmaps for OpenRev's phone apps. Every key is refused, except a phone whose person ticked
 * the box for it in the dashboard, and only while that person may watch them there too. Visitors have no names and no email
 * addresses here, also none that are in a page's address: a phone gets lost more easily.
 */

type Who = { site: Site; role: Role; canSeeRevenue: boolean };
type Row = Record<string, unknown>;

/** Recordings in one answer. */
const MOST = 100;

/** Picked here, field by field: whatever else the dashboard learns to show about a visitor doesn't come along by itself. */
function shown(row: Row) {
  const number = (name: string) => Number(row[name] ?? 0);
  const { id, started_at, last_at, entry_page, visitor_id, source, channel, country, city, device, browser, os } = row;
  return {
    ...{ id, started_at: Number(started_at), ended_at: Number(last_at), entry_page, parts: number("parts"), bytes: number("bytes") },
    ...{ pages: number("pages"), clicks: number("clicks"), errors: number("errors"), rage_clicks: number("rage"), dead_clicks: number("dead"), goals: number("goals") },
    checkout: number("checkout") > 0,
    // Left out by the query for people who can't see revenue.
    ...("paid" in row ? { paid: number("paid") > 0 } : {}),
    ...("revenue" in row ? { revenue: number("revenue") } : {}),
    ...{ visitor_id, source, channel, country, city, device, browser, os },
  };
}

export function addV1WatchRoutes(
  app: Hono<AppEnv>,
  { member, ok }: { member: (c: Context<AppEnv>, min?: Role) => Promise<Who>; ok: (c: Context<AppEnv>, data: unknown, extra?: Record<string, unknown>) => Response },
) {
  const watcher = async (c: Context<AppEnv>): Promise<Who> => {
    const who = await member(c);
    if (!mayWatch(who.role, who.site)) fail(403, "Only owners and admins can watch recordings and see heatmaps of this website. They can let viewers in under Settings → Session replay.");
    if (!c.get("apiKey")!.rights?.includes("recordings")) fail(403, rightMissing("recordings"));
    // They show people: nothing between the server and the app keeps them.
    c.header("Cache-Control", "no-store");
    return who;
  };
  const oneOf = <T extends string>(name: string, given: string | undefined, known: readonly T[]): T | undefined =>
    !given || known.includes(given as T) ? (given as T) || undefined : fail(400, `Unknown ${name}. Use ${known.join(", ")}.`);
  const whole = (value: string | undefined) => Math.max(0, Math.floor(Number(value)) || 0);
  const rangeOf = (c: Context<AppEnv>) => ({ period: c.req.query("period"), from: c.req.query("from"), to: c.req.query("to") });

  app.get("/recordings", async (c) => {
    const { site, canSeeRevenue: revenue } = await watcher(c);
    const get = (name: string) => c.req.query(name) || undefined;
    const [range, page, visitor, payment, limit, offset] = [rangeOf(c), get("page"), get("visitor"), get("payment"), whole(get("limit")), whole(get("offset"))];
    const device = oneOf("device", get("device"), DEVICES);
    const show = oneOf("show", get("show"), SHOWS) ?? "all";
    if (!revenue && (show === "paid" || show === "left" || payment)) fail(403, "Revenue is hidden for you, and who paid with it");
    const rt = c.get("rt");
    const { db } = rt;
    const q = await buildStatsQuery(db, site, range, { revenue });
    // A path begins with a slash, an `id` from the list of heatmaps never does.
    const path = page && !page.startsWith("/") ? ((await pageOfId(rt, site, page)) ?? page) : page;
    const found = await listRecordings(db, q, { show, page: path, visitor, payment, device }, { revenue, offset, limit: Math.min(limit || PAGE, MOST) });
    if (!found || found === "too_many") fail(400, "Too many filters");
    return ok(c, withoutPeople(found.recordings.map(shown)), { on: replaySettings(site.settings).enabled, more: found.more, currency: site.currency, range: rangeInfo(q, "payments") });
  });

  app.get("/recordings/:id", async (c) => {
    const { site, canSeeRevenue } = await watcher(c);
    const found = await recordingDetails(c.get("rt").db, site, c.req.param("id"), canSeeRevenue);
    if (!found) fail(404, "Recording not found. It may have been deleted since.");
    return ok(
      c,
      withoutPeople({
        recording: shown(found.recording),
        events: found.events.map(({ ts, type, name, path }) => ({ ts: Number(ts), type, name, path })),
        // Not what it says about the sale: some providers put the customer's name there.
        payments: found.payments.map(({ ts, type, revenue }) => ({ ts: Number(ts), type, revenue: Number(revenue) })),
        others: found.others.map(({ id, started_at, last_at, pages }) => ({ id, started_at: Number(started_at), ended_at: Number(last_at), pages: Number(pages) })),
      }),
      { currency: site.currency },
    );
  });

  app.get("/recordings/:id/parts/:part", async (c) => {
    const { site } = await watcher(c);
    return partFile(c, site, c.req.param("id"), Number(c.req.param("part")));
  });

  /** One page with all its places, to draw on its picture. Without a device: phones, as the picture fits their screen. */
  app.get("/heatmaps/page", async (c) => {
    const { site, canSeeRevenue: revenue } = await watcher(c);
    const rt = c.get("rt");
    const id = c.req.query("page");
    const asked = oneOf("device", c.req.query("device"), DEVICES as Device[]);
    const ranges = rangeOf(c);
    const path = id ? await pageOfId(rt, site, id) : c.req.query("path");
    if (id && !path) fail(404, "This page isn't known any more. Load the list of pages again.");
    if (!path) fail(400, "`page` is required, the `id` of a page in the list, or `path`, such as /pricing");
    // An app that doesn't know the ids yet: with no numbers it would look as if nobody had been there.
    if (!id && path.includes(HIDDEN_EMAIL)) fail(400, "There's an email address in this page's address, so it can't be asked for by what the list shows. Update the app to see its heatmap.");
    const q = await buildStatsQuery(rt.db, site, ranges, { revenue });
    const of = (device: Device) => heatAnswer(rt, site, { range: q.range, path, device, revenue });
    let map = await of(asked ?? "mobile");
    if (!asked && !map.devices.mobile) {
      const other: Device = map.devices.tablet > map.devices.desktop ? "tablet" : "desktop";
      if (map.devices[other]) map = await of(other);
    }
    const { on, views, ...rest } = map;
    // Only the path: the places have to stay as they are, or they aren't found in the picture.
    return ok(c, { on, ...(on ? {} : { message: OFF }), ...rest, path: withoutPeople(map.path), page_views: views, few: views.all < FEW_VIEWS }, { range: rangeInfo(q, "payments") });
  });

  app.get("/heatmaps/pictures/:id", async (c) => {
    const { site } = await watcher(c);
    const data = await readPicture(c.get("rt"), site, c.req.param("id"));
    return data ? hostileFile(c, data) : fail(404, "This picture was deleted");
  });
}
