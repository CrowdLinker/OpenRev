import { FlaskConical } from "lucide-react";
import { useState } from "react";
import { useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { num, pct } from "../lib/format";
import { useNear } from "../lib/near";
import type { RangeInfo } from "../lib/types";
import { RangeNote } from "./RangeNote";
import { Card, cx, ErrorBox, Spinner, Tabs } from "./ui";

interface Report {
  range: RangeInfo;
  goal: string | null;
  page: string | null;
  improvement: number;
  days: number;
  visitors: number;
  conversions: number;
  cookieless: boolean;
  verdict: "yes" | "too_long" | "too_high" | "no_conversions" | "no_visitors" | "too_early";
  answer: string;
  advice: string;
  rate: number;
  weeks: number | null;
  smallest_improvement: number | null;
}

/** Whether an A/B test, with any tool, would give an answer on this website. Reads nothing until it's on the screen. */
export function TestSizeCard() {
  const { meta, isPublic, canSeeRevenue } = useSite();
  // On a share link, goal names are only there with a tab that shows them.
  const named = !isPublic || !!meta?.sections?.some((s) => s === "dashboard" || s === "visitors");
  // Only with the funnels above it: before, the empty page would have it on the screen.
  return meta && (canSeeRevenue || named) ? <TestSize named={named} /> : null;
}

function TestSize({ named }: { named: boolean }) {
  const { statsBase, canSeeRevenue } = useSite();
  const [ref, near] = useNear("0px");
  const names = useApi<{ goals: string[] }>(near && named ? `${statsBase}/goal-names` : null);
  const goals = names.data?.goals ?? [];
  const [picked, setPicked] = useState<string>();
  const [text, setText] = useState("");
  const [page, setPage] = useState("");
  const [improvement, setImprovement] = useState<"10" | "20" | "50">("20");
  // "" is a purchase, which only viewers who see revenue can pick.
  const goal = picked ?? (canSeeRevenue ? "" : goals[0]);
  const ask = new URLSearchParams({ improvement, ...(goal ? { goal } : {}), ...(page ? { page } : {}) });
  const { data, loading, error } = useApi<Report>(near && goal !== undefined ? `${statsBase}/test-size?${ask}` : null);
  const nothing = goal === undefined && !!names.data;
  const what = data?.goal ? `reached “${data.goal}”` : "bought";
  return (
    <div ref={ref}>
      <Card className="p-5">
        <h3 className="flex items-center gap-2 font-semibold">
          <FlaskConical className="h-4 w-4 shrink-0 text-zinc-400" /> Can this website test? {loading && <Spinner className="h-4 w-4" />}
        </h3>
        <p className="mt-0.5 text-xs text-zinc-500">Whether an A/B test, with any tool, would give an answer here, and how long it takes</p>
        {nothing ? (
          <p className="mt-4 text-sm text-zinc-500">This works with a goal, and the website has none yet.</p>
        ) : (
          <div className="mt-4 grid grid-cols-1 gap-6 md:grid-cols-2">
            <div className="space-y-4">
              <div>
                <label className="label" htmlFor="test-goal">
                  What should it bring more of?
                </label>
                <select id="test-goal" className="input" value={goal ?? ""} onChange={(e) => setPicked(e.target.value)}>
                  {canSeeRevenue && <option value="">Purchases</option>}
                  {goals.map((g) => (
                    <option key={g} value={g}>
                      Goal: {g}
                    </option>
                  ))}
                </select>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setPage(text.trim());
                }}
              >
                <label className="label" htmlFor="test-page">
                  Page the change is on (optional)
                </label>
                <input id="test-page" className="input" value={text} placeholder="/pricing" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setText(e.target.value)} onBlur={() => setPage(text.trim())} />
              </form>
              <div role="group" aria-labelledby="test-improvement">
                <div className="label" id="test-improvement">
                  Improvement you hope for
                </div>
                <Tabs
                  tabs={[
                    { value: "10", label: "10% more" },
                    { value: "20", label: "20% more" },
                    { value: "50", label: "50% more" },
                  ]}
                  value={improvement}
                  onChange={setImprovement}
                />
              </div>
            </div>
            <div aria-live="polite" className="min-h-40">
              {error ? (
                <ErrorBox error={error} />
              ) : (
                data && (
                  <div className={cx(loading && "opacity-50")}>
                    <div className="text-2xl font-semibold">{data.answer}</div>
                    <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{data.advice}</p>
                    {data.smallest_improvement !== null && data.verdict !== "too_long" && (
                      <p className="mt-3 text-sm">
                        Smallest improvement you can see in 8 weeks: <span className="font-semibold tabular">{data.smallest_improvement}%</span>
                      </p>
                    )}
                    <p className="mt-3 text-xs text-zinc-500">
                      In the last {data.days} full {data.days === 1 ? "day" : "days"}, {num(data.conversions, false)} of {num(data.visitors, false)} visitors{data.page ? ` who saw ${data.page}` : ""} {what}
                      {data.visitors > 0 && ` (${pct(data.rate, 2)})`}.{data.goal === null && " Renewals don't count."}
                    </p>
                    {data.cookieless && <p className="mt-2 text-xs text-zinc-500">In cookieless mode, someone who comes back counts as a new visitor each day. So this is less certain.</p>}
                    <RangeNote range={data.range} what="This" />
                  </div>
                )
              )}
            </div>
          </div>
        )}
        <ErrorBox error={names.error} />
      </Card>
    </div>
  );
}
