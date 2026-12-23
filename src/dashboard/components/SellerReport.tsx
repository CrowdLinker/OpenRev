import { Download, Printer } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { MIN_CUSTOMERS, type Evidence, type MrrSection, type ProviderMonth, type ReportSection, type RevenueRow, type SellerReport } from "../../server/lib/seller-report";
import { money, num } from "../lib/format";
import { Badge, Button, CopyButton, cx } from "./ui";

/** The seller's report as a buyer reads it. The owner's preview and the link show this same component with the same data. */

export const SECTION_LABELS: Record<ReportSection, { label: string; help: string }> = {
  channels: { label: "Channels", help: "Revenue by channel, for the period and for each month." },
  sources: { label: "Sources", help: "Revenue by website or app that sent the customer." },
  campaigns: { label: "Campaigns", help: "Revenue by campaign name. Check that the names are fine to show." },
  mrr: { label: "MRR", help: "Monthly recurring revenue, how it moved, and churn." },
  retention: { label: "How long customers stay", help: "Subscriptions still paying after 3, 6 and 12 months, by channel." },
  customers: { label: "Refunds and dependence", help: "Refunds, and how much rests on the biggest channel and customers." },
  traffic: { label: "Traffic", help: "Visitors and visits by month and channel." },
};

const EVIDENCE_TEXT: Record<Evidence, { label: string; text: string }> = {
  checked: { label: "Found again at the provider", text: "When the report was made, OpenRev asked the payment provider and got the same payment, with the same amount and date." },
  signed: { label: "Signed by the provider", text: "The provider sent it with its signature when it happened. Not looked up again for this report." },
  imported: { label: "Read from the provider", text: "OpenRev read it from the provider's list earlier. Not looked up again for this report." },
  address: { label: "Sent to a secret address", text: "It came to an address only the provider should know, without a signature. Whoever has the address can send one too." },
  owner: { label: "Sent by the seller's own systems", text: "The seller's own shop or server reported it. No payment provider stands behind it here." },
  unknown: { label: "Not known", text: "OpenRev stored it before it kept how payments came in." },
  test: { label: "Test payments", text: "The provider was in test mode: no real money moved." },
};

const ATTRIBUTION: Record<string, string> = {
  first: "the first visit before the payment",
  last: "the last visit before the payment",
  last_non_direct: "the last visit before the payment that came from somewhere, leaving out direct visits",
};
const CHANGES: Record<MrrSection["changes"][number]["kind"], string> = {
  new: "New subscriptions",
  upgrades: "Upgrades",
  returned: "Came back",
  downgrades: "Downgrades",
  lost: "Stopped paying",
  small: "Smaller changes together",
};

const pc = (v: number | null) => (v === null ? "–" : `${v}%`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const span = (from: string, to: string) =>
  from === to ? monthName(from) : from.slice(0, 4) === to.slice(0, 4) ? `${MONTHS[Number(from.slice(5, 7)) - 1]}–${monthName(to)}` : `${monthName(from)} – ${monthName(to)}`;

function Block({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section className="card p-5 sm:p-7 print:rounded-none print:border-0 print:border-t print:p-0 print:pt-5 print:shadow-none">
      <div className="print:break-inside-avoid print:break-after-avoid">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        {intro && <p className="mt-1 max-w-3xl text-sm text-zinc-600 dark:text-zinc-400">{intro}</p>}
      </div>
      <div className="mt-5 space-y-6">{children}</div>
    </section>
  );
}

/** A plain table: the first column is text, the others are numbers. */
function Table({ head, rows, foot }: { head: string[]; rows: ReactNode[][]; foot?: ReactNode }) {
  return (
    <div>
      <div className="scrollbar-thin overflow-x-auto print:overflow-visible">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-zinc-200 text-xs text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
              {head.map((h, i) => (
                <th key={i} className={cx("px-2 py-2 align-bottom font-medium first:pl-0 last:pr-0", i ? "text-right" : "text-left")}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r} className="border-b border-zinc-100 last:border-0 dark:border-zinc-800 print:break-inside-avoid">
                {row.map((cell, i) => (
                  <td key={i} className={cx("px-2 py-2 print:py-1 first:pl-0 last:pr-0", i ? "tabular text-right whitespace-nowrap" : "min-w-32 text-left break-words")}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {foot && <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">{foot}</p>}
    </div>
  );
}

/** Columns over time, in one colour. Every value is also in the table below, so only the top of the scale is labelled. */
function Columns({ data, format, label }: { data: { label: string; value: number | null }[]; format: (v: number) => string; label: string }) {
  const max = Math.max(...data.map((d) => d.value ?? 0));
  if (max <= 0 || data.length < 2) return null;
  const every = Math.ceil(data.length / 4);
  return (
    <figure className="print:break-inside-avoid" aria-label={label}>
      <figcaption className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
        {label}, highest {format(max)}
      </figcaption>
      <div className="flex h-44 items-end gap-0.5 border-t border-b border-t-zinc-100 border-b-zinc-300 dark:border-t-zinc-800 dark:border-b-zinc-600">
        {data.map((d) => (
          <div key={d.label} className="group relative flex h-full min-w-0 flex-1 items-end justify-center">
            {d.value !== null && d.value > 0 && (
              <div className="w-full max-w-12 rounded-t bg-brand-500 group-hover:bg-brand-700 dark:group-hover:bg-brand-300 print:[print-color-adjust:exact]" style={{ height: `${Math.max(1, (100 * d.value) / max)}%` }} />
            )}
            <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 rounded-md bg-zinc-900 px-2 py-1 text-xs whitespace-nowrap text-white group-hover:block dark:bg-zinc-100 dark:text-zinc-900 print:hidden">
              {d.label}: {d.value === null ? "too few to show" : format(d.value)}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-0.5 text-[11px] text-zinc-500 dark:text-zinc-400" aria-hidden="true">
        {data.map((d, i) => (
          <div key={d.label} className="relative h-4 min-w-0 flex-1">
            {i % every === 0 && <span className="absolute left-0 whitespace-nowrap">{d.label}</span>}
          </div>
        ))}
      </div>
    </figure>
  );
}

function ProviderTable({ months, currency }: { months: ProviderMonth[]; currency: string }) {
  return <Table head={["Month", "Payments minus refunds", "Payments"]} rows={months.map((m) => [span(m.from, m.to), money(m.amount, currency, { cents: true }), num(m.payments, false)])} />;
}

/** A share as a bar behind the number. `few`: there is something there, so 0 is less than 1. */
function Bar({ value, few }: { value: number | null; few?: boolean }) {
  return (
    <span className="inline-flex items-center justify-end gap-2">
      <span className="hidden h-2 w-24 overflow-hidden rounded-full bg-zinc-100 sm:block dark:bg-zinc-800 print:block print:[print-color-adjust:exact]">
        <span className="block h-full rounded-full bg-brand-500 print:[print-color-adjust:exact]" style={{ width: `${Math.min(100, Math.max(0, value ?? 0))}%` }} />
      </span>
      <span className="w-10">{few && value === 0 ? "<1%" : pc(value)}</span>
    </span>
  );
}

function Tile({ label, value, help }: { label: string; value: ReactNode; help?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800 print:break-inside-avoid">
      <div className="text-xs text-zinc-500 dark:text-zinc-400">{label}</div>
      <div className="mt-1 text-2xl font-semibold tracking-tight">{value}</div>
      {help && <div className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{help}</div>}
    </div>
  );
}

function Points({ items }: { items: ReactNode[] }) {
  return (
    <ul className="max-w-3xl list-disc space-y-2 pl-5 text-sm text-zinc-700 dark:text-zinc-300">
      {items.map((x, i) => (
        <li key={i} className="print:break-inside-avoid">
          {x}
        </li>
      ))}
    </ul>
  );
}

const SMALL_NOTE = `Rows with fewer than ${MIN_CUSTOMERS} customers are put together, so that no number points at one customer.`;

function RevenueTable({ first, rows, currency, checked }: { first: string; rows: (RevenueRow & { channel?: string })[]; currency: string; checked: boolean }) {
  const small = rows.some((r) => r.small);
  return (
    <Table
      head={[first, "Revenue", "Share", "Customers", "Payments", ...(checked ? ["Found again"] : [])]}
      rows={rows.map((r) => [
        <>
          {r.name}
          {r.channel && <span className="block text-xs text-zinc-500 dark:text-zinc-400">{r.channel}</span>}
        </>,
        money(r.revenue, currency),
        <Bar value={r.share} />,
        num(r.customers, false),
        num(r.payments, false),
        ...(checked ? [pc(r.checked)] : []),
      ])}
      foot={small ? SMALL_NOTE : undefined}
    />
  );
}

/** Whether the data is the one the link was made for. The fingerprint is the part of the address after the #. */
type Seal = "same" | "changed" | "no-link" | "no-crypto";
function useSeal(data: string, expected: string | null): { hash: string | null; seal: Seal | null } {
  const [state, setState] = useState<{ hash: string | null; seal: Seal | null }>({ hash: null, seal: null });
  useEffect(() => {
    // Browsers only offer this on https (and localhost).
    if (!globalThis.crypto?.subtle) return setState({ hash: null, seal: "no-crypto" });
    let alive = true;
    void crypto.subtle.digest("SHA-256", new TextEncoder().encode(data)).then((digest) => {
      const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      if (alive) setState({ hash, seal: !expected ? "no-link" : hash === expected ? "same" : "changed" });
    });
    return () => {
      alive = false;
    };
  }, [data, expected]);
  return state;
}

function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** `data` is the frozen text, byte for byte. `expected` is the fingerprint the reader's link carries, if it has one. */
export function SellerReportView({ data, expected }: { data: string; expected: string | null }) {
  const r = JSON.parse(data) as SellerReport;
  const { hash, seal } = useSeal(data, expected);
  const c = r.currency;
  const has = (s: ReportSection) => r.sections.includes(s);
  const anyChecked = r.providers.some((p) => p.check);
  const checkedShare = r.evidence.find((e) => e.kind === "checked")?.share ?? 0;
  const test = r.evidence.find((e) => e.kind === "test");
  const made = new Date(r.made_at);
  const madeText = `${made.toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;
  const merged = r.months.some((m) => m.from !== m.to);
  const channelNames = [...new Set((r.channels ?? []).filter((x) => !x.small).map((x) => x.name))];
  const monthChannels = channelNames.filter((n) => r.months.some((m) => m.channels?.some((x) => x.name === n)));

  return (
    <article className="space-y-5 print:space-y-6">
      {seal === "changed" && (
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200">
          <strong>These numbers aren't the ones this link was made for.</strong> The fingerprint in the link doesn't match the data. Either the link was cut or mistyped, or somebody changed the report. Don't rely on it before
          the seller explains.
        </div>
      )}
      {!!test && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>{test.share || "Less than 1"}% of the money in this report is from test payments.</strong> No real money moved for those.
        </div>
      )}

      <header className="card p-5 sm:p-7 print:border-0 print:p-0 print:shadow-none">
        <p className="text-sm text-zinc-500 dark:text-zinc-400">Revenue report</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight break-words sm:text-3xl">{r.site.name}</h1>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          {r.site.domain !== r.site.name && <>{r.site.domain} · </>}
          {span(r.period.from, r.period.to)}
          {r.period.partial && " (the last month isn't over)"}
        </p>
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
          Made on {madeText} with OpenRev {r.openrev}. Frozen: later changes don't change it.
        </p>
        <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4 print:grid-cols-4">
          <Tile label="Revenue after refunds" value={money(r.total.revenue, c)} />
          <Tile label="Paying customers" value={num(r.total.customers, false)} help={`${num(r.total.new_customers, false)} paid for the first time`} />
          <Tile label="Found again at the provider" value={anyChecked ? `${checkedShare}%` : "Not checked"} help="of the money paid" />
          <Tile label="Linked to a visit" value={pc(r.traced.linked)} help="of the money paid" />
        </div>
        <p className="mt-4 max-w-3xl text-xs text-zinc-500 dark:text-zinc-400">
          Revenue is what customers paid, with taxes and the provider's fees still in it, minus refunds. Payments in other currencies are converted to {c} at the rate OpenRev had when they came in. Months follow the time zone{" "}
          {r.timezone}.
        </p>
      </header>

      <Block title="What stands behind these numbers" intro="Shares of the money paid in the period, before refunds. From the strongest evidence to the weakest.">
        <Table
          head={["", "Share", "Payments"]}
          rows={r.evidence.map((e) => [
            <>
              <span className="font-medium">{EVIDENCE_TEXT[e.kind].label}</span>
              <span className="block max-w-xl text-xs text-zinc-500 dark:text-zinc-400">{EVIDENCE_TEXT[e.kind].text}</span>
            </>,
            <Bar value={e.share} few />,
            num(e.payments, false),
          ])}
        />
        <div>
          <h3 className="text-sm font-semibold">Which channel brought the money</h3>
          <p className="mt-1 max-w-3xl text-sm text-zinc-600 dark:text-zinc-400">
            A payment provider knows who paid, not where they came from. OpenRev's own script saw that on the website, and credits {ATTRIBUTION[r.attribution] ?? "one visit"}. {pc(r.traced.linked)} of the money is linked to a
            visit
            {!!r.traced.deleted && <>, {r.traced.deleted}% to a visit that was deleted since</>}
            {!!r.traced.before && <>, {r.traced.before}% is from customers who first paid before the website was in OpenRev, so nothing could have traced it</>}
            {!!r.traced.unlinked && <>, and {r.traced.unlinked}% has no visit</>}.{!!r.traced.before && <> Without that older money, {pc(r.traced.of_traceable)} is linked.</>}
            {r.traced.at_provider !== null && <> Of the linked money that was found again, {r.traced.at_provider}% also has the same visitor id stored at the provider, from the moment of the payment.</>}
          </p>
        </div>
      </Block>

      <Block title="Revenue by month">
        <Columns label="Revenue after refunds" data={r.months.map((m) => ({ label: span(m.from, m.to), value: m.revenue }))} format={(v) => money(v, c)} />
        <Table
          head={["Month", "Revenue", "Customers", "Payments", ...(anyChecked ? ["Found again"] : [])]}
          rows={r.months.map((m) => [span(m.from, m.to), money(m.revenue, c), num(m.customers, false), num(m.payments, false), ...(anyChecked ? [pc(m.checked)] : [])])}
          foot={merged ? `Months with fewer than ${MIN_CUSTOMERS} customers are put together with the ones next to them.` : undefined}
        />
      </Block>

      {r.channels && (
        <Block title="Revenue by channel">
          <RevenueTable first="Channel" rows={r.channels} currency={c} checked={anyChecked} />
          {monthChannels.length > 1 && (
            <div>
              <h3 className="mb-2 text-sm font-semibold">Share of each month</h3>
              <Table
                head={["Month", ...monthChannels, "Rest"]}
                rows={r.months.map((m) => {
                  const of = (n: string) => m.channels?.find((x) => x.name === n)?.share;
                  const rest = m.channels?.filter((x) => !monthChannels.includes(x.name)).reduce((a, x) => a + x.share, 0);
                  return [span(m.from, m.to), ...[...monthChannels.map(of), rest || undefined].map((v, i) => <Tint key={i} value={v} />)];
                })}
                foot={`In whole percents. A channel with fewer than ${MIN_CUSTOMERS} customers in a month is in “Rest”.`}
              />
            </div>
          )}
        </Block>
      )}

      {r.sources && r.sources.length > 0 && (
        <Block title="Revenue by source" intro="Inside each channel: the website, app or campaign source that sent the customer.">
          <RevenueTable first="Source" rows={r.sources} currency={c} checked={anyChecked} />
        </Block>
      )}

      {r.campaigns && (
        <Block title="Revenue by campaign" intro="From the campaign name (utm_campaign) in the links people followed.">
          <RevenueTable first="Campaign" rows={r.campaigns} currency={c} checked={anyChecked} />
        </Block>
      )}

      {has("mrr") && (
        <Block title="Monthly recurring revenue (MRR)" intro="What active subscriptions bring in a month, at the end of each month. OpenRev works it out from the payments above and the subscription stored with each. Looking a payment up again checks its amount and date, not its subscription.">
          {!r.mrr ? (
            <p className="text-sm text-zinc-500">No subscriptions in this period.</p>
          ) : (
            <>
              <Columns label="MRR at the end of the month" data={r.mrr.months.map((m) => ({ label: monthName(m.month), value: m.mrr }))} format={(v) => money(v, c)} />
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 print:grid-cols-4">
                <Tile label="New subscriptions" value={num(r.mrr.new_subscribers, false)} />
                <Tile label="Stopped paying" value={num(r.mrr.lost_subscribers, false)} />
                <Tile label="Lost in an average month" value={r.mrr.monthly_churn === null ? "–" : `${r.mrr.monthly_churn}%`} help="of the subscriptions at its start" />
                <Tile label="Still paying at the end" value={pc(r.mrr.still_paying)} help="of the subscriptions at the start of the period" />
              </div>
              <Table head={["How MRR moved over the period", "Change a month"]} rows={r.mrr.changes.map((x) => [CHANGES[x.kind], `${x.amount > 0 ? "+" : ""}${money(x.amount, c)}`])} />
              <Table
                head={["End of month", "MRR", "Subscriptions"]}
                rows={r.mrr.months.map((m) => [monthName(m.month), m.mrr === null ? "Too few to show" : money(m.mrr, c), num(m.subscribers, false)])}
                foot={r.mrr.assumed_monthly > 0 ? `For ${num(r.mrr.assumed_monthly, false)} subscriptions the billing interval isn't known. They count as monthly.` : undefined}
              />
            </>
          )}
        </Block>
      )}

      {has("retention") && (
        <Block title="How long customers stay" intro="Subscriptions still paying some months after they started. Only the ones old enough count, also from before the period.">
          {!r.retention?.length ? (
            <p className="text-sm text-zinc-500">Not enough subscriptions that are old enough.</p>
          ) : (
            <Table
              head={["Channel", "After 3 months", "After 6 months", "After 12 months"]}
              rows={r.retention.map((x) => [
                x.name,
                ...(["3", "6", "12"] as const).map((k) => {
                  const v = x.after[k];
                  return v ? (
                    <>
                      {v.share}% <span className="text-xs text-zinc-500">of {num(v.of, false)}</span>
                    </>
                  ) : (
                    <span className="text-zinc-400">–</span>
                  );
                }),
              ])}
              foot={`Channels with fewer than ${MIN_CUSTOMERS} subscriptions that are old enough aren't shown.`}
            />
          )}
        </Block>
      )}

      {r.customers && (
        <Block title="Refunds, and what the business depends on">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 print:grid-cols-3">
            <Tile
              label="Refunds"
              value={pc(r.customers.refund_share)}
              help={r.customers.refunds === null ? "of the money paid. The amount is from too few customers to show." : `of the money paid: ${money(r.customers.refunds, c)} in ${num(r.customers.refund_payments, false)} refunds`}
            />
            <Tile label="Biggest channel" value={pc(r.customers.biggest_channel?.share ?? null)} help={r.customers.biggest_channel ? `of revenue: ${r.customers.biggest_channel.name}` : undefined} />
            <Tile label="Biggest customer" value={pc(r.customers.biggest)} help="of revenue" />
            <Tile label="5 biggest customers" value={pc(r.customers.top5)} help="of revenue, together" />
            <Tile label="10 biggest customers" value={pc(r.customers.top10)} help="of revenue, together" />
          </div>
          <p className="max-w-3xl text-xs text-zinc-500 dark:text-zinc-400">Payments with the same customer number or the same email address count as one customer. One company that pays under several addresses can count as several.</p>
        </Block>
      )}

      {r.traffic && (
        <Block title="Traffic" intro="Counted by OpenRev's script on the website. No outside service confirms it.">
          <Columns label="Visitors" data={r.traffic.months.map((m) => ({ label: monthName(m.month), value: m.visitors }))} format={(v) => num(v, false)} />
          <Table head={["Month", "Visitors", "Visits", "Pageviews"]} rows={r.traffic.months.map((m) => [monthName(m.month), num(m.visitors, false), num(m.visits, false), num(m.pageviews, false)])} />
          <Table
            head={["Channel", "Visitors"]}
            rows={r.traffic.channels.map((x) => [x.name, num(x.visitors, false)])}
            foot={r.traffic.imported ? `${r.traffic.imported}% of the visits were imported from another analytics tool.` : undefined}
          />
        </Block>
      )}

      <Block
        title="Compare with the payment provider"
        intro="Payments minus refunds, in the provider's own currency. Ask the seller to open the provider's dashboard in front of you, choose the same months, and compare. This is the check that counts most."
      >
        {r.providers.map((p) => (
          <div key={p.provider + p.currency}>
            <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              {p.name} · {p.currency}
              {p.check ? p.check.mode === "test" ? <Badge color="amber">Test mode</Badge> : <Badge color="green">Looked up</Badge> : <Badge>Not looked up</Badge>}
            </h3>
            {p.check && (
              <p className="mt-1 mb-2 text-sm text-zinc-600 dark:text-zinc-400">
                {num(p.check.found, false)} payments and refunds found again.{" "}
                {p.check.different > 0 && <>{num(p.check.different, false)} have another amount or date at the provider. </>}
                {p.check.missing > 0 && <>{num(p.check.missing, false)} are at the provider but not in OpenRev, so this report leaves them out. </>}
                {p.check.mode === "unknown" && "The key doesn't tell if it is for real or for test payments. "}
              </p>
            )}
            <ProviderTable months={p.months} currency={p.currency} />
          </div>
        ))}
        {r.small_providers && (
          <div>
            <h3 className="text-sm font-semibold">Smaller ones together, in {c}</h3>
            <p className="mt-1 mb-2 text-sm text-zinc-600 dark:text-zinc-400">
              {r.small_providers.names.join(", ")}. Fewer than {MIN_CUSTOMERS} customers paid each of these ways.
            </p>
            <ProviderTable months={r.small_providers.months} currency={c} />
          </div>
        )}
        {r.left_out_providers.length > 0 && (
          <p className="text-sm text-zinc-700 dark:text-zinc-300">
            <strong>Not in this report: {r.left_out_providers.join(", ")}.</strong> Fewer than {MIN_CUSTOMERS} customers paid this way, and the numbers would point at them. Their money is left out of every number here. Ask the seller
            how much it is.
          </p>
        )}
        {r.providers.some((p) => p.months.some((m) => m.from !== m.to)) && (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Months are put together where one of the ways to pay had fewer than {MIN_CUSTOMERS} customers.
          </p>
        )}
      </Block>

      <Block title="What this report can't prove">
        <Points
          items={[
            <>
              <strong>That nobody changed the data before the report was made.</strong> The seller runs this copy of OpenRev. Someone who does could change its database or its code, and this page has no way to show it. That is true for
              “found again at the provider” too: it is what the seller's copy says it found.
            </>,
            <>
              <strong>That the channels are right.</strong> Only the website's script saw them. No provider can confirm them.
            </>,
            <>
              <strong>That the payments are from independent customers.</strong> A payment by the seller or a friend looks like any other.
            </>,
            <>
              <strong>Profit.</strong> The report knows nothing about costs, the provider's fees, taxes or payouts, and nothing about payments made outside the providers above.
            </>,
          ]}
        />
      </Block>

      <Block title="What to still ask the seller for">
        <Points
          items={[
            "A look at the payment provider's own dashboard, live on a call or with a read-only login, for the months above.",
            "Bank statements that show the provider's payouts.",
            "Tax returns or accounts for the same period.",
            "A viewer's login to this OpenRev, and to the tools behind the channels: Google Search Console, the ad accounts, the email tool.",
            ...((r.customers?.biggest ?? 0) >= 10 ? ["Who the biggest customers are, and their contracts, once you both signed a confidentiality agreement."] : []),
            ...(r.left_out.length ? [`Why these parts were left out: ${r.left_out.map((s) => SECTION_LABELS[s].label.toLowerCase()).join(", ")}.`] : []),
          ]}
        />
      </Block>

      <Block title="Fingerprint" intro="A short code worked out from the exact numbers. Change one digit and it's a different code. Your link carries it after the #, so keep the link as you first got it.">
        <div className="space-y-3 text-sm">
          <p className={cx("font-medium", seal === "same" && "text-money-700 dark:text-money-400", seal === "changed" && "text-red-700 dark:text-red-400")}>
            {seal === "same" && "✓ The numbers are the ones this link was made for."}
            {seal === "changed" && "✕ The numbers aren't the ones this link was made for."}
            {seal === "no-link" && "This address has no fingerprint, so there's nothing to compare with. Ask the seller for the whole link."}
            {seal === "no-crypto" && "Your browser can't work out the fingerprint here, because this address doesn't use https. Download the data and compare its SHA-256 with the code in the link."}
          </p>
          {hash && <p className="font-mono text-xs break-all text-zinc-600 dark:text-zinc-400">{hash}</p>}
          <p className="max-w-3xl text-xs text-zinc-500 dark:text-zinc-400">
            It shows that the numbers are the same as when you got the link. It doesn't show that they are true, or when they were made. To check it without this page, download the data and work out the file's SHA-256 with any tool.
          </p>
          <p className="hidden text-xs print:block">This is a printout, and anyone can change a PDF. The link shows whether these are the numbers it was made for.</p>
          <div className="flex flex-wrap gap-2 print:hidden">
            <Button size="sm" onClick={() => download(`openrev-report-${r.site.domain}-${r.period.from}-${r.period.to}.json`, data)}>
              <Download className="h-4 w-4" /> Download the data
            </Button>
            {hash && <CopyButton text={hash} label="Copy fingerprint" />}
            <Button size="sm" onClick={() => window.print()}>
              <Printer className="h-4 w-4" /> Print or save as PDF
            </Button>
          </div>
        </div>
      </Block>
    </article>
  );
}

/** A share as a tint of one colour: darker is more. The number is always there too. */
function Tint({ value }: { value: number | undefined }) {
  if (value === undefined) return <span className="text-zinc-400">–</span>;
  return (
    <span className="inline-block min-w-12 rounded px-1.5 py-0.5 print:[print-color-adjust:exact]" style={{ background: `color-mix(in srgb, var(--color-brand-500) ${Math.round(6 + value * 0.34)}%, transparent)` }}>
      {value}%
    </span>
  );
}
