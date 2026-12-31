/**
 * The channels of paid visits. A source can have both kinds: "Google" is the name of its ads and of its search results,
 * so wherever a single visit is named without its channel, an ad is marked. Affiliates are paid too, but aren't ads.
 */
export const AD_CHANNELS = ["Paid Search", "Paid Social", "Paid Other", "Display"] as const;

export const isAd = (channel: unknown): boolean => (AD_CHANNELS as readonly unknown[]).includes(channel);
