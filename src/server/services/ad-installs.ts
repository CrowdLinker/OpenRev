import type { Database } from "../db/types";
import type { AdPlatform } from "../lib/ad-ids";
import { PAID_SINCE, PAID_SINCE_FROM } from "./installs";
import type { StatsQuery } from "./stats";

/** App installs that name a campaign of a connected ad account. */
export interface AdInstalls {
  ad_platform: AdPlatform;
  campaign_id: string;
  ad_group_id: string | null;
  ad_id: string | null;
  installs: number;
  /** What these people have paid since, up to today, in minor units. */
  revenue: number;
  /** How many of them paid. */
  customers: number;
}

/**
 * Installs an ad platform led to that stand next to no campaign, and why: Meta encrypts the name and there's no key that
 * opens it, the platform doesn't say (Google's app campaigns), or the campaign isn't one of the connected account's.
 */
export interface UnmatchedInstalls {
  ad_platform: AdPlatform;
  reason: "meta_sealed" | "no_campaign" | "unknown_campaign";
  installs: number;
}

/**
 * The range's installs by the ad platforms' own ids, for the costs of the connected accounts. Installs that name no ad
 * platform (from the website, or from nowhere known) and Apple's totals aren't in them.
 */
export async function adInstalls(db: Database, q: StatsQuery, platforms: AdPlatform[]): Promise<{ matched: AdInstalls[]; unmatched: UnmatchedInstalls[] }> {
  if (!platforms.length) return { matched: [], unmatched: [] };
  const range = [q.site.id, q.range.from, q.range.to];
  const theirs = `i.ad_platform IN (${platforms.map((p) => `'${p}'`).join(", ")})`;
  const counted = `i.site_id = ? AND i.ts >= ? AND i.ts < ? AND i.kind = 'install' AND ${theirs}`;
  const known = "EXISTS (SELECT 1 FROM ad_names n WHERE n.site_id = i.site_id AND n.ad_platform = i.ad_platform AND n.level = 'campaign' AND n.id = i.campaign_id)";
  const ids = "i.ad_platform, i.campaign_id, i.ad_group_id, i.ad_id";
  const reason = "CASE WHEN i.basis = 'meta_sealed' THEN 'meta_sealed' WHEN i.campaign_id IS NULL THEN 'no_campaign' ELSE 'unknown_campaign' END";
  const [installs, paid, unmatched] = await Promise.all([
    db.all<AdInstalls>(`SELECT ${ids}, COUNT(*) AS installs FROM installs i WHERE ${counted} AND ${known} GROUP BY ${ids}`, range),
    db.all<AdInstalls>(`SELECT ${ids}, ${PAID_SINCE} ${PAID_SINCE_FROM} AND ${theirs} AND ${known} GROUP BY ${ids}`, range),
    db.all<UnmatchedInstalls>(`SELECT i.ad_platform, ${reason} AS reason, COUNT(*) AS installs FROM installs i WHERE ${counted} AND NOT ${known} GROUP BY i.ad_platform, ${reason} ORDER BY i.ad_platform, reason`, range),
  ]);
  const key = (r: AdInstalls) => [r.ad_platform, r.campaign_id, r.ad_group_id, r.ad_id].join("|");
  const money = new Map(paid.map((r) => [key(r), r]));
  return {
    matched: installs.map((r) => ({ ...r, installs: Number(r.installs), revenue: Number(money.get(key(r))?.revenue ?? 0), customers: Number(money.get(key(r))?.customers ?? 0) })),
    unmatched: unmatched.map((r) => ({ ...r, installs: Number(r.installs) })),
  };
}
