import type { Runtime } from "../context";
import type { IncomingEvent } from "./ingest";
import { parseUserAgent } from "../lib/ua";
import { heatWanted } from "./heatmap";
import { replayWanted } from "./replay";
import { getSiteCached } from "./sites";
import { speedSampled } from "./speed";

const log = (err: unknown) => console.error("[openrev] choosing the tracker's optional files failed:", err);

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
  let wanted = false;
  // Decided per pageview: a visit is measured from its start or not at all.
  if ((body.type ?? "pageview") === "pageview" && speedSampled(site, body.sessionId)) load.push("speed");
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
