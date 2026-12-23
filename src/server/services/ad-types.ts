import type { Runtime } from "../context";
import type { AdPlatform } from "../lib/ad-ids";

/** What the sync (ads.ts) and the ad platforms' readers (google-ads.ts, meta-ads.ts) share. */

/** Something the admin should read as it is. `passing`: it may well work later without anyone doing anything. */
export class AdError extends Error {
  constructor(
    message: string,
    readonly passing = false,
  ) {
    super(message);
  }
}

export interface AdAccountRow {
  site_id: string;
  ad_platform: AdPlatform;
  account_id: string;
  account_name: string | null;
  /** Google: the manager account to sign in through. */
  login_id: string | null;
  currency: string;
  timezone: string;
  /** What to sign in with, sealed, or how (services/google-ads.ts). */
  config: string;
  /** Google: whether the account adds its campaign to links by itself. Null: not known. */
  auto_tagging: number | null;
  /** The website's days that are stored, without gaps. */
  oldest: string | null;
  newest: string | null;
  recent_synced_at: number | null;
  settled_at: number | null;
  last_error: string | null;
  /** After a failed sync: when the scheduler tries again. */
  retry_at: number | null;
  /** Another one after every write. */
  version: string;
  created_at: number;
}

export interface AdAccount {
  id: string;
  name: string;
  currency: string;
  timezone: string;
  login_id: string | null;
  auto_tagging: boolean | null;
}

/** What one campaign, ad group or ad cost on a day of the ad account, or in one hour of it. */
export interface AdNumbers {
  day: string;
  /** Null: `day` is what it counts for, on the website too. */
  hour: number | null;
  campaign_id: string;
  ad_group_id: string | null;
  ad_id: string | null;
  /** In the account's currency, major units. */
  amount: number;
  clicks: number;
  impressions: number;
}
export interface AdName {
  level: "campaign" | "ad_group" | "ad";
  id: string;
  name: string;
}
export interface AdReport {
  rows: AdNumbers[];
  names: AdName[];
  auto_tagging?: boolean | null;
}
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
/**
 * Reads the account's days `from` to `to` (inclusive, its own), by the hour if asked: the website has another timezone
 * then, and `siteDay` says which of its days an hour of the account is on.
 */
export type AdReader = (rt: Runtime, row: AdAccountRow, opts: { from: string; to: string; hourly: boolean; siteDay: (day: string, hour: number) => string }, fetchFn: FetchFn) => Promise<AdReport>;
