import { Monitor, RotateCcw, Smartphone } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { paint } from "../../shared/form-colors";
import { PHONE, showForm } from "../../shared/form-view";
import { cleanForm, type FormConfig } from "../../shared/forms";
import { Button, cx } from "./ui";

/** Inside its frame instead of over the page, and without moving in again after every key. */
const INSIDE = ":host{position:absolute!important;z-index:1!important}.c{animation:none!important}";
/** On a wide frame, also when the dashboard itself is open on a phone. */
const WIDE = "@media(max-width:520px){dialog{padding:20px}.full{align-items:center}.c,.full .c{width:360px;border-radius:16px;padding-bottom:0}.k{grid-template-columns:repeat(11,1fr)}}";

/** Without what's left of another kind of question, as it's stored. While something in them can't be stored, as they are. */
function asStored(questions: FormConfig["questions"]) {
  let n = 0;
  try {
    return cleanForm({ questions }, () => `new${++n}`).questions;
  } catch {
    return questions;
  }
}

/** The form as visitors see it, drawn by the same code. Nothing that's answered here is stored. */
export function FormPreview({ config, step }: { config: FormConfig; step: number }) {
  const [phone, setPhone] = useState(false);
  const [round, setRound] = useState(0);
  const [closed, setClosed] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const drawn = JSON.stringify(config);

  useEffect(() => {
    setClosed(false);
    if (!frame.current || !config.questions.length) return;
    const view = showForm({ ...config, questions: asStored(config.questions), paint: paint(config.look.color) }, { parent: frame.current, step: Math.min(step, config.questions.length - 1), preview: INSIDE + (phone ? PHONE : WIDE), done: () => {}, closed: () => setClosed(true) });
    return () => view.close(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawn, step, phone, round]);

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex gap-1" role="group" aria-label="Size of the preview">
          {([[false, Monitor, "Computer"], [true, Smartphone, "Phone"]] as const).map(([value, Icon, label]) => (
            <button key={label} type="button" onClick={() => setPhone(value)} aria-pressed={phone === value} className={cx("flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium", phone === value ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900" : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800")}>
              <Icon className="h-3.5 w-3.5" /> {label}
            </button>
          ))}
        </div>
        <Button size="sm" variant="ghost" onClick={() => setRound((n) => n + 1)}>
          <RotateCcw className="h-3.5 w-3.5" /> Start again
        </Button>
      </div>
      <div className={cx("relative mx-auto overflow-hidden rounded-2xl border border-zinc-300 bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950", phone ? "h-[600px] max-w-[340px]" : "h-[560px]")}>
        {/* A page, so that the card has something to lie on. */}
        <div aria-hidden="true" className="space-y-3 p-6">
          <div className="h-6 w-1/2 rounded bg-zinc-200 dark:bg-zinc-800" />
          {[100, 92, 96, 70, 0, 98, 88, 94, 60].map((width, i) => (
            <div key={i} className="h-3 rounded bg-zinc-200 dark:bg-zinc-800" style={{ width: `${width}%` }} />
          ))}
        </div>
        <div ref={frame} className="absolute inset-0" />
        {(closed || !config.questions.length) && <p className="absolute inset-x-6 bottom-8 text-center text-sm text-zinc-500">{closed ? "Closed." : "Add a question to see the form."}</p>}
      </div>
      <p className="mt-2 text-xs text-zinc-500">Try it: nothing you answer here is stored.</p>
    </div>
  );
}
