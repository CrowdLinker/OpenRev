import type { Runtime } from "../context";
import { onPage } from "../../shared/forms";
import { normalizePath, type IncomingEvent } from "./ingest";
import { parseUserAgent } from "../lib/ua";
import { heatWanted } from "./heatmap";
import { replayWanted } from "./replay";
import { getSiteCached, type Site } from "./sites";
import { speedSampled } from "./speed";

const log = (err: unknown) => console.error("[openrev] choosing the tracker's optional files failed:", err);

/** Whether a live form may open on this page. From the website's settings, which are cached: it costs no query. */
function formsOn(site: Site, href: string): boolean {
  const live = site.settings.forms?.live;
  if (!live?.length || !URL.canParse(href)) return false;
  const url = new URL(href);
  const path = normalizePath(url, true);
  // A page in the hash counts with and without what comes after its "?", as in the browser (tracker/forms.ts).
  const paths = [path, path.replace(/(#[^?]*)\?.*/, "$1"), normalizePath(url, false)];
  return live.some((form) => onPage(form, ...paths));
}

/**
 * Optional parts of the tracker, each in its own file: /js/script.<name>.js (src/tracker/<name>.ts). The answer to a
 * pageview, or to a later event, names the ones this visit needs, and the tracker loads them once the page is done. So
 * the tracker stays small, a website that doesn't use a part never asks for it, and turning one on needs no change to
 * the snippet. Clicks counted as the page closes (goals and outbound links in the markup) are sent without waiting for
 * an answer: what they'd ask for has to come with the next event.
 */
export async function optionalFiles(rt: Runtime, body: IncomingEvent, optedOut: boolean, userAgent = ""): Promise<{ load?: string[]; picture?: boolean }> {
  if (typeof body.websiteId !== "string" || String(body.href).startsWith("app://")) return {};
  const site = await getSiteCached(rt.db, body.websiteId);
  if (!site) return {};
  const load: string[] = [];
  // Also with Do Not Track: a form that the visitor clicks for still opens. The file sees to the rest.
  if (formsOn(site, String(body.href))) load.push("forms");
  let wanted = false;
  // Decided per pageview: a visit is measured from its start or not at all.
  if ((body.type ?? "pageview") === "pageview" && speedSampled(site, body.sessionId)) load.push("speed");
  // From the start of a visit or not: an error counts on the page it happens on.
  if (!optedOut && site.settings.errors && (body.type ?? "pageview") === "pageview") load.push("errors");
  if (!optedOut) {
    // The event is counted by now: whatever goes wrong here mustn't look like it wasn't.
    const { heat, picture } = await heatWanted(rt, site, body, () => parseUserAgent(userAgent, Number(body.screenWidth) || null).device).catch((err) => (log(err), { heat: false, picture: false }));
    if (heat) load.push("heatmap");
    // The recorder also takes the pictures heatmaps are drawn on. In a single-page app it can be there already: then the
    // tracker tells it.
    wanted = picture;
    if ((await replayWanted(rt, site, body).catch((err) => (log(err), false))) || picture) load.push("replay");
  }
  return load.length ? { load, ...(wanted ? { picture: true } : {}) } : {};
}
