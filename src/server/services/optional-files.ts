import type { Database } from "../db/types";
import type { IncomingEvent } from "./ingest";
import { getSiteCached } from "./sites";
import { speedSampled } from "./speed";

/**
 * Optional parts of the tracker, each in its own file: /js/script.<name>.js (src/tracker/<name>.ts). The answer to a
 * pageview, or to a later event, names the ones this visit needs, and the tracker loads them once the page is done. So
 * the tracker stays small, a website that doesn't use a part never asks for it, and turning one on needs no change to
 * the snippet. Clicks counted as the page closes (goals and outbound links in the markup) are sent without waiting for
 * an answer: what they'd ask for has to come with the next event.
 */
export async function optionalFiles(db: Database, body: IncomingEvent): Promise<{ load?: string[] }> {
  if (typeof body.websiteId !== "string" || String(body.href).startsWith("app://")) return {};
  const site = await getSiteCached(db, body.websiteId);
  if (!site) return {};
  const load: string[] = [];
  // Decided per pageview: a visit is measured from its start or not at all.
  if ((body.type ?? "pageview") === "pageview" && speedSampled(site, body.sessionId)) load.push("speed");
  return load.length ? { load } : {};
}
