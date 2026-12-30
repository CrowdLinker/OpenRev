import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num, pct } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { AttributionModel, BreakdownRow } from "../lib/types";
import { RowIcon, rowLabel } from "./Breakdown";
import { Button, Card, cx, Empty, ErrorBox, Spinner, Tabs } from "./ui";

type Group = "channel" | "source" | "utm_campaign" | "ad_group" | "ad";
interface Numbers {
  revenue: number;
  new_revenue: number;
  renewal_revenue: number;
  refunds: number;
  cost: number;
  profit: number;
  roas: number | null;
  new_roas: number | null;
  new_customers: number;
  cost_per_customer: number | null;
  new_customers_revenue: number;
  paid_back: number | null;
  payback_days: number | null;
}
interface ProfitRow extends Numbers {
  value: string;
  channel?: string | null;
  meta?: string | null;
  campaign?: string;
  campaign_id?: string;
  ad_group_id?: string;
  ad_group?: string;
  ad_id?: string;
  clicks?: number;
  visitors: number;
  app_installs?: { installs: number | null; cost_per_install: number | null; revenue: number; customers: number; complete: boolean };
  note: "costs_without_visits" | "ad_groups_not_tagged" | "costs_without_revenue" | "revenue_without_costs" | "not_comparable" | null;
}
interface Report {
  group: Group;
  currency: string;
  attribution: AttributionModel;
  costs_included: boolean;
  ad_platforms: string[];
  unmatched_filters: string[];
  costs_left_out: number;
  deleted_visits_revenue: number;
  totals: Numbers;
  rows: ProfitRow[];
  count: number;
  unmatched_installs: { ad_platform: string; reason: "meta_sealed" | "no_campaign" | "unknown_campaign" | "iphone"; installs: number | null }[] | null;
}

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/revenue/costs.md#profit-and-return";
const NOTES: Record<NonNullable<ProfitRow["note"]>, string> = {
  ad_groups_not_tagged: "The ads' links don't say which one it was. Settings → Data has what to add.",
  costs_without_visits: "No visits like this. Check that the links are tagged like the cost.",
  costs_without_revenue: "Visits, but no payments in this period",
  revenue_without_costs: "No costs with this name",
  not_comparable: "These costs don't name one, so they can't be compared.",
};
/** Ads that lead to an app have no visits either. Which ones do isn't known while their installs aren't. */
const noteOf = (r: ProfitRow) => r.note && (r.app_installs?.installs === null && (r.note === "costs_without_visits" || r.note === "ad_groups_not_tagged") ? "No visits like this. If these ads don't lead to your app, check their links." : NOTES[r.note]);
export const CREDIT: Record<AttributionModel, string> = {
  last_non_direct: "the customer's last visit before paying that wasn't direct",
  last_touch: "the customer's last visit before paying",
  first_touch: "the customer's first visit",
};

const times = (x: number | null) => (x === null ? "–" : `${x >= 100 ? Math.round(x) : x.toFixed(x >= 10 ? 1 : 2)}×`);
export const payback = (r: Pick<Numbers, "paid_back" | "payback_days" | "new_customers">) =>
  r.paid_back === null ? "–" : r.payback_days !== null ? (r.payback_days === 0 ? "First day" : `${num(r.payback_days, false)} ${r.payback_days === 1 ? "day" : "days"}`) : r.new_customers ? `Not yet, ${pct(Math.max(0, r.paid_back), 0)} back` : "No customers yet";
const profitTone = (n: number) => (n < 0 ? "text-red-500" : "text-money-600 dark:text-money-400");

/** Filters like a country or a page have no costs of their own. */
export const FilterNote = ({ filters }: { filters: string[] }) => (
  <p className="text-xs text-zinc-500">
    Costs aren&apos;t known by {filters.map((f) => f.replace(/_/g, " ")).join(" or ")}, so they&apos;re left out while that filter is on.
  </p>
);

const LeftOut = ({ data }: { data: Report }) =>
  data.costs_included && data.costs_left_out > 0 ? (
    <p className="text-xs text-zinc-500">{money(data.costs_left_out, data.currency)} in costs don&apos;t name what you filter by, so they&apos;re left out.</p>
  ) : null;

/** Costs, profit and return under the dashboard's numbers, once the website has costs. */
export function ProfitStrip() {
  const { statsBase, meta, isPublic } = useSite();
  const [q] = useDashQuery();
  const { data, loading, error, reload } = useApi<Report>(meta?.showCosts ? `${statsBase}/profit?${toSearch(q, { group: "channel", limit: "1" })}` : null);
  if (!meta?.showCosts) return null;
  if (error) {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-zinc-100 px-4 pt-3 text-sm text-zinc-500 dark:border-zinc-800">
        Costs and profit couldn&apos;t be loaded.
        <Button size="sm" loading={loading} onClick={reload}>
          Try again
        </Button>
      </div>
    );
  }
  // Until the numbers are there, others that nobody sees keep their room: on a phone they take several lines.
  const t = data?.totals ?? { cost: 1_234_500, profit: 12_345_600, roas: 4.56, cost_per_customer: 2_345 };
  const currency = data?.currency ?? meta.site.currency;
  const item = (label: string, value: ReactNode, hint?: string, tone?: string) => (
    <span className={cx("whitespace-nowrap", !data && "invisible")} title={hint}>
      {label} <b className={cx("font-semibold text-zinc-900 tabular dark:text-zinc-100", tone)}>{value}</b>
    </span>
  );
  return (
    <div className={cx("mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-zinc-100 px-4 pt-3 text-sm text-zinc-500 dark:border-zinc-800", data && loading && "opacity-50")}>
      {data && !data.costs_included ? (
        <FilterNote filters={data.unmatched_filters} />
      ) : !t.cost && data?.costs_left_out ? null : !t.cost ? (
        <span className="text-xs">No costs in this period.</span>
      ) : (
        <>
          {item("Costs", money(t.cost, currency))}
          {item("Profit", money(t.profit, currency), "Net revenue less costs", profitTone(t.profit))}
          {item("Return", times(t.roas), "All net revenue for each unit of costs")}
          {item("Cost per new customer", t.cost_per_customer === null ? "–" : money(t.cost_per_customer, currency), "Costs ÷ everyone who paid for the first time")}
        </>
      )}
      {data && <LeftOut data={data} />}
      {(!isPublic || meta.sections?.includes("revenue")) && (
        <Link href="/revenue" className="ml-auto text-xs font-medium text-brand-600 hover:underline">
          By channel and campaign →
        </Link>
      )}
    </div>
  );
}

function Figure({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs font-medium text-zinc-500">{label}</div>
      <div className={cx("mt-0.5 text-xl font-semibold tabular", tone)}>{value}</div>
      {sub && <div className="text-xs text-zinc-500">{sub}</div>}
    </div>
  );
}

/** Costs next to revenue, by channel, source and campaign. */
export function Profit({ version = 0 }: { /** Changes when costs did. */ version?: number }) {
  const { statsBase, meta } = useSite();
  const [q] = useDashQuery();
  const [group, setGroup] = useState<Group>("channel");
  const { data, loading, error } = useApi<Report>(meta?.showCosts ? `${statsBase}/profit?${toSearch(q, { group, limit: "50", ...(version ? { v: String(version) } : {}) })}` : null);
  if (!meta?.showCosts) return null;
  const cur = data?.currency ?? meta.site.currency;
  const t = data?.totals;
  // Meta calls an ad group an ad set. With both platforms, one word has to do.
  const adGroup = data?.ad_platforms.every((p) => p === "meta_ads") ? "Ad set" : "Ad group";
  const withInstalls = !!data?.rows.some((r) => r.app_installs);
  const byAd = group === "ad_group" || group === "ad";
  const label = (r: ProfitRow) => byAd ? r.value || `No ${adGroup.toLowerCase()}` : rowLabel(group, { ...r, value: r.value } as unknown as BreakdownRow) || (group === "utm_campaign" ? "No campaign" : group === "source" ? "No source" : "No channel");

  return (
    <Card className="p-4">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Profit</h3>
          <p className="text-xs text-zinc-500">
            Costs next to the revenue they brought in.{" "}
            <a className="text-brand-600 hover:underline" href={DOCS} target="_blank" rel="noreferrer">
              What the numbers mean
            </a>
          </p>
        </div>
        <Tabs
          tabs={[
            { value: "channel", label: "Channel" },
            { value: "source", label: "Source" },
            { value: "utm_campaign", label: "Campaign" },
            ...(data?.ad_platforms.length ? [{ value: "ad_group" as const, label: adGroup }] : []),
            // Google's costs come by ad group.
            ...(data?.ad_platforms.includes("meta_ads") ? [{ value: "ad" as const, label: "Ad" }] : []),
          ]}
          value={group}
          onChange={setGroup}
        />
      </div>
      <ErrorBox error={error} />
      {loading && !data ? (
        // About the room that the numbers and a handful of channels take.
        <div className="min-h-[720px] md:min-h-[460px]">
          <Spinner />
        </div>
      ) : !data || !t ? null : !data.costs_included ? (
        <FilterNote filters={data.unmatched_filters} />
      ) : !t.cost ? (
        data.costs_left_out ? <LeftOut data={data} /> : <Empty title="No costs in this period" />
      ) : (
        <>
          <div className="mb-4 grid grid-cols-2 gap-4 sm:grid-cols-5">
            <Figure label="Costs" value={money(t.cost, cur)} />
            <Figure label="Profit" value={money(t.profit, cur)} sub="net revenue less costs" tone={profitTone(t.profit)} />
            <Figure label="Return" value={times(t.roas)} sub={`${times(t.new_roas)} without renewals`} />
            <Figure label="Cost per new customer" value={t.cost_per_customer === null ? "–" : money(t.cost_per_customer, cur)} sub={`${num(t.new_customers, false)} new, from all channels`} />
            <Figure label="Paid back" value={payback(t)} sub="by all new customers" />
          </div>
          {/* The last answer stays until the next one is there: its rows are another grouping's then. */}
          {data.group !== group ? (
            error ? null : <Spinner />
          ) : (
            <>
              {/* Phones get two lines a row: seven columns don't fit. */}
              <ul className="divide-y divide-zinc-100 text-sm md:hidden dark:divide-zinc-800">
                {data.rows.map((r) => (
                  <li key={`${r.value}|${r.channel}|${r.campaign_id}|${r.ad_group_id}|${r.ad_id}`} className="py-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <Name r={r} group={group} label={label(r)} />
                      <RowProfit r={r} currency={cur} />
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-zinc-500 tabular">
                      {r.cost > 0 && <span>Cost {money(r.cost, cur)}</span>}
                      <span>Revenue {money(r.revenue, cur)}</span>
                      {r.roas !== null && <span>Return {times(r.roas)}</span>}
                      {r.cost_per_customer !== null && <span>{money(r.cost_per_customer, cur)} per customer</span>}
                      {r.app_installs && (r.app_installs.installs !== 0 || r.cost > 0) && (
                        <span>
                          App installs: {installs(r.app_installs).toLowerCase()}
                          {each(r.app_installs, cur) && `, ${each(r.app_installs, cur)}`}
                          {!!r.app_installs.installs && `, paid ${money(r.app_installs.revenue, cur)} since`}
                        </span>
                      )}
                      {r.paid_back !== null && r.new_customers > 0 && <span>Paid back: {payback(r).toLowerCase()}</span>}
                    </div>
                    {r.note && <div className="mt-1 text-xs text-zinc-500">{noteOf(r)}</div>}
                  </li>
                ))}
              </ul>
              <table className="hidden w-full text-sm md:table [&_td+td]:pl-3 [&_th+th]:pl-3">
                <thead className="text-xs text-zinc-500">
                  <tr>
                    <th className="pb-2 text-left font-medium">{group === "ad" ? "Ad" : group === "ad_group" ? adGroup : group === "utm_campaign" ? "Campaign" : group === "source" ? "Source" : "Channel"}</th>
                    <th className="pb-2 text-right font-medium">Cost</th>
                    <th className="pb-2 text-right font-medium">Revenue</th>
                    <th className="pb-2 text-right font-medium">Profit</th>
                    <th className="pb-2 text-right font-medium" title="Net revenue for each unit of costs">Return</th>
                    <th className="pb-2 text-right font-medium" title="Costs ÷ customers who paid for the first time">Cost per customer</th>
                    <th className="pb-2 text-right font-medium" title="How long after their first payment the customers won in this period had paid the costs back">Paid back</th>
                    {withInstalls && <th className="pb-2 text-right font-medium" title="People who first opened your app in this period after one of these ads, and what they have paid since">App installs</th>}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={`${r.value}|${r.channel}|${r.campaign_id}|${r.ad_group_id}|${r.ad_id}`} className="border-t border-zinc-100 align-top dark:border-zinc-800">
                      <td className="max-w-72 py-2 pr-3">
                        <Name r={r} group={group} label={label(r)} />
                        {r.note && <div className="mt-0.5 text-xs text-zinc-500">{noteOf(r)}</div>}
                      </td>
                      <td className="py-2 text-right tabular">{r.cost ? money(r.cost, cur) : "–"}</td>
                      <td className="py-2 text-right tabular">
                        {money(r.revenue, cur)}
                        {r.renewal_revenue !== 0 && (
                          <div className="text-xs text-zinc-500">
                            {money(r.new_revenue, cur)} new, {money(r.renewal_revenue, cur)} renewals
                          </div>
                        )}
                      </td>
                      <td className="py-2 text-right">
                        <RowProfit r={r} currency={cur} />
                      </td>
                      <td className="py-2 text-right tabular">
                        {times(r.roas)}
                        {r.new_roas !== null && r.renewal_revenue !== 0 && <div className="text-xs text-zinc-500">{times(r.new_roas)} new</div>}
                      </td>
                      <td className="py-2 text-right tabular">
                        {r.cost_per_customer === null ? "–" : money(r.cost_per_customer, cur)}
                        {r.cost_per_customer !== null && <div className="text-xs text-zinc-500">{num(r.new_customers, false)} new</div>}
                      </td>
                      <td className="py-2 text-right tabular">{payback(r)}</td>
                      {withInstalls && (
                        <td className="py-2 text-right tabular">
                          {r.app_installs ? <span className="first-letter:uppercase inline-block">{installs(r.app_installs)}</span> : "–"}
                          {r.app_installs && (
                            <div className="text-xs text-zinc-500">
                              {each(r.app_installs, cur) && <div>{each(r.app_installs, cur)}</div>}
                              {!!r.app_installs.installs && <div>{money(r.app_installs.revenue, cur)} paid since</div>}
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          <p className="mt-3 text-xs text-zinc-500">
            {data.group === group && data.count > data.rows.length && `The first ${data.rows.length} of ${num(data.count, false)}. `}
            Revenue is credited to {CREDIT[data.attribution]}. “Paid back” counts everything the customers won in this period have paid up to today.
            {byAd && ` ${group === "ad" ? "Ads" : `${adGroup}s`} have visits only when the ads' links are tagged with them.`}
          </p>
          {data.group === group && withInstalls && (
            <p className="mt-1 text-xs text-zinc-500">What people paid since installing the app isn&apos;t added to revenue or profit: the same payment can be in both.</p>
          )}
          {data.group === group && <UnmatchedInstalls data={data} />}
          <LeftOut data={data} />
          {data.deleted_visits_revenue > 0 && (
            <p className="mt-1 text-xs text-zinc-500">
              {money(data.deleted_visits_revenue, cur)} in revenue came from visits that have been deleted since (RETENTION_DAYS). It&apos;s in the totals but in no row, so rows can look worse than they are.
            </p>
          )}
        </>
      )}
    </Card>
  );
}

/** "At least 12", as some installs don't say which ad it was. */
const installs = (a: NonNullable<ProfitRow["app_installs"]>) => (a.installs === null ? "Unknown" : `${a.complete ? "" : "at least "}${num(a.installs, false)}`);
const each = (a: NonNullable<ProfitRow["app_installs"]>, cur: string) => (a.cost_per_install === null ? null : `${a.complete ? "" : "up to "}${money(a.cost_per_install, cur)} each`);

const PLATFORMS: Record<string, string> = { google_ads: "Google Ads", meta_ads: "Meta Ads" };

/** Installs the ads led to that no row can have, and why. */
function UnmatchedInstalls({ data }: { data: Report }) {
  if (!data.unmatched_installs?.length) return null;
  return (
    <>
      {data.unmatched_installs.map((u) => {
        const platform = PLATFORMS[u.ad_platform] ?? u.ad_platform;
        if (u.installs === null)
          return (
            <p key={`${u.ad_platform}|${u.reason}`} className="mt-1 text-xs text-zinc-500">
              iPhones don&apos;t say which campaign of {platform} led to an install. The totals Apple gives are on the Dashboard, under App installs.
            </p>
          );
        const some = `${num(u.installs, false)} more app ${u.installs === 1 ? "install" : "installs"} came from ${platform}`;
        return (
          <p key={`${u.ad_platform}|${u.reason}`} className="mt-1 text-xs text-zinc-500">
            {u.reason === "meta_sealed" ? (
              <>
                {some}, but Meta encrypts which campaign it was.{" "}
                <Link href="/settings/tracking" className="text-brand-600 hover:underline">
                  Add your app&apos;s key
                </Link>{" "}
                to read it.
              </>
            ) : u.reason === "no_campaign" ? (
              `${some}, which didn't say which campaign it was.`
            ) : (
              `${some}, from campaigns OpenRev has no costs for.`
            )}
          </p>
        );
      })}
    </>
  );
}

const RowProfit = ({ r, currency }: { r: ProfitRow; currency: string }) => (
  <span className={cx("font-medium tabular", r.note !== "not_comparable" && profitTone(r.profit))}>{r.note === "not_comparable" ? "–" : money(r.profit, currency)}</span>
);

const Name = ({ r, group, label }: { r: ProfitRow; group: Group; label: string }) => (
  <span className="flex min-w-0 items-center gap-2">
    {group !== "ad_group" && group !== "ad" && <RowIcon dim={group} row={r as unknown as BreakdownRow} />}
    <span className="truncate font-medium">{label}</span>
    {(r.channel || r.ad_group_id !== undefined) && (
      <span className="truncate text-xs text-zinc-500">{group === "ad" && r.ad_id ? `${r.campaign} · ${r.ad_group}` : r.ad_group_id !== undefined ? r.campaign : r.channel}</span>
    )}
  </span>
);
