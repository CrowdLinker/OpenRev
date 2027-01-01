/** The list beside a recording: what happened and when, for the dashboard and for the phone apps' player (src/player). */
import { money } from "./format";
import { clockDifference, placeOf, type Mark, type Playable } from "./recording";
import type { Row } from "./types";

export interface Moment {
  at: number;
  kind: Mark["kind"] | "page" | "goal" | "sale" | "left";
  text: string;
}
export const LABELS: Record<Moment["kind"], string> = { page: "Page", goal: "Goal", error: "Error", rage: "Rage clicks", dead: "Click without effect", sale: "Sale", left: "Left to" };

export const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** What happened, from the recording and from OpenRev's own data, which also knows sales. */
export function toMoments(playable: Playable, startedAt: number, events: Row[], payments: Row[], currency: string): Moment[] {
  // A visitor's clock can be wrong by hours. Pages that both noted tell by how much, else when the recording began.
  const counted = events.filter((e) => e.type === "pageview").map((e) => ({ ts: Number(e.ts), path: String(e.path) }));
  const skew = clockDifference(playable.pages, counted) ?? startedAt - playable.clips[0].from;
  const place = (ts: unknown) => placeOf(Number(ts) - (Math.abs(skew) > 10_000 ? skew : 0), playable.clips, playable.duration);
  const KINDS = { pageview: "page", goal: "goal", outbound: "left" } as const;
  return [
    ...playable.marks,
    ...events
      .filter((e) => String(e.type) in KINDS)
      .map((e) => ({ at: place(e.ts), kind: KINDS[e.type as keyof typeof KINDS], text: String((e.type === "pageview" ? e.path : e.name) ?? "") })),
    ...payments.map((p) => ({ at: place(p.ts), kind: "sale" as const, text: `${money(Math.abs(Number(p.revenue)), currency)}${p.type === "refund" ? " refunded" : ""}` })),
  ].sort((a, b) => a.at - b.at);
}
