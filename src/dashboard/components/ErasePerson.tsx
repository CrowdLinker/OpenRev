import { UserX } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { num } from "../lib/format";
import { Button, ErrorBox, Loading, Modal, Toggle } from "./ui";

interface Counts {
  visitors: number;
  visits: number;
  events: number;
  recordings: number;
  /** Left out for people who can't see revenue. */
  payments?: number;
  emails?: string[];
}

const many = (n: number, one: string) => `${num(n, false)} ${one}${n === 1 ? "" : "s"}`;

/** The button that erases a visitor or a customer, for owners and admins, with what will go shown first. */
export function ErasePerson({ who, name, onDone, compact }: { who: { visitor_id: string } | { email: string }; name: string; onDone: () => void; compact?: boolean }) {
  const { meta, role, isPublic } = useSite();
  const [open, setOpen] = useState(false);
  const [related, setRelated] = useState(true);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const path = `/api/sites/${meta?.site.id}/erase`;
  const key = JSON.stringify({ ...who, related });

  useEffect(() => {
    if (!open) return;
    let current = true;
    setCounts(null);
    setError(null);
    api<Counts>(path, { body: { ...JSON.parse(key), preview: true } }).then(
      (c) => current && setCounts(c),
      (err) => current && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      current = false;
    };
  }, [open, path, key]);

  if (isPublic || !meta || !canEdit(role)) return null;

  const erase = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(path, { body: { ...who, related } });
      setOpen(false);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const gone = counts && [many(counts.visits, "visit"), many(counts.events, "event"), ...(counts.recordings ? [many(counts.recordings, "recording")] : [])];

  return (
    <>
      {compact ? (
        <button type="button" onClick={() => setOpen(true)} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-red-600 dark:hover:bg-zinc-800" aria-label={`Erase ${name}`} title="Erase this person">
          <UserX className="h-4 w-4" />
        </button>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
          <UserX className="h-3.5 w-3.5" /> Erase this person
        </Button>
      )}
      <Modal open={open} onClose={() => !busy && setOpen(false)} title={`Erase ${name}?`}>
        <div className="space-y-4 text-sm">
          {!counts && !error && <Loading />}
          {counts && (
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                <b>Deleted:</b> their name, email and other details, and {gone!.join(", ")}
                {counts.visitors > 1 && ` of ${many(counts.visitors, "visitor")}`}.
              </li>
              {!!counts.payments && (
                <li>
                  <b>Kept without a name:</b> {many(counts.payments, "payment")}. The amounts still count, but no longer for a source.
                </li>
              )}
              <li>
                <b>From now on:</b> new payments from this person count without a name, also when they come from a webhook or an import.
              </li>
              {!!counts.emails?.length && <li className="break-words">Found with: {counts.emails.join(", ")}</li>}
            </ul>
          )}
          {"visitor_id" in who && <Toggle checked={related} onChange={setRelated} label="Also other visitors with the same email or user id" />}
          <p className="text-zinc-500">This can't be undone. It doesn't delete them at your payment provider, in alerts already sent, or in backups.</p>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={erase} loading={busy} disabled={!counts}>
              Erase
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
