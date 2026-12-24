import { Download, Printer } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { MIN_CUSTOMERS, type Evidence, type MrrSection, type ProviderCheck, type ProviderMonths, type ReportSection, type RevenueRow, type SellerReport } from "../../server/lib/seller-report";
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
  checked: {
    label: "Found again at the provider",
    text: "When the report was made, OpenRev asked the payment provider and got the same payment: the same amount in the provider's currency, a date within 3 days, and the same customer and subscription where both have them.",
  },
  imported: { label: "Read from the provider", text: "OpenRev read it from the provider's list earlier. Not found again for this report." },
  signed: { label: "Came with the provider's signature", text: "The provider's message was signed when it came in. Not found again for this report. The seller has the secret for that signature, and it doesn't show whether the payment was a test." },
  address: { label: "Sent to a secret address", text: "It came to an address only the provider should know, without a signature. Whoever has the address can send one too." },
  owner: { label: "Sent by the seller's own systems", text: "The seller's own shop or server reported it, or it's a test payment that OpenRev was set to count. No payment provider stands behind it here." },
  unknown: { label: "Not known", text: "OpenRev can't tell how it came in, or whether it's from the provider's test mode." },
  test: { label: "Test payments", text: "The provider was in test mode: no real money moved." },
};

const ATTRIBUTION: Record<string, string> = {
  first_touch: "the first visit before the payment",
  last_touch: "the last visit before the payment",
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

const STATES: Record<ProviderCheck["state"], string> = {
  done: "the payments OpenRev can import were read",
  unfinished: "its payments weren't read to the end",
  unsupported: "it can't list its payments, so it wasn't asked",
  no_key: "there was no API key, so it wasn't asked",
  unreadable: "its settings couldn't be read, so it wasn't asked",
};
const names = (list: ProviderCheck[]) => [...new Set(list.map((x) => x.name))].join(", ");
const when = (iso: string) => `${new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

/** A share rounded down to tens. */
const tensOf = (v: number | null) => (v === null ? "–" : v === 100 ? "100%" : v === 0 ? "under 10%" : `${v}%+`);
/** `some`: there is something there, so 0 means less than 1. */
const pc = (v: number | null, some = false) => (v === null ? "–" : v === 0 && some ? "<1%" : `${v}%`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayName = (d: string) => `${Number(d.slice(8, 10))} ${monthName(d.slice(0, 7))}`;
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
                <th key={i} className={cx("px-2 py-2 align-bottom font-medium print:px-1 first:pl-0 last:pr-0", i ? "text-right" : "text-left")}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r} className="border-b border-zinc-100 last:border-0 dark:border-zinc-800 print:break-inside-avoid">
                {row.map((cell, i) => (
                  <td key={i} className={cx("px-2 py-2 print:px-1 print:py-1 first:pl-0 last:pr-0", i ? "tabular text-right whitespace-nowrap" : "min-w-32 text-left break-words print:min-w-0")}>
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

/** How many months a group of them has. */
const monthCount = (from: string, to: string) => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;

/** Columns over time, in one colour. Every value is also in the table below, so only the top of the scale is labelled. */
function Columns({ data, format, label }: { data: { label: string; value: number | null }[]; format: (v: number) => string; label: string }) {
  const max = Math.max(...data.map((d) => d.value ?? 0));
  if (max <= 0 || data.length < 2) return null;
  const every = Math.ceil(data.length / 4);
  const gap = data.length > 40 ? "" : "gap-0.5";
  return (
    <figure className="print:break-inside-avoid" aria-label={label}>
      <figcaption className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
        {label}, highest {format(max)}
      </figcaption>
      <div className={cx("flex h-44 items-end border-t border-b border-t-zinc-100 border-b-zinc-300 dark:border-t-zinc-800 dark:border-b-zinc-600", gap)}>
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
      <div className={cx("mt-1 flex text-[11px] text-zinc-500 dark:text-zinc-400", gap)} aria-hidden="true">
        {data.map((d, i) => (
          <div key={d.label} className="relative h-4 min-w-0 flex-1">
            {i % every === 0 && <span className={cx("absolute whitespace-nowrap", i >= data.length - data.length / 5 ? "right-0" : "left-0")}>{d.label}</span>}
          </div>
        ))}
      </div>
    </figure>
  );
}

/** A month's rounded amount. 0 can be a small one, or nearly all given back. */
const monthly = (v: number, payments: number, currency: string) => (v === 0 && payments ? `about ${money(0, currency)}` : money(v, currency));

function ProviderTable({ of, currency }: { of: ProviderMonths; currency: string }) {
  return (
    <Table
      head={["Month", "Payments minus refunds", "Payments"]}
      rows={[
        [<strong>Whole period, exact</strong>, <strong>{money(of.total, currency, { cents: true })}</strong>, <strong>{num(of.months.reduce((a, m) => a + m.payments, 0), false)}</strong>],
        ...of.months.map((m) => [span(m.from, m.to), monthly(m.amount, m.payments, currency), num(m.payments, false)]),
      ]}
      foot={`Months are rounded to ${money(of.rounded_to, currency)}.`}
    />
  );
}

/** A share as a bar behind the number. `few`: there is something there, so 0 is less than 1. */
function Bar({ value, few }: { value: number | null; few?: boolean }) {
  return (
    <span className="inline-flex items-center justify-end gap-2">
      <span className="hidden h-2 w-24 overflow-hidden rounded-full bg-zinc-100 sm:block dark:bg-zinc-800 print:block print:[print-color-adjust:exact]">
        <span className="block h-full rounded-full bg-brand-500 print:[print-color-adjust:exact]" style={{ width: `${Math.min(100, Math.max(0, value ?? 0))}%` }} />
      </span>
      <span className="w-10">{pc(value, few)}</span>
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

const ROUND_NOTE = (amount: string) => `Rounded to ${amount}, and customers down to fives. Exact numbers side by side could give one payment away.`;
const SMALL_NOTE = `Rows with fewer than ${MIN_CUSTOMERS} customers are put together, so that no number points at one customer.`;

function RevenueTable({ first, rows, currency, checked, step }: { first: string; rows: (RevenueRow & { channel?: string })[]; currency: string; checked: boolean; step: number }) {
  const small = rows.some((r) => r.small);
  return (
    <Table
      head={[first, "Revenue", "Share", "Customers", ...(checked ? ["Found again"] : [])]}
      rows={rows.map((r) => [
        <>
          {r.name}
          {r.channel && r.channel !== r.name && <span className="block text-xs text-zinc-500 dark:text-zinc-400">{r.channel}</span>}
        </>,
        r.revenue === 0 ? `under ${money(step, currency)}` : money(r.revenue, currency),
        <Bar value={r.share} few />,
        `${num(r.customers, false)}+`,
        ...(checked ? [tensOf(r.checked)] : []),
      ])}
      foot={`${ROUND_NOTE(money(step, currency))}${small ? ` ${SMALL_NOTE}` : ""}`}
    />
  );
}

/** Whether the data is the one the link was made for. The fingerprint is the part of the address after the #. */
type Seal = "same" | "changed" | "cut" | "no-link" | "no-crypto";
function useSeal(data: string, expected: string | null): { hash: string | null; seal: Seal | null } {
  const [state, setState] = useState<{ hash: string | null; seal: Seal | null }>({ hash: null, seal: null });
  useEffect(() => {
    // Browsers only offer this on https (and localhost).
    if (!globalThis.crypto?.subtle) return setState({ hash: null, seal: "no-crypto" });
    let alive = true;
    void crypto.subtle.digest("SHA-256", new TextEncoder().encode(data)).then((digest) => {
      const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      if (alive) setState({ hash, seal: !expected ? "no-link" : hash === expected ? "same" : /^[0-9a-f]{64}$/.test(expected) ? "changed" : "cut" });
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

/** `data` is the frozen text, byte for byte. `expected` is what the reader's link has after the #, if anything. */
export function SellerReportView({ data, expected }: { data: string; expected: string | null }) {
  const r = JSON.parse(data) as SellerReport;
  const { hash, seal } = useSeal(data, expected);
  const c = r.currency;
  const has = (s: ReportSection) => r.sections.includes(s);
  const anyChecked = r.checks.some((x) => x.state === "done");
  const incomplete = r.checks.filter((x) => x.state !== "done");
  const gap = r.checks.some((x) => x.missing_before > 0);
  const modeUnknown = r.checks.filter((x) => x.mode === "unknown");
  const checkedShare = r.evidence.find((e) => e.kind === "checked")?.share ?? 0;
  const test = r.evidence.find((e) => e.kind === "test");
  const madeText = when(r.made_at);
  const merged = r.months.some((m) => m.from !== m.to);
  const channelNames = [...new Set((r.channels ?? []).filter((x) => !x.small).map((x) => x.name))];
  const monthChannels = channelNames.filter((n) => r.months.some((m) => m.channels?.some((x) => x.name === n)));

  return (
    <article className="space-y-5 print:space-y-6">
      {seal === "changed" && (
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200">
          <strong>These numbers aren't the ones this link was made for.</strong> The fingerprint in the link doesn't match the data. Somebody changed the report or the link. Don't rely on it before the seller explains.
        </div>
      )}
      {(seal === "cut" || seal === "no-link") && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>Part of this link is missing.</strong> It should end with # and a code of 64 letters and digits. Without it, this page can't tell whether the numbers are still the ones the seller sent. Ask for the whole link.
        </div>
      )}
      {!!test && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>{test.share || "Less than 1"}% of the money in this report is from test payments.</strong> No real money moved for those.
        </div>
      )}

      {r.counts_tests && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>This OpenRev counts test payments as revenue.</strong> The seller turned that on. Tests that were found again are listed as test payments below. Others can be among “{EVIDENCE_TEXT.owner.label}”.
        </div>
      )}
      {!r.counts_tests && r.maybe_tests && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>This report may include test payments.</strong> Some payments carry a payment provider's name, but only the seller's word stands behind them. The seller's own systems sent them, or they are tests that OpenRev was set to count at the time. See “{EVIDENCE_TEXT.owner.label}” below.
        </div>
      )}
      {(modeUnknown.length > 0 || incomplete.length > 0) && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>Not everything could be compared with the providers.</strong>
          {incomplete.length > 0 && ` Not read, or not to the end: ${names(incomplete)}.`}
          {modeUnknown.length > 0 && ` OpenRev can't tell real payments from tests at: ${names(modeUnknown)}.`} More under “What was asked at the providers”.
        </div>
      )}

      {gap && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>Older payments are missing.</strong> A provider lists payments from before this period that OpenRev doesn't have. Customers and subscriptions that look new may be old ones, and growth may look faster than it was.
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
          <Tile label="Revenue after refunds" value={money(r.total.revenue, c)} help={r.counts_tests ? "Includes test payments" : r.maybe_tests ? "May include test payments" : undefined} />
          <Tile label="Paying customers" value={num(r.total.customers, false)} help={gap ? "Which ones are new isn't known" : `${num(r.total.new_customers, false)} new, as far as OpenRev knows`} />
          <Tile label="Found again at the provider" value={anyChecked ? `${checkedShare}%` : "Not checked"} help={anyChecked ? "of the money paid" : undefined} />
          <Tile label="Linked to a visit" value={pc(r.traced.linked)} help="of the money paid" />
        </div>
        <p className="mt-4 max-w-3xl text-xs text-zinc-500 dark:text-zinc-400">
          Revenue is what customers paid, with taxes and the provider's fees still in it, minus refunds. Payments in other currencies are converted to {c} at a rate from the day OpenRev stored them, which can be later
          than the payment, and only roughly checked. OpenRev's payments start in {monthName(r.stored_since)}. Months follow the time zone {r.timezone}.{r.total.unknown_payments > 0 && ` ${num(r.total.unknown_payments, false)} payments don't say who paid, so they aren't in any number of customers.`}
        </p>
      </header>

      <Block title="What stands behind these numbers" intro="Shares of the money paid in the period, before refunds. From the strongest evidence to the weakest.">
        <Table
          head={["", "Share"]}
          rows={r.evidence.map((e) => [
            <>
              <span className="font-medium">{EVIDENCE_TEXT[e.kind].label}</span>
              <span className="block max-w-xl text-xs text-zinc-500 dark:text-zinc-400">{EVIDENCE_TEXT[e.kind].text}</span>
            </>,
            <Bar value={e.share} few />,
          ])}
        />
        <div>
          <h3 className="text-sm font-semibold">What was asked at the providers</h3>
          {!r.checks.length ? (
            <p className="mt-1 max-w-3xl text-sm text-zinc-600 dark:text-zinc-400">Nothing. No payment provider was connected when the report was made.</p>
          ) : (
            <ul className="mt-1 max-w-3xl space-y-1.5 text-sm text-zinc-600 dark:text-zinc-400">
              {r.checks.map((x, i) => (
                <li key={i} className="print:break-inside-avoid">
                  <span className="font-medium text-zinc-800 dark:text-zinc-200">
                    {x.name}
                    {x.account && `, account “${x.account}”`}
                  </span>
                  : {STATES[x.state]}
                  {x.state === "done" && x.at && ` on ${when(x.at)}`}.{x.mode === "test" && " It's in test mode, so its payments aren't real money."}
                  {x.mode === "unknown" && " OpenRev can't tell whether its payments are real or tests."}
                  {x.state === "done" && x.filtered && " The seller's settings leave some of its products or stores out."}
                  {x.state === "done" && x.provider === "stripe" && " Those are payments made with Stripe Checkout, subscription invoices and refunds. Others can't be found again this way."}
                  {!!x.not_found && ` ${num(x.not_found, false)} payments and refunds in OpenRev weren't in what it listed. Ask the seller why.`}
                  {x.missing_before > 0 && ` ${num(x.missing_before, false)} payments from before the period are there but not in OpenRev.`}
                  {x.missing > 0 && ` ${num(x.missing, false)} payments and refunds from the period are there but not in OpenRev, so this report leaves them out${x.missing_refunds ? `. ${num(x.missing_refunds, false)} of them are refunds, so revenue may be lower than shown` : ""}.`}
                  {x.different > 0 && ` ${num(x.different, false)} aren't the same there as in OpenRev.`}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h3 className="text-sm font-semibold">Which channel brought the money</h3>
          <p className="mt-1 max-w-3xl text-sm text-zinc-600 dark:text-zinc-400">
            A payment provider knows who paid, not where they came from. OpenRev's own script saw that on the website, and credits {ATTRIBUTION[r.attribution] ?? "one visit"}. {pc(r.traced.linked)} of the money is linked to a
            visit
            {!!r.traced.deleted && <>, {r.traced.deleted}% to a visit that was deleted since</>}
            {!!r.traced.before && <>, {r.traced.before}% is from before OpenRev saw its first visit, or renews a subscription from then</>}
            {!!r.traced.elsewhere && <>, {r.traced.elsewhere}% was sold elsewhere, like by invoice</>}
            {!!r.traced.by_hand && <>, for {r.traced.by_hand}% the seller set the source by hand, which is a row of its own in the tables below</>}
            {!!r.traced.not_checked && <>, for {r.traced.not_checked}% OpenRev hasn't looked for a reason yet</>}
            {!!r.traced.unlinked && <>, and {r.traced.unlinked}% has no visit</>}.{!!(r.traced.before || r.traced.elsewhere || r.traced.by_hand) && r.traced.of_traceable !== null && <> The script linked {r.traced.of_traceable}% of what it could have.</>}
            {r.traced.at_provider !== null && <> Of the linked money that was found again, {r.traced.at_provider}% also has the same visitor id stored at the provider now.</>}
          </p>
        </div>
      </Block>

      <Block title="Revenue by month">
        <Columns label={merged ? "Revenue after refunds, a month on average where months are together" : "Revenue after refunds"} data={r.months.map((m) => ({ label: span(m.from, m.to), value: Math.round(m.revenue / monthCount(m.from, m.to)) }))} format={(v) => money(v, c)} />
        <Table
          head={["Month", "Revenue", "Customers", "Payments", ...(anyChecked ? ["Found again"] : [])]}
          rows={r.months.map((m) => [span(m.from, m.to), monthly(m.revenue, m.payments, c), num(m.customers, false), num(m.payments, false), ...(anyChecked ? [tensOf(m.checked)] : [])])}
          foot={`Rounded to ${money(r.months_rounded_to, c)}, so that two months don't simply give away what one customer paid. The whole period is exactly ${money(r.total.revenue, c, { cents: true })}.${merged ? ` Months with fewer than ${MIN_CUSTOMERS} customers are put together with the ones next to them.` : ""}`}
        />
      </Block>

      {r.channels && (
        <Block title="Revenue by channel">
          <RevenueTable first="Channel" rows={r.channels} currency={c} checked={anyChecked} step={r.rounded_to} />
          {monthChannels.length > 1 && (
            <div>
              <h3 className="mb-2 text-sm font-semibold">Share of each month</h3>
              <Table
                head={["Month", ...monthChannels, "Rest"]}
                rows={r.months.map((m) => {
                  const of = (n: string) => m.channels?.find((x) => x.name === n)?.share;
                  const rest = m.channels?.filter((x) => !monthChannels.includes(x.name)).reduce((a, x) => a + x.share, 0);
                  return [<span className="whitespace-nowrap">{span(m.from, m.to)}</span>, ...[...monthChannels.map(of), rest || undefined].map((v, i) => <Tint key={i} value={v} />)];
                })}
                foot={`In whole percents. A channel with fewer than ${MIN_CUSTOMERS} customers in a month is in “Rest”.`}
              />
            </div>
          )}
        </Block>
      )}

      {r.sources && r.sources.length > 0 && (
        <Block title="Revenue by source" intro="Inside each channel: the website, app or campaign source that sent the customer.">
          <RevenueTable first="Source" rows={r.sources} currency={c} checked={anyChecked} step={r.rounded_to} />
        </Block>
      )}

      {r.campaigns && (
        <Block title="Revenue by campaign" intro="From the campaign name (utm_campaign) in the links people followed.">
          <RevenueTable first="Campaign" rows={r.campaigns} currency={c} checked={anyChecked} step={r.rounded_to} />
        </Block>
      )}

      {has("mrr") && (
        <Block title="Monthly recurring revenue (MRR)" intro="What active subscriptions bring in a month, at the end of each month. OpenRev works it out from the payments above and the subscription stored with each. A renewal may be up to 7 days late, a yearly plan counts until its year ends, and refunds don't lower MRR.">
          {!r.mrr ? (
            <p className="text-sm text-zinc-500">OpenRev has no subscriptions stored. Some providers don't tell which payments belong to one.</p>
          ) : (
            <>
              <Columns label="MRR at the end of the month" data={r.mrr.months.map((m) => ({ label: monthName(m.month), value: m.mrr }))} format={(v) => money(v, c)} />
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 print:grid-cols-4">
                <Tile label="New subscriptions" value={num(r.mrr.new_subscribers, false)} help={gap ? "Some may be older: see the top" : undefined} />
                <Tile label="Stopped paying" value={num(r.mrr.lost_subscribers, false)} />
                <Tile label="Lost in an average month" value={r.mrr.monthly_churn === null ? "–" : `${r.mrr.monthly_churn}%`} help="of the subscriptions at its start" />
                <Tile label="Still paying at the end" value={pc(r.mrr.still_paying)} help="of the subscriptions at the start of the period" />
              </div>
              {r.mrr.changes.length > 0 ? (
                <Table foot={r.mrr.changes_left_out ? `Other changes came from fewer than ${MIN_CUSTOMERS} customers and aren't shown.` : undefined} head={["How MRR moved over the period", "Change in MRR"]} rows={r.mrr.changes.map((x) => [CHANGES[x.kind], `${x.amount > 0 ? "+" : ""}${money(x.amount, c)}`])} />
              ) : (
                r.mrr.changes_left_out && <p className="text-sm text-zinc-500">How MRR moved isn't shown: it would point at fewer than {MIN_CUSTOMERS} customers.</p>
              )}
              <Table
                head={["End of month", "MRR", "Subscriptions"]}
                rows={r.mrr.months.map((m) => [monthName(m.month), m.mrr === null ? "Too few to show" : money(m.mrr, c), num(m.subscribers, false)])}
                foot={
                  <>
                    Amounts are rounded to {money(r.mrr.rounded_to, c)}.{r.mrr.assumed_monthly > 0 && ` For ${num(r.mrr.assumed_monthly, false)} subscriptions the billing interval isn't known. They count as monthly.`}
                  </>
                }
              />
            </>
          )}
        </Block>
      )}

      {has("retention") && (
        <Block title="How long customers stay" intro="Subscriptions that went on 3, 6 and 12 months after they started. A yearly plan counts as going on until its year ends, even if it was cancelled. Only subscriptions that are old enough count, also ones from before the period.">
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
              foot={`Counts subscriptions. Channels where fewer than ${MIN_CUSTOMERS} customers have one that is old enough aren't shown.`}
            />
          )}
        </Block>
      )}

      {r.customers && (
        <Block title="Refunds, and what the business depends on">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 print:grid-cols-3">
            <Tile
              label="Refunds"
              value={pc(r.customers.refund_share, !!r.customers.refund_payments)}
              help={r.customers.refunds === null ? `Some, from fewer than ${MIN_CUSTOMERS} customers: too few to show.` : `of the money paid: ${money(r.customers.refunds, c)} in ${num(r.customers.refund_payments ?? 0, false)} refunds`}
            />
            <Tile label="Biggest channel" value={pc(r.customers.biggest_channel?.share ?? null)} help={r.customers.biggest_channel ? `of revenue: ${r.customers.biggest_channel.name ?? `one with fewer than ${MIN_CUSTOMERS} customers, so not named`}` : undefined} />
            <Tile label="Biggest customer" value={pc(r.customers.biggest, true)} help="of revenue" />
            <Tile label="5 biggest customers" value={pc(r.customers.top5, true)} help="of revenue, together" />
            <Tile label="10 biggest customers" value={pc(r.customers.top10, true)} help="of revenue, together" />
          </div>
          <p className="max-w-3xl text-xs text-zinc-500 dark:text-zinc-400">Payments with the same customer number or the same email address count as one customer. One company that pays under several addresses can count as several.</p>
        </Block>
      )}

      {r.traffic && (
        <Block title="Traffic" intro={`${r.traffic.imported === 100 ? "Imported from another analytics tool." : r.traffic.imported !== 0 ? "Counted by OpenRev's script on the website, and partly imported from another analytics tool." : "Counted by OpenRev's script on the website."} No outside service confirms it. Without cookies, and in imported data, the same person counts again on another day, so visitors can be too high.${r.traffic.estimated ? " Visitors are an estimate, usually within 1%. Visits and pageviews are exact." : ""}`}>
          {(r.traffic.since_day || r.traffic.since) && (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              OpenRev has no visits from before {r.traffic.since_day ? dayName(r.traffic.since_day) : monthName(r.traffic.since!)}: its script wasn't there yet, old visits were deleted, or nobody came. {r.traffic.since_day ? "All numbers here count from that day on." : "That month may not be complete."}
            </p>
          )}
          <Columns label={r.traffic.estimated ? "Visitors (about)" : "Visitors"} data={r.traffic.months.map((m) => ({ label: monthName(m.month), value: m.visitors }))} format={(v) => num(v, false)} />
          <Table head={["Month", r.traffic.estimated ? "Visitors (about)" : "Visitors", "Visits", "Pageviews"]} rows={r.traffic.months.map((m) => [monthName(m.month), num(m.visitors, false), num(m.visits, false), num(m.pageviews, false)])} />
          <Table
            head={["Channel", r.traffic.estimated ? "Visitors (about)" : "Visitors"]}
            rows={r.traffic.channels.map((x) => [x.name, num(x.visitors, false)])}
            foot={r.traffic.imported ? `${pc(r.traffic.imported, true)} of the visits were imported.` : undefined}
          />
        </Block>
      )}

      <Block
        title="Compare with the payment provider"
        intro="Payments minus refunds, in the provider's own currency. Ask the seller to open the provider's dashboard in front of you, choose the same period, and compare the total. This is the check that counts most."
      >
        {r.providers.map((p) => (
          <div key={p.provider + p.currency}>
            <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              {p.name} · {p.currency}
            </h3>
            <p className="mt-1 mb-2 text-sm text-zinc-600 dark:text-zinc-400">{p.found ? `${num(p.found, false)} payments and refunds found again.` : "None of its payments were found again."}</p>
            <ProviderTable of={p} currency={p.currency} />
          </div>
        ))}
        {r.small_providers && (
          <div>
            <h3 className="text-sm font-semibold">Smaller ones together, in {c}</h3>
            <p className="mt-1 mb-2 text-sm text-zinc-600 dark:text-zinc-400">
              {r.small_providers.names.join(", ")}. Fewer than {MIN_CUSTOMERS} customers paid each of these ways.
            </p>
            <ProviderTable of={r.small_providers} currency={c} />
          </div>
        )}
        {r.left_out_providers.length > 0 && (
          <p className="text-sm text-zinc-700 dark:text-zinc-300">
            <strong>Not in this report: {r.left_out_providers.map((x) => x.name).join(", ")}.</strong>{" "}
            {r.left_out_providers.some((x) => x.reason === "anonymous")
              ? `Payments that don't say who paid came this way, so OpenRev can't tell whether it was at least ${MIN_CUSTOMERS} customers.`
              : `Fewer than ${MIN_CUSTOMERS} customers paid this way, and the numbers would point at them.`}{" "}
            Their money is left out of every number here, and it can be a lot. Ask the seller how much it is.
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
            ...(r.left_out.length ? [`Why these parts were left out: ${r.left_out.map((s) => (s === "mrr" ? "MRR" : SECTION_LABELS[s].label.toLowerCase())).join(", ")}.`] : []),
          ]}
        />
      </Block>

      <Block title="Fingerprint" intro="A short code worked out from the exact numbers. Change one digit and it's a different code. Your link carries it after the #, so keep the link as you first got it.">
        <div className="space-y-3 text-sm">
          <p className={cx("font-medium", seal === "same" && "text-money-700 dark:text-money-400", seal === "changed" && "text-red-700 dark:text-red-400")}>
            {seal === "same" && "✓ The numbers are the ones this link was made for."}
            {seal === "cut" && "The code in this address isn't whole, so there's nothing to compare with. Ask the seller for the whole link."}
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
    <span className="inline-block min-w-12 rounded print:min-w-0 px-1.5 py-0.5 print:[print-color-adjust:exact]" style={{ background: `color-mix(in srgb, var(--color-brand-500) ${Math.round(6 + value * 0.34)}%, transparent)` }}>
      {value}%
    </span>
  );
}
