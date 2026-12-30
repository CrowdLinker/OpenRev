import { useEffect, useRef, useState } from "react";
import { growthText, revenueText, type LookProblem, type NumberSettings, type PublicNumbers as Shown } from "../../server/lib/public-numbers";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { dateTime } from "../lib/format";
import { Button, CodeBlock, ErrorBox, Loading, Section, Toggle } from "./ui";

interface On extends NumberSettings {
  on: true;
  shared: boolean;
  public: Shown;
  waiting: boolean;
  problem: { code: LookProblem; message: string } | null;
  may_look: boolean;
  left_out: { name: string; why: "unsupported" | "no_key" | "test" }[];
  repeated: boolean;
  best_channel: string | null;
  url: string;
  badge_url: string;
}
type State = On | { on: false; shared: false };

const WHY = { unsupported: "OpenRev can't read its sales yet", no_key: "it has no API key here", test: "it's a test account" };

/** Settings → General: revenue read from the payment provider, for anyone to see. Owners only. */
export function PublicNumbersSettings() {
  const { site, role } = useSite();
  const path = role === "owner" && site ? `/api/sites/${site.id}/public-numbers` : null;
  const loaded = useApi<State>(path);
  const [saved, setSaved] = useState<State>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<unknown>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const state = saved ?? loaded.data;
  if (!path) return null;

  const run = async (what: string, ask: () => Promise<State>) => {
    setBusy(what);
    setError(null);
    try {
      const next = await ask();
      if (live.current) setSaved(next);
    } catch (err) {
      if (live.current) setError(err);
    } finally {
      if (live.current) setBusy("");
    }
  };
  const save = (body: Partial<NumberSettings> & { on?: boolean; shared?: boolean }) => run("save", () => api<State>(path, { method: "PATCH", body }));
  const read = () => api<State>(`${path}/read`, { body: {} });
  const start = () => run("read", async () => (await api<State>(path, { method: "PATCH", body: { on: true } }), read()));

  return (
    <Section title="Public numbers" description="Show what your website earns in 30 days, for a build-in-public page or your own site. It's read from your payment provider with your key, not from the payments stored here.">
      {error ? <div className="mb-4"><ErrorBox error={error} /></div> : null}
      {loaded.error && !state ? <ErrorBox error={loaded.error} /> : !state ? <Loading /> : !state.on ? (
        <>
          <Button loading={busy === "read"} onClick={start}>
            Read my numbers
          </Button>
          <p className="mt-2 text-xs text-zinc-500">Nothing is public yet: you see them first. Works with Stripe, Polar and Paddle.</p>
        </>
      ) : (
        <div className="space-y-5">
          <Preview state={state} />
          {state.problem && (
            <div className="flex flex-wrap items-center gap-3 text-sm text-amber-700 dark:text-amber-500">
              <span className="min-w-0 flex-1 basis-60">{state.problem.message}</span>
              {state.may_look && (
                <Button size="sm" disabled={!!busy} loading={busy === "read"} onClick={() => run("read", read)}>
                  Try again
                </Button>
              )}
            </div>
          )}
          {state.left_out.length > 0 && <p className="text-xs text-zinc-500">Not counted: {state.left_out.map((l) => `${l.name} (${WHY[l.why]})`).join(", ")}.</p>}
          <div className="space-y-3">
            <Toggle checked={state.exact} disabled={!!busy} onChange={(exact) => save({ exact })} label="Show the amount" help="Rounded to two digits. Off: a range, like $10K to $25K." />
            <Toggle checked={state.growth} disabled={!!busy} onChange={(growth) => save({ growth })} label="Show the growth" help="Against the 30 days before." />
            <Toggle
              checked={state.channel}
              disabled={!!busy}
              onChange={(channel) => save({ channel })}
              label="Name the channel that earns the most"
              help={state.best_channel ? `Now: ${state.best_channel}. Only the name, no number.` : "Only the name, no number. OpenRev can't tell it now: it needs half of the money linked to visits, and five customers from that channel."}
            />
          </div>
          <div className="space-y-3 border-t border-zinc-100 pt-4 dark:border-zinc-800">
            <Toggle checked={state.shared} disabled={!!busy || (!state.shared && state.public.as_of === null)} onChange={(shared) => save({ shared })} label="Public" help="Anyone with the link sees exactly what's above. Turn it off at any time." />
            {state.repeated && <p className="text-sm text-zinc-600 dark:text-zinc-400">The same payment account is already shown for another website, so a list of all your websites leaves this one out.</p>}
            {state.shared && (
              <>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">As an image:</p>
                <CodeBlock code={`<img src="${state.badge_url}" alt="Revenue, read from the payment provider">`} />
                <p className="text-xs text-zinc-500 dark:text-zinc-400">As data (JSON), for a page of your own:</p>
                <CodeBlock code={state.url} />
              </>
            )}
          </div>
          <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === "save"} onClick={() => save({ on: false })}>
            Turn off
          </Button>
        </div>
      )}
    </Section>
  );
}

function Preview({ state }: { state: On }) {
  const n = state.public;
  return (
    <div className="rounded-xl bg-zinc-50 px-4 py-3 dark:bg-zinc-900">
      <p className="text-xs text-zinc-500">{state.shared ? "Everyone sees" : "Everyone would see"}</p>
      {n.status === "ok" ? (
        <>
          <p className="mt-1 text-lg font-semibold first-letter:uppercase">{revenueText(n)}</p>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            in the last 30 days{n.growth !== null && <>, {growthText(n.growth)}</>}
            {n.channel && <> · most from {n.channel}</>}
          </p>
        </>
      ) : (
        <p className="mt-1 text-sm">
          {n.status === "too_few_customers" ? "Too few customers to show a number. It takes five who paid in the last 30 days." : state.waiting ? "No numbers yet. OpenRev reads them within some minutes. Then come back here." : "No numbers."}
        </p>
      )}
      {n.as_of && (
        <p className="mt-1 text-xs text-zinc-500">
          Read from {n.source.join(", ")} with your key on {dateTime(Date.parse(n.as_of))}.{!n.read_today && " Couldn't be read today."}
        </p>
      )}
    </div>
  );
}
