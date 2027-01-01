import { FlaskConical, Plus, ToggleRight } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Tick } from "../components/TestPermission";
import { Badge, Button, Card, Empty, ErrorBox, Loading, Modal } from "../components/ui";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { day, decides, pagesText, type SharedTest, type TestItem } from "../lib/tests";
import { whoHas } from "../../shared/test-words";
import type { TestStatus } from "../../shared/test-rules";

type Listed = SharedTest & Partial<Pick<TestItem, "app">> & { outcome: string | null };
interface Answer {
  tests: Listed[];
  /** Left out on a share link. */
  canEdit?: boolean;
  limits?: { name: number };
  assistants?: { allowed: number; personLooks: boolean };
}

export function TestBadge({ test }: { test: Pick<TestItem, "kind" | "status"> }) {
  if (test.kind === "flag") return <Badge color={test.status === "live" ? "green" : "zinc"}>{test.status === "live" ? "On" : "Off"}</Badge>;
  const looks: Record<TestStatus, [string, "zinc" | "green" | "brand"]> = { draft: ["Draft", "zinc"], live: ["Running", "green"], ended: ["Over", "zinc"], kept: ["New version for everyone", "brand"] };
  const [text, color] = looks[test.status];
  return <Badge color={color}>{text}</Badge>;
}

export function TestsPage() {
  const { site, meta, isPublic, statsBase } = useSite();
  const { data, loading, error, reload } = useApi<Answer>(isPublic ? `${statsBase}/tests` : site ? `/api/sites/${site.id}/tests` : null);
  const [adding, setAdding] = useState(false);
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox error={error} />;
  const parts: [string, string, Listed[]][] = [
    ["A/B tests", "Half of your visitors see a new version. After a few weeks, you know which one is better.", data.tests.filter((t) => t.kind === "test")],
    ["Feature flags", "Turn something on for a share of your visitors, and for everyone when it works.", data.tests.filter((t) => t.kind === "flag")],
  ];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Tests and flags</h1>
          <p className="text-sm text-zinc-500">Show some of your visitors something else, and see what it brings.</p>
        </div>
        {data.canEdit && (
          <div className="flex gap-2">
            <Button onClick={() => setAdding(true)}>
              <Plus className="h-4 w-4" /> New flag
            </Button>
            <Link href="/tests/new" className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 py-2 text-sm font-medium text-white shadow-sm transition hover:bg-brand-700">
              <Plus className="h-4 w-4" /> New test
            </Link>
          </div>
        )}
      </div>
      <ErrorBox error={error} />
      {parts.map(([title, about, tests], i) => (
        <section key={title} className="space-y-2">
          <div>
            <h2 className="font-semibold">{title}</h2>
            <p className="text-sm text-zinc-500">{about}</p>
          </div>
          <Card className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {tests.map((t) => (
              <Row key={t.id} test={t} tz={site?.timezone ?? meta?.site.timezone} />
            ))}
            {!tests.length && (
              <Empty title={i ? "No flags yet" : "No tests yet"} icon={i ? <ToggleRight className="h-6 w-6" /> : <FlaskConical className="h-6 w-6" />}>
                {isPublic ? null : i ? "Flags are for developers: your code asks whether to show something." : "Try another headline or picture. You change it by pointing at it on your page, without a developer."}
              </Empty>
            )}
          </Card>
        </section>
      ))}
      {site && data.canEdit && data.assistants && <ByAssistants siteId={site.id} {...data.assistants} running={data.tests.filter((t) => t.kind === "test" && t.status === "live" && t.app).length} onDone={reload} />}
      {site && data.limits && (
        <Modal open={adding} onClose={() => setAdding(false)} title="New flag">
          <NewFlag siteId={site.id} max={data.limits.name} />
        </Modal>
      )}
    </div>
  );
}

function Row({ test, tz }: { test: Listed; tz?: string }) {
  const { config, kind, status } = test;
  const what = kind === "flag" ? whoHas(config) : [...(config.pages ? [pagesText({ ...config, pages: config.pages })] : []), decides(config)].join(" · ");
  const when = kind === "flag" ? null : status === "live" ? `Until ${day(test.ends_at!, tz)}` : status === "draft" ? `${config.weeks} weeks` : `Ended ${day(test.ended_at!, tz)}`;
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-1 px-5 py-4">
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex items-center gap-2">
          <Link href={`/tests/${test.id}`} className="truncate font-medium hover:underline">
            {test.name}
          </Link>
          <span className="shrink-0">
            <TestBadge test={test} />
          </span>
        </div>
        <p className="truncate text-xs text-zinc-500">
          {what}
          {test.app && ` · ${status === "draft" ? "Made" : "Started"} by ${test.app.name}`}
        </p>
      </div>
      <div className="text-sm sm:text-right">
        {test.outcome && <div className="font-medium">{test.outcome}</div>}
        {when && <div className="text-xs text-zinc-500">{when}</div>}
      </div>
    </div>
  );
}

/** What connected assistants may do here, and how to end it. Shown once one may, or did. */
function ByAssistants({ siteId, allowed, personLooks, running, onDone }: { siteId: string; allowed: number; personLooks: boolean; running: number; onDone: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!allowed && !running) return null;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      setAsking(false);
      onDone();
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };
  const base = `/api/sites/${siteId}/tests`;
  const them = running === 1 ? "their test" : `their ${running} tests`;
  return (
    <section className="space-y-2">
      <div>
        <h2 className="font-semibold">Assistants</h2>
        <p className="text-sm text-zinc-500">
          {allowed ? `${allowed} connected ${allowed === 1 ? "assistant" : "assistants"} may make or start tests here, within limits that the person who connected it set.` : "No connected assistant may start tests here now. Those that still run were started before."}
        </p>
      </div>
      <Card className="flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="min-w-0 flex-1 basis-72">
          <Tick checked={personLooks} onChange={(on) => !busy && run(() => api(`${base}/assistants`, { method: "PATCH", body: { personLooks: on } }))} label="A person looks at each change first">
            Without this, an assistant that may start tests can check its changes itself.
          </Tick>
        </div>
        <Button onClick={() => setAsking(true)}>{running ? `Stop ${them}` : "Take the permission away"}</Button>
        {!asking && <ErrorBox error={error} />}
      </Card>
      <Modal open={asking} onClose={() => !busy && setAsking(false)} title={running ? `Stop ${them}` : "Take the permission away"}>
        <div className="space-y-4">
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            {running > 0 && "Everyone gets the original again within about 90 seconds, or when they reload a page that's open. There's no result. "}No assistant can make or start another test on this website. They can still read what they could before. To allow it again, disconnect the assistant and connect it again.
          </p>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setAsking(false)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} onClick={() => run(() => api(`${base}/stop-assistants`, { method: "POST" }))}>
              {running ? "Stop them" : "Take it away"}
            </Button>
          </div>
        </div>
      </Modal>
    </section>
  );
}

function NewFlag({ siteId, max }: { siteId: string; max: number }) {
  const [, navigate] = useLocation();
  const [name, setName] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const { test } = await api<{ test: TestItem }>(`/api/sites/${siteId}/tests`, { body: { kind: "flag", name } });
      navigate(`/tests/${test.id}`);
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
        void create();
      }}
    >
      <label className="block">
        <span className="label">Name</span>
        <input className="input" required autoFocus maxLength={max} placeholder="New checkout" value={name} onChange={(e) => setName(e.target.value)} />
        <span className="help block">Your code asks for it by a short form of the name. Anyone can read it there, so don't put a secret in it.</span>
      </label>
      <ErrorBox error={error} />
      <div className="flex justify-end">
        <Button type="submit" variant="primary" loading={busy}>
          Add it, turned off
        </Button>
      </div>
    </form>
  );
}
