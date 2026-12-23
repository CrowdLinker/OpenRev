import type { Runtime } from "../context";
import { decryptString, encryptString } from "../lib/crypto";
import { accessToken, GOOGLE_SCOPES, GoogleError, googleJson, parseServiceAccountKey, type GoogleCredentials, type ServiceAccountKey } from "../lib/google";
import type { AdAccount, AdName, AdNumbers, AdReader } from "./ad-types";
import { googleOAuthCredentials } from "./google-oauth";
import { getSecret } from "./instance";

/**
 * Google Ads, read-only: the accounts someone can open, and what their campaigns and ad groups cost. OpenRev only
 * sends `search` queries. The permission Google offers can't be narrowed to reading, but nothing here changes an ad.
 *
 * The Google Cloud project behind the sign-in needs the Google Ads API with at least Explorer access
 * (https://developers.google.com/google-ads/api/docs/api-policy/access-levels).
 */

const API = "https://googleads.googleapis.com/v26";
/** `ad_accounts.config` of an account read with the website's Google connection instead of a saved key. */
export const GOOGLE_ADS_OAUTH = "google-oauth";
const SCOPE = GOOGLE_SCOPES["google-ads"];
/** Pages have 10,000 rows. */
const MAX_PAGES = 20;
/** Accounts looked into when choosing one: each takes a request or two. */
const MAX_ACCOUNTS = 40;

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

function explain(err: unknown, oauth: boolean): never {
  if (err instanceof GoogleError) {
    const has = (code: string) => err.reasons.includes(code);
    const project = oauth ? "the Google Cloud project this OpenRev instance signs in with" : "the service account's Google Cloud project";
    if (has("CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION")) {
      throw new GoogleError(`Google only lets ${project} read test accounts so far. In Google Cloud, open the Google Ads API's Overview page and apply for Explorer access.`, err.status, "permission_denied");
    }
    if (has("CUSTOMER_NOT_ENABLED")) throw new GoogleError("That Google Ads account isn't active: it was closed, or never finished setting up.", err.status, "permission_denied");
    if (has("USER_PERMISSION_DENIED")) throw new GoogleError("OpenRev can no longer open that Google Ads account. Check that the account you signed in with still has access.", err.status, "permission_denied");
    if (err.status === 429 || has("RESOURCE_EXHAUSTED")) throw new GoogleError(`Google's daily limit for ${project} is used up. OpenRev tries again later.`, 429);
  }
  throw err;
}

type Row = Record<string, Record<string, unknown> | undefined>;

async function search(creds: GoogleCredentials, customer: string, login: string | null, query: string, fetchFn: FetchFn): Promise<Row[]> {
  const oauth = creds.type === "oauth";
  try {
    const token = await accessToken(creds, SCOPE, fetchFn);
    const rows: Row[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await googleJson<{ results?: Row[]; nextPageToken?: string }>(`${API}/customers/${customer}/googleAds:search`, token, { query, ...(pageToken ? { pageToken } : {}) }, fetchFn, {
        oauth,
        headers: login ? { "login-customer-id": login } : undefined,
      });
      for (const r of res.results ?? []) rows.push(r);
      pageToken = res.nextPageToken;
      if (!pageToken) return rows;
    }
    // Days that are only read in part would look cheaper than they were.
    throw new GoogleError("The Google Ads account has more campaigns and ad groups than OpenRev can read at once.");
  } catch (err) {
    return explain(err, oauth);
  }
}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
const num = (v: unknown) => Number(v ?? 0) || 0;

/** The ad accounts the credentials can read, those under a manager account included. */
export async function listGoogleAdsAccounts(creds: GoogleCredentials, fetchFn: FetchFn = fetch): Promise<AdAccount[]> {
  const oauth = creds.type === "oauth";
  let names: string[];
  try {
    const token = await accessToken(creds, SCOPE, fetchFn);
    names = (await googleJson<{ resourceNames?: string[] }>(`${API}/customers:listAccessibleCustomers`, token, undefined, fetchFn, { oauth })).resourceNames ?? [];
  } catch (err) {
    return explain(err, oauth);
  }
  const ids = names.map((n) => n.replace("customers/", "")).filter((id) => /^\d+$/.test(id)).slice(0, MAX_ACCOUNTS);
  const found = new Map<string, AdAccount>();
  const add = (a: AdAccount) => {
    const before = found.get(a.id);
    if (!before || (before.login_id && !a.login_id)) found.set(a.id, a);
  };
  let failed: unknown = null;
  await Promise.all(
    ids.map(async (id) => {
      try {
        const [row] = await search(creds, id, null, "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager, customer.auto_tagging_enabled FROM customer LIMIT 1", fetchFn);
        const c = row?.customer;
        if (!c) return;
        if (c.manager !== true) {
          add({ id, name: str(c.descriptiveName) || id, currency: str(c.currencyCode), timezone: str(c.timeZone), login_id: null, auto_tagging: c.autoTaggingEnabled === true });
          return;
        }
        const clients = await search(
          creds,
          id,
          id,
          "SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.time_zone FROM customer_client WHERE customer_client.manager = FALSE AND customer_client.status = 'ENABLED'",
          fetchFn,
        );
        for (const r of clients) {
          const k = r.customerClient ?? {};
          if (/^\d+$/.test(str(k.id))) add({ id: str(k.id), name: str(k.descriptiveName) || str(k.id), currency: str(k.currencyCode), timezone: str(k.timeZone), login_id: id, auto_tagging: null });
        }
      } catch (err) {
        // One closed account mustn't hide the others.
        failed = err;
      }
    }),
  );
  if (!found.size && failed) throw failed;
  return [...found.values()].filter((a) => a.currency && a.timezone).sort((a, b) => a.name.localeCompare(b.name));
}

/** The credentials to connect with: a pasted service account key, or the website's Google connection. */
export async function newGoogleAdsCredentials(rt: Runtime, siteId: string, key: unknown): Promise<{ creds: GoogleCredentials; config: string } | null> {
  if (key) {
    const parsed = parseServiceAccountKey(key);
    return { creds: { type: "service_account", key: parsed }, config: await encryptString(await getSecret(rt), JSON.stringify(parsed)) };
  }
  const creds = await googleOAuthCredentials(rt, siteId, "google-ads");
  return creds && { creds, config: GOOGLE_ADS_OAUTH };
}

async function savedCredentials(rt: Runtime, row: { site_id: string; config: string }): Promise<GoogleCredentials> {
  if (row.config === GOOGLE_ADS_OAUTH) {
    const creds = await googleOAuthCredentials(rt, row.site_id, "google-ads");
    if (!creds) throw new GoogleError("Google was disconnected. Connect with Google again in Settings → Data → Google Ads.", 0, "invalid_grant");
    return creds;
  }
  try {
    return { type: "service_account", key: JSON.parse(await decryptString(await getSecret(rt), row.config)) as ServiceAccountKey };
  } catch {
    throw new GoogleError("The saved key can't be read (OPENREV_SECRET changed). Connect Google Ads again.", 0, "invalid_grant");
  }
}

/**
 * Costs per ad group, and for each campaign what its ad groups don't add up to: Performance Max and some other
 * campaigns have no ad groups.
 */
export const googleAdsReader: AdReader = async (rt, row, { from, to, hourly }, fetchFn) => {
  const creds = await savedCredentials(rt, row);
  const time = hourly ? "segments.date, segments.hour" : "segments.date";
  const metrics = "metrics.cost_micros, metrics.clicks, metrics.impressions";
  const days = `segments.date BETWEEN '${from}' AND '${to}'`;
  const [campaigns, groups] = await Promise.all([
    search(creds, row.account_id, row.login_id, `SELECT customer.auto_tagging_enabled, campaign.id, campaign.name, ${time}, ${metrics} FROM campaign WHERE ${days}`, fetchFn),
    search(creds, row.account_id, row.login_id, `SELECT campaign.id, ad_group.id, ad_group.name, ${time}, ${metrics} FROM ad_group WHERE ${days}`, fetchFn),
  ]);
  const names: AdName[] = [];
  const rows: AdNumbers[] = [];
  const read = (r: Row): AdNumbers => ({
    day: str(r.segments?.date),
    hour: hourly ? num(r.segments?.hour) : null,
    campaign_id: str(r.campaign?.id),
    ad_group_id: r.adGroup ? str(r.adGroup.id) : null,
    ad_id: null,
    amount: num(r.metrics?.costMicros),
    clicks: num(r.metrics?.clicks),
    impressions: num(r.metrics?.impressions),
  });
  // In micros until the end: whole numbers, so that what's left over is exact.
  const inGroups = new Map<string, { amount: number; clicks: number; impressions: number }>();
  const at = (n: AdNumbers) => `${n.day}|${n.hour}|${n.campaign_id}`;
  for (const r of groups) {
    const n = read(r);
    names.push({ level: "ad_group", id: n.ad_group_id!, name: str(r.adGroup?.name) });
    const sum = inGroups.get(at(n)) ?? { amount: 0, clicks: 0, impressions: 0 };
    inGroups.set(at(n), { amount: sum.amount + n.amount, clicks: sum.clicks + n.clicks, impressions: sum.impressions + n.impressions });
    rows.push(n);
  }
  let tagging: boolean | null = null;
  for (const r of campaigns) {
    const n = read(r);
    names.push({ level: "campaign", id: n.campaign_id, name: str(r.campaign?.name) });
    tagging = r.customer?.autoTaggingEnabled === true;
    const sum = inGroups.get(at(n));
    // Clicks may arrive between the two reads: never less than nothing.
    const rest = { amount: Math.max(0, n.amount - (sum?.amount ?? 0)), clicks: Math.max(0, n.clicks - (sum?.clicks ?? 0)), impressions: Math.max(0, n.impressions - (sum?.impressions ?? 0)) };
    if (rest.amount || rest.clicks || rest.impressions) rows.push({ ...n, ...rest });
  }
  return { rows: rows.map((r) => ({ ...r, amount: r.amount / 1e6 })), names, auto_tagging: tagging };
};
