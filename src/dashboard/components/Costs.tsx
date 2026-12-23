import { Pencil, Plus, Trash2, Upload, Wallet } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, useApi } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { costsOf, decodeFile, readCostFile, type CostFile, type DateOrder, type Decimal } from "../lib/costs-csv";
import { bucketLabel, currencyDigits, money, num } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { Row } from "../lib/types";
import { CURRENCIES } from "../pages/NewSite";
import { Badge, Button, Card, Empty, ErrorBox, Field, Modal, Spinner, Tabs } from "./ui";

/** A cost as the server sends it (publicCost in services/costs.ts). */
export interface Cost {
  id: string;
  external_id: string | null;
  from: string;
  to: string | null;
  repeat: "monthly" | null;
  amount: number;
  currency: string;
  cost: number;
  channel: string | null;
  channel_auto: boolean;
  source: string | null;
  campaign: string | null;
  name: string | null;
  clicks: number | null;
  impressions: number | null;
  origin: "manual" | "file" | "api" | "assistant";
  created_at: number;
  in_range: number;
  /** The connected ad account whose own numbers count instead, on the days it has. */
  replaced_by: string | null;
}
const PLATFORM: Record<string, string> = { google_ads: "Google Ads", meta_ads: "Meta Ads" };
interface CostList {
  connected: { ad_platform: string; account_name: string | null; cost: number }[];
  costs: Cost[];
  count: number;
  total: number;
  currency: string;
  channels: string[];
}
interface Result {
  index: number;
  status: "created" | "updated" | "unchanged" | "conflict" | "error";
  error?: string;
  conflict?: Cost;
  conflict_index?: number;
  conflict_count?: number;
  conflict_total?: number;
}
type OnConflict = "skip" | "replace" | "keep";

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/revenue/costs.md";
const ORIGIN: Record<Cost["origin"], string> = { manual: "Typed in", file: "File", api: "API", assistant: "AI assistant" };
const PAGE = 10;

const day = (d: string) => bucketLabel(d, "day", true).replace(/^\w+, /, "");
function when(c: Pick<Cost, "from" | "to" | "repeat">) {
  if (c.repeat) return c.to ? `Monthly, ${day(c.from)} to ${day(c.to)}` : `Monthly since ${day(c.from)}`;
  return c.to && c.to !== c.from ? `${day(c.from)} to ${day(c.to)}` : day(c.from);
}
const target = (c: Pick<Cost, "source" | "campaign" | "channel">) => [c.source, c.campaign].filter(Boolean).join(" · ") || c.channel || "";

/** The card with the costs in the range, for people who see revenue. */
export function Costs({ onChange }: { onChange?: () => void }) {
  const { site, role, isPublic, meta } = useSite();
  const [q] = useDashQuery();
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState<Cost | "new" | null>(null);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState<ReactNode>(null);
  const [error, setError] = useState<unknown>(null);
  const range = toSearch({ ...q, filters: [], interval: undefined });
  useEffect(() => setPage(0), [range]);
  const list = useApi<CostList>(site && !isPublic ? `/api/sites/${site.id}/costs?${range}&limit=${PAGE}&offset=${page * PAGE}` : null);
  // The last cost of a page was deleted: show the page before it.
  const count = list.data?.count ?? 0;
  useEffect(() => {
    if (count && page * PAGE >= count) setPage(Math.ceil(count / PAGE) - 1);
  }, [count, page]);
  if (!site || isPublic) return null;
  const edit = canEdit(role);
  const base = `/api/sites/${site.id}/costs`;
  const cur = list.data?.currency ?? meta?.site.currency ?? site.currency;
  const saved = (text: ReactNode) => {
    setNotice(text);
    setError(null);
    list.reload();
    onChange?.();
  };
  const costs = list.data?.costs ?? [];

  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">
            Costs{" "}
            {!!list.data?.count && (
              <span className="ml-1 font-semibold tabular" title="Spent in this period">
                {money(list.data.total, cur)}
              </span>
            )}
          </h3>
          <p className="text-xs text-zinc-500">
            What you spent on marketing in this period.{" "}
            <a className="text-brand-600 hover:underline" href={DOCS} target="_blank" rel="noreferrer">
              How costs work
            </a>
          </p>
        </div>
        {edit && (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => setUploading(true)}>
              <Upload className="h-3.5 w-3.5" /> Upload a file
            </Button>
            <Button size="sm" variant="primary" onClick={() => setEditing("new")}>
              <Plus className="h-3.5 w-3.5" /> Add a cost
            </Button>
          </div>
        )}
      </div>
      {notice && <p className="mb-3 rounded-lg bg-zinc-100 px-3 py-2 text-sm dark:bg-zinc-800/60">{notice}</p>}
      <ErrorBox error={error ?? list.error} />
      {list.loading && !list.data ? (
        <Spinner />
      ) : !costs.length && !list.data?.connected.length ? (
        <Empty title="No costs in this period" icon={<Wallet className="h-6 w-6" />}>
          {edit && "Add what you spend on ads, newsletters or an agency. Or let your AI assistant copy it from your ad account."}
        </Empty>
      ) : (
        <>
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {list.data?.connected.map((a) => (
              <li key={a.ad_platform} className="flex items-center gap-3 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{PLATFORM[a.ad_platform] ?? a.ad_platform}</div>
                  <div className="mt-0.5 text-xs text-zinc-500">Read from {a.account_name ?? "the ad account"}. By campaign under Profit.</div>
                </div>
                <div className="text-right font-medium tabular">{money(a.cost, cur)}</div>
              </li>
            ))}
            {costs.map((c) => (
              <li key={c.id} className="flex items-center gap-3 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">
                    {target(c)}
                    {c.name && <span className="font-normal text-zinc-500"> · {c.name}</span>}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
                    <span>{when(c)}</span>
                    {c.channel && target(c) !== c.channel && <span>{c.channel}</span>}
                    {c.clicks !== null && <span>{num(c.clicks)} clicks</span>}
                    <Badge>{ORIGIN[c.origin]}</Badge>
                    {c.replaced_by && <Badge>Replaced by {PLATFORM[c.replaced_by] ?? c.replaced_by}</Badge>}
                  </div>
                </div>
                <div className="text-right tabular">
                  <div className="font-medium">{money(c.in_range, cur)}</div>
                  {(c.currency !== cur || c.in_range !== c.cost) && (
                    <div className="text-xs text-zinc-400">
                      {c.in_range !== c.cost && "of "}
                      {money(c.amount, c.currency)}
                      {c.repeat && " a month"}
                    </div>
                  )}
                </div>
                {edit && (
                  <div className="flex shrink-0">
                    <Button size="sm" variant="ghost" className="px-1.5!" aria-label={`Edit the cost for ${target(c)}`} onClick={() => setEditing(c)}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="px-1.5!"
                      aria-label={`Delete the cost for ${target(c)}`}
                      onClick={async () => {
                        if (!confirm(`Delete the cost of ${money(c.amount, c.currency)} for ${target(c)}?`)) return;
                        try {
                          await api(`${base}/${c.id}`, { method: "DELETE" });
                          saved("Deleted.");
                        } catch (err) {
                          setError(err);
                        }
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {(list.data?.count ?? 0) > PAGE && (
            <div className="mt-3 flex justify-between">
              <button disabled={page === 0} onClick={() => setPage(page - 1)} className="text-sm text-zinc-500 disabled:opacity-30">
                ← Newer
              </button>
              <button disabled={(page + 1) * PAGE >= list.data!.count} onClick={() => setPage(page + 1)} className="text-sm text-zinc-500 disabled:opacity-30">
                Older →
              </button>
            </div>
          )}
        </>
      )}
      {editing && (
        <CostModal
          cost={editing === "new" ? null : editing}
          channels={list.data?.channels ?? []}
          currency={cur}
          onClose={() => setEditing(null)}
          onSaved={(c) => {
            setEditing(null);
            saved(editing === "new" ? `Saved: ${c.source || c.campaign || c.channel}. It counts on the days you gave, which may be outside the period you're looking at.` : "Saved.");
          }}
        />
      )}
      {uploading && (
        <UploadModal
          channels={list.data?.channels ?? []}
          currency={cur}
          onClose={() => setUploading(false)}
          onSaved={(text) => {
            setUploading(false);
            saved(text);
          }}
        />
      )}
    </Card>
  );
}

/** What the website's visits carry, to pick from. A cost only meets its revenue when the names are the same. */
function useKnown() {
  const { statsBase } = useSite();
  const values = (rows?: Row[]) => (rows ?? []).map((r) => String(r.value ?? "")).filter((v) => v && !v.startsWith("("));
  const sources = useApi<{ rows: Row[] }>(`${statsBase}/breakdown/source?period=90d&limit=100`);
  const campaigns = useApi<{ rows: Row[] }>(`${statsBase}/breakdown/utm_campaign?period=90d&limit=100`);
  return { sources: values(sources.data?.rows), campaigns: values(campaigns.data?.rows) };
}

const Options = ({ id, values }: { id: string; values: string[] }) => (
  <datalist id={id}>
    {values.map((v) => (
      <option key={v} value={v} />
    ))}
  </datalist>
);

function Conflict({ result, currency, onReplace, onKeep, busy }: { result: Result; currency: string; onReplace: () => void; onKeep: () => void; busy: boolean }) {
  const cost = result.conflict!;
  const n = result.conflict_count ?? 1;
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-500/30 dark:bg-amber-500/10">
      <p className="font-medium">Is this the same money?</p>
      {n === 1 ? (
        <p className="mt-1">
          There&apos;s already {money(cost.amount, cost.currency)}
          {cost.repeat && " a month"} for {target(cost)} ({when(cost)}, {ORIGIN[cost.origin].toLowerCase()}).
        </p>
      ) : (
        <p className="mt-1">
          There are already {num(n, false)} costs for {target(cost)} on these days, {money(result.conflict_total ?? 0, currency)} in all. The latest is {money(cost.amount, cost.currency)} ({when(cost)}).
        </p>
      )}
      <p className="mt-1">{n === 1 ? "Replacing deletes it, with all its days." : `Replacing deletes all ${num(n, false)}, with all their days.`}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" type="button" loading={busy} onClick={onReplace}>
          {n === 1 ? "Yes, replace it" : `Yes, replace all ${num(n, false)}`}
        </Button>
        <Button size="sm" type="button" loading={busy} onClick={onKeep}>
          No, keep both
        </Button>
      </div>
    </div>
  );
}

function CostModal({ cost, channels, currency, onClose, onSaved }: { cost: Cost | null; channels: string[]; currency: string; onClose: () => void; onSaved: (c: Record<string, string>) => void }) {
  const { site } = useSite();
  const known = useKnown();
  const today = new Date().toLocaleDateString("en-CA", { timeZone: site?.timezone });
  const [f, setF] = useState(() => ({
    amount: cost ? String(cost.amount / 10 ** currencyDigits(cost.currency)) : "",
    currency: cost?.currency ?? currency,
    kind: (cost?.repeat ? "monthly" : cost && cost.to !== cost.from ? "period" : "day") as "day" | "period" | "monthly",
    from: cost?.from ?? today,
    to: cost?.to ?? "",
    source: cost?.source ?? "",
    campaign: cost?.campaign ?? "",
    channel: cost && !cost.channel_auto ? (cost.channel ?? "") : "",
    name: cost?.name ?? "",
  }));
  const [conflict, setConflict] = useState<Result | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof f>) => {
    setF({ ...f, ...patch });
    setConflict(null);
  };

  const save = async (on_conflict: OnConflict = "skip") => {
    setBusy(true);
    setError(null);
    const { kind, ...rest } = f;
    const body = { ...rest, to: kind === "day" ? f.from : f.to || null, repeat: kind === "monthly" ? "monthly" : null, on_conflict };
    try {
      const base = `/api/sites/${site!.id}/costs`;
      const r = cost
        ? (await api<{ result: Result }>(`${base}/${cost.id}`, { method: "PATCH", body })).result
        : (await api<{ results: Result[] }>(base, { body })).results[0];
      if (r.status === "conflict") setConflict(r);
      else if (r.status === "error") setError(r.error);
      else onSaved(rest);
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };

  return (
    <Modal open onClose={onClose} title={cost ? "Edit cost" : "Add a cost"}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="grid grid-cols-[1fr_7rem] gap-3">
          <Field label={f.kind === "monthly" ? "Amount per month" : "Amount"}>
            <input className="input" type="number" inputMode="decimal" min="0" step="any" value={f.amount} onChange={(e) => set({ amount: e.target.value })} required autoFocus aria-label="Amount" />
          </Field>
          <Field label="Currency">
            <select className="input" value={f.currency} onChange={(e) => set({ currency: e.target.value })} aria-label="Currency">
              {[...new Set([currency, f.currency, ...CURRENCIES])].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </Field>
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="label mb-0!">When</span>
            <Tabs
              tabs={[
                { value: "day", label: "One day" },
                { value: "period", label: "A period" },
                { value: "monthly", label: "Every month" },
              ]}
              value={f.kind}
              onChange={(kind) => kind !== f.kind && set({ kind, to: kind === "period" ? f.to || f.from : "" })}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <input type="date" className="input" value={f.from} onChange={(e) => set({ from: e.target.value })} required aria-label={f.kind === "day" ? "Day" : "First day"} />
            {f.kind !== "day" && (
              <input type="date" className="input" value={f.to} min={f.from} onChange={(e) => set({ to: e.target.value })} required={f.kind === "period"} aria-label="Last day" />
            )}
          </div>
          <p className="help">
            {f.kind === "day" ? "The day it was spent." : f.kind === "period" ? "First and last day. The amount is spread evenly over them." : "The first day, and the last one if it has ended. Each month's amount is spread over its days."}
          </p>
        </div>
        <Field label="Source" help="Where the visits come from, named as in your reports. It's what puts the cost next to its revenue.">
          <input className="input" list="cost-sources" value={f.source} onChange={(e) => set({ source: e.target.value })} placeholder="Google" aria-label="Source" />
          <Options id="cost-sources" values={known.sources} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Campaign" help="The utm_campaign of its links. Optional.">
            <input className="input" list="cost-campaigns" value={f.campaign} onChange={(e) => set({ campaign: e.target.value })} aria-label="Campaign" />
            <Options id="cost-campaigns" values={known.campaigns} />
          </Field>
          <Field label="Channel" help="Left open, your visits decide.">
            <select className="input" value={f.channel} onChange={(e) => set({ channel: e.target.value })} aria-label="Channel">
              <option value="">Choose for me</option>
              {channels.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="What was it?" help="Optional, e.g. “Agency fee”.">
          <input className="input" value={f.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} aria-label="What was it?" />
        </Field>
        <ErrorBox error={error} />
        {conflict ? (
          <Conflict result={conflict} currency={currency} busy={busy} onReplace={() => save("replace")} onKeep={() => save("keep")} />
        ) : (
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" loading={busy}>
              Save
            </Button>
          </div>
        )}
      </form>
    </Modal>
  );
}

const rowsText = (n: number) => `${num(n, false)} ${n === 1 ? "row" : "rows"}`;
/** Costs in one file (MAX_COSTS_PER_FILE in services/costs.ts): it's sent whole, so its rows are compared with each other. */
const MAX_COSTS = 5000;

const STATUS: Record<Result["status"], { label: string; color: "green" | "zinc" | "amber" | "red" | "brand" }> = {
  created: { label: "New", color: "green" },
  updated: { label: "Changed", color: "brand" },
  unchanged: { label: "Already there", color: "zinc" },
  conflict: { label: "Maybe twice", color: "amber" },
  error: { label: "Problem", color: "red" },
};

function UploadModal({ channels, currency, onClose, onSaved }: { channels: string[]; currency: string; onClose: () => void; onSaved: (text: string) => void }) {
  const { site } = useSite();
  const known = useKnown();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; data: CostFile } | null>(null);
  const [d, setD] = useState({ dateOrder: "mdy" as DateOrder, decimal: "." as Decimal, currency, source: "", channel: "", from: "", to: "" });
  const [onConflict, setOnConflict] = useState<OnConflict>("skip");
  const [preview, setPreview] = useState<Result[] | null>(null);
  /** What replacing the costs in the way would save. */
  const [replacing, setReplacing] = useState<Result[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);

  const read = useMemo(() => (file ? costsOf(file.data, d) : null), [file, d]);
  const costs = useMemo(() => read?.rows.flatMap((r) => (r.cost ? [r.cost] : [])) ?? [], [read]);
  const noDays = file && !file.data.columns.date && !file.data.columns.month;
  const missing =
    noDays && (!d.from || !d.to)
      ? "Say which days the file is about."
      : costs.length > MAX_COSTS
        ? `That's ${num(costs.length, false)} costs. A file can have ${num(MAX_COSTS, false)}: split it, for example by month.`
        : null;
  const base = `/api/sites/${site?.id}/costs?file=1`;

  // The server says what each row would do: nothing is saved yet.
  useEffect(() => {
    setPreview(null);
    if (!costs.length || missing) return;
    const ctrl = new AbortController();
    setError(null);
    const timer = setTimeout(() => {
      api<{ results: Result[] }>(base, { body: { costs, dry_run: true }, signal: ctrl.signal })
        .then((r) => setPreview(r.results))
        .catch((e) => !ctrl.signal.aborted && setError(e));
    }, 400);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [base, costs, missing]);

  // A row can be in the way of a later one that wouldn't be saved otherwise, so replacing is counted by itself.
  useEffect(() => {
    setReplacing(null);
    if (onConflict !== "replace" || !preview) return;
    const ctrl = new AbortController();
    api<{ results: Result[] }>(base, { body: { costs, dry_run: true, on_conflict: "replace" }, signal: ctrl.signal })
      .then((r) => setReplacing(r.results))
      .catch((e) => !ctrl.signal.aborted && setError(e));
    return () => ctrl.abort();
  }, [base, costs, onConflict, preview]);

  const open = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    setFile(null);
    setOnConflict("skip");
    try {
      const data = readCostFile(decodeFile(await f.arrayBuffer()));
      setD({ dateOrder: data.dateOrder, decimal: data.decimal, currency: data.currency ?? currency, source: data.columns.source ? "" : (data.source ?? ""), channel: "", from: data.from ?? "", to: data.to ?? "" });
      setFile({ name: f.name, data });
    } catch (err) {
      setError(err);
    }
  };

  const count = (s: Result["status"]) => preview?.filter((r) => r.status === s).length ?? 0;
  const conflicts = count("conflict");
  const problems = (read?.rows.filter((r) => r.error).length ?? 0) + count("error");
  /** Rows in the way of each other: replacing saved costs doesn't help those. */
  const inFile = preview?.filter((r) => r.conflict_index !== undefined).length ?? 0;
  const willSave = (results: Result[] | null) => results?.filter((r) => r.status === "created" || r.status === "updated").length ?? 0;
  const toSave = onConflict === "replace" ? willSave(replacing) : willSave(preview) + (onConflict === "keep" ? conflicts : 0);
  const counted = preview && (onConflict !== "replace" || replacing);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const { results } = await api<{ results: Result[] }>(base, { body: { costs, on_conflict: onConflict } });
      const n = willSave(results);
      const twice = results.filter((r) => r.conflict_index !== undefined).length;
      const left = results.filter((r) => r.status === "conflict").length - twice;
      onSaved(`${num(n, false)} ${n === 1 ? "cost" : "costs"} saved from ${file!.name}.${left ? ` ${num(left, false)} left out: there were already costs for the same thing on those days.` : ""}${twice ? ` ${num(twice, false)} left out: another row of the file is for the same thing on those days.` : ""}`);
    } catch (err) {
      setError(err);
      setSaving(false);
    }
  };

  // What needs a look comes first.
  const shown = useMemo(() => {
    if (!read) return [];
    let k = 0;
    const lines = read.rows.filter((r) => r.cost).map((r) => r.line);
    const rows = read.rows.map((r) => ({ ...r, result: r.cost ? preview?.[k++] : undefined })).map((r) => ({ ...r, other: r.result?.conflict_index === undefined ? undefined : lines[r.result.conflict_index] }));
    const rank = (r: (typeof rows)[number]) => (r.error || r.result?.status === "error" ? 0 : r.result?.status === "conflict" ? 1 : 2);
    return rows.sort((a, b) => rank(a) - rank(b) || a.line - b.line).slice(0, 50);
  }, [read, preview]);

  return (
    <Modal open onClose={saving ? () => {} : onClose} title="Upload costs" wide>
      <div className="space-y-4">
        <input ref={input} type="file" accept=".csv,.tsv,.txt,text/csv" className="hidden" onChange={(e) => (void open(e.target.files?.[0]), (e.target.value = ""))} />
        {!file ? (
          <button
            type="button"
            onClick={() => input.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void open(e.dataTransfer.files[0]);
            }}
            className="flex w-full flex-col items-center rounded-xl border-2 border-dashed border-zinc-300 px-6 py-10 text-center hover:border-brand-500 dark:border-zinc-700"
          >
            <Upload className="mb-3 h-6 w-6 text-zinc-400" />
            <span className="text-sm font-medium">Choose a CSV file</span>
            <span className="mt-1 max-w-md text-sm text-zinc-500">
              A report from Google Ads or Meta Ads, or your own list with the columns date, amount, source and campaign. You see everything before it&apos;s saved.
            </span>
          </button>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="min-w-0 truncate font-medium">{file.name}</span>
              <Button size="sm" disabled={saving} onClick={() => input.current?.click()}>
                Choose another file
              </Button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {file.data.ambiguousDates && (
                <Field label="Dates in the file" help={`“${file.data.rows.find((r) => r.cells.date)?.cells.date}” can be read two ways.`}>
                  <select aria-label="Dates in the file" className="input" value={d.dateOrder} onChange={(e) => setD({ ...d, dateOrder: e.target.value as DateOrder })}>
                    <option value="mdy">Month first</option>
                    <option value="dmy">Day first</option>
                  </select>
                </Field>
              )}
              {file.data.ambiguousAmounts && (
                <Field label="Amounts in the file" help={`“${file.data.rows.find((r) => /[.,]/.test(r.cells.amount ?? ""))?.cells.amount}” can be read two ways.`}>
                  <select aria-label="Amounts in the file" className="input" value={d.decimal} onChange={(e) => setD({ ...d, decimal: e.target.value as Decimal })}>
                    <option value=".">1,234.56: the dot marks cents</option>
                    <option value=",">1.234,56: the comma marks cents</option>
                  </select>
                </Field>
              )}
              {noDays && (
                <Field label="Days the file is about" help="The amounts are spread evenly over them.">
                  <div className="flex gap-2">
                    <input type="date" className="input px-2!" value={d.from} onChange={(e) => setD({ ...d, from: e.target.value })} aria-label="First day" />
                    <input type="date" className="input px-2!" value={d.to} onChange={(e) => setD({ ...d, to: e.target.value })} aria-label="Last day" />
                  </div>
                </Field>
              )}
              {!file.data.columns.currency && (
                <Field label="Currency">
                  <select aria-label="Currency" className="input" value={d.currency} onChange={(e) => setD({ ...d, currency: e.target.value })}>
                    {[...new Set([currency, d.currency, ...CURRENCIES])].map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </Field>
              )}
              <Field label="Source" help={file.data.columns.source ? "For rows without one." : "Where these visits come from."}>
                <input aria-label="Source" className="input" list="file-sources" value={d.source} onChange={(e) => setD({ ...d, source: e.target.value })} placeholder="Google" />
                <Options id="file-sources" values={known.sources} />
              </Field>
              <Field label="Channel" help={file.data.columns.channel ? "For rows without one." : "Left open, your visits decide."}>
                <select aria-label="Channel" className="input" value={d.channel} onChange={(e) => setD({ ...d, channel: e.target.value })}>
                  <option value="">Choose for me</option>
                  {channels.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </Field>
            </div>

            {missing ? (
              <p className="text-sm text-zinc-500">{missing}</p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  {!preview && !error && !!costs.length && <Spinner />}
                  {preview &&
                    (["created", "updated", "unchanged", "conflict"] as const).map(
                      (s) =>
                        !!count(s) && (
                          <Badge key={s} color={STATUS[s].color}>
                            {num(count(s), false)} {STATUS[s].label.toLowerCase()}
                          </Badge>
                        ),
                    )}
                  {!!problems && <Badge color="red">{num(problems, false)} with a problem</Badge>}
                  <span className="text-xs text-zinc-500">
                    {[
                      read!.empty && `${rowsText(read!.empty)} without costs left out`,
                      file.data.totals && "totals left out",
                      read!.joined && `${rowsText(read!.joined)} added to another one for the same thing and days`,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                </div>
                {!!conflicts && (
                  <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-500/30 dark:bg-amber-500/10">
                    {conflicts > inFile && (
                      <p className="font-medium">
                        {num(conflicts - inFile, false)} {conflicts - inFile === 1 ? "row is" : "rows are"} for something that already has a cost on those days.
                      </p>
                    )}
                    {!!inFile && (
                      <p className="font-medium">
                        {num(inFile, false)} {inFile === 1 ? "row is" : "rows are"} for the same thing and days as another row of the file.
                      </p>
                    )}
                    <div className="mt-2 space-y-1">
                      {(
                        [
                          ["skip", "Leave them out"],
                          ["replace", "Replace the old costs: they're deleted, with all their days"],
                          ["keep", "Keep both: it's other money"],
                        ] as const
                      ).filter(([value]) => value !== "replace" || conflicts > inFile).map(([value, label]) => (
                        <label key={value} className="flex items-center gap-2">
                          <input type="radio" name="on-conflict" checked={onConflict === value} onChange={() => setOnConflict(value)} /> {label}
                        </label>
                      ))}
                    </div>
                  </div>
                )}
                <ul className="max-h-80 divide-y divide-zinc-100 overflow-y-auto rounded-lg border border-zinc-200 text-sm dark:divide-zinc-800 dark:border-zinc-800">
                  {shown.map((r) => {
                    const problem = r.error ?? r.result?.error;
                    const c = r.cost;
                    return (
                      <li key={r.line} className="flex items-start justify-between gap-3 px-3 py-2">
                        <div className="min-w-0">
                          <div className="break-words">{c ? [c.source ?? c.channel, c.campaign, c.name].filter(Boolean).join(" · ") || "?" : `Row ${r.line}`}</div>
                          <div className="text-xs text-zinc-500">
                            {c && `Row ${r.line}, ${when({ from: c.from!, to: c.to!, repeat: null })}`}
                            {problem && <span className="block text-red-600 dark:text-red-400">{problem}</span>}
                            {r.other !== undefined && <span className="block">The same thing and days as row {r.other}</span>}
                            {r.result?.conflict && (
                              <span className="block">
                                Already there: {money(r.result.conflict.amount, r.result.conflict.currency)} for {target(r.result.conflict)}, {when(r.result.conflict)}
                                {(r.result.conflict_count ?? 1) > 1 && `, and ${num(r.result.conflict_count! - 1, false)} more`}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          {c && <div className="tabular">{`${c.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 3 })} ${c.currency ?? ""}`}</div>}
                          {problem ? <Badge color="red">Problem</Badge> : r.result && <Badge color={STATUS[r.result.status].color}>{STATUS[r.result.status].label}</Badge>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {read!.rows.length > shown.length && <p className="text-xs text-zinc-500">The first {shown.length} of {num(read!.rows.length, false)} rows. Rows that need a look come first.</p>}
              </>
            )}
          </>
        )}
        <ErrorBox error={error} />
        <div className="flex items-center justify-end gap-2">
          <Button type="button" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          {file && (
            <Button variant="primary" onClick={save} loading={saving} disabled={!counted || !toSave}>
              {counted ? `Save ${num(toSave, false)} ${toSave === 1 ? "cost" : "costs"}` : "Save"}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
