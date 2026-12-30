import { useState } from "react";
import { useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { UNATTRIBUTED } from "../lib/dims";
import { money, num, pct } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { AttributionModel, BreakdownRow } from "../lib/types";
import { RowIcon, rowLabel } from "./Breakdown";
import { CREDIT, FilterNote, payback } from "./Profit";
import { Card, cx, Empty, ErrorBox, Spinner, Tabs } from "./ui";

type Group = "channel" | "source" | "utm_campaign";
type Won = "all" | "12m" | "90d";
interface Month {
  month: number;
  asked: number;
  still_paying: number;
  share: number | null;
  not_asked_yet: number;
  canceled: number;
  too_early: number;
}
interface Numbers {
  customers: number;
  subscribers: number;
  months: Month[];
  cost: number | null;
  cost_per_customer: number | null;
  paid_back: number | null;
  payback_days: number | null;
}
interface Row extends Numbers {
  value: string;
  channel?: string | null;
  meta: string | null;
}
interface Report {
  group: Group;
  currency: string;
  attribution: AttributionModel;
  range: { timezone: string };
  min_asked: number;
  total: Numbers;
  rows: Row[];
  count: number;
  costs_included: boolean;
  unmatched_filters: string[];
  first_answer_at: number | null;
}

const COLUMN: Record<Group, string> = { channel: "Channel", source: "Source", utm_campaign: "Campaign" };
const monthName = (m: number) => `${m} ${m === 1 ? "month" : "months"}`;

/** One month of one group. A share only stands where enough people were asked, always with how many that were. */
function MonthCell({ m }: { m: Month }) {
  const details = [
    m.asked ? `${num(m.still_paying, false)} of ${num(m.asked, false)} still pay after ${monthName(m.month)}` : null,
    m.not_asked_yet ? `${num(m.not_asked_yet, false)} not asked yet: their first payment still covers this month` : null,
    m.canceled ? `${num(m.canceled, false)} of them ${m.canceled === 1 ? "has" : "have"} canceled already` : null,
    m.too_early ? `${num(m.too_early, false)} too early to tell: this month isn't over for them` : null,
  ].filter(Boolean);
  return (
    <div className="whitespace-nowrap tabular" title={details.join("\n")}>
      {m.share !== null && <div className="font-medium">{pct(m.share, 0)}</div>}
      {m.asked > 0 && <div className={m.share !== null ? "text-xs text-zinc-500" : "text-zinc-400 dark:text-zinc-500"}>{asked(m)}</div>}
      {!m.asked && !m.not_asked_yet && <div className="text-zinc-400 dark:text-zinc-500">–</div>}
      {m.not_asked_yet > 0 && (
        <div className="text-xs text-zinc-500">
          {m.asked ? "+" : ""}
          {num(m.not_asked_yet, false)} not asked yet
        </div>
      )}
      {m.canceled > 0 && <div className="text-xs text-zinc-500">{num(m.canceled, false)} of them canceled</div>}
    </div>
  );
}

const asked = (m: Month) => `${num(m.still_paying, false)} of ${num(m.asked, false)} asked`;

/** The same on a phone: a line per month. */
function MonthLine({ m }: { m: Month }) {
  const waiting = m.not_asked_yet > 0 && `${num(m.not_asked_yet, false)} not asked yet${m.canceled ? ` (${num(m.canceled, false)}\u00a0canceled)` : ""}`;
  return (
    <div className="flex items-baseline gap-2 text-xs text-zinc-500 tabular">
      <span className="w-16 shrink-0 whitespace-nowrap">{monthName(m.month)}</span>
      <span className="w-10 shrink-0 text-right text-sm font-medium text-zinc-900 dark:text-zinc-100">{m.share !== null ? pct(m.share, 0) : <span className="font-normal text-zinc-400 dark:text-zinc-500">–</span>}</span>
      <span>{[m.asked > 0 && asked(m), waiting].filter(Boolean).join(", ") || "Too early"}</span>
    </div>
  );
}

/** How many of the customers each channel brought still pay after some months. `past`: only shown once there were subscribers. */
export function CustomerRetention({ past = false }: { past?: boolean }) {
  const { statsBase, meta } = useSite();
  const [q] = useDashQuery();
  const [group, setGroup] = useState<Group>("channel");
  const [won, setWon] = useState<Won>("all");
  // This card has its own period: the page's is often too short for a month to pass.
  const { data, loading, error } = useApi<Report>(`${statsBase}/retention?${toSearch({ period: won, filters: q.filters }, { group })}`);
  // Stays when another period or filter has none.
  const [had, setHad] = useState(false);
  if (!had && data?.total.subscribers) setHad(true);
  if (past && !had) return null;
  const cur = data?.currency ?? meta?.site.currency ?? "USD";
  const costs = !!data?.total.cost;
  const label = (r: Row) => rowLabel(group, r as unknown as BreakdownRow) || (group === "utm_campaign" ? "No campaign" : group === "source" ? "No source" : "No channel");
  const known = !!data?.rows.some((r) => r.value !== UNATTRIBUTED && r.months.some((m) => m.asked));
  const lines: { key: string; name: React.ReactNode; row: Numbers; all?: boolean }[] = data
    ? [
        ...data.rows.map((r) => ({
          key: `${r.value}|${r.channel}`,
          row: r,
          name: (
            <span className="flex min-w-0 items-center gap-2">
              <RowIcon dim={group} row={r as unknown as BreakdownRow} />
              <span className="truncate font-medium">{label(r)}</span>
              {r.channel && <span className="truncate text-xs text-zinc-500">{r.channel}</span>}
            </span>
          ),
        })),
        ...(data.rows.length > 1 ? [{ key: "all", row: data.total, name: <span className="font-medium">All customers</span>, all: true }] : []),
      ]
    : [];
  const perCustomer = (r: Numbers) => (r.cost_per_customer === null ? "–" : money(r.cost_per_customer, cur));
  const paidBack = (r: Numbers) => payback({ ...r, new_customers: r.customers });

  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Do customers stay?</h3>
          <p className="text-xs text-zinc-500">The share of subscribers still paying, by months since their first payment</p>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <Tabs
            tabs={[
              { value: "all", label: "All time" },
              { value: "12m", label: "12 months" },
              { value: "90d", label: "90 days" },
            ]}
            value={won}
            onChange={setWon}
          />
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
      </div>
      <ErrorBox error={error} />
      {/* The last answer stays until the next one is there: its rows are another grouping's then. */}
      {/* After an error it would be of another period or filter. */}
      {!data || error || data.group !== group ? (
        loading && <Spinner />
      ) : !data.rows.length && (won !== "all" || q.filters.length > 0) ? (
        <Empty title={q.filters.length ? "No new customers with these filters" : "No new customers in this period"} />
      ) : (
        <div className={cx(loading && "opacity-50")}>
          {!known && <TooEarly at={data.first_answer_at} tz={data.range.timezone} imported={data.total.subscribers > 0} />}
          {data.rows.length > 0 && (
            <>
              {/* Phones get the months under the name: the table is too wide. */}
              <ul className="divide-y divide-zinc-100 text-sm md:hidden dark:divide-zinc-800">
                {lines.map(({ key, name, row }) => (
                  <li key={key} className="py-3">
                    <div className="flex items-center justify-between gap-3">
                      {name}
                      <span className="shrink-0 text-xs text-zinc-500 tabular">
                        {num(row.customers, false)} {row.customers === 1 ? "customer" : "customers"}
                      </span>
                    </div>
                    {row.subscribers > 0 ? (
                      <div className="mt-2 space-y-0.5">
                        {row.months.map((m) => (
                          <MonthLine key={m.month} m={m} />
                        ))}
                      </div>
                    ) : (
                      <div className="mt-1 text-xs text-zinc-500">No subscribers</div>
                    )}
                    {row.cost !== null && (
                      <div className="mt-2 flex flex-wrap gap-x-3 text-xs text-zinc-500 tabular">
                        <span>{perCustomer(row)} per customer</span>
                        <span>Paid back: {paidBack(row).toLowerCase()}</span>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm [&_td+td]:pl-3 [&_th+th]:pl-3">
                <thead className="text-xs text-zinc-500">
                  <tr>
                    <th className="pb-2 text-left font-medium">{COLUMN[group]}</th>
                    <th className="pb-2 text-right font-medium" title="Everyone who paid for the first time, one-time buyers included">Customers</th>
                    <th className="pb-2 text-right font-medium" title="Those who subscribed: the months are about them">Subscribers</th>
                    {data.total.months.map((m) => (
                      <th key={m.month} className="pb-2 text-right font-medium">
                        {monthName(m.month)}
                      </th>
                    ))}
                    {costs && <th className="pb-2 text-right font-medium" title="Costs ÷ customers">Cost per customer</th>}
                    {costs && <th className="pb-2 text-right font-medium" title="How long after their first payment these customers had paid back what they cost">Paid back</th>}
                  </tr>
                </thead>
                <tbody>
                  {lines.map(({ key, name, row, all }) => (
                    <tr key={key} className={cx("border-t align-top", all ? "border-zinc-300 dark:border-zinc-600" : "border-zinc-100 dark:border-zinc-800")}>
                      <td className="max-w-56 py-2">{name}</td>
                      <td className="py-2 text-right tabular">{num(row.customers, false)}</td>
                      <td className="py-2 text-right tabular">{num(row.subscribers, false)}</td>
                      {row.months.map((m) => (
                        <td key={m.month} className="py-2 text-right">
                          <MonthCell m={m} />
                        </td>
                      ))}
                      {costs && <td className="py-2 text-right tabular">{perCustomer(row)}</td>}
                      {costs && <td className="py-2 text-right whitespace-nowrap tabular">{paidBack(row)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
              <div className="mt-3 space-y-1 text-xs text-zinc-500">
                {data.count > data.rows.length && (
                  <p>
                    The first {data.rows.length} of {num(data.count, false)}.
                  </p>
                )}
                <p>
                  <b className="font-medium">Still paying:</b> each month is checked a week later, as a renewal can be late. Someone who pays again within 30 days after their period ended counts as still paying. Payments refunded in full don&apos;t count.
                </p>
                <p>
                  <b className="font-medium">Not asked yet:</b> their first payment still covers that month, such as a yearly plan after 3 months. They haven&apos;t stayed or left, so the share is only about those who were asked, mostly people who pay monthly. Months that aren&apos;t over don&apos;t count at all.
                </p>
                <p>
                  With fewer than {data.min_asked} people there is no share, only the count. One-time buyers only count as customers. The {COLUMN[group].toLowerCase()} is that of {CREDIT[data.attribution]}.
                </p>
                {meta?.showCosts && data.unmatched_filters.length > 0 && <FilterNote filters={data.unmatched_filters} />}
              </div>
            </>
          )}
        </div>
      )}
    </Card>
  );
}

/** Before anyone with a source has been asked: what is missing, and when it comes. */
function TooEarly({ at, tz, imported }: { at: number | null; tz: string; imported: boolean }) {
  const day = at === null ? null : new Date(at).toLocaleDateString("en-US", { timeZone: tz, month: "long", day: "numeric", year: "numeric" });
  return (
    <div className="mb-3 rounded-lg bg-zinc-50 px-4 py-3 text-sm text-zinc-600 dark:bg-zinc-800/50 dark:text-zinc-300">
      <div className="font-medium">Too early to compare channels</div>
      <p className="mt-0.5">
        {imported && "Sales from before OpenRev was on your website have no source. "}
        {day === null
          ? "This starts with the first subscriber who comes from a visit. The first answer comes about five weeks after their first payment, or after a year for a yearly plan."
          : at! > Date.now()
            ? `You have your first subscriber with a known source. Whether they stay shows on ${day}, a week after their first renewal is due.`
            : "The first renewal of a subscriber with a known source is late. Whether they stay shows in a few days."}
      </p>
    </div>
  );
}
