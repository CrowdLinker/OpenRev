import { useState } from "react";
import { Link } from "wouter";
import { failedReason } from "../../shared/failed-reasons";
import { useApi } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { money, num, pct } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { BreakdownRow } from "../lib/types";
import { RowIcon, rowLabel } from "./Breakdown";
import { Card, cx, Empty, ErrorBox, Spinner, Tabs } from "./ui";

type Group = "channel" | "source" | "utm_campaign";
interface Numbers {
  bill_people: number;
  bill_paid_later: number;
  bill_people_14d: number;
  bill_paid_14d: number;
  open_people: number;
  open_amount: number;
  first_people: number;
  first_paid_later: number;
  sales: number;
  refunds: number;
  refund_count: number;
  refunded_share: number | null;
}
interface Row extends Numbers {
  value: string;
  meta: string | null;
  bill_reason: string | null;
  first_reason: string | null;
}
interface Report {
  group: Group;
  currency: string;
  total: Numbers;
  rows: Row[];
  count: number;
  reasons: { reason: string | null; bill_people: number; first_people: number }[];
  above_limit: number;
}

const COLUMN: Record<Group, string> = { channel: "Channel", source: "Source", utm_campaign: "Campaign" };
const people = (n: number) => `${num(n, false)} ${n === 1 ? "person" : "people"}`;
const refunded = (n: Numbers) => (n.refunded_share === null ? (n.refunds ? "All" : "–") : pct(n.refunded_share, n.refunded_share < 0.1 ? 1 : 0));

const refundCount = (n: number) => `${num(n, false)} ${n === 1 ? "refund" : "refunds"}`;

const mostly = (n: number, reason: string) => `${n > 1 ? "mostly " : ""}${failedReason(reason).toLowerCase()}`;

/** Whose payment failed, who paid later and what's still open, by where they came from. */
export function FailedPayments() {
  const { statsBase, meta, role, isPublic } = useSite();
  const [q] = useDashQuery();
  const [group, setGroup] = useState<Group>("channel");
  const { data, loading, error } = useApi<Report>(`${statsBase}/failed-payments?${toSearch(q, { group })}`);
  const cur = data?.currency ?? meta?.site.currency ?? "USD";
  const t = data?.total;
  const lines: { key: string; name: React.ReactNode; row: Numbers; why: string[]; all?: boolean }[] = data
    ? [
        ...data.rows.map((r) => ({
          key: r.value,
          row: r,
          why: [r.bill_reason && `Bills: ${mostly(r.bill_people, r.bill_reason)}`, r.first_reason && `First purchases: ${mostly(r.first_people, r.first_reason)}`].filter((w) => !!w) as string[],
          name: (
            <span className="flex min-w-0 items-center gap-2">
              <RowIcon dim={group} row={r as unknown as BreakdownRow} />
              <span className="truncate font-medium">{rowLabel(group, r as unknown as BreakdownRow)}</span>
            </span>
          ),
        })),
        // Sources with sales only have no row, but they're in the total.
        ...(data.rows.length > 1 || (data.rows.length === 1 && data.rows[0].sales !== data.total.sales) ? [{ key: "all rows", row: data.total, why: [], name: <span className="font-medium">Everyone</span>, all: true }] : []),
      ]
    : [];
  const count = (n: number) => (n ? num(n, false) : "–");
  const open = (r: Numbers) => (r.open_people ? money(r.open_amount, cur) : "–");

  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Failed payments and refunds</h3>
          <p className="text-xs text-zinc-500">Failed payments are never part of your revenue</p>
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
      {/* The last answer stays until the next one is there: its rows are another grouping's then. */}
      {!data || !t || error || data.group !== group ? (
        loading && <Spinner />
      ) : !data.rows.length && !data.above_limit ? (
        <Empty title="No failed payments or refunds in this period">
          {!isPublic && canEdit(role) && (
            <>
              Failed payments come from Stripe and Paddle so far, once the webhook sends them.{" "}
              <Link href="/settings/revenue" className="text-brand-600 hover:underline dark:text-brand-400">
                Check yours in Settings
              </Link>
              .
            </>
          )}
        </Empty>
      ) : (
        <div className={cx(loading && "opacity-50")}>
          {(t.bill_people > 0 || t.first_people > 0) && (
            <div className="mb-3 space-y-0.5 text-sm">
              {t.bill_people > 0 && (
                <p>
                  A bill failed for <b className="font-medium">{people(t.bill_people)}</b>. {t.bill_paid_later ? `${num(t.bill_paid_later, false)} paid later.` : "Nobody has paid later yet."}{" "}
                  {t.open_people > 0 && (
                    <>
                      {people(t.open_people)} still {t.open_people === 1 ? "owes" : "owe"} <b className="font-medium">{money(t.open_amount, cur)}</b>.
                    </>
                  )}
                </p>
              )}
              {t.bill_people_14d > 0 && (
                <p>
                  <b className="font-medium">{pct(t.bill_paid_14d / t.bill_people_14d, 0)}</b> paid within 14 days{" "}
                  <span className="text-zinc-500">
                    ({num(t.bill_paid_14d, false)} of {people(t.bill_people_14d)} whose bill failed at least 14 days ago). Use this to compare periods: everyone had the same time to pay.
                  </span>
                </p>
              )}
              {t.first_people > 0 && (
                <p>
                  A first purchase failed for <b className="font-medium">{people(t.first_people)}</b>. {t.first_paid_later ? `${num(t.first_paid_later, false)} bought later.` : "Nobody has bought later yet."}
                </p>
              )}
            </div>
          )}
          {/* Phones get the numbers under the name: the table is too wide. */}
          <ul className="divide-y divide-zinc-100 text-sm md:hidden dark:divide-zinc-800">
            {lines.map(({ key, name, row, why }) => (
              <li key={key} className="py-3">
                {name}
                <dl className="mt-2 grid grid-cols-3 gap-x-3 gap-y-2 text-xs text-zinc-500 tabular">
                  {[
                    ["Bill failed", count(row.bill_people)],
                    ["Paid later", row.bill_people ? num(row.bill_paid_later, false) : "–"],
                    ["Still open", open(row)],
                    ["First purchase", count(row.first_people)],
                    ["Bought later", row.first_people ? num(row.first_paid_later, false) : "–"],
                    ["Refunded", refunded(row)],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd className="text-sm text-zinc-900 dark:text-zinc-100">{value}</dd>
                      {label === "Refunded" && row.refund_count > 0 && <dd>{refundCount(row.refund_count)}</dd>}
                    </div>
                  ))}
                </dl>
                {why.map((w) => (
                  <p key={w} className="mt-1.5 text-xs text-zinc-500">
                    {w}
                  </p>
                ))}
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm [&_td+td]:pl-3 [&_th+th]:pl-3">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="pb-2 text-left font-medium">{COLUMN[group]}</th>
                  <th className="pb-2 text-right font-medium" title="People with a bill of a subscription that failed and wasn't paid within an hour">Bill failed</th>
                  <th className="pb-2 text-right font-medium">Paid later</th>
                  <th className="pb-2 text-right font-medium" title="Bills that nobody has paid yet">Still open</th>
                  <th className="pb-2 text-right font-medium" title="People who didn't get through their first purchase. They owe nothing">First purchase failed</th>
                  <th className="pb-2 text-right font-medium" title="Refunds ÷ sales in this period">Refunded</th>
                </tr>
              </thead>
              <tbody>
                {lines.map(({ key, name, row, why, all }) => (
                  <tr key={key} className={cx("border-t align-top", all ? "border-zinc-300 dark:border-zinc-600" : "border-zinc-100 dark:border-zinc-800")}>
                    <td className="max-w-80 py-2">
                      {name}
                      {why.map((w) => (
                        <div key={w} className="mt-0.5 text-xs text-zinc-500">
                          {w}
                        </div>
                      ))}
                    </td>
                    <td className="py-2 text-right tabular">{count(row.bill_people)}</td>
                    <td className="py-2 text-right tabular">{row.bill_people ? num(row.bill_paid_later, false) : "–"}</td>
                    <td className="py-2 text-right tabular">
                      {open(row)}
                      {row.open_people > 0 && <div className="text-xs whitespace-nowrap text-zinc-500">{people(row.open_people)}</div>}
                    </td>
                    <td className="py-2 text-right tabular">
                      {count(row.first_people)}
                      {row.first_paid_later > 0 && <div className="text-xs whitespace-nowrap text-zinc-500">{num(row.first_paid_later, false)} bought later</div>}
                    </td>
                    <td className="py-2 text-right tabular">
                      {refunded(row)}
                      {row.refunds > 0 && (
                        <div className="text-xs text-zinc-500">
                          {money(row.refunds, cur)}
                          <div className="whitespace-nowrap">{refundCount(row.refund_count)}</div>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.reasons.length > 0 && (
            <table className="mt-4 w-full text-sm [&_td+td]:pl-3 [&_th+th]:pl-3">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="pb-1 text-left font-medium">Why payments failed</th>
                  <th className="pb-1 text-right font-medium">Bills</th>
                  <th className="pb-1 text-right font-medium">First purchases</th>
                </tr>
              </thead>
              <tbody>
                {data.reasons.map((r) => (
                  <tr key={r.reason ?? "unknown"} className="border-t border-zinc-100 align-top dark:border-zinc-800">
                    <td className="py-1.5">{failedReason(r.reason)}</td>
                    <td className="py-1.5 text-right tabular">{count(r.bill_people)}</td>
                    <td className="py-1.5 text-right tabular">{count(r.first_people)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="mt-3 space-y-1 text-xs text-zinc-500">
            {data.count > data.rows.length && (
              <p>
                The first {data.rows.length} of {num(data.count, false)}.
              </p>
            )}
            {data.above_limit > 0 && (
              <p>
                {num(data.above_limit, false)} more failed first purchases {q.filters.length > 0 && "on the whole website "}aren&apos;t in these numbers: OpenRev keeps up to 200 a day.{q.filters.length > 0 && " Some of them may fit your filters."} So many at once usually means that someone is trying out stolen cards.
              </p>
            )}
            {(t.bill_people > 0 || t.first_people > 0) && (
              <p>These are numbers of people. A payment that went through within an hour isn&apos;t counted as failed. Someone who gave up at their first purchase owes nothing.</p>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
