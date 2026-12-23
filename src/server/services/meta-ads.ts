import type { Runtime } from "../context";
import { decryptString, encryptString } from "../lib/crypto";
import { AdError, type AdAccount, type AdName, type AdNumbers, type AdReader } from "./ad-types";
import { getSecret } from "./instance";

/**
 * Meta Ads (Facebook and Instagram), read-only: the ad accounts an access token can open, and what their campaigns, ad
 * sets and ads cost. The token is one the owner makes for their own business and pastes in. It needs `ads_read` only,
 * and reading your own ad accounts takes no review by Meta
 * (https://developers.facebook.com/documentation/ads-commerce/marketing-api/get-started/authorization).
 */

const API = "https://graph.facebook.com/v27.0";
const PAGE = 500;
/** An account with more rows than this in one read is read by ad set, and then by campaign, instead of by ad. */
const MAX_PAGES = 20;
const MAX_ACCOUNT_PAGES = 5;
const HOUR_BREAKDOWN = "hourly_stats_aggregated_by_advertiser_time_zone";
/**
 * Reports leave deleted and archived ads out unless they're asked for:
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/best-practices/manage-your-ad-object-status
 */
const CAMPAIGN_STATUSES = ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED", "IN_PROCESS", "WITH_ISSUES"];
const STATUSES = {
  campaign: CAMPAIGN_STATUSES,
  adset: [...CAMPAIGN_STATUSES, "CAMPAIGN_PAUSED"],
  ad: [...CAMPAIGN_STATUSES, "CAMPAIGN_PAUSED", "ADSET_PAUSED", "PENDING_REVIEW", "DISAPPROVED", "PREAPPROVED", "PENDING_BILLING_INFO"],
};
/** The campaign that holds what an account spent on ads Meta doesn't list. No real one has this id. */
export const UNLISTED = "0";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
interface MetaErrorBody {
  message?: string;
  code?: number;
  error_subcode?: number;
}

/** More rows than Meta gives, or than are worth reading. */
class TooMuch extends Error {}

function explain(status: number, e: MetaErrorBody): never {
  const code = Number(e.code ?? 0);
  const said = e.message ? ` Meta said: ${e.message.slice(0, 200)}` : "";
  if (e.error_subcode === 1487534 || /reduce the amount of data/i.test(e.message ?? "")) throw new TooMuch(e.message);
  if (code === 190 || code === 102) throw new AdError("Meta no longer accepts the access token: it expired or was revoked. Paste a new one.");
  if ([4, 17, 32, 341, 613].includes(code) || (code >= 80000 && code <= 80014) || status === 429) throw new AdError("Meta's limit on requests is used up for now. OpenRev tries again later.", true);
  if (code === 10 || (code >= 200 && code <= 299)) {
    throw new AdError(`The access token can't read that ad account. Check that it has the permission ads_read, and that its system user can see the ad account.${said}`);
  }
  if (code === 1 || code === 2 || status >= 500) throw new AdError(`Meta can't answer right now. OpenRev tries again later.${said}`, true);
  throw new AdError(`Meta refused the request.${said}`);
}

type Row = Record<string, unknown>;

/** Every page of a list. The token goes in a header and never in an address, so Meta's own `next` links aren't used. */
async function list(token: string, path: string, params: Record<string, string>, maxPages: number, fetchFn: FetchFn): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    let res: Response;
    try {
      res = await fetchFn(`${API}/${path}?${new URLSearchParams({ ...params, ...(after ? { after } : {}) })}`, { headers: { Authorization: `Bearer ${token}` } });
    } catch {
      throw new AdError("Meta can't be reached right now. OpenRev tries again later.", true);
    }
    const body = (await res.json().catch(() => null)) as { data?: Row[]; paging?: { next?: string; cursors?: { after?: string } }; error?: MetaErrorBody } | null;
    if (!res.ok || body?.error) explain(res.status, body?.error ?? {});
    rows.push(...(body?.data ?? []));
    after = body?.paging?.next ? body.paging.cursors?.after : undefined;
    if (!after) return rows;
  }
  // What's only read in part would look cheaper than it was.
  throw new TooMuch();
}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
const num = (v: unknown) => Number(v ?? 0) || 0;

/** The ad accounts a token can open. */
export async function listMetaAdAccounts(token: string, fetchFn: FetchFn = fetch): Promise<AdAccount[]> {
  let rows: Row[];
  try {
    rows = await list(token, "me/adaccounts", { fields: "account_id,name,currency,timezone_name", limit: "100" }, MAX_ACCOUNT_PAGES, fetchFn);
  } catch (err) {
    if (err instanceof TooMuch) throw new AdError("The access token can open more ad accounts than OpenRev can list. Use a system user that can only see the one you need.");
    throw err;
  }
  return rows
    .map((r): AdAccount => ({ id: str(r.account_id), name: str(r.name) || str(r.account_id), currency: str(r.currency), timezone: str(r.timezone_name), login_id: null, auto_tagging: null }))
    .filter((a) => /^\d+$/.test(a.id) && a.currency && a.timezone)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The token as it's pasted, or null if it can't be one. */
export const metaToken = (v: unknown): string | null => (typeof v === "string" && /^[\w|.-]{20,1000}$/.test(v.trim()) ? v.trim() : null);
export const sealMetaToken = async (rt: Runtime, token: string) => encryptString(await getSecret(rt), token);

type Level = "ad" | "adset" | "campaign" | "account";
const FIELDS: Record<Level, string> = {
  ad: "campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name",
  adset: "campaign_id,campaign_name,adset_id,adset_name",
  campaign: "campaign_id,campaign_name",
  account: "account_id",
};

export const metaAdsReader: AdReader = async (rt, row, { from, to, hourly }, fetchFn) => {
  let token: string;
  try {
    token = await decryptString(await getSecret(rt), row.config);
  } catch {
    throw new AdError("The saved access token can't be read (OPENREV_SECRET changed). Paste it again.");
  }
  const read = (level: Level) =>
    list(
      token,
      `act_${row.account_id}/insights`,
      {
        level,
        fields: `${FIELDS[level]},spend,impressions,inline_link_clicks`,
        time_range: JSON.stringify({ since: from, until: to }),
        time_increment: "1",
        ...(hourly ? { breakdowns: HOUR_BREAKDOWN } : {}),
        ...(level === "account" ? {} : { filtering: JSON.stringify([{ field: `${level}.effective_status`, operator: "IN", value: STATUSES[level] }]) }),
        limit: String(PAGE),
      },
      MAX_PAGES,
      fetchFn,
    );
  const listed = async (): Promise<Row[]> => {
    for (const level of ["ad", "adset", "campaign"] as const) {
      try {
        return await read(level);
      } catch (err) {
        if (!(err instanceof TooMuch)) throw err;
      }
    }
    throw new AdError("The ad account has more campaigns than OpenRev can read at once.");
  };
  const total = async (): Promise<Row[]> => {
    try {
      return await read("account");
    } catch (err) {
      if (err instanceof TooMuch) throw new AdError("Meta can't add up the ad account's costs right now. OpenRev tries again later.", true);
      throw err;
    }
  };
  const [ads, account] = await Promise.all([listed(), total()]);

  const numbers = (r: Row): AdNumbers => ({
    day: str(r.date_start),
    // "13:00:00 - 13:59:59"
    hour: hourly ? num(str(r[HOUR_BREAKDOWN]).slice(0, 2)) : null,
    campaign_id: str(r.campaign_id) || UNLISTED,
    ad_group_id: str(r.adset_id) || null,
    ad_id: str(r.ad_id) || null,
    amount: num(r.spend),
    clicks: num(r.inline_link_clicks),
    impressions: num(r.impressions),
  });
  const rows = ads.map(numbers);
  const names = ads.flatMap((r): AdName[] => [
    { level: "campaign", id: str(r.campaign_id), name: str(r.campaign_name) },
    { level: "ad_group", id: str(r.adset_id), name: str(r.adset_name) },
    { level: "ad", id: str(r.ad_id), name: str(r.ad_name) },
  ]);
  // The account's total also has what isn't listed. That money was spent too.
  const sums = new Map<string, { amount: number; clicks: number; impressions: number }>();
  const at = (n: AdNumbers) => `${n.day}|${n.hour}`;
  for (const n of rows) {
    const s = sums.get(at(n)) ?? { amount: 0, clicks: 0, impressions: 0 };
    sums.set(at(n), { amount: s.amount + n.amount, clicks: s.clicks + n.clicks, impressions: s.impressions + n.impressions });
  }
  for (const r of account) {
    const n = numbers(r);
    const s = sums.get(at(n));
    const amount = n.amount - (s?.amount ?? 0);
    // Amounts have two decimals at most: less than half a cent is what adding them up leaves.
    if (amount < 0.005) continue;
    rows.push({ ...n, campaign_id: UNLISTED, amount, clicks: Math.max(0, n.clicks - (s?.clicks ?? 0)), impressions: Math.max(0, n.impressions - (s?.impressions ?? 0)) });
    names.push({ level: "campaign", id: UNLISTED, name: "Ads Meta doesn't list" });
  }
  return { rows, names };
};
