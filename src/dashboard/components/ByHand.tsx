import { useState } from "react";
import { api, useApi } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { dateTime } from "../lib/format";
import { SaidLine, useSaid } from "./Said";
import { Button, ErrorBox, Spinner } from "./ui";

type Evidence = { kind: "email" } | { kind: "user_id" } | { kind: "time"; minutes: number; page_before: string | null; page_after: string | null };
interface Suggestion {
  visit: string;
  visitor_id: string;
  visitor_name: string | null;
  started_at: number;
  source: string | null;
  channel: string;
  country: string | null;
  city: string | null;
  evidence: Evidence[];
}

/** What is known of the sale that has no source. */
export interface Sale {
  id: string;
  match_set_by: string | null;
  visitor_id: string | null;
}

const evidenceText = (e: Evidence): string => {
  if (e.kind === "email") return "Gave the buyer's email on your website.";
  if (e.kind === "user_id") return "Has the user id that your checkout sent.";
  const when = e.minutes < 1 ? "On your website when the sale was made" : `On your website ${e.minutes} ${e.minutes === 1 ? "minute" : "minutes"} before the sale`;
  return `${when}${e.page_before ? `, on ${e.page_before}` : ""}.${e.page_after ? ` Opened ${e.page_after} after it.` : ""}`;
};

/** Saves or takes back what the person says about a sale. */
function useSay(sale: Sale, onChanged: () => void) {
  const { site } = useSite();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<unknown>(null);
  const send = async (what: string, body: object | null) => {
    setBusy(what);
    setError(null);
    try {
      await api(`/api/sites/${site?.id}/payments/${sale.id}/source`, body ? { method: "POST", body } : { method: "DELETE" });
      onChanged();
    } catch (err) {
      setError(err);
      setBusy("");
    }
  };
  return { busy, error, send };
}

/** In the window of a sale without a source: visits it may have come from, naming the source, or that it wasn't sold here. */
export function WhereFrom({ sale, onChanged }: { sale: Sale; onChanged: () => void }) {
  const { site, role, isPublic, canSeeRevenue } = useSite();
  const allowed = !isPublic && canSeeRevenue && canEdit(role);
  const { busy, error, send } = useSay(sale, onChanged);
  const list = useApi<{ suggestions: Suggestion[] }>(allowed && site && !sale.match_set_by ? `/api/sites/${site.id}/payments/${sale.id}/suggestions` : null);
  const [source, setSource] = useState("");
  const said = useSaid(allowed && !sale.match_set_by ? [sale.visitor_id, ...(list.data?.suggestions ?? []).map((s) => s.visitor_id)] : []);
  if (!allowed) return null;
  if (sale.match_set_by)
    return (
      <div className="space-y-2 border-t border-zinc-200 pt-4 dark:border-zinc-800">
        <p className="text-zinc-600 dark:text-zinc-400">You or a teammate set this by hand.</p>
        <Button size="sm" loading={busy === "undo"} onClick={() => send("undo", null)}>
          Undo
        </Button>
        <ErrorBox error={error} />
      </div>
    );
  const suggestions = list.data?.suggestions ?? [];
  const answer = sale.visitor_id ? said[sale.visitor_id]?.answer : undefined;
  return (
    <div className="space-y-3 border-t border-zinc-200 pt-4 dark:border-zinc-800">
      <h3 className="font-medium">Do you know where this sale came from?</h3>
      {answer && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-brand-200 bg-brand-50 p-3 dark:border-brand-500/30 dark:bg-brand-500/10">
          <p className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
            The buyer said: <strong dir="auto">{answer}</strong>
          </p>
          <Button size="sm" loading={busy === "said"} disabled={!!busy} onClick={() => send("said", { source: answer.slice(0, 100) })}>
            Set as source
          </Button>
        </div>
      )}
      {list.loading && !list.data ? (
        <Spinner />
      ) : (
        suggestions.length > 0 && (
          <div>
            <p className="mb-2 text-zinc-600 dark:text-zinc-400">{suggestions.length === 1 ? "It may have come from this visit. OpenRev isn't sure, so check it." : "It may have come from one of these visits. OpenRev isn't sure, so check them."}</p>
            <ul className="space-y-2">
              {suggestions.map((s) => (
                <li key={s.visit} className="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="font-medium">
                      {s.source || "Direct"} <span className="text-xs font-normal text-zinc-500">{s.channel}</span>
                    </div>
                    <div className="text-xs text-zinc-500">
                      {[s.visitor_name, dateTime(s.started_at, site?.timezone), s.city ?? s.country].filter(Boolean).join(" · ")}
                    </div>
                    <ul className="mt-1 text-xs break-words text-zinc-600 dark:text-zinc-400">
                      {s.evidence.map((e) => (
                        <li key={e.kind}>{evidenceText(e)}</li>
                      ))}
                    </ul>
                    <SaidLine said={said[s.visitor_id]} />
                  </div>
                  <Button size="sm" loading={busy === s.visit} disabled={!!busy} onClick={() => send(s.visit, { visit: s.visit })}>
                    Use this visit
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (source.trim()) void send("source", { source: source.trim() });
        }}
      >
        <label className="min-w-0 flex-1 basis-48">
          <span className="mb-1 block text-zinc-600 dark:text-zinc-400">Name the source yourself</span>
          <input className="input" value={source} maxLength={100} placeholder="A podcast, a friend, Google" onChange={(e) => setSource(e.target.value)} />
        </label>
        <Button type="submit" loading={busy === "source"} disabled={!source.trim() || !!busy}>
          Set source
        </Button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" loading={busy === "outside"} disabled={!!busy} onClick={() => send("outside", { outside: true })}>
          It wasn't sold on my website
        </Button>
        <span className="text-xs text-zinc-500">Then it no longer lowers your percentage.</span>
      </div>
      <p className="text-xs text-zinc-500">The customer's renewals and refunds follow. You can undo it.</p>
      <ErrorBox error={error} />
    </div>
  );
}

/** Under a source that was set by hand: says so, and takes it back. */
export function SetByHand({ sale, onChanged }: { sale: Sale; onChanged: () => void }) {
  const { role, isPublic } = useSite();
  const { busy, error, send } = useSay(sale, onChanged);
  if (isPublic || !sale.match_set_by) return null;
  return (
    <div className="text-xs text-zinc-500">
      Set by hand
      {canEdit(role) && (
        <>
          {" · "}
          <button disabled={!!busy} onClick={() => send("undo", null)} className="text-brand-600 hover:underline disabled:opacity-50 dark:text-brand-400">
            Undo
          </button>
        </>
      )}
      <ErrorBox error={error} />
    </div>
  );
}
