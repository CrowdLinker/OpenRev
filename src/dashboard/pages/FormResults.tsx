import { ArrowLeft, Download, Info, MessageSquareText, Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Badge, Button, Card, cx, Empty, ErrorBox, Loading, Modal, Tabs } from "../components/ui";
import { api, useApi } from "../lib/api";
import { url } from "../lib/base";
import { useSite } from "../lib/context";
import { money, num } from "../lib/format";
import type { FormStatus, QuestionType } from "../../shared/forms";
import { answerText } from "../components/Said";
import { OPENS, StatusBadge } from "./Forms";

interface ResultRow {
  id: string;
  label: string;
  share: number;
  gone: boolean;
  people?: number;
  customers?: number;
  revenue?: number;
  bought_after?: number;
}
interface QuestionResult {
  id: string;
  type: QuestionType;
  title: string;
  gone: boolean;
  people?: number;
  written?: number;
  rows: ResultRow[];
  average?: number;
  nps?: number;
  tracked?: { id: string; state: "traced" | "by_hand" | "none"; source: string | null; customers: number; revenue: number }[];
}
interface Results {
  form: { id: string; name: string; status: FormStatus; on: keyof typeof OPENS; updated_at: number };
  currency: string;
  questions: QuestionResult[];
  totals: { people: number; customers?: number; revenue?: number; bought_after?: number; shown: number; responses: number; completed: number } | null;
  early: boolean | null;
  /** Only buyers are asked, and this member can't see revenue. */
  hidden: boolean;
  canEdit: boolean;
  canRead: boolean;
}
interface Given {
  id: string;
  ts: number;
  completed: boolean;
  path: string | null;
  source: string | null;
  visitor_id: string;
  answers: { question: string; picked: string[]; score: number | null; text: string | null }[];
}

const PERIODS = [
  { value: "all", label: "All time" },
  { value: "12m", label: "12 months" },
  { value: "90d", label: "90 days" },
  { value: "30d", label: "30 days" },
];
const percent = (share: number) => (share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`);
const HOUR = 3_600_000;

export function FormResultsPage({ id }: { id: string }) {
  const { site } = useSite();
  const [period, setPeriod] = useState("all");
  const [part, setPart] = useState<"results" | "answers">("results");
  const base = site ? `/api/sites/${site.id}/forms/${id}` : null;
  const { data, loading, error, reload } = useApi<Results>(base && `${base}/results?period=${period}`);
  if (!base || (loading && !data)) return <Loading />;
  if (!data) return <ErrorBox error={error} />;
  const { form, totals } = data;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/forms" className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label="Back to all forms">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <h1 className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">{form.name}</h1>
        <StatusBadge status={form.status} />
        <span className="flex-1" />
        {data.canEdit && !data.hidden && (
          <a href={url(`${base}/export`)} download className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800">
            <Download className="h-4 w-4" /> CSV
          </a>
        )}
        {data.canEdit && (
          <Link href={`/forms/${id}/edit`} className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800">
            <Pencil className="h-4 w-4" /> Edit
          </Link>
        )}
      </div>
      <ErrorBox error={error} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        {data.canRead ? <Tabs size="md" tabs={[{ value: "results", label: "Results" }, { value: "answers", label: "Single answers" }]} value={part} onChange={setPart} /> : <span />}
        {!data.hidden && part === "results" && <Tabs tabs={PERIODS} value={period} onChange={setPeriod} />}
      </div>

      {part === "answers" && data.canRead ? (
        <Answers base={base} canEdit={data.canEdit} onDeleted={reload} />
      ) : (
        <>
          {data.hidden && <Note>Only buyers get this form, so how many answered is a number of customers. You see shares, without counts.</Note>}
          {form.status === "live" && totals?.shown === 0 && totals.responses === 0 && period === "all" && Date.now() - form.updated_at > HOUR && (
            <Note>
              This form is live, but no visitor saw it yet. Check when and where it opens. If your website loads OpenRev through a proxy of its own, that has to forward <code className="code">/js/script.forms.js</code> and <code className="code">/api/forms</code> too.
            </Note>
          )}
          {totals && <Totals totals={totals} currency={data.currency} />}
          {data.early && !!totals?.people && <Note>It's too early to compare: {totals.people} {totals.people === 1 ? "person has" : "people have"} answered. Wait for at least 30.</Note>}
          {totals && !totals.people ? (
            <Card>
              <Empty title={period === "all" ? "No answers yet" : "No answers in this time"} icon={<MessageSquareText className="h-6 w-6" />}>
                {form.status === "live" ? "They show here as soon as someone answers." : "Nobody sees this form until it's live."}
              </Empty>
            </Card>
          ) : (
            data.questions.map((q) => <Question key={q.id} q={q} currency={data.currency} sale={form.on === "sale"} toWritten={data.canRead ? () => setPart("answers") : undefined} />)
          )}
          {totals?.revenue !== undefined && !!totals.people && (
            <p className="text-xs text-zinc-500">
              Everyone counts once, with their latest answer. Revenue is everything these people ever paid, less refunds, as far as OpenRev could link their payments to a visitor. Someone who picks two options is in both rows, so rows can add up to more than the total.
              {form.on !== "sale" && " “Bought after” are people who bought something after they answered. Renewals don't count."}
            </p>
          )}
        </>
      )}
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }) => (
  <div className="flex gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
    <Info className="mt-0.5 h-4 w-4 shrink-0" />
    <div className="min-w-0 [overflow-wrap:anywhere]">{children}</div>
  </div>
);

function Totals({ totals, currency }: { totals: NonNullable<Results["totals"]>; currency: string }) {
  const cards: [string, string, string?][] = [
    ["Shown", num(totals.shown, false)],
    ["People who answered", num(totals.people, false), totals.responses > totals.people ? `${num(totals.responses, false)} answers` : undefined],
    ...(totals.customers === undefined || totals.revenue === undefined
      ? []
      : ([
          ["Customers", num(totals.customers, false), totals.people ? `${percent(totals.customers / totals.people)} of them` : undefined],
          ["Revenue", money(totals.revenue, currency)],
        ] as [string, string, string?][])),
  ];
  return (
    <dl className={cx("grid grid-cols-2 gap-3", cards.length > 2 && "lg:grid-cols-4")}>
      {cards.map(([label, value, more]) => (
        <Card key={label} className="px-4 py-3">
          <dt className="text-xs text-zinc-500">{label}</dt>
          <dd className="tabular mt-0.5 text-xl font-semibold">{value}</dd>
          {more && <dd className="text-xs text-zinc-500">{more}</dd>}
        </Card>
      ))}
    </dl>
  );
}

/** Each option with a bar. The numbers move below the bar on a phone. */
function Question({ q, currency, sale, toWritten }: { q: QuestionResult; currency: string; sale: boolean; toWritten?: () => void }) {
  const counts = q.people !== undefined;
  const pays = q.rows.some((r) => r.revenue !== undefined);
  /** On a phone, only the scores that somebody gave: eleven rows are a lot there. */
  const scale = q.type === "stars" || q.type === "score";
  const text = q.type === "short" || q.type === "long";
  const columns: [string, (r: ResultRow) => string][] = [
    ...(counts ? [["People", (r: ResultRow) => num(r.people ?? 0, false)] as [string, (r: ResultRow) => string]] : []),
    ...(pays
      ? ([
          ["Customers", (r) => num(r.customers ?? 0, false)],
          // Asked after a sale, that would be the second one.
          ...(sale ? [] : [["Bought after", (r: ResultRow) => num(r.bought_after ?? 0, false)] as [string, (r: ResultRow) => string]]),
          ["Revenue", (r) => money(r.revenue ?? 0, currency)],
        ] as [string, (r: ResultRow) => string][])
      : []),
  ];
  return (
    <Card className="p-5">
      <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="min-w-0 font-semibold [overflow-wrap:anywhere]" dir="auto">
          {q.title || "A question without text"}
        </h2>
        {q.gone && <Badge>Not asked any more</Badge>}
        <span className="flex-1" />
        {q.average !== undefined && (
          <span className="text-sm">
            <strong>{q.average}</strong> <span className="text-zinc-500">on average</span>
          </span>
        )}
        {q.nps !== undefined && (
          <span className="text-sm" title="Percent of people with 9 or 10, less percent of people with 0 to 6. From -100 to 100.">
            <strong>{q.nps > 0 ? `+${q.nps}` : q.nps}</strong> <span className="text-zinc-500">recommendation score (NPS)</span>
          </span>
        )}
      </div>
      {!text && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="max-sm:sr-only">
              <tr className="text-left text-xs text-zinc-500">
                <th className="pb-2 font-medium">Answer</th>
                {columns.map(([label]) => (
                  <th key={label} className="w-28 pb-2 pl-3 text-right font-medium">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {q.rows.map((r) => (
                <tr key={r.id} className={cx("border-t border-zinc-100 max-sm:py-2.5 dark:border-zinc-800", scale && !r.share ? "max-sm:hidden" : "max-sm:block")}>
                  <td className="py-2.5 max-sm:block max-sm:py-0">
                    <div className="mb-1.5 flex items-baseline justify-between gap-3">
                      <span className="min-w-0 [overflow-wrap:anywhere]" dir="auto">
                        {r.label} {r.gone && <span className="text-xs text-zinc-500">(removed)</span>}
                      </span>
                      <span className="tabular shrink-0 text-xs text-zinc-500">{percent(r.share)}</span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                      <div className="h-full rounded-full bg-brand-500" style={{ width: `${r.share * 100}%` }} />
                    </div>
                  </td>
                  {columns.map(([label, value]) => (
                    <td key={label} className="tabular py-2.5 pl-3 text-right align-top max-sm:inline-block max-sm:py-0 max-sm:pt-1.5 max-sm:pr-4 max-sm:pl-0 max-sm:text-xs">
                      <span className="text-zinc-500 sm:hidden">{label} </span>
                      {value(r)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!!q.tracked?.length && <SaidAndTracked q={q} currency={currency} />}
      {counts && (text || !!q.written) && (
        <p className={cx("text-sm text-zinc-500", !text && "mt-3")}>
          {num(q.written ?? 0, false)} {q.written === 1 ? "person" : "people"} wrote something.{" "}
          {toWritten && !!q.written && (
            <button type="button" onClick={toWritten} className="font-medium text-brand-600 hover:underline dark:text-brand-400">
              Read it
            </button>
          )}
        </p>
      )}
      {!counts && text && <p className="text-sm text-zinc-500">What people wrote is only for members who can see revenue.</p>}
    </Card>
  );
}

/** What people say, and next to it where OpenRev says the same people's sales came from. */
function SaidAndTracked({ q, currency }: { q: QuestionResult; currency: string }) {
  const SHOWN = 3;
  const rows = q.rows.map((r) => ({ ...r, tracked: q.tracked!.filter((t) => t.id === r.id) })).filter((r) => r.tracked.length);
  return (
    <div className="mt-5 border-t border-zinc-200 pt-4 dark:border-zinc-800">
      <h3 className="text-sm font-semibold">Said and tracked</h3>
      <p className="mb-3 text-xs text-zinc-500">The same people's sales, by the source OpenRev measured. Often both are true: someone hears a podcast, then searches for your name. The answers don't change your reports.</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm max-sm:text-xs">
          <thead>
            <tr className="text-left text-xs text-zinc-500">
              <th className="pb-2 font-medium">They said</th>
              <th className="pb-2 pl-3 font-medium">OpenRev tracked</th>
              <th className="pb-2 pl-3 text-right font-medium">Customers</th>
              <th className="pb-2 pl-3 text-right font-medium">Revenue</th>
            </tr>
          </thead>
          {rows.map((r) => {
            const more = r.tracked.slice(SHOWN);
            return (
              <tbody key={r.id} className="border-t border-zinc-100 dark:border-zinc-800">
                {r.tracked.slice(0, SHOWN).map((t, i) => (
                  <tr key={`${t.state} ${t.source}`}>
                    <td className="max-w-40 py-1.5 align-top font-medium [overflow-wrap:anywhere]" dir="auto">
                      {i === 0 && r.label}
                    </td>
                    <td className="py-1.5 pl-3 [overflow-wrap:anywhere]">{t.state === "traced" ? t.source || "Direct" : <span className="text-zinc-500">{t.state === "by_hand" ? "Set by hand" : "No source"}</span>}</td>
                    <td className="tabular py-1.5 pl-3 text-right">{num(t.customers, false)}</td>
                    <td className="tabular py-1.5 pl-3 text-right">{money(t.revenue, currency)}</td>
                  </tr>
                ))}
                {more.length > 0 && (
                  <tr className="text-zinc-500">
                    <td />
                    <td className="py-1.5 pl-3">
                      {more.length} more {more.length === 1 ? "source" : "sources"}
                    </td>
                    <td />
                    <td className="tabular py-1.5 pl-3 text-right">{money(more.reduce((sum, t) => sum + t.revenue, 0), currency)}</td>
                  </tr>
                )}
              </tbody>
            );
          })}
        </table>
      </div>
    </div>
  );
}

// ---- single answers ---------------------------------------------------------------------

function Answers({ base, canEdit, onDeleted }: { base: string; canEdit: boolean; onDeleted: () => void }) {
  const [written, setWritten] = useState(false);
  const [list, setList] = useState<Given[]>([]);
  const [next, setNext] = useState<string | null>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [range, setRange] = useState(false);
  /** Goes up to load the list anew. */
  const [round, setRound] = useState(0);
  /** The list on the screen: a next page that comes after another list was asked for isn't part of it. */
  const list$ = useRef<AbortSignal>(undefined);

  const page = (before: string, signal?: AbortSignal) => api<{ responses: Given[]; next: string | null }>(`${base}/answers?${new URLSearchParams({ ...(before && { before }), ...(written && { written: "1" }) })}`, { signal });
  useEffect(() => {
    const stop = new AbortController();
    list$.current = stop.signal;
    setBusy(true);
    setError(null);
    page("", stop.signal)
      .then((got) => {
        setList(got.responses);
        setNext(got.next);
        setBusy(false);
      })
      .catch((err) => {
        if (stop.signal.aborted) return;
        setError(err);
        setBusy(false);
      });
    return () => stop.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, written, round]);
  const more = async () => {
    const signal = list$.current;
    setBusy(true);
    try {
      const got = await page(next!, signal);
      setList((l) => [...l, ...got.responses]);
      setNext(got.next);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err);
    }
    setBusy(false);
  };
  const remove = async (id: string) => {
    if (!confirm("Delete this answer? This can't be undone.")) return;
    try {
      await api(`${base}/answers/${id}`, { method: "DELETE" });
      setList((l) => l.filter((r) => r.id !== id));
      onDeleted();
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs tabs={[{ value: "all", label: "All" }, { value: "written", label: "With text" }]} value={written ? "written" : "all"} onChange={(v) => setWritten(v === "written")} />
        {canEdit && !!list.length && (
          <Button size="sm" variant="ghost" onClick={() => setRange(true)}>
            <Trash2 className="h-3.5 w-3.5" /> Delete by time
          </Button>
        )}
      </div>
      <ErrorBox error={error} />
      {!list.length ? (
        busy ? <Loading /> : !error && <Card><Empty title={written ? "Nobody wrote anything yet" : "No answers yet"} icon={<MessageSquareText className="h-6 w-6" />} /></Card>
      ) : (
        <Card className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {list.map((r) => (
            <article key={r.id} className="flex gap-3 px-5 py-4">
              <div className="min-w-0 flex-1 space-y-2">
                <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-500">
                  <time dateTime={new Date(r.ts).toISOString()}>{new Date(r.ts).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>
                  {r.path && <span className="[overflow-wrap:anywhere]">{r.path}</span>}
                  {r.source && <span>from {r.source}</span>}
                  {!r.completed && <span>not finished</span>}
                  <Link href={`/visitors/${encodeURIComponent(r.visitor_id)}`} className="text-brand-600 hover:underline dark:text-brand-400">
                    See the visitor
                  </Link>
                </p>
                <dl className="space-y-2">
                  {r.answers.map((a, i) => (
                    <div key={i}>
                      <dt className="text-xs text-zinc-500 [overflow-wrap:anywhere]" dir="auto">{a.question}</dt>
                      {/* What a visitor wrote is only ever text: React escapes it. */}
                      <dd className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">
                        {answerText(a)}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
              {canEdit && (
                <button type="button" onClick={() => remove(r.id)} aria-label="Delete this answer" title="Delete this answer" className="self-start rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-red-600 dark:hover:bg-zinc-800">
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </article>
          ))}
        </Card>
      )}
      {next && !!list.length && (
        <div className="text-center">
          <Button onClick={more} loading={busy}>
            Show more
          </Button>
        </div>
      )}
      <Modal open={range} onClose={() => setRange(false)} title="Delete answers by time">
        <DeleteRange
          base={base}
          onDone={() => {
            setRange(false);
            setRound((n) => n + 1);
            onDeleted();
          }}
        />
      </Modal>
    </div>
  );
}

function DeleteRange({ base, onDone }: { base: string; onDone: () => void }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Both are in the time zone of this browser, like the times in the list.
  const [start, end] = [new Date(from).getTime(), new Date(to).getTime()];
  const run = async () => {
    if (!confirm(`Delete every answer from ${new Date(start).toLocaleString()} to ${new Date(end).toLocaleString()}? This can't be undone.`)) return;
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/answers?from=${start}&to=${end}`, { method: "DELETE" });
      onDone();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run();
      }}
    >
      <p className="text-sm text-zinc-500">For a wave of spam. It deletes real answers from that time too.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">From</span>
          <input className="input" type="datetime-local" required value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="block">
          <span className="label">To</span>
          <input className="input" type="datetime-local" required value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <ErrorBox error={error} />
      <div className="flex justify-end">
        <Button type="submit" variant="danger" loading={busy} disabled={!(start < end)}>
          Delete
        </Button>
      </div>
    </form>
  );
}
