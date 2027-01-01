import { CheckCircle2, HeartPulse, Info } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Button, Card, cx, Empty, ErrorBox, Spinner, Toggle } from "../components/ui";
import { api, useApi } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { money, num, pct, timeAgo } from "../lib/format";

interface From {
  page?: string;
  address?: string;
  source?: string;
  visits: number;
}

interface Problem {
  kind: string;
  target: string;
  level: "high" | "medium" | "low";
  visits: number;
  revenue?: number;
  detail: { from?: From[]; recording?: string };
  title: string;
  text: string;
  fix: string;
  started_at: number;
  ended_at: number | null;
  ignored: boolean;
}

interface HealthResponse {
  currency: string;
  checked_at: number | null;
  last_pageview: number | null;
  pageviews: number;
  enough: boolean;
  status_share: number | null;
  site_check: { on: boolean; checked_at: number | null; outcome: "ok" | "refused" | "not_allowed" | "no_answer" | "no_visits" | "slow" | null; pages: number };
  uptime: {
    on: boolean;
    path?: string;
    state: "waiting" | "unknown" | "up" | "down" | null;
    why: "refused" | "visitors" | "not_allowed" | "no_visits" | "never" | "server" | "late" | null;
    checked_at: number | null;
    every_minutes: number;
    jobs_wait: boolean;
    periods: { days: number; up: number | null; measured: number }[];
    outages: { started_at: number; ended_at: number | null; reason: string | number; sure: boolean }[];
  };
  /** Not on share links. */
  page_errors?: { on: boolean; collected: boolean; left_out: { day: string; errors: number }[] };
  problems: Problem[];
  ignored: Problem[];
  ended: Problem[];
}

const LEVELS = {
  high: { label: "Fix now", dot: "bg-red-500", text: "text-red-600 dark:text-red-400" },
  medium: { label: "Worth fixing", dot: "bg-amber-400", text: "text-amber-600 dark:text-amber-400" },
  low: { label: "Nice to have", dot: "bg-zinc-400", text: "text-zinc-600 dark:text-zinc-400" },
};

const day = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });

function Sources({ from }: { from: From[] }) {
  return (
    <ul className="mt-2 space-y-1 text-xs text-zinc-500">
      {from.map((f, i) => (
        <li key={i} className="flex gap-2">
          <span className="w-16 shrink-0 text-right tabular-nums">
            {num(f.visits)} {f.visits === 1 ? "visit" : "visits"}
          </span>
          <span className="min-w-0 break-all">{f.page !== undefined ? <>from {f.page}, on your website</> : (f.address ?? (f.source === "Direct" ? "opened directly" : f.source))}</span>
        </li>
      ))}
    </ul>
  );
}

function ProblemCard({ p, currency, ignored, onChange }: { p: Problem; currency: string; ignored?: boolean; onChange: () => void }) {
  const { site, role, isPublic, meta } = useSite();
  // A demo instance's share link can have this tab without that one.
  const openSpeed = p.kind === "slow_page" && (!isPublic || !!meta?.speed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const level = LEVELS[p.level];
  const from = p.detail.from ?? [];
  return (
    <Card className={cx("p-4", ignored && "opacity-70")}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <div className={cx("flex items-center gap-1.5 text-xs font-medium", level.text)}>
            <span className={cx("h-2 w-2 rounded-full", level.dot)} /> {level.label}
            <span className="font-normal text-zinc-500">· since {day(p.started_at)}</span>
          </div>
          <h2 className="mt-1 font-semibold break-words">{p.title}</h2>
        </div>
        {!!p.revenue && p.revenue > 0 && (
          <div className="text-sm">
            <span className="font-medium">{money(p.revenue, currency)}</span> <span className="text-xs text-zinc-500">{p.kind === "payments_untraced" ? "without a source" : "from visitors who saw it, in 30 days"}</span>
          </div>
        )}
      </div>
      <p className="mt-1 text-sm break-words text-zinc-600 dark:text-zinc-400">{p.text}</p>
      <p className="mt-2 text-sm">
        <span className="font-medium">What to do:</span> {p.fix}
      </p>
      {from.length > 1 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-zinc-500">Where they came from</summary>
          <Sources from={from} />
        </details>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {openSpeed && (
          <Link href="/speed" className="text-sm font-medium text-brand-600 hover:underline dark:text-brand-400">
            Open Speed
          </Link>
        )}
        {p.detail.recording && (
          <Link href={`/recordings/${p.detail.recording}`} className="text-sm font-medium text-brand-600 hover:underline dark:text-brand-400">
            Watch a recording with it
          </Link>
        )}
        {canEdit(role) && (
          <Button
            size="sm"
            variant="ghost"
            className={openSpeed || p.detail.recording ? undefined : "-ml-2.5"}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await api(`/api/sites/${site!.id}/health/ignore`, { body: { kind: p.kind, target: p.target, ignored: !ignored } });
                onChange();
              } catch (err) {
                setError(err);
              } finally {
                setBusy(false);
              }
            }}
          >
            {ignored ? "Stop ignoring" : "Ignore"}
          </Button>
        )}
      </div>
      <ErrorBox error={error} />
    </Card>
  );
}

/** A setting of the website that finds more problems: off until an admin turns it on. `said`: how it goes. `sure`: asked before it's turned off. */
function Extra({ name, checked, label, help, said, sure, onChange, children }: { name: "siteCheck" | "uptime" | "errors"; checked: boolean; label: string; help: string; said: ReactNode; sure?: string; onChange: () => void; children?: ReactNode }) {
  const { site, role, reloadSite } = useSite();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <Card className="space-y-2 p-4">
      <Toggle
        checked={checked}
        disabled={busy || !canEdit(role)}
        label={label}
        help={help}
        onChange={async (on) => {
          if (!on && sure && !confirm(sure)) return;
          setBusy(true);
          setError(null);
          try {
            await api(`/api/sites/${site!.id}`, { method: "PATCH", body: { settings: { [name]: on } } });
            reloadSite();
            onChange();
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      />
      {said && <p className="text-xs text-zinc-500">{said}</p>}
      {children}
      <ErrorBox error={error} />
    </Card>
  );
}

/** A day as the server names it, in the website's timezone. */
const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function PageErrors({ errors, onChange }: { errors: NonNullable<HealthResponse["page_errors"]>; onChange: () => void }) {
  const left = errors.left_out.reduce((sum, d) => sum + d.errors, 0);
  const said = !errors.on ? null : left ? (
    `OpenRev only takes so many errors a day, and left out ${num(left)}: on ${errors.left_out.map((d) => dayName(d.day)).join(", ")}. Problems from ${errors.left_out.length === 1 ? "that day" : "those days"} can be missing here.`
  ) : !errors.collected ? (
    <>
      No error came in within the last 7 days. If your website loads OpenRev through a proxy of its own, that has to forward <code className="code">/js/script.errors.js</code> too.
    </>
  ) : null;
  return (
    <Extra
      name="errors"
      checked={errors.on}
      label="Find errors on your pages"
      help="When a script fails, or a script or stylesheet doesn't load, OpenRev collects the message, file and line with the page, the browser and the visit. Errors that several visitors had are listed here. Turning this off deletes them all."
      said={said}
      sure="Stop collecting errors, and delete those collected so far? This can't be undone."
      onChange={onChange}
    />
  );
}

/** The daily look at the website itself. */
function SiteCheck({ check, onChange }: { check: HealthResponse["site_check"]; onChange: () => void }) {
  const said = !check.on
    ? null
    : !check.checked_at
      ? "The first look is usually within 10 minutes. It can take a day when it was on before, or many websites wait."
      : {
          ok: `Last looked ${timeAgo(check.checked_at)}, at ${check.pages} ${check.pages === 1 ? "page" : "pages"}.`,
          refused: `Your website turned OpenRev away (${timeAgo(check.checked_at)}), so this can't tell much. If you use a firewall or bot protection, allow "OpenRevBot".`,
          not_allowed: `Your robots.txt asks OpenRevBot to stay away (${timeAgo(check.checked_at)}), so OpenRev doesn't look.`,
          no_visits: "OpenRev looks once visits to your website came in, so that it only opens websites with your tracking code.",
          slow: `OpenRev ran out of time ${timeAgo(check.checked_at)}: your website answers slowly, or this server's network has a problem. It tries again later.`,
          no_answer: `Your website didn't answer ${timeAgo(check.checked_at)}. OpenRev tries again soon.`,
        }[check.outcome ?? "ok"];
  return (
    <Extra
      name="siteCheck"
      checked={check.on}
      label="Look at the website itself every day"
      help="OpenRev opens a few pages of your website a day, without a browser, and tells you when it's down, its certificate is about to end, pages in your sitemap are gone, redirects drop campaign tags, or pages are hidden from search engines."
      said={said}
      onChange={onChange}
    />
  );
}

const time = (t: number) => new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** "3 h 20 min" */
function length(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  return (d ? [`${d} d`, h && `${h} h`] : [h && `${h} h`, m && `${m} min`]).filter(Boolean).join(" ");
}

/** Rounded down, also to the last digit: 100% is only for no outage at all. */
const share = (n: number, digits: number) => `${(Math.floor(n * 100 * 10 ** digits + 1e-6) / 10 ** digits).toLocaleString("en-US", { maximumFractionDigits: digits })}%`;

const REASONS: Record<string, string> = { unreachable: "no answer", certificate: "its certificate wasn't valid", circles: "it redirected in circles" };

/** The page that's asked for: the home page, unless an admin picks another. */
function WatchedPage({ path, onChange }: { path: string; onChange: () => void }) {
  const { site, reloadSite } = useSite();
  const [value, setValue] = useState(path);
  // The path as it was loaded or saved last. What was typed since then stays when the report is loaded again.
  const known = useRef(path);
  useEffect(() => {
    const before = known.current;
    known.current = path;
    setValue((v) => (v === before ? path : v));
  }, [path]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <form
      className="space-y-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api(`/api/sites/${site!.id}`, { method: "PATCH", body: { settings: { uptimePath: value } } });
          known.current = value;
          reloadSite();
          onChange();
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Page to ask for
        <input className="input min-w-0 flex-1" value={value} maxLength={300} placeholder="/" onChange={(e) => setValue(e.target.value)} />
        <Button size="sm" variant="secondary" loading={busy} disabled={(value.trim() || "/") === path}>
          Save
        </Button>
      </label>
      <ErrorBox error={error} />
    </form>
  );
}

/** Whether the website is up, from a look every few minutes. */
function Uptime({ up, onChange }: { up: HealthResponse["uptime"]; onChange: () => void }) {
  const { site, role, isPublic } = useSite();
  const measured = up.periods.some((p) => p.up !== null);
  const why = {
    refused: 'Your website turns OpenRev away, so there\'s no telling. If you use a firewall or bot protection, allow "OpenRevBot".',
    visitors: 'OpenRev gets no answer, but visitors can load your pages, so it may be kept out. If you use a firewall or bot protection, allow "OpenRevBot".',
    not_allowed: "Your robots.txt asks OpenRevBot to stay away from this page, so OpenRev doesn't ask for it.",
    no_visits: "OpenRev starts once visits to your website came in, so that it only opens websites with your tracking code.",
    never: "OpenRev couldn't reach your website yet. It says \"down\" only for a website that answered before.",
    server: "The server OpenRev runs on has a problem with its own network, or ran out of time.",
    late: `The last look was ${up.checked_at ? timeAgo(up.checked_at) : "a while ago"}. The scheduled jobs of this server don't run often enough.`,
  };
  const now = !up.on ? null : up.state === "waiting" ? (
    "The first look is usually within 10 minutes."
  ) : up.state === "unknown" ? (
    `Not measured right now. ${why[up.why ?? "server"]}`
  ) : (
    <span className="inline-flex items-center gap-1.5">
      <span className={cx("h-2 w-2 shrink-0 rounded-full", up.state === "up" ? "bg-money-500" : "bg-red-500")} />
      {up.state === "up" ? "Up" : "Down"}, seen {timeAgo(up.checked_at!)}.
    </span>
  );
  return (
    <Extra
      name="uptime"
      checked={up.on}
      label="Watch whether your website is up"
      help={`OpenRev asks for one page about every ${up.every_minutes} minutes, and tells you when it fails twice in a row, and when it's back.${up.jobs_wait ? " On this server that isn't reliable: its background jobs only start when visits come in, or once a day, and a website that's down sends no visits. Whoever runs the server can set up a cron job every 10 minutes." : ""}`}
      said={now}
      onChange={onChange}
    >
      {up.on && !isPublic && canEdit(role) && <WatchedPage key={site!.id} path={up.path ?? "/"} onChange={onChange} />}
      {measured && (
        <>
          <dl className="grid grid-cols-3 gap-3 pt-1">
            {up.periods.map((p) => (
              <div key={p.days}>
                <dt className="text-xs text-zinc-500">Last {p.days} days</dt>
                <dd className="text-lg font-semibold tabular-nums">{p.up === null ? "–" : share(p.up, 2)}</dd>
                <dd className="text-xs text-zinc-500">{p.measured >= 0.99 ? "up" : p.measured < 0.01 ? "up, in the less than 1% measured" : `up, in the ${share(p.measured, 0)} measured`}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs text-zinc-500">
            OpenRev looks every {up.every_minutes} minutes at best, from one place. It can miss shorter outages, and those only some visitors have. Times are off by a few minutes. What it couldn't measure isn't counted.
          </p>
        </>
      )}
      {!!up.outages.length && (
        <div>
          <h3 className="text-sm font-medium">Last outages</h3>
          <ul className="mt-1 divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
            {up.outages.map((o) => (
              <li key={o.started_at} className="flex flex-wrap items-center gap-x-3 py-1.5">
                <span className="min-w-0 flex-1">
                  {time(o.started_at)}: {typeof o.reason === "number" ? `error ${o.reason}` : (REASONS[o.reason] ?? o.reason)}
                </span>
                <span className="text-xs text-zinc-500">{o.ended_at === null ? "still down" : `${o.sure ? "about" : "at least"} ${length(o.ended_at - o.started_at)}`}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Extra>
  );
}

export function HealthPage() {
  const { site, statsBase, role, isPublic } = useSite();
  const { data: d, error, reload } = useApi<HealthResponse>(`${statsBase}/health`);
  if (error) return <ErrorBox error={error} />;
  if (!d) return <Spinner />;
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold">Site Health</h1>
          <p className="text-sm text-zinc-500">What's wrong with your website, and what to do about it. The worst comes first.</p>
        </div>
        {d.checked_at && <p className="text-xs text-zinc-500">Checked {timeAgo(d.checked_at)}, every 6 hours</p>}
      </div>

      {/* First: a website can be down before its visits were ever checked. */}
      {d.problems.length ? (
        d.problems.map((p, i) => <ProblemCard key={`${p.kind} ${p.target} ${p.target.includes("[email]") ? i : ""}`} p={p} currency={d.currency} onChange={reload} />)
      ) : !d.checked_at ? (
        <Card className="p-4">
          <Empty title="Not checked yet" icon={<HeartPulse className="h-6 w-6" />}>
            OpenRev checks your website from its own visits, a few hours after the first ones come in.
          </Empty>
        </Card>
      ) : !d.enough ? (
        <Card className="p-4">
          <Empty title="Too few visits to tell" icon={<HeartPulse className="h-6 w-6" />}>
            {d.pageviews ? `Your website had ${num(d.pageviews)} ${d.pageviews === 1 ? "pageview" : "pageviews"} in the last 7 days.` : d.last_pageview ? `The last pageview came in on ${day(d.last_pageview)}.` : "No pageviews of your website came in yet."} OpenRev needs more to tell
            what's normal.
          </Empty>
        </Card>
      ) : (
        <Card className="p-4">
          <Empty title="No problems found" icon={<CheckCircle2 className="h-6 w-6 text-money-500" />}>
            OpenRev found nothing wrong in your visits. The last pageview came in {timeAgo(d.last_pageview!)}.
          </Empty>
        </Card>
      )}

      {/* A share link has nothing to turn on. */}
      {(!isPublic || d.site_check.on) && <SiteCheck check={d.site_check} onChange={reload} />}

      {(!isPublic || d.uptime.on) && <Uptime up={d.uptime} onChange={reload} />}

      {d.page_errors && (!isPublic || d.page_errors.on) && <PageErrors errors={d.page_errors} onChange={reload} />}

      {!!d.ignored.length && (
        <details>
          <summary className="cursor-pointer text-sm text-zinc-500">Ignored ({d.ignored.length})</summary>
          <div className="mt-3 space-y-3">
            {d.ignored.map((p, i) => (
              <ProblemCard key={`${p.kind} ${p.target} ${p.target.includes("[email]") ? i : ""}`} p={p} currency={d.currency} ignored onChange={reload} />
            ))}
          </div>
        </details>
      )}

      {!!d.ended.length && (
        <Card className="p-4">
          <h2 className="font-semibold">No longer there</h2>
          <ul className="mt-2 divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
            {d.ended.map((p, i) => (
              <li key={`${p.kind} ${p.target} ${p.started_at} ${p.target.includes("[email]") ? i : ""}`} className="flex flex-wrap items-center gap-x-3 py-2">
                <span className="min-w-0 flex-1 break-words">{p.title}</span>
                {p.ignored && canEdit(role) && (
                  <Button size="sm" variant="ghost" onClick={() => void api(`/api/sites/${site!.id}/health/ignore`, { body: { kind: p.kind, target: p.target, ignored: false } }).then(reload)}>
                    Stop ignoring
                  </Button>
                )}
                <span className="text-xs text-zinc-500">
                  {day(p.started_at)} to {day(p.ended_at!)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {(d.status_share !== null || canEdit(role)) && (
        <div className="flex gap-2 text-xs text-zinc-500">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <p>
            {d.status_share !== null && (
              <>Not every browser tells whether a page exists: OpenRev knows it for {pct(d.status_share)} of the last 7 days' pageviews, and finds broken pages among those. </>
            )}
            {canEdit(role) && (
              <>
                To hear about new problems, add an alert in{" "}
                <Link href="/settings/alerts" className="underline">
                  Settings → Alerts
                </Link>
                .
              </>
            )}
          </p>
        </div>
      )}
    </div>
  );
}
