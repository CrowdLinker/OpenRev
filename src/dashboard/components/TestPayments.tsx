import { CheckCircle2, XCircle } from "lucide-react";
import { useState } from "react";
import { traceReason } from "../../shared/trace-reasons";
import { timeAgo } from "../lib/format";
import { ReasonModal } from "./Traced";
import { Toggle } from "./ui";

export interface LastTestPayment {
  received_at: number;
  source: string | null;
  match_method: string | null;
  match_reason: string | null;
}

/** On a connection in Settings: whether the last payment made in the provider's test mode found its visit. */
export function LastTest({ test, provider, counted }: { test: LastTestPayment | null; provider: string; counted: boolean }) {
  const [open, setOpen] = useState(false);
  // Counted ones are in the reports with the others.
  if (!test || counted) return null;
  const linked = test.source !== null;
  const Icon = linked ? CheckCircle2 : XCircle;
  return (
    <div className="mt-2 flex items-start gap-1.5 text-xs text-zinc-600 dark:text-zinc-400">
      <Icon className={linked ? "mt-0.5 h-3.5 w-3.5 shrink-0 text-money-600" : "mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"} />
      <span>
        Test payment {timeAgo(test.received_at)}:{" "}
        {linked ? (
          <>linked to a visit from {test.source}.</>
        ) : (
          <>
            not linked to a visit.{" "}
            <button onClick={() => setOpen(true)} className="font-medium text-brand-600 hover:underline dark:text-brand-400">
              {traceReason(test.match_reason, provider).label}
            </button>
            .
          </>
        )}{" "}
        It isn't in your reports.
      </span>
      {open && <ReasonModal reason={test.match_reason} provider={provider} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** For providers whose events don't say whether they're tests. */
export function TestAccount({ provider, checked, onChange }: { provider: string; checked: boolean; onChange: (v: boolean) => void }) {
  return <Toggle checked={checked} onChange={onChange} label="This is a test or sandbox account" help={`${provider} doesn't mark test payments. Turn this on to keep the payments of this connection out of your reports.`} />;
}
