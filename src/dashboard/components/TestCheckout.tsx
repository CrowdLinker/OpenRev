import { CheckCircle2, XCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { checkoutFor } from "../../shared/checkout";
import { traceReason } from "../../shared/trace-reasons";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { timeAgo } from "../lib/format";
import { Button, ErrorBox } from "./ui";

interface Result {
  source: string | null;
  match_method: string | null;
  match_reason: string | null;
}
interface Opened extends Result {
  provider: string;
  at: number;
  test: boolean;
}

/** Proves that a sale would be linked to a visit, before there is one. Nothing here counts as revenue. */
export function TestCheckout({ provider, onTested }: { provider: string; onTested: () => void }) {
  const { site } = useSite();
  const base = `/api/sites/${site?.id}/test-checkout`;
  const { data } = useApi<{ look: { provider: string; ready: boolean } | null }>(site ? base : null);
  const { busy, error, run } = useRun();
  const [opened, setOpened] = useState<Opened | null>();
  if (!data) return null;
  const { look } = data;
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 px-4 py-3 dark:border-zinc-800">
      <p className="font-medium text-zinc-900 dark:text-zinc-100">Test your checkout</p>
      {look ? (
        <>
          <p>
            Go to your checkout from your website, as a buyer would, and stop before you pay. OpenRev then asks {checkoutFor(look.provider).name} which visitor it names. It works with live and test keys, and never
            counts as revenue.
          </p>
          {look.ready ? (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(async () => { onTested(); setOpened((await api<{ checkout: Opened | null }>(base, { method: "POST" })).checkout); })}>
              {busy ? "Checking…" : "Check the last checkout"}
            </Button>
          ) : (
            <p>
              For this, OpenRev needs a restricted API key that can read Checkout Sessions.{" "}
              <Link href="/settings/revenue" className="font-medium text-brand-600 hover:underline dark:text-brand-400">
                Add it to the connection
              </Link>
              .
            </p>
          )}
          <ErrorBox error={error} />
          {opened === null && <p>Nobody opened a checkout in the last 30 minutes. Open yours, then check again.</p>}
          {opened && (
            <Outcome r={opened} provider={opened.provider}>
              The {opened.test ? "test " : ""}checkout opened {timeAgo(opened.at)}
            </Outcome>
          )}
        </>
      ) : (
        <Simulate provider={provider} base={base} />
      )}
    </div>
  );
}

/** For providers that OpenRev can't ask: the owner looks up what the checkout sent. */
function Simulate({ provider, base }: { provider: string; base: string }) {
  const [id, setId] = useState("");
  const [result, setResult] = useState<Result>();
  const { busy, error, run } = useRun();
  const name = checkoutFor(provider).name;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => setResult(await api<Result>(`${base}/simulate`, { method: "POST", body: { visitor_id: id, provider } })));
      }}
    >
      <p>
        If {name} has a test mode, buy something in it: the result shows here by itself. If not, simulate a sale. Look up the visitor id that your checkout sent, in {name} or in your code's log, and paste it here. This only checks the id. It
        doesn't test your checkout.
      </p>
      <div className="flex flex-wrap gap-2">
        <input className="input min-w-0 flex-1 basis-52 font-mono text-xs" value={id} onChange={(e) => setId(e.target.value)} placeholder="openrev_visitor_id" aria-label="Visitor id your checkout sent" />
        <Button size="sm" variant="secondary" type="submit" disabled={busy || !id.trim()}>
          Simulate a sale
        </Button>
      </div>
      <ErrorBox error={error} />
      {result && (
        <Outcome r={result} provider={provider}>
          Simulated: a sale with this id
        </Outcome>
      )}
    </form>
  );
}

function Outcome({ r, provider, children }: { r: Result; provider: string; children: ReactNode }) {
  const why = r.source ? null : traceReason(r.match_reason, provider);
  const named = r.match_method === "checkout" || r.match_method === "success_page";
  const Icon = why || !named ? XCircle : CheckCircle2;
  return (
    <p className="flex gap-2">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${why || !named ? "text-amber-600" : "text-money-600"}`} aria-hidden />
      <span>
        {children} {why ? <>isn't linked to a visit. {why.label}: {why.why} {why.fix}</> : named ? <>is linked to a visit from {r.source}.</> : <>doesn't say who buys. OpenRev only knows this buyer by other means, such as their email, so it would miss most others. Pass the visitor's id when you create the checkout.</>}
      </span>
    </p>
  );
}

function useRun() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  };
  return { busy, error, run };
}
