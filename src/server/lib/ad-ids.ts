/**
 * Which ad a visit came from: the ad platform, and the platform's own ids as text. The same names are used wherever
 * ads are spoken of (visits, costs, the API and MCP), so they can be matched.
 */

export const AD_PLATFORMS = ["google_ads", "meta_ads", "apple_ads", "tiktok_ads"] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];
export const isAdPlatform = (v: unknown): v is AdPlatform => (AD_PLATFORMS as readonly unknown[]).includes(v);

export const AD_PLATFORM_NAMES: Record<AdPlatform, string> = { google_ads: "Google Ads", meta_ads: "Meta Ads", apple_ads: "Apple Ads", tiktok_ads: "TikTok Ads" };

export interface AdIds {
  ad_platform: AdPlatform | null;
  campaign_id: string | null;
  ad_group_id: string | null;
  ad_id: string | null;
}

const NONE: AdIds = { ad_platform: null, campaign_id: null, ad_group_id: null, ad_id: null };
/** Ids are numbers on every platform. Anything else (an unfilled `{campaignid}`, a website's own parameter) isn't one. */
export const isAdId = (v: unknown): v is string => typeof v === "string" && /^\d{1,25}$/.test(v);
const id = (v: string | null | undefined) => (isAdId(v) ? v : null);

const CLICKS: [AdPlatform, string[]][] = [
  ["google_ads", ["gad_campaignid", "gclid", "gbraid", "wbraid"]],
  ["meta_ads", ["fbclid"]],
  ["tiktok_ads", ["ttclid"]],
];
const SOURCES = new Map<string, AdPlatform>(Object.entries({
  google: "google_ads", googleads: "google_ads", google_ads: "google_ads", adwords: "google_ads",
  facebook: "meta_ads", fb: "meta_ads", instagram: "meta_ads", ig: "meta_ads", meta: "meta_ads", an: "meta_ads", msg: "meta_ads", th: "meta_ads", threads: "meta_ads",
  tiktok: "tiktok_ads",
} satisfies Record<string, AdPlatform>));

/** The platform whose click id is on a link. */
export const clickPlatform = (params: URLSearchParams): AdPlatform | null => CLICKS.find(([, names]) => names.some((n) => params.has(n)))?.[0] ?? null;

/**
 * Reads the ids from a landing page's parameters. Google adds its campaign (`gad_campaignid`) by itself when
 * auto-tagging is on; the rest comes from tags in the ad's links: `campaign_id` (or `utm_id`), `ad_group_id`, `ad_id`.
 * The click ids themselves (gclid, fbclid, oppref) aren't stored: they point to one click of one person.
 */
export function adIds(params: URLSearchParams | null | undefined): AdIds {
  if (!params) return NONE;
  const campaign = id(params.get("gad_campaignid")) ?? id(params.get("campaign_id")) ?? id(params.get("utm_id"));
  const group = id(params.get("ad_group_id"));
  const ad = id(params.get("ad_id"));
  if (!campaign && !group && !ad) return NONE;
  const platform = clickPlatform(params) ?? SOURCES.get((params.get("utm_source") ?? "").trim().toLowerCase()) ?? null;
  // Without a platform the numbers could be anything, such as the website's own.
  return platform ? { ad_platform: platform, campaign_id: campaign, ad_group_id: group, ad_id: ad } : NONE;
}

/** META_ADS=1 offers Meta Ads, for every runtime. */
export const adsConfigFromEnv = (env: Record<string, unknown>): { metaAds: boolean } => ({ metaAds: /^(1|true|yes|on)$/i.test(String(env.META_ADS ?? "")) });
