/**
 * What an app's install says about where it came from. Only what a store or an ad platform states counts: without it the
 * source stays empty, and the reports say "Unknown".
 */
import { fromHex } from "./crypto";
import { classify } from "./referrers";
import { clampString } from "./validate";

export type InstallBasis = "play" | "meta" | "meta_sealed" | "apple_ads" | "website" | "none";

export interface InstallSource {
  basis: InstallBasis;
  source: string | null;
  /** The names the ad reports use: google_ads, meta_ads, apple_ads, tiktok_ads. */
  ad_platform: string | null;
  /** The platform's own ids as text, and its names where it gives them. */
  campaign_id: string | null;
  campaign: string | null;
  ad_group_id: string | null;
  ad_group: string | null;
  ad_id: string | null;
  ad: string | null;
  interaction: "click" | "view" | null;
}

export const NO_SOURCE: InstallSource = {
  basis: "none", source: null, ad_platform: null, campaign_id: null, campaign: null, ad_group_id: null, ad_group: null, ad_id: null, ad: null, interaction: null,
};

/** Shown for an install Google Play itself calls organic: nobody's ad or link was named. */
export const PLAY_ORGANIC = "Google Play (organic)";

const adId = (v: unknown): string | null => (/^\d{1,25}$/.test(String(v ?? "")) ? String(v) : null);

const CLICKS: { platform: string; source: string; params: string[] }[] = [
  { platform: "google_ads", source: "Google Ads", params: ["gclid", "gbraid", "wbraid", "gad_campaignid"] },
  { platform: "meta_ads", source: "Meta Ads", params: ["fbclid"] },
  { platform: "tiktok_ads", source: "TikTok Ads", params: ["ttclid"] },
];

export interface SealedMeta {
  data: string;
  nonce: string;
}

const HEX = /^(?:[0-9a-f]{2})+$/i;

/** Meta puts what it encrypts in utm_content, as {"source": {"data": "<hex>", "nonce": "<hex>"}}. */
function sealedMeta(content: string | null): SealedMeta | null {
  if (!content || content.length > 16_000 || !content.includes("nonce")) return null;
  for (const text of [content, safeDecode(content)]) {
    try {
      const { data, nonce } = (JSON.parse(text) as { source: SealedMeta }).source;
      if (typeof data === "string" && typeof nonce === "string" && HEX.test(data) && HEX.test(nonce) && nonce.length === 24 && data.length > 32) return { data, nonce };
    } catch {
      // Not JSON, or without these fields.
    }
  }
  return null;
}

function safeDecode(v: string) {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** Reads the referrer Google Play keeps for an install: the text after `referrer=` on the link that led to the store. */
export function playSource(referrer: string): { source: InstallSource; sealed: SealedMeta | null } {
  const text = referrer.slice(0, 20_000);
  // Some installs get it encoded a second time, so there's no "=" in it.
  const params = new URLSearchParams(text.includes("=") ? text : (new URLSearchParams(`all=${text}`).get("all") ?? ""));
  const sealed = sealedMeta(params.get("utm_content"));
  if (sealed) return { source: { ...NO_SOURCE, basis: "meta_sealed", source: "Meta Ads", ad_platform: "meta_ads", interaction: "click" }, sealed };

  // Google Play writes "(not set)" where it knows nothing.
  const value = (name: string) => {
    const v = clampString(params.get(name), 200);
    return v && !/^\(not[ %]/i.test(v) ? v : null;
  };
  const campaign = value("utm_campaign");
  const click = CLICKS.find((c) => c.params.some((p) => params.has(p)));
  if (click) {
    return {
      source: {
        ...NO_SOURCE,
        basis: "play",
        source: click.source,
        ad_platform: click.platform,
        // Google's app campaigns send the click alone. The click id isn't stored: it points to one click of one person.
        campaign_id: adId(params.get("gad_campaignid")) ?? adId(params.get("campaign_id")) ?? adId(params.get("utm_id")),
        campaign,
        ad_group_id: adId(params.get("ad_group_id")),
        ad_id: adId(params.get("ad_id")),
        interaction: "click",
      },
      sealed: null,
    };
  }
  const utm = { source: value("utm_source"), medium: value("utm_medium"), campaign };
  if (utm.source === "google-play" && utm.medium === "organic") return { source: { ...NO_SOURCE, basis: "play", source: PLAY_ORGANIC }, sealed: null };
  const ref = value("ref");
  if (!utm.source && !ref && !campaign) return { source: NO_SOURCE, sealed: null };
  const source = utm.source || ref ? classify({ utm, ref }).source : null;
  return { source: { ...NO_SOURCE, basis: "play", source, campaign }, sealed: null };
}

export const isMetaKey = (v: string) => /^[0-9a-f]{64}$/i.test(v);

/** Opens Meta's part with the first key that fits (AES-256-GCM, its tag at the end). Null when none does. */
export async function openMeta(sealed: SealedMeta, keys: string[]): Promise<InstallSource | null> {
  for (const hex of keys) {
    let plain: Record<string, unknown>;
    try {
      const key = await crypto.subtle.importKey("raw", fromHex(hex) as BufferSource, "AES-GCM", false, ["decrypt"]);
      const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromHex(sealed.nonce) as BufferSource }, key, fromHex(sealed.data) as BufferSource);
      plain = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      continue;
    }
    if (!plain || typeof plain !== "object") continue;
    const name = (v: unknown) => clampString(v, 200);
    // Meta still uses its old words here: a "campaign group" is what Ads Manager calls a campaign, a "campaign" an ad
    // set, and an "ad group" an ad.
    return {
      basis: "meta",
      source: "Meta Ads",
      ad_platform: "meta_ads",
      campaign_id: adId(plain.campaign_group_id),
      campaign: name(plain.campaign_group_name),
      ad_group_id: adId(plain.campaign_id),
      ad_group: name(plain.campaign_name),
      ad_id: adId(plain.ad_id) ?? adId(plain.adgroup_id),
      ad: name(plain.adgroup_name),
      interaction: "click",
    };
  }
  return null;
}

// ---- Apple Ads ---------------------------------------------------------------------------------

/** The only address an app's token is ever sent to. */
export const APPLE_ADS_URL = "https://api-adservices.apple.com/api/v1/";
/** Apple answers with this campaign while a device is in developer mode. */
const APPLE_TEST_ID = 1234567890;

export const isAppleToken = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9+/_=-]{40,4000}$/.test(v);

/** `answer: null` when Apple knows of no ad. `retry` when it can't say yet. */
export type AppleAnswer = { retry: true } | { answer: (InstallSource & { redownload: boolean; at: number | null }) | null };

/** Asks Apple which of its ads led to an install, with the token the app got from AdServices. */
export async function askApple(token: string): Promise<AppleAnswer> {
  let body: Record<string, unknown>;
  try {
    const res = await fetch(APPLE_ADS_URL, { method: "POST", headers: { "Content-Type": "text/plain" }, body: token, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) {
      res.body?.cancel().catch(() => {});
      // 400: not a token. 404: no record yet, or older than 24 hours, which the caller counts.
      return res.status === 400 ? { answer: null } : { retry: true };
    }
    body = await res.json();
  } catch {
    return { retry: true };
  }
  if (body?.attribution !== true || Number(body.campaignId) === APPLE_TEST_ID || Number(body.orgId) === APPLE_TEST_ID) return { answer: null };
  const at = Date.parse(String(body.clickDate ?? body.impressionDate ?? ""));
  return {
    answer: {
      ...NO_SOURCE,
      basis: "apple_ads",
      source: "Apple Ads",
      ad_platform: "apple_ads",
      campaign_id: adId(body.campaignId),
      ad_group_id: adId(body.adGroupId),
      ad_id: adId(body.adId),
      interaction: body.claimType === "Impression" ? "view" : body.claimType === "Click" ? "click" : null,
      redownload: body.conversionType === "Redownload",
      at: Number.isFinite(at) ? at : null,
    },
  };
}
