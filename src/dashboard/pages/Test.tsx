import { ArrowLeft, Info, Pencil, Trash2 } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { ChangesList, TestChanges } from "../components/TestChanges";
import { Button, Card, CopyButton, cx, ErrorBox, Loading, Modal } from "../components/ui";
import { api, ApiError, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num, pct } from "../lib/format";
import { day, decides, mayKeep, pagesText, share, type Difference, type SharedTest, type TestItem, type TestReport } from "../lib/tests";
import { previewLink } from "../../shared/test-rules";
import { askToStop, askToTurnOn, warningsOf, whoHas } from "../../shared/test-words";
import { WHOLE } from "../../shared/tests";
import { TestBadge } from "./Tests";

const DAY = 86_400_000;
const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/tests-in-code.md";
/** From then on the page asks to build the new version in. */
const REMIND = 14 * DAY;

interface Answer {
  test: TestItem;
  report: TestReport | null;
  /** The pages that the website's line for tests has to know. None: every page. */
  line: string[] | null;
  canEdit: boolean;
}
type Ask = "start" | "stop" | "keep" | "delete";

export function TestPage({ id }: { id: string }) {
  const { site } = useSite();
  const [, navigate] = useLocation();
  const base = site ? `/api/sites/${site.id}/tests/${id}` : null;
  const { data, loading, error, reload } = useApi<Answer>(base);
  const [asking, setAsking] = useState<Ask | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  // They come back from their own page, where they changed something.
  useEffect(() => {
    const look = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", look);
    // With two windows side by side, this one was visible all the time.
    window.addEventListener("focus", look);
    return () => {
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
    };
  }, [reload]);
  // What's in the dialog must be what they've read, so it closes when the test has changed.
  const version = data?.test.updated_at;
  useEffect(() => setAsking(null), [version]);
  if (!site || !base || (loading && !data)) return <Loading />;
  if (!data) return <ErrorBox error={error} />;
  const { test, report, line, canEdit } = data;
  const { kind, status, config } = test;
  const flag = kind === "flag";
  const tz = site.timezone;
  const canKeep = mayKeep(test, report);

  const act = async (what: Ask) => {
    setBusy(true);
    setProblem(null);
    try {
      await api(what === "delete" ? base : `${base}/${what}`, { method: what === "delete" ? "DELETE" : "POST", ...(what === "start" ? { body: { updated_at: test.updated_at } } : {}) });
      if (what === "delete") return navigate("/tests");
      setAsking(null);
      reload();
    } catch (err) {
      setProblem(err);
      // Someone else saved it. Show what it is now.
      if (err instanceof ApiError && err.status === 409) reload();
    }
    setBusy(false);
  };
  const ask = (what: Ask) => {
    setProblem(null);
    setAsking(what);
  };
  const words: Record<Ask, { title: string; text: ReactNode; button: string }> = {
    start: flag
      ? askToTurnOn(config)
      : { title: "Start the test", text: `From now on, half of the visitors on ${config.pages.length ? "these pages" : "your website"} see the new version, for ${config.weeks} weeks. Until then you can stop it, but not change it. A test runs once. The owners get an email.`, button: "Start" },
    stop: askToStop(test.kind, status),
    keep: { title: "Show the new version to everyone", text: "That's a bridge until you've built the change into your website. OpenRev reminds you here after two weeks.", button: "Show it to everyone" },
    delete: { title: `Delete “${test.name}”`, text: "This can't be undone.", button: "Delete" },
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <BackLink />
        <h1 className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">{test.name}</h1>
        <TestBadge test={test} />
        <span className="flex-1" />
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            {status === "draft" && (
              <Button variant="ghost" onClick={() => ask("delete")} aria-label="Delete">
                <Trash2 className="h-4 w-4" />
              </Button>
            )}
            {status === "draft" && !flag && (
              <Link href={`/tests/${id}/edit`} className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800">
                <Pencil className="h-4 w-4" /> Change
              </Link>
            )}
            {status === "draft" && (
              <Button variant="primary" onClick={() => ask("start")}>
                {words.start.button}
              </Button>
            )}
            {(status === "live" || status === "kept") && <Button onClick={() => ask("stop")}>{words.stop.button}</Button>}
            {canKeep && (
              <Button variant={report?.verdict === "new" ? "primary" : "secondary"} onClick={() => ask("keep")}>
                Show the new version to everyone
              </Button>
            )}
          </div>
        )}
      </div>
      <ErrorBox error={error ?? (asking ? null : problem)} />
      {status === "kept" && <Kept since={test.kept_at ?? test.updated_at} tz={tz} />}
      {report && <Result report={report} test={test} tz={tz} />}
      {flag && <Share key={config.share} test={test} path={base} canEdit={canEdit} onDone={reload} />}
      {flag && <People key={config.people.join()} test={test} path={base} canEdit={canEdit} onDone={reload} />}
      <TestChanges test={test} report={report} line={line} path={base} canEdit={canEdit} />
      <About test={test} domain={site.domain} tz={tz} />
      <Modal open={asking !== null} onClose={() => !busy && setAsking(null)} title={asking && words[asking].title}>
        {asking && (
          <div className="space-y-4">
            <p className="text-sm text-zinc-600 dark:text-zinc-400">{words[asking].text}</p>
            {asking === "start" && config.changes && <ChangesList changes={config.changes} />}
            <ErrorBox error={problem} />
            <div className="flex justify-end gap-2">
              <Button onClick={() => setAsking(null)} disabled={busy}>
                Cancel
              </Button>
              <Button variant={asking === "delete" ? "danger" : "primary"} loading={busy} onClick={() => act(asking)}>
                {words[asking].button}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

/** A test or flag on a share link: what came of it, and nothing to do. */
export function SharedTestPage({ id }: { id: string }) {
  const { statsBase, meta } = useSite();
  const { data, loading, error } = useApi<{ test: SharedTest; report: TestReport | null }>(`${statsBase}/tests/${encodeURIComponent(id)}`);
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox error={error} />;
  const { test, report } = data;
  const { config } = test;
  const tz = meta?.site.timezone;
  const rows: [string, string][] =
    test.kind === "flag"
      ? [["Visitors who have it", share(config.share)]]
      : [
          ...(config.pages ? [["Pages", pagesText({ pages: config.pages })] as [string, string]] : []),
          ["What decides", decides(config)],
          ["Length", `${config.weeks} weeks`],
          ["Started", day(test.started_at!, tz)],
          ...(test.ended_at ? [["Ended", day(test.ended_at, tz)] as [string, string]] : []),
          ...(test.status === "kept" && test.kept_at ? [["For everyone since", day(test.kept_at, tz)] as [string, string]] : []),
        ];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <BackLink />
        <h1 className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">{test.name}</h1>
        <TestBadge test={test} />
      </div>
      <ErrorBox error={error} />
      {report && <Result report={report} test={test} tz={tz} />}
      <Card className="p-5">
        <Facts rows={rows} />
      </Card>
    </div>
  );
}

const BackLink = () => (
  <Link href="/tests" className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label="Back to all tests and flags">
    <ArrowLeft className="h-4 w-4" />
  </Link>
);

const Facts = ({ rows }: { rows: [string, ReactNode][] }) => (
  <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
    {rows.map(([label, value]) => (
      <div key={label} className="flex justify-between gap-3 sm:justify-start">
        <dt className="shrink-0 text-zinc-500 sm:w-36">{label}</dt>
        <dd className="min-w-0 text-right [overflow-wrap:anywhere] sm:text-left">{value}</dd>
      </div>
    ))}
  </dl>
);

const Note = ({ children }: { children: ReactNode }) => (
  <div className="flex gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
    <Info className="mt-0.5 h-4 w-4 shrink-0" />
    <div className="min-w-0 [overflow-wrap:anywhere]">{children}</div>
  </div>
);

function Kept({ since, tz }: { since: number; tz: string }) {
  if (Date.now() - since < REMIND) return <p className="text-sm text-zinc-500">Everyone has had the new version since {day(since, tz)}. Build it into your website, then show the original here again.</p>;
  return (
    <Note>
      Everyone has had the new version since {day(since, tz)}. Please build it into your website now, then show the original here again. Google asks websites to remove what belongs to a test soon after it's over, and may act on tests that run for much longer than they need to. The page also loads faster without it. Nothing is turned off by itself.
    </Note>
  );
}

const signed = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v * 100)}%`;

function Result({ report, test, tz }: { report: TestReport; test: Pick<TestItem, "started_at" | "ends_at" | "ended_at">; tz?: string }) {
  const { state, versions, counts, goal } = report;
  const sold = versions.some((v) => v.money);
  const did = goal === null ? "Bought" : `Reached “${goal}”`;
  const going = state === "running";
  const left = going ? Math.max(0, Math.ceil((test.ends_at! - Date.now()) / DAY)) : 0;
  const total = going ? Math.round((test.ends_at! - test.started_at!) / DAY) : 1;
  return (
    <>
      {warningsOf(report).map((text) => (
        <Note key={text}>{text}</Note>
      ))}
      <Card className="p-5">
        <div className="text-2xl font-semibold">{report.answer}</div>
        <p className="mt-1 max-w-3xl text-sm text-zinc-600 [overflow-wrap:anywhere] dark:text-zinc-400">{report.advice}</p>
        {(state === "harm" || state === "gone") && <p className="mt-2 text-xs text-zinc-500">It stopped on {day(test.ended_at!, tz)}. The planned end was {day(test.ends_at!, tz)}.</p>}
        {going && (
          <div className="mt-4 max-w-md">
            <div className="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
              <div className="h-full rounded-full bg-brand-600" style={{ width: `${Math.max(2, 100 - (left / total) * 100)}%` }} />
            </div>
            <div className="mt-1.5 flex justify-between text-xs text-zinc-500">
              <span>Since {day(test.started_at!, tz)}</span>
              <span>
                {left} {left === 1 ? "day" : "days"} left, until {day(test.ends_at!, tz)}
              </span>
            </div>
          </div>
        )}
        {report.early && (goal === null || sold) && (
          <p className="mt-2 text-xs text-zinc-500">
            {state === "decided" ? "Early" : "The numbers are early"}: refunds can still change this until {day(report.final_at!, tz)}.{state === "decided" && " They can take a winner away, but not make one."}
          </p>
        )}
      </Card>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {versions.map((v) => {
          const won = report.verdict === v.name;
          const rows: [string, string][] = [
            [counts === "visits" ? "Visits" : "Visitors", num(v.visitors, false)],
            ...(v.conversions === undefined ? [] : [[did, num(v.conversions, false)] as [string, string]]),
            ...(v.money === undefined || !sold ? [] : ([["Paid, less refunds", money(v.money, report.currency)], [counts === "visits" ? "Per visit" : "Per visitor", money(v.money_per_visitor ?? 0, report.currency, { cents: true })]] as [string, string][])),
          ];
          return (
            <Card key={v.name} className={cx("p-5", won && "ring-2 ring-brand-500")}>
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="font-semibold">{v.name === "new" ? "New version" : "Original"}</h2>
                {won && <span className="text-xs font-semibold text-brand-700 dark:text-brand-400">Winner</span>}
              </div>
              {v.rate !== undefined && <div className="tabular mt-1 text-3xl font-semibold">{pct(v.rate, 2)}</div>}
              <dl className="mt-3 space-y-1.5 text-sm">
                {rows.map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-3">
                    <dt className="min-w-0 text-zinc-500 [overflow-wrap:anywhere]">{label}</dt>
                    <dd className="tabular shrink-0 font-medium">{value}</dd>
                  </div>
                ))}
              </dl>
            </Card>
          );
        })}
      </div>
      {report.conversions !== undefined && (
        <p className="text-sm text-zinc-500">
          {num(report.conversions, false)} of them {goal === null ? "bought" : `reached “${goal}”`} so far, in both versions together. How many in each version shows at the end.
        </p>
      )}
      {report.difference !== undefined && report.verdict !== "untrusted" && <Differences report={report} />}
    </>
  );
}

function Differences({ report }: { report: TestReport }) {
  const { difference, money_difference, currency, goal, counts } = report;
  const cents = (v: number) => `${v > 0 ? "+" : ""}${money(v, currency, { cents: true })}`;
  const line = (d: Difference, f: (v: number) => string) => (
    <>
      <strong>{f(d.change)}</strong> <span className="text-zinc-500">likely between {f(d.low)} and {f(d.high)}</span>
    </>
  );
  return (
    <Card className="p-5">
      <h2 className="font-semibold">New version against the original</h2>
      <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-zinc-500">{goal === null ? "Share who buy" : "Share who reach the goal"}. This decides.</dt>
          <dd className="mt-0.5">{difference ? line(difference, signed) : "Too few to tell"}</dd>
        </div>
        {money_difference && (
          <div>
            <dt className="text-zinc-500">Money per {counts === "visits" ? "visit" : "visitor"}. It can only take a winner away.</dt>
            <dd className="mt-0.5">{line(money_difference, cents)}</dd>
          </div>
        )}
      </dl>
      {money_difference && <p className="mt-3 text-xs text-zinc-500">A few large orders can turn the money around, so it doesn't decide. Renewals don't count.</p>}
    </Card>
  );
}

/** How many visitors have a flag. It can change while it's on. */
function Share({ test, path, canEdit, onDone }: { test: TestItem; path: string; canEdit: boolean; onDone: () => void }) {
  const [percent, setPercent] = useState(String(test.config.share / 100));
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const parts = Math.round(Number(percent) * 100);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(path, { method: "PATCH", body: { share: parts, updated_at: test.updated_at } });
      onDone();
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };
  return (
    <Card className="p-5">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="flex flex-wrap items-end gap-3">
          <label>
            <span className="label">Visitors who have it</span>
            <span className="flex items-center gap-2 text-sm">
              <input className="input !w-28" type="number" required min={0} max={WHOLE / 100} step={0.01} disabled={!canEdit} value={percent} onChange={(e) => setPercent(e.target.value)} /> %
            </span>
          </label>
          {canEdit && (
            <Button type="submit" loading={busy} disabled={percent === "" || parts === test.config.share}>
              Save
            </Button>
          )}
        </div>
        <p className="text-xs text-zinc-500">{test.status === "live" ? "It changes within about 90 seconds." : "The flag is off, so nobody has it yet."} With a larger share, everyone who has it keeps it.</p>
        <ErrorBox error={error} />
      </form>
    </Card>
  );
}

/** Who has a flag whatever its share. */
function People({ test, path, canEdit, onDone }: { test: TestItem; path: string; canEdit: boolean; onDone: () => void }) {
  const [text, setText] = useState(test.config.people.join("\n"));
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const people = [...new Set(text.split("\n").map((id) => id.trim()))].filter(Boolean);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(path, { method: "PATCH", body: { people, updated_at: test.updated_at } });
      onDone();
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };
  return (
    <Card className="p-5">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="block">
          <span className="label">People who always have it</span>
          <textarea className="input min-h-24 font-mono text-xs" value={text} disabled={!canEdit} onChange={(e) => setText(e.target.value)} placeholder={"usr_123\nusr_456"} autoComplete="off" spellCheck={false} />
        </label>
        <p className="text-xs text-zinc-500">
          One user id per line, as your website gives it to <code className="code">identify</code>. It works where your own server asks for the flag, and says who is signed in. The list is never sent to a browser.{" "}
          <a className="underline" href={`${DOCS}#a-flag-for-certain-people`} target="_blank" rel="noreferrer">
            How to set it up
          </a>
        </p>
        {canEdit && (
          <Button type="submit" loading={busy} disabled={people.join("\n") === test.config.people.join("\n")}>
            Save
          </Button>
        )}
        <ErrorBox error={error} />
      </form>
    </Card>
  );
}

function About({ test, domain, tz }: { test: TestItem; domain: string; tz: string }) {
  const { config, kind, status } = test;
  const flag = kind === "flag";
  // A draft isn't public, so its link has a secret. A test that's over can't be shown any more.
  const secret = status === "draft" ? test.preview : null;
  const inCode = !config.changes;
  const link = (version: string) => previewLink(domain, test, version, secret);
  const rows: [string, ReactNode][] = [
    ["Key in your code", <code key="key" className="code [overflow-wrap:anywhere]">{test.key}</code>],
    ...(flag
      ? []
      : ([
          ["Pages", pagesText(config)],
          ["What decides", decides(config)],
          ["Length", `${config.weeks} weeks`],
          ...(test.config.checked ? [["Changes checked", `${day(test.config.checked, tz)}${test.app?.looked ? `, by ${test.app.name}` : ""}`]] : []),
          ...(test.started_at ? [["Started", `${day(test.started_at, tz)}${test.app ? `, by ${test.app.name}` : ""}`]] : test.app ? [["Made by", test.app.name]] : []),
          ...(test.ended_at ? [["Ended", day(test.ended_at, tz)]] : []),
        ] as [string, ReactNode][])),
  ];
  return (
    <Card className="space-y-4 p-5">
      {config.about && <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{config.about}</p>}
      <Facts rows={rows} />
      {status !== "ended" && (
        <div>
          <h2 className="text-sm font-medium">See a version yourself</h2>
          <p className="mb-2 text-xs text-zinc-500">These links show it {inCode ? "on this page" : "for one visit"}, without counting you.{secret && " Only people with the link see a draft."}</p>
          <div className="flex flex-wrap gap-2">
            {(flag ? [["on", "Turned on"], ["off", "Turned off"]] : [["new", "New version"], ["original", "Original"]]).map(([version, label]) => (
              <CopyButton key={version} text={link(version)} label={`Copy link: ${label}`} />
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
