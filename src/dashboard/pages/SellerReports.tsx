import { ArrowLeft, Check, FileText, Loader2, Trash2, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { MIN_CUSTOMERS, REPORT_SECTIONS, type ProviderMode, type ReportSection } from "../../server/lib/seller-report";
import { monthName, SECTION_LABELS, SellerReportView } from "../components/SellerReport";
import { Badge, Button, Card, CopyButton, ErrorBox, Field, Loading, Section, Toggle } from "../components/ui";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { num, timeAgo } from "../lib/format";
import type { Site } from "../lib/types";

/** Making and sharing seller's reports: Settings → Seller's report, and each report's own page. */

interface CheckInfo {
  id: string;
  name: string;
  mode: ProviderMode;
  blocked?: "unsupported" | "no_key" | "unreadable";
  done: boolean;
  read: number;
  missing: number;
  different: number;
  missingBefore: number;
  notFound: number | null;
}
interface ReportInfo {
  id: string;
  from: string;
  to: string;
  checks: CheckInfo[];
  fingerprint: string | null;
  made_at: number | null;
  shared: boolean;
  has_password: boolean;
  expires_at: number | null;
  opens: number;
  last_opened_at: number | null;
  url: string | null;
}

const BLOCKED = {
  unsupported: "can't list its payments, so they can't be looked up again. The report says how they came in.",
  no_key: "has no API key. Add a read-only one in Settings → Revenue, and the report can look its payments up again.",
  unreadable: "has settings that can't be read. Save them again in Settings → Revenue.",
};

/** The last `n` months, newest first, as YYYY-MM. */
function lastMonths(n: number): string[] {
  const now = new Date();
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  });
}
const MONTHS = lastMonths(120);

const times = (n: number) => (n === 1 ? "once" : `${num(n, false)} times`);

function Status({ r }: { r: ReportInfo }) {
  if (!r.shared) return <Badge>Not shared</Badge>;
  if (r.expires_at && r.expires_at <= Date.now()) return <Badge color="amber">Ended</Badge>;
  return <Badge color="green">Shared</Badge>;
}

export function SellerReportSettings({ site }: { site: Site }) {
  const { canSeeRevenue } = useSite();
  const list = useApi<{ reports: ReportInfo[] }>(canSeeRevenue ? `/api/sites/${site.id}/reports` : null);
  if (!canSeeRevenue) return <Section title="Seller's report">A report shows revenue, so only members who can see revenue can make one.</Section>;
  return (
    <>
      <NewReport site={site} />
      <Section title="Reports" description="A report never changes. For newer numbers, make a new one.">
        {list.error ? (
          <ErrorBox error={list.error} />
        ) : !list.data ? (
          <Loading />
        ) : !list.data.reports.length ? (
          <p className="text-sm text-zinc-500">No reports yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {list.data.reports.map((r) => (
              <li key={r.id}>
                <Link href={`/reports/${r.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 text-sm hover:text-brand-600 dark:hover:text-brand-400">
                  <FileText className="h-4 w-4 shrink-0 text-zinc-400" />
                  <span className="font-medium">
                    {monthName(r.from)} – {monthName(r.to)}
                  </span>
                  <Status r={r} />
                  <span className="ml-auto text-xs text-zinc-500">
                    Made {new Date(r.made_at ?? 0).toLocaleDateString()} · opened {times(r.opens)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function NewReport({ site }: { site: Site }) {
  const [, navigate] = useLocation();
  const base = `/api/sites/${site.id}/reports`;
  const [from, setFrom] = useState(MONTHS[12]);
  const [to, setTo] = useState(MONTHS[1]);
  const [picked, setPicked] = useState<ReportSection[]>([...REPORT_SECTIONS]);
  const [error, setError] = useState<unknown>();
  const [draft, setDraft] = useState<{ id: string; checks: CheckInfo[]; errors: Record<string, string> }>();
  const [busy, setBusy] = useState(false);
  // Leaving the page stops the look-up: nothing is made or opened behind the owner's back.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const freeze = async (id: string) => {
    await api(`${base}/${id}/freeze`, { body: {} });
    if (here.current) navigate(`/reports/${id}`);
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };
  /** Looks every provider up, page by page, and goes on to the report when nothing needs the owner's attention. */
  const check = async (id: string, checks: CheckInfo[]) => {
    const errors: Record<string, string> = {};
    const now = [...checks];
    for (let i = 0; i < now.length; i++) {
      while (!now[i].done && !now[i].blocked) {
        if (!here.current) return;
        try {
          now[i] = { ...now[i], ...(await api<{ check: CheckInfo }>(`${base}/${id}/checks/${now[i].id}`, { body: {} })).check, id: now[i].id };
        } catch (err) {
          errors[now[i].id] = err instanceof Error ? err.message : String(err);
          break;
        }
        setDraft({ id, checks: [...now], errors });
      }
      setDraft({ id, checks: [...now], errors });
    }
    if (here.current && now.length && now.every((c) => c.done && c.mode === "live" && !c.missing && !c.different && !c.missingBefore && !c.notFound)) await freeze(id);
  };
  const start = () =>
    run(async () => {
      const { report } = await api<{ report: ReportInfo }>(base, { body: { from, to, sections: picked } });
      setDraft({ id: report.id, checks: report.checks, errors: {} });
      await check(report.id, report.checks);
    });

  return (
    <Section
      title="Seller's report"
      description="For someone who may buy your business: a private link that shows your revenue and where it comes from, frozen on the day you make it. Nobody sees it before you share it."
    >
      {!draft ? (
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            {(
              [
                ["First month", from, setFrom],
                ["Last month", to, setTo],
              ] as const
            ).map(([label, value, set]) => (
              <Field key={label} label={label}>
                <select className="input" aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
                  {MONTHS.map((m) => (
                    <option key={m} value={m}>
                      {monthName(m)}
                    </option>
                  ))}
                </select>
              </Field>
            ))}
          </div>
          <div>
            <div className="label">What the report shows</div>
            <p className="help mb-3">Revenue by month and what stands behind the numbers are always there. The report names the parts you leave out.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              {REPORT_SECTIONS.map((s) => (
                <Toggle key={s} checked={picked.includes(s)} onChange={(on) => setPicked(on ? [...picked, s] : picked.filter((x) => x !== s))} label={SECTION_LABELS[s].label} help={SECTION_LABELS[s].help} />
              ))}
            </div>
          </div>
          <p className="text-xs text-zinc-500">
            First OpenRev looks your payments up at each provider again, with the API key you saved. It only reads there. The report has no names, emails or single payments, and needs at least {MIN_CUSTOMERS} paying customers.
          </p>
          {!!error && <ErrorBox error={error} />}
          <Button variant="primary" onClick={start} loading={busy} disabled={from > to}>
            Make the report
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          <ul className="space-y-3 text-sm">
            {!draft.checks.length && <li>No payment provider is connected, so nothing can be looked up again. The report will say so.</li>}
            {draft.checks.map((c) => {
              const failed = draft.errors[c.id];
              const attention = !!failed || !!c.blocked || c.mode !== "live" || c.missing > 0 || c.different > 0 || c.missingBefore > 0 || !!c.notFound;
              return (
                <li key={c.id} className="flex gap-2">
                  {attention ? <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" /> : c.done ? <Check className="mt-0.5 h-4 w-4 shrink-0 text-money-600" /> : <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-zinc-400" />}
                  <div className="min-w-0 break-words">
                    <span className="font-medium">{c.name}</span>{" "}
                    {c.blocked ? BLOCKED[c.blocked] : failed ? `couldn't be asked: ${failed}` : c.done ? `answered with ${num(c.read, false)} payments and refunds.` : `is being asked. ${num(c.read, false)} payments and refunds so far.`}
                    {c.mode === "test" && " It's in test mode: its payments aren't real money, and the report will say so."}
                    {c.mode === "unknown" && !c.blocked && " Its key doesn't tell whether its payments are real or tests, and the report will say so."}
                    {c.missing > 0 && ` ${num(c.missing, false)} from your period aren't in OpenRev. Import past payments in Settings → Revenue to add them.`}
                    {c.missingBefore > 0 && ` ${num(c.missingBefore, false)} from before your period aren't in OpenRev, so old customers look new. Import past payments first, or the report will say so.`}
                    {!!c.notFound && ` ${num(c.notFound, false)} in OpenRev weren't in what it listed.`}
                    {c.different > 0 && ` ${num(c.different, false)} aren't the same there as in OpenRev: another amount, date, customer or subscription.`}
                  </div>
                </li>
              );
            })}
          </ul>
          {!!error && <ErrorBox error={error} />}
          {!busy && (
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => run(() => freeze(draft.id))}>
                Make it like this
              </Button>
              {Object.keys(draft.errors).length > 0 && <Button onClick={() => run(() => check(draft.id, draft.checks))}>Ask again</Button>}
              <Button
                variant="ghost"
                onClick={() => {
                  setDraft(undefined);
                  setError(undefined);
                }}
              >
                Start over
              </Button>
            </div>
          )}
          {busy && <p className="text-xs text-zinc-500">Keep this page open. A long history can take some minutes. If you leave, start again.</p>}
        </div>
      )}
    </Section>
  );
}

const day = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** One report: its link and settings, and below them exactly what the buyer sees. */
export function SellerReportPage({ reportId }: { reportId: string }) {
  const { site } = useSite();
  const [, navigate] = useLocation();
  const path = site ? `/api/sites/${site.id}/reports/${reportId}` : null;
  const { data, error, setData } = useApi<{ report: ReportInfo; data: string | null }>(path);
  const [failed, setFailed] = useState<unknown>();
  const [password, setPassword] = useState("");
  const [lastDay, setLastDay] = useState<string>();
  if (error) return <ErrorBox error={error} />;
  if (!data || !path) return <Loading />;
  const r = data.report;
  const change = async (body: Record<string, unknown>) => {
    setFailed(undefined);
    try {
      setData({ ...data, report: (await api<{ report: ReportInfo }>(path, { method: "PATCH", body })).report });
      if (body.password !== undefined) setPassword("");
      if (body.expires_at !== undefined) setLastDay(undefined);
    } catch (err) {
      setFailed(err);
    }
  };

  const [y, m, d] = (lastDay ?? "").split("-").map(Number);
  const unsavedDay = lastDay === undefined ? {} : { expires_at: lastDay ? new Date(y, m - 1, d + 1).getTime() - 1 : null };

  return (
    <div className="space-y-5">
      <Link href="/settings/report" className="inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 print:hidden">
        <ArrowLeft className="h-4 w-4" /> All reports
      </Link>
      {data.data && (
        <Card className="space-y-5 p-5 sm:p-6 print:hidden">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <Toggle
              checked={r.shared}
              onChange={(shared) => change(shared ? { shared, ...unsavedDay, ...(password ? { password } : {}) } : { shared })}
              disabled={!r.shared && password.length > 0 && password.length < 8}
              label="Share with a link"
              help={r.shared ? "Whoever has the link can open the report, without an account. Switch it off and the link stops working at once." : "Read the report below first: the buyer sees exactly that. Then switch this on."}
            />
            <div className="flex items-center gap-3 text-xs text-zinc-500">
              <Status r={r} />
              Opened {times(r.opens)}{r.last_opened_at && `, last ${timeAgo(r.last_opened_at)}`}
            </div>
          </div>
          {r.shared && r.url && (
            <div className="flex gap-2">
              <input className="input min-w-0 flex-1 font-mono text-xs" readOnly aria-label="The report's link" value={r.url} onFocus={(e) => e.target.select()} />
              <CopyButton text={r.url} label="Copy link" />
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Last day (optional)" help="After this day the link stops working.">
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void change(unsavedDay);
                }}
              >
                <input className="input min-w-0 flex-1" type="date" aria-label="Last day" min={day(Date.now())} value={lastDay ?? (r.expires_at ? day(r.expires_at) : "")} onChange={(e) => setLastDay(e.target.value)} />
                <Button disabled={lastDay === undefined}>Save</Button>
              </form>
            </Field>
            <Field label="Password (optional)" help={r.has_password ? "The report has a password. Send it another way than the link." : "At least 8 characters. Send it another way than the link."}>
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void change({ password });
                }}
              >
                <input className="input min-w-0 flex-1" type="password" autoComplete="new-password" aria-label="Password" placeholder={r.has_password ? "New password" : ""} value={password} onChange={(e) => setPassword(e.target.value)} />
                <Button disabled={password.length < 8}>Save</Button>
                {r.has_password && (
                  <Button type="button" variant="ghost" onClick={() => change({ password: null })}>
                    Remove
                  </Button>
                )}
              </form>
            </Field>
          </div>
          {!!failed && <ErrorBox error={failed} />}
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                if (!confirm("Delete this report? Its link stops working, and it can't be made again.")) return;
                try {
                  await api(path, { method: "DELETE" });
                  navigate("/settings/report");
                } catch (err) {
                  setFailed(err);
                }
              }}
            >
              <Trash2 className="h-4 w-4" /> Delete
            </Button>
          </div>
        </Card>
      )}
      {data.data ? <SellerReportView data={data.data} expected={r.fingerprint} /> : <ErrorBox error="This report was never finished. Make a new one." />}
    </div>
  );
}
