import { AlertTriangle, ArrowLeft, CreditCard, DollarSign, MousePointerClick, Play, Target, Trash2, Video, X } from "lucide-react";
import { lazy, useState, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { AdMark } from "../components/AdMark";
import { Later } from "../components/Boundary";
import { FilterBar, PeriodPicker } from "../components/Filters";
import { recordingLink, useReplay } from "../components/RecordingsLink";
import { Badge, Button, Card, DeviceIcon, Empty, ErrorBox, Favicon, Flag, Loading, Spinner } from "../components/ui";
import { api, useApi } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { countryName, dateTime, duration, money, visitorName } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { Row } from "../lib/types";

const Player = lazy(() => import("../components/ReplayPlayer"));
/** What a link to this page can ask for, next to the dashboard's own period and filters. */
const ASKED = ["goal", "page", "visitor", "session", "payment", "funnel", "step", "left"] as const;

const SHOWS: { value: string; label: string; revenue?: boolean }[] = [
  { value: "all", label: "All" },
  { value: "paid", label: "Paid", revenue: true },
  { value: "left", label: "Reached checkout and left", revenue: true },
  { value: "checkout", label: "Reached checkout" },
  { value: "goal", label: "Reached a goal" },
  { value: "trouble", label: "Had trouble" },
];

function Marks({ r, currency }: { r: Row; currency: string }) {
  const n = (x: unknown) => Number(x) || 0;
  return (
    <span className="flex flex-wrap gap-1.5">
      {!!n(r.paid) && (
        <Badge color="green">
          <DollarSign className="mr-0.5 inline h-3 w-3" />
          {n(r.revenue) ? money(n(r.revenue), currency) : "Paid"}
        </Badge>
      )}
      {!!n(r.checkout) && !n(r.paid) && (
        <Badge color="amber">
          <CreditCard className="mr-1 inline h-3 w-3" />
          Checkout
        </Badge>
      )}
      {!!n(r.goals) && (
        <Badge color="brand">
          <Target className="mr-1 inline h-3 w-3" />
          {n(r.goals)} {n(r.goals) === 1 ? "goal" : "goals"}
        </Badge>
      )}
      {!!n(r.errors) && (
        <Badge color="red">
          <AlertTriangle className="mr-1 inline h-3 w-3" />
          {n(r.errors)} {n(r.errors) === 1 ? "error" : "errors"}
        </Badge>
      )}
      {!!n(r.rage) && (
        <Badge color="amber">
          <MousePointerClick className="mr-1 inline h-3 w-3" />
          Rage clicks
        </Badge>
      )}
    </span>
  );
}

const name = (r: Row) => visitorName(String(r.visitor_id), r.visitor_name as string | null);
const length = (r: Row) => duration(Math.max(1, (Number(r.last_at) - Number(r.started_at)) / 1000));

export function RecordingsPage() {
  const { apiBase, pageBase, meta, role, canSeeRevenue } = useSite();
  const [q] = useDashQuery();
  const [, navigate] = useLocation();
  const asked = new URLSearchParams(useSearch());
  const [show, setShow] = useState("all");
  const { on, watch } = useReplay();
  const extra = Object.fromEntries(ASKED.map((k) => [k, asked.get(k) ?? undefined]));
  // A page of this list only: other dates or filters start with their first one.
  const list = `${meta?.site.id} ${show} ${toSearch(q, extra)}`;
  const [turned, setTurned] = useState({ list, page: 0 });
  const page = turned.list === list ? turned.page : 0;
  const setPage = (to: number) => setTurned({ list, page: to });
  const { data, loading, error } = useApi<{ recordings: Row[]; more: boolean; currency: string }>(
    meta && watch ? `${apiBase}/replay/recordings?${toSearch(q, { ...extra, show, offset: page ? String(page * 30) : undefined })}` : null,
  );
  if (!meta) return <Loading />;
  if (!watch) return <Empty title="Only owners and admins can watch recordings" icon={<Video className="h-6 w-6" />}>An owner or admin can let viewers watch in Settings → Session replay.</Empty>;

  const about = extra.payment
    ? "Visits of the buyer up to this sale"
    : extra.visitor
      ? "Visits of one visitor"
      : extra.funnel
        ? extra.left
          ? `Visitors who got to step ${Number(extra.step) + 1} of the funnel and no further`
          : `Visitors who got to step ${Number(extra.step) + 1} of the funnel`
        : extra.goal
          ? `Visits that reached ${extra.goal}`
          : extra.page
            ? `Visits that saw ${extra.page}`
            : extra.session
              ? "One visit"
              : "";
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterBar />
        <PeriodPicker storageKey={meta.site.id} />
      </div>
      <Card className="p-4">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <select
            className="input !w-auto"
            aria-label="Which recordings"
            value={show}
            onChange={(e) => setShow(e.target.value)}
          >
            {SHOWS.filter((s) => canSeeRevenue || !s.revenue).map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
          {about && (
            <button className="flex items-center gap-1.5 rounded-lg bg-zinc-100 px-2.5 py-1.5 text-sm dark:bg-zinc-800" onClick={() => navigate(`/recordings?${toSearch(q)}`)}>
              {about} <X className="h-3.5 w-3.5" aria-label="Show all" />
            </button>
          )}
          {loading && <Spinner />}
        </div>
        <ErrorBox error={error} />
        {data && !data.recordings.length && (
          <Empty title="No recordings here" icon={<Video className="h-6 w-6" />}>
            {on ? (
              "Try a longer date range or remove filters. A new recording shows up a few seconds after the visit starts."
            ) : (
              <>
                Session replay is off for this website.
                {canEdit(role) && (
                  <>
                    {" "}
                    <Link href="/settings/replay" className="text-brand-600 hover:underline">
                      Turn it on
                    </Link>
                  </>
                )}
              </>
            )}
          </Empty>
        )}
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {data?.recordings.map((r) => (
            <li key={String(r.id)}>
              <a href={recordingLink(pageBase, String(r.id))} className="flex items-center gap-3 rounded-lg px-2 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-600 dark:bg-brand-500/10">
                  <Play className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1 text-sm">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="truncate font-medium">{name(r)}</span>
                    <Marks r={r} currency={data.currency} />
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-zinc-500">
                    <span>{dateTime(Number(r.started_at), meta.site.timezone)}</span>
                    <span className="flex items-center gap-1">
                      <Favicon domain={r.referrer_domain as string | null} size={12} />
                      <span>
                        {String(r.source || "Direct")}
                        <AdMark channel={r.channel} />
                      </span>
                    </span>
                    <span className="flex items-center gap-1">
                      <Flag country={r.country as string | null} /> {String(r.city || countryName(r.country as string | null))}
                      <DeviceIcon device={r.device as string | null} className="h-3 w-3" />
                    </span>
                    <span className="max-w-[16rem] truncate font-mono">{String(r.entry_page ?? "")}</span>
                  </span>
                </span>
                <span className="shrink-0 text-right text-xs text-zinc-500">
                  <span className="block text-sm font-medium text-zinc-800 tabular dark:text-zinc-200">{length(r)}</span>
                  {Number(r.pages)} {Number(r.pages) === 1 ? "page" : "pages"}
                </span>
              </a>
            </li>
          ))}
        </ul>
        {(page > 0 || data?.more) && (
          <div className="mt-4 flex justify-between text-sm text-zinc-500">
            <button disabled={!page} onClick={() => setPage(page - 1)} className="hover:text-zinc-900 disabled:opacity-30 dark:hover:text-zinc-100">
              ← Newer
            </button>
            <button disabled={!data?.more} onClick={() => setPage(page + 1)} className="hover:text-zinc-900 disabled:opacity-30 dark:hover:text-zinc-100">
              Older →
            </button>
          </div>
        )}
      </Card>
    </div>
  );
}

interface Details {
  recording: Row;
  events: Row[];
  payments: Row[];
  others: Row[];
  currency: string;
  canDelete: boolean;
}

export function RecordingPage({ id }: { id: string }) {
  const { apiBase, pageBase, meta, isPublic } = useSite();
  const [, navigate] = useLocation();
  const base = apiBase ? `${apiBase}/replay/recordings/${encodeURIComponent(id)}` : null;
  const { data, error } = useApi<Details>(base);
  const [failed, setFailed] = useState<Error>();
  let body: ReactNode = <Loading />;
  if (error) body = <ErrorBox error={error} />;
  else if (data) {
    const r = data.recording;
    const remove = async () => {
      if (!confirm("Delete this recording? This can't be undone.")) return;
      try {
        await api(base!, { method: "DELETE" });
        navigate("/recordings");
      } catch (err) {
        setFailed(err as Error);
      }
    };
    body = (
      <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {isPublic && !meta?.visitors ? (
                <span className="text-lg font-semibold">{name(r)}</span>
              ) : (
                <Link href={`/visitors/${r.visitor_id}`} className="text-lg font-semibold hover:underline">
                  {name(r)}
                </Link>
              )}
              <Marks r={{ ...r, revenue: data.payments.reduce((a, p) => a + Number(p.revenue), 0) }} currency={data.currency} />
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-sm text-zinc-500">
              <span>{dateTime(Number(r.started_at), meta?.site.timezone)}</span>
              <span>
                {String(r.source || "Direct")}
                <AdMark channel={r.channel} />
              </span>
              <span className="flex items-center gap-1">
                <DeviceIcon device={r.device as string | null} className="h-3.5 w-3.5" /> {[r.browser, r.os].filter(Boolean).join(" · ")}
              </span>
            </div>
          </div>
          {data.canDelete && (
            <Button size="sm" variant="ghost" onClick={remove}>
              <Trash2 className="h-3.5 w-3.5" /> Delete
            </Button>
          )}
        </div>
        <ErrorBox error={failed} />
        <Card className="p-3 sm:p-4">
          <Later fallback={<Loading />}>
            <Player base={base!} parts={Number(r.parts)} startedAt={Number(r.started_at)} events={data.events} payments={data.payments} currency={data.currency} />
          </Later>
        </Card>
        {data.others.length > 0 && (
          <Card className="p-4">
            <h3 className="mb-2 text-sm font-semibold">Other visits of this visitor</h3>
            <ul className="space-y-1 text-sm">
              {data.others.map((o) => (
                <li key={String(o.id)}>
                  <a href={recordingLink(pageBase, String(o.id))} className="hover:underline">
                    {dateTime(Number(o.started_at), meta?.site.timezone)} <span className="text-zinc-500">· {length(o)}</span>
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </>
    );
  }
  return (
    <div className="space-y-4">
      <Link href="/recordings" className="inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100">
        <ArrowLeft className="h-4 w-4" /> Recordings
      </Link>
      {body}
    </div>
  );
}
