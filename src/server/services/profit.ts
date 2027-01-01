import type { Database } from "../db/types";
import { isAdId, type AdPlatform } from "../lib/ad-ids";
import { dayOf, positionOf } from "../lib/cost-days";
import { withoutEmails } from "../lib/plain";
import { adAccounts, adCostsBetween, adNames, adTags, coveringAccount, uncoveredCost, VISITS, type AdCost } from "./ads";
import { adInstalls, type UnmatchedInstalls } from "./ad-installs";
import { costSpan, costsInRange, type CostRow } from "./costs";
import { UNLISTED } from "./meta-ads";
import { rawWindow } from "./rollup-reports";
import { attributionColumn, breakdown, includesRevenue, sessionFilterSql, UNATTRIBUTED, type Filter, type StatsQuery } from "./stats";
import type { AttributionModel } from "./sites";

/**
 * Costs next to the revenue they brought in, by channel, source or campaign.
 *
 * Revenue goes to the visit the attribution model picks, as in every other report. A source counts together with its
 * channel: what Google Ads cost stands next to the revenue of Google's ads, not of Google's free results.
 *
 * Payments and the visits they're attributed to are read as they are. Where RETENTION_DAYS has deleted such a visit, the
 * report says how much revenue that leaves without a row. Visitor counts come from the breakdown report.
 */

export type ProfitGroup = "channel" | "source" | "utm_campaign" | "ad_group" | "ad";
export const PROFIT_GROUPS: ProfitGroup[] = ["channel", "source", "utm_campaign", "ad_group", "ad"];
export const profitGroup = (v: unknown): ProfitGroup => (PROFIT_GROUPS.includes(v as ProfitGroup) ? (v as ProfitGroup) : "channel");

export interface ProfitNumbers {
  /** Net revenue in the range: new sales and renewals, less refunds. */
  revenue: number;
  new_revenue: number;
  renewal_revenue: number;
  refunds: number;
  cost: number;
  /** Revenue less costs. */
  profit: number;
  /** Return on ad spend: revenue per unit of cost. Null without costs. */
  roas: number | null;
  /** The same without renewals. */
  new_roas: number | null;
  /** People whose first payment is a new sale in the range. */
  new_customers: number;
  cost_per_customer: number | null;
  /** All those customers have paid up to today, less refunds. */
  new_customers_revenue: number;
  /** The share of the costs they have paid back (1 = all of it). Null without costs. */
  paid_back: number | null;
  /** Days after their first payment by which they had paid back the costs. Null when they haven't. */
  payback_days: number | null;
}

export interface ProfitRow extends ProfitNumbers {
  /** The channel, source or campaign; "" for none, `__unattributed__` for payments without a visit. */
  value: string;
  /** With `source`: the channel the row is about. Null: every channel, as some of its costs name none. */
  channel?: string | null;
  meta?: string | null;
  /** Which ad campaign, ad group or ad the row is, by the platform's ids. Only for connected ad accounts. */
  ad_platform?: AdPlatform;
  campaign_id?: string;
  campaign?: string;
  ad_group_id?: string;
  ad_group?: string;
  ad_id?: string;
  /** Clicks and impressions the ad platform counted. */
  clicks?: number;
  impressions?: number;
  /** Visitors in the range. With `source`: of the source in all its channels. */
  visitors: number;
  /** App installs these ads led to. Only for connected ad accounts, once there are any. */
  app_installs?: RowInstalls;
  /** What stops this row from being a comparison. */
  note: "costs_without_visits" | "ad_groups_not_tagged" | "costs_without_revenue" | "revenue_without_costs" | "not_comparable" | null;
}

export interface RowInstalls {
  /** Null when none is known, but the platform led to installs that don't say which campaign or ad it was. */
  installs: number | null;
  /** Null without costs or installs. */
  cost_per_install: number | null;
  /** What these people have paid since the install, up to today. Not a part of the row's `revenue`. */
  revenue: number;
  /** How many of them paid. */
  customers: number;
  /** False when some installs don't say which one it was: there may be more, and each may have cost less. */
  complete: boolean;
}

export interface ProfitReport {
  group: ProfitGroup;
  attribution: AttributionModel;
  /** False when a filter is set that costs can't follow (a country, a page…): the costs are left out then. */
  costs_included: boolean;
  /** The ad platforms whose costs are read from a connected account. */
  ad_platforms: AdPlatform[];
  /** Costs in the range that don't name what's filtered by, so they aren't in the numbers. */
  costs_left_out: number;
  /** Net revenue whose visit has been deleted since (RETENTION_DAYS): no row can have it, so they look worse than they are. */
  deleted_visits_revenue: number;
  /** Filters the costs can't follow. */
  unmatched_filters: string[];
  totals: ProfitNumbers;
  rows: ProfitRow[];
  /** Rows before `limit`. */
  count: number;
  /** App installs from the connected ad platforms that are in no row, and why. Null when installs aren't in the report. */
  unmatched_installs: UnmatchedInstalls[] | null;
}

/** What costs know about themselves, by filter dimension. */
const COST_FIELDS: Record<string, "channel" | "source" | "campaign"> = { channel: "channel", source: "source", utm_campaign: "campaign" };

/** Whether a name fits a filter. Without case, unlike in other reports: costs and links are both named by hand. */
function matches(name: string | null, f: Filter): boolean {
  const have = fold(f.hideEmails ? withoutEmails(name ?? "") : name);
  const values = f.values.map(fold);
  const hit = f.op === "contains" || f.op === "not_contains" ? values.some((v) => have.includes(v)) : values.includes(have);
  return f.op === "is" || f.op === "contains" ? hit : !hit;
}

/** Null when the cost doesn't name what the filter is about, so nobody can tell. Unless the filter asks for just that. */
function costPasses(c: Pick<CostRow, "channel" | "source" | "campaign">, f: Filter): boolean | null {
  const name = c[COST_FIELDS[f.dim]];
  return name === null && !f.values.includes("") ? null : matches(name, f);
}

const n = (v: unknown) => Number(v ?? 0) || 0;
/** Names are compared without case: links are tagged by hand. */
const fold = (v: string | null | undefined) => (v ?? "").toLowerCase();

/** What the report has to say about its visitors: those of ad groups and ads aren't in the daily totals. The money is exact. */
export const profitNotes = (group: ProfitGroup): "visits" | "totals" => (group === "ad_group" || group === "ad" ? "visits" : "totals");

/** Visits are kept at least this long, unless RETENTION_DAYS is shorter. */
const RAW_DAYS = 35 * 86_400_000;

interface Sums {
  value: string;
  channel: string | null;
  meta: string | null;
  ad: AdCost | null;
  /** The campaigns whose costs and revenue it adds up, by `platform|id`. With more than one, no single campaign's ids describe the row. */
  campaigns: Set<string>;
  first: number;
  renewal: number;
  refunds: number;
  cost: number;
  customers: number;
  app: { installs: number; revenue: number; customers: number };
  /** What the new customers paid, by days since their first payment. */
  byAge: Map<number, number>;
}

const emptySums = (value: string, channel: string | null = null, meta: string | null = null): Sums => ({
  value, channel, meta, ad: null, campaigns: new Set(), first: 0, renewal: 0, refunds: 0, cost: 0, customers: 0, app: { installs: 0, revenue: 0, customers: 0 }, byAge: new Map(),
});

/** What customers paid, by days since their first payment, against what they cost. */
export function paybackOf(byAge: ReadonlyMap<number, number>, cost: number): { later: number; paid_back: number | null; payback_days: number | null } {
  let later = 0;
  let payback: number | null = null;
  for (const [age, amount] of [...byAge].sort((a, b) => a[0] - b[0])) {
    later += amount;
    if (payback === null && cost > 0 && later >= cost) payback = age;
  }
  // Refunds since then may have taken it below again.
  return { later, paid_back: cost > 0 ? later / cost : null, payback_days: later < cost ? null : payback };
}

function numbersOf(s: Sums): ProfitNumbers {
  const revenue = s.first + s.renewal - s.refunds;
  const { later, ...payback } = paybackOf(s.byAge, s.cost);
  return {
    revenue,
    new_revenue: s.first,
    renewal_revenue: s.renewal,
    refunds: s.refunds,
    cost: s.cost,
    profit: revenue - s.cost,
    roas: s.cost > 0 ? revenue / s.cost : null,
    new_roas: s.cost > 0 ? s.first / s.cost : null,
    new_customers: s.customers,
    cost_per_customer: s.cost > 0 && s.customers > 0 ? Math.round(s.cost / s.customers) : null,
    new_customers_revenue: later,
    ...payback,
  };
}

/** The model in use, as attributionColumn reads it: an unknown one is the default. */
function modelInUse(q: StatsQuery): AttributionModel {
  const column = attributionColumn(q.site, q.attribution);
  return column === "first_session_id" ? "first_touch" : column === "last_session_id" ? "last_touch" : "last_non_direct";
}

/** The filters for the breakdown report, which tells upper from lower case: with every spelling the visits have. */
async function visitFilters(db: Database, q: StatsQuery): Promise<Filter[]> {
  return Promise.all(
    q.filters.map(async (f) => {
      if (!(f.dim in COST_FIELDS) || f.op === "contains" || f.op === "not_contains") return f;
      const wanted = new Set(f.values.map(fold));
      const seen = await breakdown(db, { ...q, filters: [], revenue: false }, f.dim, { limit: 1000, sort: "visitors" });
      const spellings = seen.map((r) => r.value).filter((v) => wanted.has(fold(v)));
      return { ...f, values: [...new Set([...f.values, ...spellings])].slice(0, 50) };
    }),
  );
}

const adVisits = (platform: AdPlatform) => {
  const { channel, source } = VISITS[platform];
  return { channel, source };
};

function adFields(a: AdCost, level: "campaign" | "ad_group" | "ad") {
  return {
    ad_platform: a.ad_platform,
    campaign_id: a.campaign_id,
    campaign: a.campaign,
    ...(level === "campaign" ? {} : { ad_group_id: a.ad_group_id, ad_group: a.ad_group }),
    ...(level === "ad" ? { ad_id: a.ad_id } : {}),
    clicks: a.clicks,
    impressions: a.impressions,
  };
}

/** A visit's campaign as its ad platform calls it. */
interface Tagged {
  channel: string | null;
  source: string | null;
  campaign: string | null;
  ad_platform: AdPlatform | null;
  campaign_id: string | null;
  /** The campaign's tag, where the row now has its name at the ad platform. */
  tag?: string | null;
}

/** Visits of a connected account's campaign go by the campaign's name there, and to where its costs stand. */
export function adNaming(accounts: { ad_platform: AdPlatform }[], names: Map<string, string>) {
  const campaigns = new Map([...names].filter(([k]) => k.split("|")[1] === "campaign" && !k.endsWith(`|${UNLISTED}`)).map(([k, name]) => [k.replace("|campaign|", "|"), name]));
  const visitsOf = new Map(accounts.map((a) => [a.ad_platform, adVisits(a.ad_platform)]));
  const named = <T extends Tagged>(r: T): T => {
    // Tagged with the campaign's id instead of its name
    if (!r.campaign_id && r.campaign) for (const p of visitsOf.keys()) if (campaigns.has(`${p}|${r.campaign}`)) r = { ...r, ad_platform: p, campaign_id: r.campaign };
    const name = r.campaign_id ? campaigns.get(`${r.ad_platform}|${r.campaign_id}`) : undefined;
    return name === undefined ? r : { ...r, tag: r.campaign, campaign: name, ...visitsOf.get(r.ad_platform!)! };
  };
  return { campaigns, visitsOf, named };
}

/** Filters by channel, source and campaign go by the names a report shows, so they're applied to its rows. The rest only visits know. */
export const splitFilters = (filters: Filter[]) => ({ own: filters.filter((x) => x.dim in COST_FIELDS), others: filters.filter((x) => !(x.dim in COST_FIELDS)) });

/** Whether a visit that went through `named` fits those filters: a campaign by its name or its tag. */
export const fitsFilters = (r: Pick<Tagged, "channel" | "source" | "campaign" | "tag">, own: Filter[]): boolean =>
  own.every((x) => {
    if (x.dim !== "utm_campaign" || r.tag === undefined) return matches(r[COST_FIELDS[x.dim]], x);
    const either = [matches(r.campaign, x), matches(r.tag, x)];
    return x.op === "is" || x.op === "contains" ? either.includes(true) : !either.includes(false);
  });

export async function profitReport(db: Database, q: StatsQuery, group: ProfitGroup, opts: { limit?: number; now?: number; /** With app installs. Share links don't show them. */ installs?: boolean; /** False: only the money. Then `visitors` and `note` mean nothing. */ visits?: boolean } = {}): Promise<ProfitReport> {
  if (!includesRevenue(q)) throw new Error("Costs are only for viewers who see revenue");
  const now = opts.now ?? Date.now();
  const attr = attributionColumn(q.site, q.attribution);
  // The same way for costs and payments.
  const { own, others } = splitFilters(q.filters);
  const unmatched = [...new Set(others.map((x) => x.dim as string))];
  const f = sessionFilterSql(db, others);
  const join = others.length ? "JOIN" : "LEFT JOIN";
  const span = costSpan(q.site.timezone, q.range, now);
  const accounts = await adAccounts(db, q.site.id);
  const names = accounts.length ? await adNames(db, q.site.id) : new Map<string, string>();
  const stored = accounts.length ? await adTags(db, q.site.id) : new Map<string, Set<string>>();
  const level = group === "ad_group" || group === "ad" ? group : "campaign";
  const read = accounts.length ? await adCostsBetween(db, q.site.id, level, span.from, span.to, positionOf(q.site.timezone, now)) : [];

  type Paid = {
    found: number; channel: string | null; source: string | null; campaign: string | null; meta: string | null;
    ad_platform: AdPlatform | null; campaign_id: string | null; ad_group_id: string | null; ad_id: string | null;
    /** The campaign's tag, where the row now has its name at the ad platform. */
    tag?: string | null;
  };
  // Meta's costs of a big account come by ad set, or only by campaign, on some days. All of that ad set or campaign is
  // one row then, as its costs and its revenue would stand apart otherwise. Google's ad groups never have ads.
  const wholeCampaigns = new Set(read.filter((a) => a.ad_platform === "meta_ads" && !a.ad_group_id).map((a) => a.campaign_id));
  const wholeSets = new Set(read.filter((a) => a.ad_platform === "meta_ads" && a.ad_group_id && !a.ad_id).map((a) => a.ad_group_id));
  /** The ad group and ad a visit or a cost counts for, as far down as the costs go. */
  const asRead = (r: { ad_platform?: AdPlatform | null; campaign_id?: string | null; ad_group_id?: string | null; ad_id?: string | null }): [string, string] => {
    const g = r.ad_group_id ?? "";
    if (level === "campaign" || (r.ad_platform === "meta_ads" && wholeCampaigns.has(r.campaign_id ?? ""))) return ["", ""];
    return [g, level === "ad" && r.ad_id && r.ad_platform === "meta_ads" && !wholeSets.has(g) ? r.ad_id : ""];
  };
  const merged = new Map<string, AdCost>();
  for (const a of read) {
    const [ad_group_id, ad_id] = asRead(a);
    const key = [a.ad_platform, a.campaign_id, ad_group_id, ad_id].join("|");
    const m = merged.get(key);
    merged.set(key, m ? { ...m, cost: m.cost + a.cost, clicks: m.clicks + a.clicks, impressions: m.impressions + a.impressions } : { ...a, ad_group_id, ad_id });
  }
  const ads = [...merged.values()];
  const { campaigns, visitsOf, named } = adNaming(accounts, names);
  const kept = (r: Paid) => !own.length || (Number(r.found) === 1 && fitsFilters(r, own));
  const ids = level === "campaign" ? "s.ad_platform, s.campaign_id" : `s.ad_platform, s.campaign_id, s.ad_group_id${level === "ad" ? ", s.ad_id" : ""}`;
  // found: 1 with its visit, 0 without one, -1 when the visit has been deleted since (RETENTION_DAYS)
  const paidRows = await db.all<Paid & { fresh: number; renewal: number; refunds: number }>(
    `SELECT CASE WHEN s.id IS NOT NULL THEN 1 WHEN p.${attr} IS NOT NULL THEN -1 ELSE 0 END AS found,
            s.channel AS channel, s.source AS source, s.utm_campaign AS campaign, ${ids}, MAX(s.referrer_domain) AS meta,
            SUM(CASE WHEN p.type = 'new' THEN p.revenue ELSE 0 END) AS fresh,
            SUM(CASE WHEN p.type = 'renewal' THEN p.revenue ELSE 0 END) AS renewal,
            SUM(CASE WHEN p.type NOT IN ('new', 'renewal') THEN -p.revenue ELSE 0 END) AS refunds
     FROM payments p ${join} sessions s ON s.id = p.${attr}
     WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}
     GROUP BY CASE WHEN s.id IS NOT NULL THEN 1 WHEN p.${attr} IS NOT NULL THEN -1 ELSE 0 END, s.channel, s.source, s.utm_campaign, ${ids}`,
    [q.site.id, q.range.from, q.range.to, ...f.params],
  );
  const deleted = paidRows.filter((r) => Number(r.found) === -1).reduce((sum, r) => sum + n(r.fresh) + n(r.renewal) - n(r.refunds), 0);
  const payments = paidRows.map(named).filter(kept);
  // The customers won in the range, credited to the visit behind their first payment, and all they've paid since.
  // A customer is the same person as in the lifetime value report (customerLtv in stats.ts), and as in the retention
  // report, a subscription's payments are all of who started it: a renewal or a refund may only name the subscription.
  // Whose first payment here is a renewal or a refund was won before OpenRev knew the payments.
  const customer = "COALESCE(p.visitor_id, p.customer_id, p.email, p.id)";
  const columns = `p.id, ${customer} AS ck, p.ts, p.type, p.revenue, p.${attr} AS session_id, p.provider, COALESCE(p.subscription_id, '') AS sub`;
  const upToNow = `SELECT ${columns} FROM payments p WHERE p.site_id = ? AND p.ts <= ${Math.trunc(now)}`;
  // With payments from before the range, `w` finds who bought in it, so that only their payments are read, each kind of
  // customer by its own index, and those of their subscriptions. Without, everyone was won since: one read has them all.
  const since = await db.first("SELECT 1 AS yes FROM payments WHERE site_id = ? AND ts < ? LIMIT 1", [q.site.id, q.range.from]);
  const theirs = since
    ? `w AS (
       SELECT DISTINCT p.visitor_id, p.customer_id, p.email, ${customer} AS ck FROM payments p
       WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ? AND p.type = 'new'
     ), own AS (
       ${upToNow} AND p.visitor_id IN (SELECT visitor_id FROM w WHERE visitor_id IS NOT NULL)
       UNION ALL
       ${upToNow} AND p.visitor_id IS NULL
         AND p.customer_id IN (SELECT customer_id FROM w WHERE visitor_id IS NULL AND customer_id IS NOT NULL)
       UNION ALL
       ${upToNow} AND p.visitor_id IS NULL AND p.customer_id IS NULL
         AND COALESCE(p.email, p.id) IN (SELECT ck FROM w WHERE visitor_id IS NULL AND customer_id IS NULL)
     ), a AS (
       SELECT * FROM own
       UNION
       ${upToNow} AND p.subscription_id IN (SELECT sub FROM own WHERE sub <> '')
     )`
    : `a AS (${upToNow})`;
  const started = "PARTITION BY a.provider, a.sub ORDER BY CASE WHEN a.type <> 'refund' AND a.revenue > 0 THEN 0 ELSE 1 END, a.ts, a.id";
  const won = await db.all<Paid & { age: number; revenue: number; customers: number }>(
    `WITH ${theirs}, o AS (
       SELECT a.*, FIRST_VALUE(CASE WHEN a.type <> 'refund' AND a.revenue > 0 THEN a.ck END) OVER (${started}) AS starter,
              FIRST_VALUE(a.ts) OVER (${started}) AS start_ts, FIRST_VALUE(a.id) OVER (${started}) AS start_id
       FROM a
     ), h AS (
       SELECT o.id, o.ts, o.type, o.revenue, o.session_id,
              CASE WHEN o.sub <> '' AND o.starter IS NOT NULL AND (o.ts > o.start_ts OR (o.ts = o.start_ts AND o.id > o.start_id)) THEN o.starter ELSE o.ck END AS ck
       FROM o
     ), x AS (
       SELECT h.ts, h.revenue,
              MIN(h.ts) OVER (PARTITION BY h.ck) AS first_ts,
              ROW_NUMBER() OVER (PARTITION BY h.ck ORDER BY h.ts, h.id) AS nth,
              FIRST_VALUE(h.type) OVER (PARTITION BY h.ck ORDER BY h.ts, h.id) AS first_type,
              FIRST_VALUE(h.session_id) OVER (PARTITION BY h.ck ORDER BY h.ts, h.id) AS session_id
       FROM h
     )
     SELECT CASE WHEN s.id IS NULL THEN 0 ELSE 1 END AS found, s.channel AS channel, s.source AS source, s.utm_campaign AS campaign, ${ids}, MAX(s.referrer_domain) AS meta,
            (x.ts - x.first_ts) / 86400000 AS age, SUM(x.revenue) AS revenue, SUM(CASE WHEN x.nth = 1 THEN 1 ELSE 0 END) AS customers
     FROM x ${join} sessions s ON s.id = x.session_id
     WHERE x.first_type = 'new' AND x.first_ts >= ? AND x.first_ts < ?${f.sql}
     GROUP BY CASE WHEN s.id IS NULL THEN 0 ELSE 1 END, s.channel, s.source, s.utm_campaign, ${ids}, (x.ts - x.first_ts) / 86400000`,
    [...(since ? [q.site.id, q.range.from, q.range.to, q.site.id, q.site.id, q.site.id] : []), q.site.id, q.range.from, q.range.to, ...f.params],
  ).then((rows) => rows.map(named).filter(kept));

  // A filter on a campaign's tag also means the costs of that campaign, whose name may be another one. By platform and
  // id, as two campaigns can share a name.
  const tags = new Map<string, Set<string>>();
  for (const r of [...paidRows.map(named), ...won]) {
    const id = `${r.ad_platform}|${r.campaign_id}`;
    if (r.tag) tags.set(id, (tags.get(id) ?? new Set()).add(r.tag));
  }
  for (const [id, set] of stored) tags.set(id, new Set([...(tags.get(id) ?? []), ...set]));
  const costs: { target: Pick<CostRow, "channel" | "source" | "campaign">; ad: AdCost | null; cost: number }[] = [];
  let leftOut = 0;
  const fitting = (target: Pick<CostRow, "channel" | "source" | "campaign">, ad: Pick<AdCost, "ad_platform" | "campaign_id"> | null) =>
    own.map((x) => {
      if (!ad || x.dim !== "utm_campaign") return costPasses(target, x);
      const either = [target.campaign, ...(tags.get(`${ad.ad_platform}|${ad.campaign_id}`) ?? [])].map((t) => matches(t, x));
      return x.op === "is" || x.op === "contains" ? either.includes(true) : !either.includes(false);
    });
  const count = (target: Pick<CostRow, "channel" | "source" | "campaign">, ad: AdCost | null, cost: number) => {
    const fits = fitting(target, ad);
    if (fits.includes(false)) return;
    if (unmatched.length || fits.includes(null)) leftOut += cost;
    else costs.push({ target, ad, cost });
  };
  for (const c of await costsInRange(db, q.site, q.range)) count(c, null, uncoveredCost(c, span.from, span.to, coveringAccount(c, accounts, names, stored)));
  for (const a of ads) count(a, a, a.cost);

  // Sources with a cost that names no channel can only be compared as a whole.
  const whole = new Set(group === "source" ? costs.filter((c) => c.cost && c.target.source !== null && c.target.channel === null).map((c) => fold(c.target.source)) : []);
  const sums = new Map<string, Sums>();
  /** Rows by ad group or ad: what they're called, by platform and ids. */
  const adOf = new Map(ads.map((a) => [[a.ad_platform, a.campaign_id, a.ad_group_id, a.ad_id].join("|"), a]));
  type Placed = { channel: string | null; source: string | null; campaign: string | null; found?: number | null; meta?: string | null };
  const at = (r: Placed & Partial<Paid>, ad: AdCost | null = null): Sums[] => {
    if (level !== "campaign") {
      // Only connected accounts' campaigns have rows here. The rest is in the totals.
      const [group_id, ad_id] = ad ? [ad.ad_group_id, ad.ad_id] : asRead(r);
      const key = [r.ad_platform, r.campaign_id, group_id, ad_id].join("|");
      let a = ad ?? adOf.get(key);
      if (!a) {
        const campaign = campaigns.get(`${r.ad_platform}|${r.campaign_id}`);
        if (campaign === undefined || !visitsOf.has(r.ad_platform!)) return [];
        const name = (l: string, id: string) => names.get(`${r.ad_platform}|${l}|${id}`) ?? id;
        a = {
          ad_platform: r.ad_platform!, campaign_id: r.campaign_id!, ad_group_id: group_id, ad_id, campaign, ad_group: name("ad_group", group_id), ad: name("ad", ad_id),
          ...visitsOf.get(r.ad_platform!)!, cost: 0, clicks: 0, impressions: 0,
        };
        adOf.set(key, a);
      }
      const k = ad ? [a.ad_platform, a.campaign_id, a.ad_group_id, a.ad_id].join("|") : key;
      let s = sums.get(k);
      if (!s) sums.set(k, (s = { ...emptySums((level === "ad" && a.ad_id ? a.ad : a.ad_group_id ? a.ad_group : "") || ""), ad: a }));
      return [s];
    }
    const s = row(r);
    if (r.campaign_id && campaigns.has(`${r.ad_platform}|${r.campaign_id}`)) s.campaigns.add(`${r.ad_platform}|${r.campaign_id}`);
    return [s];
  };
  const row = (r: Placed): Sums => {
    const lost = r.found !== undefined && Number(r.found) !== 1;
    const value = lost ? UNATTRIBUTED : ((group === "channel" ? r.channel : group === "source" ? r.source : r.campaign) ?? "");
    const channel = group === "source" && !lost && !whole.has(fold(value)) ? (r.channel ?? "") : null;
    const key = JSON.stringify([fold(value), channel]);
    let s = sums.get(key);
    if (!s) sums.set(key, (s = emptySums(value, channel, r.meta ?? null)));
    s.meta ??= r.meta ?? null;
    return s;
  };
  const total = emptySums("");
  for (const r of payments) {
    for (const s of [...at(r), total]) {
      s.first += n(r.fresh);
      s.renewal += n(r.renewal);
      s.refunds += n(r.refunds);
    }
  }
  for (const r of won) {
    const age = Math.floor(n(r.age));
    for (const s of [...at(r), total]) {
      s.customers += n(r.customers);
      s.byAge.set(age, (s.byAge.get(age) ?? 0) + n(r.revenue));
    }
  }
  for (const { target, ad, cost } of costs) {
    if (!cost && !ad) continue;
    for (const s of at(target, ad)) {
      s.cost += cost;
      if (ad) s.campaigns.add(`${ad.ad_platform}|${ad.campaign_id}`);
      if (ad) s.ad = s.ad && s.ad !== ad ? { ...s.ad, clicks: s.ad.clicks + ad.clicks, impressions: s.ad.impressions + ad.impressions } : ad;
    }
    total.cost += cost;
  }

  // App installs stand next to costs by the platforms' ids, so only where there are campaigns to tell apart.
  const withInstalls = !!opts.installs && accounts.length > 0 && !unmatched.length && group !== "channel" && group !== "source";
  const fromAds = withInstalls ? await adInstalls(db, q, [...visitsOf.keys()]) : null;
  /** Campaigns and ad groups with installs that go no further down: their ad groups or ads may have had more. */
  const loose = new Set<string>();
  for (const i of fromAds?.matched ?? []) {
    const campaign = campaigns.get(`${i.ad_platform}|${i.campaign_id}`);
    if (campaign === undefined) continue;
    const target = { ...i, ...visitsOf.get(i.ad_platform)!, campaign };
    if (fitting(target, i).includes(false)) continue;
    for (const s of at(target)) {
      s.app.installs += i.installs;
      s.app.revenue += i.revenue;
      s.app.customers += i.customers;
      if (level !== "campaign" && !s.ad!.ad_group_id) loose.add(`${i.ad_platform}|${i.campaign_id}`);
      else if (level === "ad" && !s.ad!.ad_id) loose.add(`${i.ad_platform}|${i.campaign_id}|${s.ad!.ad_group_id}`);
    }
  }
  const unmatchedInstalls = (fromAds?.unmatched ?? []).filter((u) => own.every((x) => (x.dim === "utm_campaign" ? u.reason !== "unknown_campaign" : costPasses({ ...visitsOf.get(u.ad_platform)!, campaign: null }, x) !== false)));
  const nameless = new Set(unmatchedInstalls.filter((u) => u.reason !== "unknown_campaign").map((u) => u.ad_platform as string));
  const anyInstalls = !!fromAds && fromAds.matched.length + fromAds.unmatched.length > 0;
  const installsOf = (s: Sums): { app_installs?: RowInstalls } => {
    const ids = [...s.campaigns, ...(s.ad ? [`${s.ad.ad_platform}|${s.ad.campaign_id}`] : [])];
    if (!anyInstalls || !ids.length || s.ad?.campaign_id === UNLISTED) return {};
    const { installs, revenue, customers } = s.app;
    const above = s.ad && level !== "campaign" ? [...(s.ad.ad_group_id ? [ids[0]] : []), ...(s.ad.ad_id ? [`${ids[0]}|${s.ad.ad_group_id}`] : [])] : [];
    const complete = !ids.some((id) => nameless.has(id.split("|")[0])) && !above.some((id) => loose.has(id));
    return { app_installs: { installs: installs || complete ? installs : null, cost_per_install: s.cost > 0 && installs ? Math.round(s.cost / installs) : null, revenue, customers, complete } };
  };

  const visits = new Map<string, number>();
  const withVisits = opts.visits !== false;
  const seenBy = { ...q, filters: withVisits ? await visitFilters(db, q) : [], revenue: false };
  const seen = withVisits && level === "campaign" ? await breakdown(db, seenBy, group as "channel" | "source" | "utm_campaign", { limit: 1000, sort: "visitors" }) : [];
  // Of days whose visits were deleted, those of people who paid are still there: counted alone, they'd say too little.
  const counting = rawWindow(q).range;
  // Visits that carry a campaign's id, whatever they're tagged with
  const byId = new Map<string, number>();
  const grouped = new Set<string>();
  if (withVisits && accounts.length) {
    // Put together as in asRead before counting, or who came by two ads of one row would count twice.
    const days = [dayOf(Math.floor(span.from)), dayOf(Math.ceil(span.to) - 1)];
    const costsOf = (column: string, where: string) => `(SELECT c.${column} FROM ad_costs c WHERE c.site_id = ? AND c.ad_platform = 'meta_ads' AND c.day >= '${days[0]}' AND c.day <= '${days[1]}' AND ${where})`;
    const groupId = level === "campaign" ? "''" : `CASE WHEN s.ad_platform = 'meta_ads' AND s.campaign_id IN ${costsOf("campaign_id", "c.ad_group_id = ''")} THEN '' ELSE COALESCE(s.ad_group_id, '') END`;
    const adId =
      level !== "ad" ? "''"
      : `CASE WHEN s.ad_platform <> 'meta_ads' OR s.campaign_id IN ${costsOf("campaign_id", "c.ad_group_id = ''")} OR COALESCE(s.ad_group_id, '') IN ${costsOf("ad_group_id", "c.ad_group_id <> '' AND c.ad_id = ''")} THEN '' ELSE COALESCE(s.ad_id, '') END`;
    const counted = await db.all<Record<string, string | number | null>>(
      `SELECT x.ad_platform, x.campaign_id, x.ad_group_id, x.ad_id, COUNT(DISTINCT x.visitor_id) AS visitors, MAX(x.told_apart) AS told_apart FROM (
         SELECT s.visitor_id, s.ad_platform, s.campaign_id, ${groupId} AS ad_group_id, ${adId} AS ad_id,
                CASE WHEN ${level === "ad" ? "s.ad_id" : "s.ad_group_id"} IS NULL THEN 0 ELSE 1 END AS told_apart
         FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ? AND s.campaign_id IS NOT NULL${f.sql}
       ) x GROUP BY x.ad_platform, x.campaign_id, x.ad_group_id, x.ad_id`,
      [...(level === "campaign" ? [] : [q.site.id]), ...(level === "ad" ? [q.site.id, q.site.id] : []), q.site.id, counting.from, counting.to, ...f.params],
    );
    for (const v of counted) {
      byId.set([v.ad_platform, v.campaign_id, v.ad_group_id, v.ad_id].join("|"), n(v.visitors));
      if (n(v.told_apart)) grouped.add(String(v.ad_platform));
    }
  }
  // Campaigns of one name are one row, and who came by several of them is one visitor. The ids are checked digits.
  const together = new Map<Sums, number>();
  const several = withVisits && group === "utm_campaign" ? [...sums.values()].filter((s) => s.campaigns.size > 1) : [];
  if (several.length) {
    const values = several.flatMap((s, i) => [...s.campaigns].map((c) => c.split("|")).filter(([, id]) => isAdId(id)).map(([p, id]) => `('${p}', '${id}', ${i})`));
    const counted = await db.all<{ nth: number; visitors: number }>(
      `SELECT v.column3 AS nth, COUNT(DISTINCT s.visitor_id) AS visitors FROM sessions s JOIN (VALUES ${values.join(", ")}) AS v ON v.column1 = s.ad_platform AND v.column2 = s.campaign_id
       WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql} GROUP BY v.column3`,
      [q.site.id, counting.from, counting.to, ...f.params],
    );
    for (const c of counted) together.set(several[Number(c.nth)], n(c.visitors));
  }
  const seenAds = new Set([...byId.keys()].map((k) => k.split("|")[0]));
  for (const v of seen) visits.set(fold(v.value), (visits.get(fold(v.value)) ?? 0) + v.visitors);
  // Which channel a visit came from isn't known any more once it was deleted and only its day's totals are left. Then a
  // name counts as seen when it had visits in any channel.
  const gone = q.range.from < (q.site.raw_from ?? 0);
  // With only RETENTION_DAYS, nobody notes which days are gone.
  const old = q.site.raw_from ? gone : q.range.from < now - RAW_DAYS;
  const ever = gone && level === "campaign" && seenBy.filters.length ? await breakdown(db, { ...seenBy, filters: [] }, group as "channel" | "source" | "utm_campaign", { limit: 1000, sort: "visitors" }) : seen;
  const everSeen = new Set(ever.map((v) => fold(v.value)));
  const hasPaid = (s: Sums) => s.first !== 0 || s.renewal !== 0 || s.refunds !== 0;
  // Untagged ads arrive as the same source's free visits, so a source with a channel needs visits in that channel.
  const inChannel = new Map<string, Set<string>>();
  for (const s of sums.values()) {
    if (!withVisits || gone || group !== "source" || !s.channel || !(s.cost > 0) || hasPaid(s) || inChannel.has(s.channel)) continue;
    const some = await breakdown(db, { ...seenBy, filters: [...seenBy.filters, { dim: "channel", op: "is", values: [s.channel] }] }, "source", { limit: 1000, sort: "visitors" });
    inChannel.set(s.channel, new Set(some.map((v) => fold(v.value))));
  }
  const rows = [...sums.values()].map((s): ProfitRow => {
    // The same visit may be counted by its tag and by its id.
    const byTag = level === "campaign" ? Math.max(visits.get(fold(s.value)) ?? 0, group === "utm_campaign" && s.ad ? (visits.get(s.ad.campaign_id) ?? 0) : 0) : 0;
    const visitors = Math.max(byTag, together.get(s) ?? 0, s.ad ? (byId.get([s.ad.ad_platform, s.ad.campaign_id, s.ad.ad_group_id, s.ad.ad_id].join("|")) ?? 0) : 0);
    const numbers = numbersOf(s);
    // Costs that name no campaign (source, channel) and revenue without one only have in common what they lack.
    const unnamed = s.value === "" && s.cost > 0 && level === "campaign";
    if (unnamed) Object.assign(numbers, { roas: null, new_roas: null, cost_per_customer: null, paid_back: null, payback_days: null });
    // The breakdown stops at 1,000 rows: beyond that, no count doesn't mean no visits.
    const there = s.channel ? inChannel.get(s.channel) : undefined;
    // An ad account's visits can show up elsewhere, as those of a YouTube ad do: their ids tell.
    const elsewhere = level === "campaign" && group !== "utm_campaign" && !!s.ad && seenAds.has(s.ad.ad_platform);
    const unseen = !elsewhere && (gone && level === "campaign" ? visitors === 0 && ever.length < 1000 && !everSeen.has(fold(s.value)) : there ? there.size < 1000 && !there.has(fold(s.value)) : visitors === 0 && seen.length < 1000);
    // Old visits of people who never paid may be deleted. That the campaign had visits is still known.
    const known = !!s.ad && old && [...s.campaigns, `${s.ad.ad_platform}|${s.ad.campaign_id}`].some((c) => stored.has(c));
    const untagged = level !== "campaign" && !!s.ad?.ad_group_id && !grouped.has(s.ad.ad_platform);
    const paid = hasPaid(s);
    const unlisted = s.ad?.campaign_id === UNLISTED && (level !== "campaign" || group === "utm_campaign");
    // An app's ads lead to the store, not to the website.
    const note = unlisted || (!paid && unseen && s.app.installs) ? null : unnamed ? "not_comparable" : s.cost > 0 ? (paid ? null : unseen && !known ? (untagged ? "ad_groups_not_tagged" : "costs_without_visits") : "costs_without_revenue") : paid && !unmatched.length ? "revenue_without_costs" : null;
    // The platform's own spelling, also when a link's tag came first
    const value = group === "utm_campaign" && s.ad && s.value ? s.ad.campaign : s.value;
    return { value, ...(group === "source" ? { channel: s.channel } : {}), meta: s.meta, visitors, ...(s.ad && (level !== "campaign" || group === "utm_campaign") ? (s.campaigns.size > 1 ? { clicks: s.ad.clicks, impressions: s.ad.impressions } : adFields(s.ad, level)) : {}), ...installsOf(s), ...numbers, note };
  });
  // Rows with costs first: they're what the report is about.
  rows.sort((a, b) => b.cost - a.cost || b.revenue - a.revenue || a.value.localeCompare(b.value));
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 1000);
  return {
    group,
    attribution: modelInUse(q),
    costs_included: !unmatched.length,
    ad_platforms: accounts.map((a) => a.ad_platform),
    unmatched_filters: unmatched,
    costs_left_out: leftOut,
    deleted_visits_revenue: deleted,
    totals: numbersOf(total),
    rows: rows.slice(0, limit),
    count: rows.length,
    unmatched_installs: withInstalls ? unmatchedInstalls : null,
  };
}
