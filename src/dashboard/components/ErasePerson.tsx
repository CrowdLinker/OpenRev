import { UserX } from "lucide-react";
import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { num, visitorName } from "../lib/format";
import { Button, ErrorBox, Loading, Modal, Toggle } from "./ui";

interface Counts {
  visitors: number;
  visits: number;
  events: number;
  recordings: number;
  flags?: number;
  /** These two too. */
  answers?: number;
  mentions?: number;
  /** Left out for people who can't see revenue. */
  payments?: number;
  emails?: string[];
  /** Found with this person, but it names someone else: a shared browser, or another email of theirs. */
  others?: { visitors: { id: string; name: string | null; email: string | null; user_id: string | null }[]; emails: string[]; user_ids: string[] };
  /** So many share the email or user id that it may be a placeholder. */
  many: boolean;
  /** One call does a part; the next goes on. */
  more: boolean;
}
type Also = { visitor_ids: string[]; emails: string[]; user_ids: string[] };
const NOBODY: Also = { visitor_ids: [], emails: [], user_ids: [] };
const MAX_ALSO = 10;

const many = (n: number, one: string) => `${num(n, false)} ${one}${n === 1 ? "" : "s"}`;

/** The button that erases a visitor or a customer, for owners and admins, with what will go shown first. */
export function ErasePerson({ who, name, onDone, compact }: { who: { visitor_id: string } | { email: string }; name: string; onDone: () => void; compact?: boolean }) {
  const { meta, role, isPublic } = useSite();
  const [open, setOpen] = useState(false);
  const [related, setRelated] = useState(true);
  const [also, setAlso] = useState<Also>(NOBODY);
  /** Everyone offered since the dialog opened: one that's ticked isn't among the others any more. */
  const [offered, setOffered] = useState<{ kind: keyof Also; id: string; label: string }[]>([]);
  const [sure, setSure] = useState(false);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const path = `/api/sites/${meta?.site.id}/erase`;
  const key = JSON.stringify({ ...who, related, also });

  useEffect(() => {
    if (!open) return;
    let current = true;
    setCounts(null);
    setError(null);
    api<Counts>(path, { body: { ...JSON.parse(key), preview: true } }).then(
      (c) => {
        if (!current) return;
        setCounts(c);
        const o = c.others;
        const found = [
          ...(o?.visitors ?? []).map((v) => ({ kind: "visitor_ids" as const, id: v.id, label: `The visitor ${[v.name, v.email ?? v.user_id].filter(Boolean).join(", ") || visitorName(v.id)}` })),
          ...(o?.emails ?? []).map((id) => ({ kind: "emails" as const, id, label: `The email ${id}` })),
          ...(o?.user_ids ?? []).map((id) => ({ kind: "user_ids" as const, id, label: `The user id ${id}` })),
        ];
        setOffered((old) => [...old, ...found.filter((f) => !old.some((x) => x.kind === f.kind && x.id === f.id))]);
      },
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
      // A long history takes a few calls.
      let more = true;
      for (let i = 0; more && i < 100; i++) {
        try {
          more = (await api<Counts>(path, { body: { ...who, related, also, ...(sure && { confirm_many: true }) } })).more;
        } catch (err) {
          // The last call may have been the one that finished it.
          if (!i || !(err instanceof ApiError) || err.status !== 404) throw err;
          more = false;
        }
      }
      if (more) throw new Error("There's more to erase than fits in one go. Press Erase again to go on.");
      setOpen(false);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const show = () => {
    setAlso(NOBODY);
    setOffered([]);
    setSure(false);
    setRelated(true);
    setOpen(true);
  };
  const tick = (kind: keyof Also, id: string, on: boolean) => setAlso((a) => ({ ...a, [kind]: on ? [...a[kind], id] : a[kind].filter((x) => x !== id) }));
  const parts = counts ? [many(counts.visits, "visit"), many(counts.events, "event"), ...(counts.recordings ? [many(counts.recordings, "recording")] : []), ...(counts.answers ? [many(counts.answers, "answered form")] : [])] : [];
  const gone = `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}${counts && counts.visitors > 1 ? ` from ${many(counts.visitors, "visitor")}` : ""}`;

  return (
    <>
      {compact ? (
        <button type="button" onClick={show} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-red-600 dark:hover:bg-zinc-800" aria-label={`Erase ${name}`} title="Erase this person">
          <UserX className="h-4 w-4" />
        </button>
      ) : (
        <Button size="sm" variant="ghost" onClick={show}>
          <UserX className="h-3.5 w-3.5" /> Erase this person
        </Button>
      )}
      <Modal open={open} onClose={() => !busy && setOpen(false)} title={`Erase ${name}?`}>
        <div className="space-y-4 text-sm">
          {!counts && !error && <Loading />}
          {counts && (
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                <b>Deleted:</b> their name, email and other details, and {gone}{counts.more && " or more"}.
              </li>
              {!!counts.mentions && (
                <li>
                  <b>Also deleted:</b> the text of {many(counts.mentions, "written answer")} from other people, because their email is in it.
                </li>
              )}
              {!!counts.flags && (
                <li>
                  <b>Taken off the list</b> of {many(counts.flags, "feature flag")}.
                </li>
              )}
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
          {!!offered.length && (
            <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950/40">
              <p>
                <b>Is this the same person?</b> These were found too, but may be someone else who used the same browser. Tick only what's theirs.
              </p>
              {offered.map(({ kind, id, label }) => (
                <label key={kind + id} className="flex items-start gap-2 [overflow-wrap:anywhere]">
                  <input type="checkbox" className="mt-0.5" checked={also[kind].includes(id)} disabled={busy || (!also[kind].includes(id) && also[kind].length >= MAX_ALSO)} onChange={(e) => tick(kind, id, e.target.checked)} />
                  {label}
                </label>
              ))}
            </div>
          )}
          {counts?.many && (
            <div className="space-y-2 rounded-lg border border-red-300 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/40">
              <p>
                {counts.payments === undefined
                  ? "You can't see revenue, so OpenRev can't tell you whether several people paid with the same email or user id. If this person may have paid with another email, ask someone who can see it to erase that too."
                  : "So many visitors, customers or names share this email or user id that it may not be one person."}
              </p>
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-0.5" checked={sure} disabled={busy} onChange={(e) => setSure(e.target.checked)} />
                It's one person, erase all of it
              </label>
            </div>
          )}
          {"visitor_id" in who && <Toggle checked={related} disabled={busy} onChange={setRelated} label="Also other visitors with the same email or user id" />}
          <p className="text-zinc-500">This can't be undone. It doesn't delete them at your payment provider, in alerts already sent, in backups, or in an archive of old visits.</p>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={erase} loading={busy} disabled={!counts || (counts.many && !sure)}>
              Erase
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
