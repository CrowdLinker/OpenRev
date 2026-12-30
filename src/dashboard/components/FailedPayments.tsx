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
  people: number;
  first_purchase: number;
  paid_later: number;
  open_people: number;
  open_amount: number;
  sales: number;
  refunds: number;
  refunded_share: number | null;
}
interface Row extends Numbers {
  value: string;
  meta: string | null;
  reason: string | null;
}
interface Report {
  group: Group;
  currency: string;
  total: Numbers;
  rows: Row[];
  count: number;
  reasons: { reason: string | null; people: number }[];
  above_limit: number;
}

const COLUMN: Record<Group, string> = { channel: "Channel", source: "Source", utm_campaign: "Campaign" };
const people = (n: number) => `${num(n, false)} ${n === 1 ? "person" : "people"}`;
const refunded = (n: Numbers) => (n.refunded_share === null ? (n.refunds ? "All" : "–") : pct(n.refunded_share, n.refunded_share < 0.1 ? 1 : 0));

/** Whose payment failed, who paid later and what's still open, by where they came from. */
export function FailedPayments() {
  const { statsBase, meta, role, isPublic } = useSite();
  const [q] = useDashQuery();
  const [group, setGroup] = useState<Group>("channel");
  const { data, loading, error } = useApi<Report>(`${statsBase}/failed-payments?${toSearch(q, { group })}`);
  const cur = data?.currency ?? meta?.site.currency ?? "USD";
  const t = data?.total;
  const lines: { key: string; name: React.ReactNode; row: Numbers; reason?: string | null; all?: boolean }[] = data
    ? [
        ...data.rows.map((r) => ({
          key: r.value,
          row: r,
          reason: r.people ? r.reason : undefined,
          name: (
            <span className="flex min-w-0 items-center gap-2">
              <RowIcon dim={group} row={r as unknown as BreakdownRow} />
              <span className="truncate font-medium">{rowLabel(group, r as unknown as BreakdownRow)}</span>
            </span>
          ),
        })),
        ...(data.rows.length > 1 ? [{ key: "all rows", row: data.total, name: <span className="font-medium">Everyone</span>, all: true }] : []),
      ]
    : [];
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
      {!data || !t || data.group !== group ? (
        loading && <Spinner />
      ) : !data.rows.length && !data.above_limit ? (
        <Empty title="No failed payments or refunds in this period">
          {!isPublic && canEdit(role) && (
            <>
              Failed payments come from Stripe so far, once its webhook sends them.{" "}
              <Link href="/settings/revenue" className="text-brand-600 hover:underline dark:text-brand-400">
                Check yours in Settings
              </Link>
              .
            </>
          )}
        </Empty>
      ) : (
        <div className={cx(loading && "opacity-50")}>
          {t.people > 0 && (
            <p className="mb-3 text-sm">
              A payment failed for <b className="font-medium">{people(t.people)}</b>. {t.paid_later ? `${num(t.paid_later, false)} paid later.` : "Nobody has paid later yet."}{" "}
              {t.open_people > 0 && (
                <>
                  {people(t.open_people)} still {t.open_people === 1 ? "owes" : "owe"} <b className="font-medium">{money(t.open_amount, cur)}</b>.
                </>
              )}
            </p>
          )}
          {/* Phones get the numbers under the name: the table is too wide. */}
          <ul className="divide-y divide-zinc-100 text-sm md:hidden dark:divide-zinc-800">
            {lines.map(({ key, name, row, reason }) => (
              <li key={key} className="py-3">
                <div className="flex items-center justify-between gap-3">
                  {name}
                  <span className="shrink-0 text-xs text-zinc-500 tabular">{row.people ? `${num(row.people, false)} failed` : "None failed"}</span>
                </div>
                <dl className="mt-2 grid grid-cols-3 gap-x-3 text-xs text-zinc-500 tabular">
                  {[
                    ["Paid later", row.people ? num(row.paid_later, false) : "–"],
                    ["Still open", open(row)],
                    ["Refunded", refunded(row)],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd className="text-sm text-zinc-900 dark:text-zinc-100">{value}</dd>
                    </div>
                  ))}
                </dl>
                {reason && <p className="mt-1.5 text-xs text-zinc-500">{row.people > 1 ? "Mostly" : "Reason"}: {failedReason(reason).toLowerCase()}</p>}
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm [&_td+td]:pl-3 [&_th+th]:pl-3">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="pb-2 text-left font-medium">{COLUMN[group]}</th>
                  <th className="pb-2 text-right font-medium" title="People whose payment failed and wasn't paid within an hour">Payment failed</th>
                  <th className="pb-2 text-right font-medium">Paid later</th>
                  <th className="pb-2 text-right font-medium" title="Bills that nobody has paid yet">Still open</th>
                  <th className="pb-2 text-left font-medium"><span className="ml-4">Most common reason</span></th>
                  <th className="pb-2 text-right font-medium" title="Refunds ÷ sales in this period">Refunded</th>
                </tr>
              </thead>
              <tbody>
                {lines.map(({ key, name, row, reason, all }) => (
                  <tr key={key} className={cx("border-t align-top", all ? "border-zinc-300 dark:border-zinc-600" : "border-zinc-100 dark:border-zinc-800")}>
                    <td className="max-w-56 py-2">{name}</td>
                    <td className="py-2 text-right tabular">
                      {row.people ? num(row.people, false) : "–"}
                      {row.first_purchase > 0 && <div className="text-xs whitespace-nowrap text-zinc-500">{num(row.first_purchase, false)} at their first purchase</div>}
                    </td>
                    <td className="py-2 text-right tabular">{row.people ? num(row.paid_later, false) : "–"}</td>
                    <td className="py-2 text-right tabular">
                      {open(row)}
                      {row.open_people > 0 && <div className="text-xs whitespace-nowrap text-zinc-500">{people(row.open_people)}</div>}
                    </td>
                    <td className="max-w-72 py-2 text-zinc-600 dark:text-zinc-400">
                      <div className="ml-4">{all ? "" : reason === undefined ? "–" : failedReason(reason)}</div>
                    </td>
                    <td className="py-2 text-right tabular">
                      {refunded(row)}
                      {row.refunds > 0 && <div className="text-xs text-zinc-500">{money(row.refunds, cur)}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.reasons.length > 0 && (
            <>
              <h4 className="mt-4 mb-1 text-xs font-medium text-zinc-500">Why payments failed</h4>
              <ul className="text-sm">
                {data.reasons.map((r) => (
                  <li key={r.reason ?? "unknown"} className="flex justify-between gap-3 border-t border-zinc-100 py-1.5 first:border-t-0 dark:border-zinc-800">
                    <span>{failedReason(r.reason)}</span>
                    <span className="shrink-0 text-zinc-500 tabular">{people(r.people)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="mt-3 space-y-1 text-xs text-zinc-500">
            {data.count > data.rows.length && (
              <p>
                The first {data.rows.length} of {num(data.count, false)}.
              </p>
            )}
            {data.above_limit > 0 && (
              <p>
                {num(data.above_limit, false)} more failed first purchases aren&apos;t in these numbers: OpenRev keeps up to 200 a day. So many at once usually means that someone is trying out stolen cards.
              </p>
            )}
            {t.people > 0 && (
              <p>
                A payment that went through within an hour isn&apos;t counted as failed. <b className="font-medium">Still open</b> is about bills of subscriptions. Someone who gave up at their first purchase owes nothing.
              </p>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
