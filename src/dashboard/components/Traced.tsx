import { useState } from "react";
import { Link } from "wouter";
import { checkoutCode, checkoutFor, FRAMEWORKS, type Framework } from "../../shared/checkout";
import { traceReason } from "../../shared/trace-reasons";
import { useApi, useLocalStorage } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import { Card, CodeBlock, Modal } from "./ui";

interface Sales {
  revenue: number;
  payments: number;
}
interface Share extends Sales {
  traced_revenue: number;
  rate: number | null;
}
interface TracedReport extends Share {
  currency: string;
  first_payments: Share;
  renewals: Share;
  reasons: ({ reason: string; provider: string } & Sales)[];
  left_out: { before_openrev: Sales; outside_website: Sales; not_checked: Sales };
}

/** "Revenue traced" of the period, for members who see revenue. It doesn't follow filters. */
function useTraced() {
  const { statsBase, isPublic, canSeeRevenue } = useSite();
  const [q] = useDashQuery();
  return useApi<TracedReport>(!isPublic && canSeeRevenue && statsBase ? `${statsBase}/traced?${toSearch({ ...q, filters: [] })}` : null).data;
}

/** Rounded down, so that it only says 100% when nothing is missing. */
function tracedPct(rate: number) {
  return `${rate >= 0.99 && rate < 1 ? Math.floor(rate * 1000) / 10 : Math.floor(rate * 100)}%`;
}

const sales = (n: number) => `${num(n, false)} ${n === 1 ? "sale" : "sales"}`;

/** One line under the Dashboard's numbers. */
export function TracedLine() {
  const t = useTraced();
  if (!t || t.rate === null) return null;
  const missing = t.revenue - t.traced_revenue;
  return (
    <p className="mt-1 px-4 pb-1 text-xs text-zinc-500">
      <Link href="/revenue" className="font-medium text-zinc-700 hover:underline dark:text-zinc-300">
        Revenue traced: {tracedPct(t.rate)}
      </Link>
      {missing > 0 && (
        <>
          {" · "}
          {money(missing, t.currency)} has no source.{" "}
          <Link href="/revenue" className="text-brand-600 hover:underline dark:text-brand-400">
            See why
          </Link>
        </>
      )}
    </p>
  );
}

/** What the percentage is made of, on the Revenue page. */
export function TracedCard() {
  const t = useTraced();
  const [open, setOpen] = useState<{ reason: string; provider: string } | null>(null);
  if (!t) return null;
  const left = [
    { label: "From before OpenRev", ...t.left_out.before_openrev },
    { label: "Not sold on your website", ...t.left_out.outside_website },
    { label: "Not checked yet", ...t.left_out.not_checked },
  ].filter((x) => x.payments > 0);
  if (!t.payments && !left.length) return null;
  const part = (label: string, s: Share) =>
    s.rate !== null && (
      <div>
        <dt className="text-xs text-zinc-500">{label}</dt>
        <dd className="text-sm">
          <span className="font-medium tabular">{tracedPct(s.rate)}</span> <span className="text-zinc-500">of {money(s.revenue, t.currency)}</span>
        </dd>
      </div>
    );
  return (
    <Card className="p-4">
      <h3 className="text-sm font-semibold">Revenue traced</h3>
      <p className="text-xs text-zinc-500">How much of your revenue OpenRev credits to a visit. Filters don't change it.</p>
      {t.rate !== null && (
        <>
          <div className="mt-3 flex flex-wrap items-end gap-x-8 gap-y-3">
            <div className="text-3xl font-semibold tabular">{tracedPct(t.rate)}</div>
            <dl className="flex flex-wrap gap-x-8 gap-y-2">
              {part("First payments", t.first_payments)}
              {part("Renewals", t.renewals)}
            </dl>
          </div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
            <div className="h-full rounded-full bg-money-500" style={{ width: `${t.rate * 100}%` }} />
          </div>
        </>
      )}
      {t.reasons.length > 0 && (
        <>
          <h4 className="mt-4 mb-1 text-xs font-medium text-zinc-500">Why the rest has no source</h4>
          <ul>
            {t.reasons.map((r) => (
              <li key={`${r.reason} ${r.provider}`} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-zinc-100 py-2 text-sm first:border-t-0 dark:border-zinc-800">
                <span className="min-w-0 flex-1 basis-48">
                  {traceReason(r.reason, r.provider).label} <span className="text-xs text-zinc-500">{checkoutName(r.provider)}</span>
                </span>
                <span className="text-xs text-zinc-500 tabular">{sales(r.payments)}</span>
                <span className="font-medium tabular">{money(r.revenue, t.currency)}</span>
                <button onClick={() => setOpen(r)} className="text-xs font-medium text-brand-600 hover:underline dark:text-brand-400">
                  How to fix
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {left.length > 0 && (
        <p className="mt-3 border-t border-zinc-100 pt-3 text-xs text-zinc-500 dark:border-zinc-800">
          Left out, because it could never be traced or isn't checked yet: {left.map((x) => `${x.label} ${money(x.revenue, t.currency)} (${sales(x.payments)})`).join(" · ")}
        </p>
      )}
      {open && <ReasonModal {...open} onClose={() => setOpen(null)} />}
    </Card>
  );
}

function checkoutName(provider: string) {
  return provider === "custom" ? "Custom provider" : checkoutFor(provider) === checkoutFor("custom") ? provider : checkoutFor(provider).name;
}

/** In the payments table, for a sale without a source: why, and a way to the fix. */
export function NoSource({ reason, provider }: { reason: string | null; provider: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span className="text-zinc-500">No source</span>
      <button onClick={() => setOpen(true)} className="block text-left text-xs text-brand-600 hover:underline dark:text-brand-400">
        {traceReason(reason, provider).label}
      </button>
      {open && <ReasonModal reason={reason} provider={provider} onClose={() => setOpen(false)} />}
    </>
  );
}

function ReasonModal({ reason, provider, onClose }: { reason: string | null; provider: string; onClose: () => void }) {
  const r = traceReason(reason, provider);
  return (
    <Modal open onClose={onClose} title={r.label} wide={r.checkout}>
      <div className="space-y-4 text-sm">
        <div>
          <h3 className="font-medium">What happened</h3>
          <p className="text-zinc-600 dark:text-zinc-400">{r.why}</p>
        </div>
        <div>
          <h3 className="font-medium">What to do</h3>
          <p className="text-zinc-600 dark:text-zinc-400">{r.fix}</p>
        </div>
        {r.checkout && <CheckoutCode provider={provider} />}
        {r.link && (
          <a className="inline-block font-medium text-brand-600 hover:underline dark:text-brand-400" href={r.link.href} target="_blank" rel="noreferrer">
            {r.link.text} →
          </a>
        )}
      </div>
    </Modal>
  );
}

/** The code that passes the visitor's id, for the provider and the framework the person picks (kept per website). */
export function CheckoutCode({ provider }: { provider: string }) {
  const { site } = useSite();
  const [framework, setFramework] = useLocalStorage<Framework>(`openrev_framework_${site?.id}`, "nextjs");
  const code = checkoutCode(provider, framework);
  const { plain } = checkoutFor(provider);
  return (
    <div className="space-y-3">
      {code && (
        <>
          <label className="flex flex-wrap items-center gap-2">
            <span className="text-zinc-600 dark:text-zinc-400">Your checkout is made with</span>
            <select className="input !w-auto !py-1 text-sm" value={framework} onChange={(e) => setFramework(e.target.value as Framework)}>
              {FRAMEWORKS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <CodeBlock code={code} />
        </>
      )}
      {plain && <p className="text-zinc-600 dark:text-zinc-400">{plain}</p>}
    </div>
  );
}
