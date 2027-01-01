import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { PageList } from "../components/PageList";
import { Button, Card, cx, ErrorBox, Loading, Spinner, Tabs } from "../components/ui";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { num, pct } from "../lib/format";
import type { TestItem } from "../lib/tests";
import { DEFAULT_TEST, TEST_LIMITS, TEST_WEEKS, type TestConfig } from "../../shared/test-rules";

/** Makes a test, or changes a draft. */
export function TestEditorPage({ id }: { id?: string }) {
  const { site, canSeeRevenue, statsBase } = useSite();
  const goals = useApi<{ goals: string[] }>(statsBase ? `${statsBase}/goal-names` : null);
  const stored = useApi<{ test: TestItem; canEdit: boolean }>(site && id ? `/api/sites/${site.id}/tests/${id}` : null);
  const error = goals.error ?? stored.error;
  if (error) return <ErrorBox error={error} />;
  if (!site || !goals.data || (id && !stored.data)) return <Loading />;
  const test = stored.data?.test;
  if (test && test.status !== "draft") return <ErrorBox error="A test can't change once it has started. Stop it and make a new one." />;
  return <Editor test={test} goals={goals.data.goals} purchases={canSeeRevenue} />;
}

function Editor({ test, goals, purchases }: { test?: TestItem; goals: string[]; purchases: boolean }) {
  const { site } = useSite();
  const [, navigate] = useLocation();
  const [name, setName] = useState(test?.name ?? "");
  const [config, setConfig] = useState<TestConfig>(test?.config ?? { ...DEFAULT_TEST, goal: purchases ? null : (goals[0] ?? null) });
  /** Until someone picks a length, it's the one that the website needs. */
  const [picked, setPicked] = useState(!!test);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const set = (more: Partial<TestConfig>) => setConfig((c) => ({ ...c, ...more }));
  const base = `/api/sites/${site!.id}/tests`;
  const cookieless = !!(site as { settings?: { cookieless?: boolean } }).settings?.cookieless;
  // A goal that the website never had may be new, and nobody reached it yet.
  const names = config.goal && !goals.includes(config.goal) ? [config.goal, ...goals] : goals;

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const { share: _share, ...body } = config;
      const saved = await api<{ test: TestItem }>(test ? `${base}/${test.id}` : base, { method: test ? "PATCH" : "POST", body: { name, ...body, ...(test ? { updated_at: test.updated_at } : {}) } });
      navigate(`/tests/${saved.test.id}`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="flex items-center gap-3">
        <Link href={test ? `/tests/${test.id}` : "/tests"} className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label="Back">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <h1 className="text-lg font-semibold">{test ? "Change the test" : "New test"}</h1>
      </div>
      {!purchases && !names.length ? (
        <Card className="p-5 text-sm text-zinc-500">A test needs a goal, and this website has none yet. Members who can see revenue can also test on purchases.</Card>
      ) : (
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
          <Card className="space-y-5 p-5">
            <label className="block">
              <span className="label">Name</span>
              <input className="input" required maxLength={TEST_LIMITS.name} placeholder="Shorter headline on pricing" value={name} onChange={(e) => setName(e.target.value)} />
              <span className="help block">A short form of it is in your page's code while the test runs. Don't put a secret in it.</span>
            </label>
            <label className="block">
              <span className="label">What's different, and why it should be better (optional)</span>
              <textarea className="input" rows={3} maxLength={TEST_LIMITS.about} value={config.about} onChange={(e) => set({ about: e.target.value })} />
              <span className="help block">Only your team sees this. In two months you'll be glad you wrote it down.</span>
            </label>
            <PageList label="Pages with the change" help={`One per line, * is anything. Empty means every page. Only one test can run on a page.${site?.settings.appIds?.length ? " In your app, it's the screen, such as /Paywall. An app shows the new version with its own code, and needs the SDK for React Native 0.4.0, Swift 0.2.0 or Android 0.2.0, or later." : ""}`} value={config.pages} example="/pricing" onChange={(pages) => set({ pages })} />
            <PageList label="Not on these pages (optional)" help="For example your checkout: /checkout*" value={config.not} example="/checkout*" onChange={(not) => set({ not })} />
          </Card>
          <Card className="space-y-5 p-5">
            <label className="block">
              <span className="label">What decides</span>
              <select className="input" value={config.goal ?? ""} onChange={(e) => set({ goal: e.target.value || null })}>
                {purchases && <option value="">Purchases</option>}
                {names.map((g) => (
                  <option key={g} value={g}>
                    Goal: {g}
                  </option>
                ))}
              </select>
              <span className="help block">
                {cookieless
                  ? "This website has no cookies, so a version only holds for one visit. Test what people decide in one visit: whoever comes back may see the other version."
                  : "Pick something that people do within a week. Safari often forgets visitors after 7 days. Someone who comes back later may see the other version, and then a real difference looks smaller."}
              </span>
            </label>
            <div role="group" aria-labelledby="improvement">
              <div className="label" id="improvement">
                Improvement you hope for
              </div>
              <Tabs tabs={(["10", "20", "50"] as const).map((value) => ({ value, label: `${value}% more` }))} value={String(config.improvement) as "10" | "20" | "50"} onChange={(v) => set({ improvement: Number(v) })} />
            </div>
            <CanTest config={config} onWeeks={(weeks) => !picked && set({ weeks })} />
            <label className="block">
              <span className="label">How long</span>
              <select
                className="input"
                value={config.weeks}
                onChange={(e) => {
                  setPicked(true);
                  set({ weeks: Number(e.target.value) });
                }}
              >
                {Array.from({ length: TEST_WEEKS.max - TEST_WEEKS.min + 1 }, (_, i) => i + TEST_WEEKS.min).map((w) => (
                  <option key={w} value={w}>
                    {w} weeks
                  </option>
                ))}
              </select>
              <span className="help block">This can't change after the start. The winner is decided once, at the end.</span>
            </label>
          </Card>
        </div>
      )}
      <ErrorBox error={error} />
      <div className="flex justify-end gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={!purchases && !names.length}>
          {test ? "Save" : "Save as a draft"}
        </Button>
      </div>
    </form>
  );
}

interface Size {
  page: string | null;
  days: number;
  visitors: number;
  conversions: number;
  verdict: "yes" | "too_long" | "too_high" | "no_conversions" | "no_visitors" | "too_early";
  answer: string;
  advice: string;
  rate: number;
  weeks: number | null;
}

/** Whether this test can give an answer here: with the goal, the page and the improvement that were picked. */
function CanTest({ config, onWeeks }: { config: TestConfig; onWeeks: (weeks: number) => void }) {
  const { statsBase } = useSite();
  // The sums are for one page, or for the whole website.
  const page = config.pages.length === 1 && config.pages[0].startsWith("/") && !config.pages[0].includes("*") ? config.pages[0] : null;
  const ask = new URLSearchParams({ improvement: String(config.improvement), ...(config.goal ? { goal: config.goal } : {}), ...(page ? { page } : {}) });
  const { data, loading, error } = useApi<Size>(`${statsBase}/test-size?${ask}`);
  const [told, setTold] = useState<Size | null>(null);
  if (data && data !== told) {
    setTold(data);
    if (data.weeks) queueMicrotask(() => onWeeks(Math.min(TEST_WEEKS.max, data.weeks!)));
  }
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const good = data.verdict === "yes";
  return (
    <div aria-live="polite" className={cx("rounded-xl border p-4", good ? "border-zinc-200 dark:border-zinc-800" : "border-amber-200 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-500/10", loading && "opacity-50")}>
      <div className="text-xs text-zinc-500">Can this website test that?</div>
      <div className="mt-0.5 text-lg font-semibold">{data.answer}</div>
      <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">{data.advice}</p>
      <p className="mt-2 text-xs text-zinc-500">
        In the last {data.days} full days, {num(data.conversions, false)} of {num(data.visitors, false)} visitors{data.page ? ` who saw ${data.page}` : " of the whole website"} {config.goal ? `reached “${config.goal}”` : "bought"}
        {data.visitors > 0 && ` (${pct(data.rate, 2)})`}.{config.pages.length > 0 && !data.page && " Fewer of them see the pages above, so it takes longer than this."}
      </p>
    </div>
  );
}
