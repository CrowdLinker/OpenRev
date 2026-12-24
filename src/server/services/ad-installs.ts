import type { Database } from "../db/types";
import { AD_PLATFORM_NAMES, type AdPlatform } from "../lib/ad-ids";
import { NETWORKS, PAID_SINCE, PAID_SINCE_FROM } from "./installs";
import { UNLISTED } from "./meta-ads";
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
 * opens it, the platform doesn't say (Google's app campaigns), or no costs are known for the campaign. `iphone`: Apple
 * reported installs from the platform's ads. They have no number here, as some may be among the others.
 */
export interface UnmatchedInstalls {
  ad_platform: AdPlatform;
  reason: "meta_sealed" | "no_campaign" | "unknown_campaign" | "iphone";
  installs: number | null;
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
  const known = `EXISTS (SELECT 1 FROM ad_names n WHERE n.site_id = i.site_id AND n.ad_platform = i.ad_platform AND n.level = 'campaign' AND n.id = i.campaign_id AND n.id <> '${UNLISTED}')`;
  const ids = "i.ad_platform, i.campaign_id, i.ad_group_id, i.ad_id";
  const reason = "CASE WHEN i.basis = 'meta_sealed' THEN 'meta_sealed' WHEN i.campaign_id IS NULL THEN 'no_campaign' ELSE 'unknown_campaign' END";
  const networks = Object.keys(NETWORKS).filter((n) => platforms.some((p) => AD_PLATFORM_NAMES[p] === NETWORKS[n]));
  const [installs, paid, unmatched, apple] = await Promise.all([
    db.all<AdInstalls>(`SELECT ${ids}, COUNT(*) AS installs FROM installs i WHERE ${counted} AND ${known} GROUP BY ${ids}`, range),
    db.all<AdInstalls>(`SELECT ${ids}, ${PAID_SINCE} ${PAID_SINCE_FROM} AND ${theirs} AND ${known} GROUP BY ${ids}`, range),
    db.all<UnmatchedInstalls>(`SELECT i.ad_platform, ${reason} AS reason, COUNT(*) AS installs FROM installs i WHERE ${counted} AND NOT ${known} GROUP BY i.ad_platform, ${reason} ORDER BY i.ad_platform, reason`, range),
    networks.length
      ? db.all<{ network: string }>(
          `SELECT DISTINCT network FROM ad_postbacks WHERE site_id = ? AND ts >= ? AND ts < ? AND sequence = 0 AND conversion = 'download' AND network IN (${networks.map((n) => `'${n}'`).join(", ")})`,
          range,
        )
      : [],
  ]);
  const key = (r: AdInstalls) => [r.ad_platform, r.campaign_id, r.ad_group_id, r.ad_id].join("|");
  const money = new Map(paid.map((r) => [key(r), r]));
  return {
    // An ad without its ad group would stand apart from the ad's costs.
    matched: installs.map((r) => ({ ...r, ad_id: r.ad_group_id ? r.ad_id : null, installs: Number(r.installs), revenue: Number(money.get(key(r))?.revenue ?? 0), customers: Number(money.get(key(r))?.customers ?? 0) })),
    unmatched: [
      ...unmatched.map((r) => ({ ...r, installs: Number(r.installs) })),
      ...platforms.filter((p) => apple.some((a) => NETWORKS[a.network] === AD_PLATFORM_NAMES[p])).map((p) => ({ ad_platform: p, reason: "iphone" as const, installs: null })),
    ],
  };
}
