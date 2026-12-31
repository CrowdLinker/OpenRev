import { useEffect, useState } from "react";
import type { NoteEffect } from "../../server/services/before-after";
import { useApi } from "../lib/api";
import { bucketLabel, money, num, pct } from "../lib/format";
import type { Note } from "../lib/types";
import { cx, ErrorBox, Modal, Spinner } from "./ui";

type Change = NonNullable<NoteEffect["visitors"]>;
type Verdict = Change["verdict"];

const VERDICTS: Record<Verdict, { text: string; className: string }> = {
  more: { text: "more", className: "bg-money-100 text-money-700 dark:bg-money-500/15 dark:text-money-400" },
  less: { text: "less", className: "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300" },
  none: { text: "could be chance", className: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300" },
  too_little: { text: "too few to tell", className: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300" },
};

const day = (date: string) => bucketLabel(date, "day");
const whole = (v: number) => `${Math.abs(Math.round(v * 100)).toLocaleString("en-US")}%`;
const signed = (v: number) => `${Math.round(v * 100) > 0 ? "+" : Math.round(v * 100) < 0 ? "−" : ""}${whole(v)}`;
const weeksText = (n: number) => (n === 1 ? "1 week" : `${n} weeks`);

function Line({ label, before, after, help, children }: { label: string; before?: string; after?: string; help?: string; children?: React.ReactNode }) {
  return (
    <div className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 break-words font-medium">{label}</span>
        {children}
      </div>
      {before !== undefined && (
        <div className="mt-1 tabular">
          <span className="text-zinc-500">{before}</span> <span className="text-zinc-400">→</span> <span className="font-semibold">{after}</span>
        </div>
      )}
      {help && <p className="mt-0.5 text-xs text-zinc-500">{help}</p>}
    </div>
  );
}

function ChangeLine({ label, change, value, unknown }: { label: string; change: Change | { first: string }; value: (side: "before" | "after") => string; unknown: string }) {
  if ("first" in change) return <Line label={label} help={`OpenRev only knows of ${unknown} from ${day(change.first)} on, so there's nothing before to compare with.`} />;
  const verdict = VERDICTS[change.verdict];
  const help = [
    change.change !== null && change.range ? `${signed(change.change)}, likely between ${signed(change.range[0])} and ${signed(change.range[1])}.` : "",
    change.usual !== null && change.verdict !== "too_little" ? `From one week to the next, it changes by about ${whole(change.usual)} anyway.` : "",
    change.already ? "It was already going this way before the note." : "",
  ];
  return (
    <Line label={label} before={value("before")} after={value("after")} help={help.filter(Boolean).join(" ")}>
      <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium", verdict.className)}>{verdict.text}</span>
    </Line>
  );
}

function Effect({ path }: { path: string }) {
  const { data, error } = useApi<NoteEffect & { currency: string }>(path);
  if (!data) return error ? <ErrorBox error={error} /> : <div className="flex justify-center py-8"><Spinner /></div>;
  if (data.state === "too_early") return <p className="text-sm">It's too early: there has to be a whole week after the note. Look again on {day(data.look_again!)}.</p>;
  if (data.state === "no_before") return <p className="text-sm">There's no whole week with visits before this note, so there's nothing to compare with.</p>;
  const { before, after, goal, visitors, new_sales: sales, customers, new_revenue: revenue, refunds, other_notes: others } = data;
  const people = (r: NonNullable<typeof customers>) => (side: "before" | "after") => ("first" in r ? "" : `${pct(r[side])} (${num(side === "before" ? r.people_before : r.people_after, false)})`);
  const count = (r: NonNullable<typeof sales>) => (side: "before" | "after") => ("first" in r ? "" : num(r[side], false));
  const amount = (v: number) => money(v, data.currency);
  return (
    <div className="text-sm">
      <p className="text-zinc-600 dark:text-zinc-400">
        {weeksText(data.weeks)} before ({day(before!.from)} – {day(before!.to)}) → {weeksText(data.weeks)} after ({day(after!.from)} – {day(after!.to)}).
        {data.weeks === 1 && " One week says little, so look again later."}
      </p>
      <div className="mt-2 divide-y divide-zinc-100 dark:divide-zinc-800">
        <ChangeLine label={data.estimated ? "Visitors (estimated)" : "Visitors"} change={visitors!} value={count(visitors!)} unknown="visits" />
        {sales && <ChangeLine label="New sales" change={sales} value={count(sales)} unknown="sales" />}
        {customers && !("first" in customers) && <ChangeLine label="Visitors who bought" change={customers} value={people(customers)} unknown="sales" />}
        {goal && <ChangeLine label={`Visitors who completed “${goal.name}”`} change={goal} value={people(goal)} unknown="this goal" />}
        {data.converting && <Line label="Revenue" help="Older payments are still being converted to your website's new currency. Look again later." />}
        {revenue && <Line label="Revenue from new sales" before={amount(revenue.before)} after={amount(revenue.after)} help="No verdict: a few large orders decide it." />}
        {refunds && (refunds.before > 0 || refunds.after > 0) && <Line label="Refunds" before={amount(refunds.before)} after={amount(refunds.after)} />}
      </div>
      {others.length > 0 && (
        <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
          <p className="font-medium">Also in these weeks:</p>
          {others.map((n) => (
            <p key={n.id} className="mt-0.5 break-words">{day(n.date)}: {n.text}</p>
          ))}
          {!!data.other_notes_left_out && <p className="mt-0.5">And {data.other_notes_left_out} more.</p>}
        </div>
      )}
      <p className="mt-3 text-xs text-zinc-500">{data.caveat}</p>
    </div>
  );
}

/** What changed after a note. Several, when they share a marker on the chart: one at a time. Nothing is read until it's open. */
export function NoteEffectModal({ notes, statsBase, onClose }: { notes: Note[]; statsBase: string; onClose: () => void }) {
  const [picked, setPicked] = useState(0);
  useEffect(() => setPicked(0), [notes]);
  const note = notes[picked] ?? notes[0];
  if (!note) return null;
  return (
    <Modal open onClose={onClose} title="Before and after">
      {notes.length > 1 ? (
        <select className="input mb-3" aria-label="Note" value={note.id} onChange={(e) => setPicked(notes.findIndex((n) => n.id === e.target.value))}>
          {notes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.text}
            </option>
          ))}
        </select>
      ) : (
        <p className="mb-2 break-words font-medium">{note.text}</p>
      )}
      <Effect key={note.id} path={`${statsBase}/notes/${encodeURIComponent(note.id)}/effect`} />
    </Modal>
  );
}
