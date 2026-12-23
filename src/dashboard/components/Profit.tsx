import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num, pct } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { AttributionModel, BreakdownRow } from "../lib/types";
import { RowIcon, rowLabel } from "./Breakdown";
import { Card, cx, Empty, ErrorBox, Spinner, Tabs } from "./ui";

type Group = "channel" | "source" | "utm_campaign";
interface Numbers {
  revenue: number;
  first_revenue: number;
  renewal_revenue: number;
  refunds: number;
  cost: number;
  profit: number;
  roas: number | null;
  first_roas: number | null;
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
  visitors: number;
  note: "costs_without_visits" | "costs_without_revenue" | "revenue_without_costs" | "not_comparable" | null;
}
interface Report {
  currency: string;
  attribution: AttributionModel;
  costs_included: boolean;
  unmatched_filters: string[];
  totals: Numbers;
  rows: ProfitRow[];
  count: number;
}

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/revenue/costs.md#profit-and-return";
const NOTES: Record<NonNullable<ProfitRow["note"]>, string> = {
  costs_without_visits: "No visits with this name. Check that the links are tagged like the cost.",
  costs_without_revenue: "Visits, but no payments in this period",
  revenue_without_costs: "No costs entered",
  not_comparable: "Costs and revenue without a name. They may not belong together.",
};
const CREDIT: Record<AttributionModel, string> = {
  last_non_direct: "the customer's last visit before paying that wasn't direct",
  last_touch: "the customer's last visit before paying",
  first_touch: "the customer's first visit",
};

const times = (x: number | null) => (x === null ? "–" : `${x >= 100 ? Math.round(x) : x.toFixed(x >= 10 ? 1 : 2)}×`);
const payback = (r: Numbers) =>
  r.paid_back === null ? "–" : r.payback_days !== null ? (r.payback_days === 0 ? "First day" : `${num(r.payback_days, false)} ${r.payback_days === 1 ? "day" : "days"}`) : r.new_customers ? `Not yet, ${pct(Math.max(0, r.paid_back), 0)} back` : "No customers yet";
const profitTone = (n: number) => (n < 0 ? "text-red-500" : "text-money-600 dark:text-money-400");

/** Filters like a country or a page have no costs of their own. */
const FilterNote = ({ filters }: { filters: string[] }) => (
  <p className="text-xs text-zinc-500">
    Costs aren&apos;t known by {filters.map((f) => f.replace(/_/g, " ")).join(" or ")}, so they&apos;re left out while that filter is on.
  </p>
);

/** Costs, profit and return under the dashboard's numbers, once the website has costs. */
export function ProfitStrip() {
  const { statsBase, meta, isPublic } = useSite();
  const [q] = useDashQuery();
  const { data } = useApi<Report>(meta?.showCosts ? `${statsBase}/profit?${toSearch(q, { group: "channel", limit: "1" })}` : null);
  if (!meta?.showCosts || !data) return null;
  const t = data.totals;
  const item = (label: string, value: ReactNode, hint?: string, tone?: string) => (
    <span className="whitespace-nowrap" title={hint}>
      {label} <b className={cx("font-semibold text-zinc-900 tabular dark:text-zinc-100", tone)}>{value}</b>
    </span>
  );
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-zinc-100 px-4 pt-3 text-sm text-zinc-500 dark:border-zinc-800">
      {!data.costs_included ? (
        <FilterNote filters={data.unmatched_filters} />
      ) : !t.cost ? (
        <span className="text-xs">No costs in this period.</span>
      ) : (
        <>
          {item("Costs", money(t.cost, data.currency))}
          {item("Profit", money(t.profit, data.currency), "Net revenue less costs", profitTone(t.profit))}
          {item("Return", times(t.roas), "All net revenue for each unit of costs")}
          {item("Cost per new customer", t.cost_per_customer === null ? "–" : money(t.cost_per_customer, data.currency), "Costs ÷ everyone who paid for the first time")}
        </>
      )}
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
  const label = (r: ProfitRow) => rowLabel(group, { ...r, value: r.value } as unknown as BreakdownRow) || (group === "utm_campaign" ? "No campaign" : group === "source" ? "No source" : "No channel");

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
          ]}
          value={group}
          onChange={setGroup}
        />
      </div>
      <ErrorBox error={error} />
      {loading && !data ? (
        <Spinner />
      ) : !data || !t ? null : !data.costs_included ? (
        <FilterNote filters={data.unmatched_filters} />
      ) : !t.cost ? (
        <Empty title="No costs in this period" />
      ) : (
        <>
          <div className="mb-4 grid grid-cols-2 gap-4 sm:grid-cols-5">
            <Figure label="Costs" value={money(t.cost, cur)} />
            <Figure label="Profit" value={money(t.profit, cur)} sub="net revenue less costs" tone={profitTone(t.profit)} />
            <Figure label="Return" value={times(t.roas)} sub={`${times(t.first_roas)} from first payments`} />
            <Figure label="Cost per new customer" value={t.cost_per_customer === null ? "–" : money(t.cost_per_customer, cur)} sub={`${num(t.new_customers, false)} new, from all channels`} />
            <Figure label="Paid back" value={payback(t)} sub="by all new customers" />
          </div>
          {/* Phones get two lines a row: seven columns don't fit. */}
          <ul className="divide-y divide-zinc-100 text-sm md:hidden dark:divide-zinc-800">
            {data.rows.map((r) => (
              <li key={`${r.value}|${r.channel}`} className="py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <Name r={r} group={group} label={label(r)} />
                  <span className={cx("font-medium tabular", profitTone(r.profit))}>{money(r.profit, cur)}</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-zinc-500 tabular">
                  {r.cost > 0 && <span>Cost {money(r.cost, cur)}</span>}
                  <span>Revenue {money(r.revenue, cur)}</span>
                  {r.roas !== null && <span>Return {times(r.roas)}</span>}
                  {r.cost_per_customer !== null && <span>{money(r.cost_per_customer, cur)} per customer</span>}
                  {r.paid_back !== null && r.new_customers > 0 && <span>Paid back: {payback(r).toLowerCase()}</span>}
                </div>
                {r.note && <div className="mt-1 text-xs text-zinc-500">{NOTES[r.note]}</div>}
              </li>
            ))}
          </ul>
          <table className="hidden w-full text-sm md:table">
            <thead className="text-xs text-zinc-500">
              <tr>
                <th className="pb-2 text-left font-medium">{group === "utm_campaign" ? "Campaign" : group === "source" ? "Source" : "Channel"}</th>
                <th className="pb-2 text-right font-medium">Cost</th>
                <th className="pb-2 text-right font-medium">Revenue</th>
                <th className="pb-2 text-right font-medium">Profit</th>
                <th className="pb-2 text-right font-medium" title="Net revenue for each unit of costs">Return</th>
                <th className="pb-2 text-right font-medium" title="Costs ÷ customers who paid for the first time">Cost per customer</th>
                <th className="pb-2 text-right font-medium" title="How long after their first payment the customers won in this period had paid the costs back">Paid back</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={`${r.value}|${r.channel}`} className="border-t border-zinc-100 align-top dark:border-zinc-800">
                  <td className="max-w-72 py-2 pr-3">
                    <Name r={r} group={group} label={label(r)} />
                    {r.note && <div className="mt-0.5 text-xs text-zinc-500">{NOTES[r.note]}</div>}
                  </td>
                  <td className="py-2 text-right tabular">{r.cost ? money(r.cost, cur) : "–"}</td>
                  <td className="py-2 text-right tabular">
                    {money(r.revenue, cur)}
                    {r.renewal_revenue !== 0 && (
                      <div className="text-xs text-zinc-500">
                        {money(r.first_revenue, cur)} first, {money(r.renewal_revenue, cur)} renewals
                      </div>
                    )}
                  </td>
                  <td className={cx("py-2 text-right font-medium tabular", profitTone(r.profit))}>{money(r.profit, cur)}</td>
                  <td className="py-2 text-right tabular">
                    {times(r.roas)}
                    {r.first_roas !== null && r.renewal_revenue !== 0 && <div className="text-xs text-zinc-500">{times(r.first_roas)} first</div>}
                  </td>
                  <td className="py-2 text-right tabular">
                    {r.cost_per_customer === null ? "–" : money(r.cost_per_customer, cur)}
                    {r.cost_per_customer !== null && <div className="text-xs text-zinc-500">{num(r.new_customers, false)} new</div>}
                  </td>
                  <td className="py-2 text-right tabular">{payback(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-3 text-xs text-zinc-500">
            {data.count > data.rows.length && `The first ${data.rows.length} of ${num(data.count, false)}. `}
            Revenue is credited to {CREDIT[data.attribution]}. “Paid back” counts everything the customers won in this period have paid up to today.
          </p>
        </>
      )}
    </Card>
  );
}

const Name = ({ r, group, label }: { r: ProfitRow; group: Group; label: string }) => (
  <span className="flex min-w-0 items-center gap-2">
    <RowIcon dim={group} row={r as unknown as BreakdownRow} />
    <span className="truncate font-medium">{label}</span>
    {r.channel && <span className="truncate text-xs text-zinc-500">{r.channel}</span>}
  </span>
);
