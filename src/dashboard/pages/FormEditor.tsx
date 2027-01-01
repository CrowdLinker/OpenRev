import { ArrowDown, ArrowLeft, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { askedFor, FORM_LIMITS, notReady, type FormConfig, type FormStatus, type Question, type QuestionType, type Repeat, type Trigger } from "../../shared/forms";
import { FormPreview } from "../components/FormPreview";
import { PageList } from "../components/PageList";
import { Button, Card, cx, ErrorBox, Loading, Tabs, Toggle } from "../components/ui";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { StatusBadge } from "./Forms";

export interface StoredForm {
  id: string;
  name: string;
  status: FormStatus;
  version: number;
  config: FormConfig;
  updated_at: number;
}

const TYPES: { value: QuestionType; label: string }[] = [
  { value: "one", label: "Pick one" },
  { value: "many", label: "Pick several" },
  { value: "stars", label: "Stars, 1 to 5" },
  { value: "score", label: "Score, 0 to 10" },
  { value: "short", label: "A line of text" },
  { value: "long", label: "Longer text" },
];
const TRIGGERS: { value: Trigger; label: string; help: string }[] = [
  { value: "sale", label: "After a sale", help: "When a buyer is back on your website after paying. The best moment to ask how they found you." },
  { value: "seconds", label: "After some seconds", help: "Once someone has been on the page for a while." },
  { value: "scroll", label: "Down the page", help: "When someone has read that far." },
  { value: "leave", label: "When someone leaves", help: "The mouse goes over the top of the page. Phones have no such sign, so it doesn't open there." },
  { value: "click", label: "With a click", help: "On a button or link of yours. Someone who clicks can open it as often as they like." },
  { value: "code", label: "From your code", help: "Your website decides." },
  { value: "app", label: "In your app", help: "Your app's own code opens it, for example after a purchase. It never opens by itself, and your website doesn't show it." },
];
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => "0123456789abcdefghijklmnopqrstuvwxyz"[b % 36]).join("");
/** Moves one entry of a list. */
function moved<T>(list: T[], from: number, by: number): T[] {
  const out = list.slice();
  const [one] = out.splice(from, 1);
  out.splice(from + by, 0, one);
  return out;
}

export function FormEditorPage({ id }: { id: string }) {
  const { site } = useSite();
  const { data, loading, error } = useApi<{ form: StoredForm; canEdit: boolean }>(site ? `/api/sites/${site.id}/forms/${id}` : null);
  if (!site || (loading && !data)) return <Loading />;
  if (!data) return <ErrorBox error={error} />;
  if (!data.canEdit) return <ErrorBox error="Only owners and admins of this website can change forms." />;
  return <Editor key={data.form.id} first={data.form} path={`/api/sites/${site.id}/forms/${id}`} />;
}

type Part = "questions" | "look" | "when";

function Editor({ first, path }: { first: StoredForm; path: string }) {
  const [, navigate] = useLocation();
  const { site } = useSite();
  const [stored, setStored] = useState(first);
  const [name, setName] = useState(first.name);
  const [config, setConfig] = useState(first.config);
  const [part, setPart] = useState<Part>("questions");
  const [step, setStep] = useState(0);
  /** On a narrow screen, the preview is a tab of its own. */
  const [showing, setShowing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const changed = name !== stored.name || JSON.stringify(config) !== JSON.stringify(stored.config);
  const problem = useMemo(() => notReady(config), [config]);
  const live = stored.status === "live";

  // Closing the tab, and every link of the dashboard: the menu's too. Not the browser's "back".
  useEffect(() => {
    if (!changed) return;
    let sure = false;
    const warn = (e: BeforeUnloadEvent) => !sure && e.preventDefault();
    const ask = (e: MouseEvent) => {
      const link = e.target instanceof Element && e.target.closest<HTMLAnchorElement>("a[href]");
      // A link that opens somewhere else leaves this page as it is.
      if (!link || link.target === "_blank" || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      sure = confirm("Leave without saving your changes?");
      if (sure) return;
      e.preventDefault();
      e.stopPropagation();
    };
    addEventListener("beforeunload", warn);
    // Before the links themselves hear of it.
    document.addEventListener("click", ask, true);
    return () => {
      removeEventListener("beforeunload", warn);
      document.removeEventListener("click", ask, true);
    };
  }, [changed]);

  const save = async (status?: "live" | "paused") => {
    setBusy(status ?? "save");
    setError(null);
    setSaved(false);
    try {
      // Pausing is only that: what isn't ready yet can wait.
      const body = status === "paused" ? { status } : { name, config, updated_at: stored.updated_at, ...(status && { status }) };
      const { form } = await api<{ form: StoredForm }>(path, { method: "PATCH", body });
      // Somebody else may have changed the form meanwhile. Then this page keeps its old version, and saving says so.
      const mine = status !== "paused" || (form.name === stored.name && JSON.stringify(form.config) === JSON.stringify(stored.config));
      setStored(mine ? form : { ...stored, status: form.status });
      if (status !== "paused") {
        // What was typed meanwhile stays, and isn't saved yet.
        setName((now) => (now === name ? form.name : now));
        setConfig((now) => (now === config ? form.config : now));
      }
      setSaved(true);
    } catch (err) {
      setError(err);
    }
    setBusy(null);
  };
  const remove = async () => {
    if (!confirm(`Delete "${stored.name}" and all its answers? This can't be undone.`)) return;
    setBusy("delete");
    try {
      await api(path, { method: "DELETE" });
      navigate("/forms");
    } catch (err) {
      setError(err);
      setBusy(null);
    }
  };
  const set = (change: Partial<FormConfig>) => {
    setSaved(false);
    setConfig((c) => ({ ...c, ...change }));
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/forms" className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label="Back to all forms">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <input className="input min-w-0 flex-1 basis-48 !border-transparent !bg-transparent !px-1 !text-lg font-semibold hover:!border-zinc-300 dark:hover:!border-zinc-700" value={name} maxLength={FORM_LIMITS.name} onChange={(e) => (setSaved(false), setName(e.target.value))} aria-label="The form's name. Only you see it" />
        <StatusBadge status={stored.status} />
        <div className="flex flex-wrap gap-2">
          {live ? (
            <>
              <Button onClick={() => save("paused")} loading={busy === "paused"} disabled={!!busy}>
                Pause
              </Button>
              <Button variant="primary" onClick={() => save()} loading={busy === "save"} disabled={!!busy || !changed || !!problem}>
                Save and publish
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => save()} loading={busy === "save"} disabled={!!busy || !changed}>
                Save
              </Button>
              <Button variant="primary" onClick={() => save("live")} loading={busy === "live"} disabled={!!busy || !!problem}>
                Go live
              </Button>
            </>
          )}
        </div>
      </div>
      <ErrorBox error={error} />
      <p className="text-sm text-zinc-500" role="status">
        {problem
          ? `${problem}. Then it can go live.`
          : saved && !changed
            ? live
              ? "Saved. Visitors get the new version within two minutes."
              : "Saved."
            : live
              ? changed
                ? "Visitors still see the version you published last."
                : config.when.on === "app"
                  ? site?.settings.appIds?.length
                    ? "This form is live. Your app can open it."
                    : "Your website has no app, so nobody can answer this form. Add yours under Settings → Tracking code → Mobile apps."
                  : "This form is live. No change to your website's code is needed."
              : "Only you see this form until it's live."}
      </p>

      <div className="lg:hidden">
        <Tabs size="md" tabs={[{ value: "edit", label: "Edit" }, { value: "preview", label: "Preview" }]} value={showing ? "preview" : "edit"} onChange={(v) => setShowing(v === "preview")} />
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)]">
        <div className={cx("min-w-0 space-y-4", showing && "max-lg:hidden")}>
          <Tabs<Part> size="md" tabs={[{ value: "questions", label: "Questions" }, { value: "look", label: "Look" }, { value: "when", label: "When and where" }]} value={part} onChange={setPart} />
          {part === "questions" && <Questions list={config.questions} onChange={(questions) => set({ questions })} step={step} onStep={setStep} />}
          {part === "look" && <Look config={config} set={set} />}
          {part === "when" && <When config={config} set={set} id={stored.id} wasInApp={stored.config.when.on === "app"} />}
          <div className="pt-2">
            <Button variant="ghost" size="sm" onClick={remove} loading={busy === "delete"} disabled={!!busy}>
              <Trash2 className="h-3.5 w-3.5" /> Delete this form
            </Button>
          </div>
        </div>
        <div className={cx("min-w-0 lg:sticky lg:top-20 lg:self-start", !showing && "max-lg:hidden")}>
          <FormPreview config={config} step={step} />
        </div>
      </div>
    </div>
  );
}

// ---- questions ------------------------------------------------------------------------

function Questions({ list, onChange, step, onStep }: { list: Question[]; onChange: (list: Question[]) => void; step: number; onStep: (n: number) => void }) {
  const add = () => {
    onChange([...list, { id: newId(), type: "one", title: "", hint: "", optional: false, options: [{ id: newId(), label: "" }, { id: newId(), label: "" }], other: false, shuffle: false, low: "", high: "", source: false }]);
    onStep(list.length);
  };
  return (
    <div className="space-y-4">
      {list.map((q, i) => (
        <QuestionCard
          key={q.id}
          q={q}
          n={i}
          count={list.length}
          active={i === step}
          onFocus={() => onStep(i)}
          onChange={(next) => onChange(list.map((x) => (x.id === q.id ? next : x)))}
          onMove={(by) => {
            onChange(moved(list, i, by));
            onStep(i + by);
          }}
          onDelete={() => {
            onChange(list.filter((x) => x.id !== q.id));
            onStep(Math.max(0, i - 1));
          }}
        />
      ))}
      <Button onClick={add} disabled={list.length >= FORM_LIMITS.questions}>
        <Plus className="h-4 w-4" /> Add a question
      </Button>
      <p className="text-xs text-zinc-500">
        One question gets the most answers. Don't ask for health, religion, passwords or card numbers: what people write is stored as it is.
      </p>
    </div>
  );
}

const IconButton = ({ label, children, ...rest }: { label: string; children: ReactNode; onClick: () => void; disabled?: boolean }) => (
  <button type="button" aria-label={label} title={label} className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-30 dark:hover:bg-zinc-800 dark:hover:text-zinc-200" {...rest}>
    {children}
  </button>
);

function QuestionCard({ q, n, count, active, onFocus, onChange, onMove, onDelete }: { q: Question; n: number; count: number; active: boolean; onFocus: () => void; onChange: (q: Question) => void; onMove: (by: number) => void; onDelete: () => void }) {
  const set = (change: Partial<Question>) => onChange({ ...q, ...change });
  const choices = q.type === "one" || q.type === "many";
  const scale = q.type === "stars" || q.type === "score";
  const optionList = useRef<HTMLDivElement>(null);
  const addOption = () => {
    if (q.options.length >= FORM_LIMITS.options) return;
    set({ options: [...q.options, { id: newId(), label: "" }] });
    // The new line gets the cursor, so that a list can be typed in one go.
    setTimeout(() => Array.from(optionList.current?.querySelectorAll("input") ?? []).at(-1)?.focus());
  };
  return (
    <Card className={cx("space-y-4 p-4", active && "!border-brand-500")}>
      <div className="space-y-4" onFocus={onFocus}>
        <div className="flex items-center gap-1">
          <span className="mr-auto text-xs font-medium text-zinc-500">Question {n + 1}</span>
          <IconButton label="Move up" onClick={() => onMove(-1)} disabled={!n}>
            <ArrowUp className="h-4 w-4" />
          </IconButton>
          <IconButton label="Move down" onClick={() => onMove(1)} disabled={n === count - 1}>
            <ArrowDown className="h-4 w-4" />
          </IconButton>
          <IconButton label="Delete the question" onClick={onDelete}>
            <Trash2 className="h-4 w-4" />
          </IconButton>
        </div>
        <div className="flex flex-col gap-3 sm:flex-row">
          <input className="input flex-1" dir="auto" value={q.title} maxLength={FORM_LIMITS.title} placeholder="Your question" aria-label="The question" onChange={(e) => set({ title: e.target.value })} />
          <select className="input sm:!w-44" value={q.type} aria-label="Kind of answer" onChange={(e) => set({ type: e.target.value as QuestionType })}>
            {TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
        <input className="input" dir="auto" value={q.hint} maxLength={FORM_LIMITS.hint} placeholder="A smaller line under it (optional)" aria-label="A smaller line under the question" onChange={(e) => set({ hint: e.target.value })} />
        {choices && (
          <div ref={optionList} className="space-y-2">
            {q.options.map((o, i) => (
              <div key={o.id} className="flex items-center gap-1">
                <input
                  className="input"
                  dir="auto"
                  value={o.label}
                  maxLength={FORM_LIMITS.label}
                  placeholder={`Option ${i + 1}`}
                  aria-label={`Option ${i + 1}`}
                  onChange={(e) => set({ options: q.options.map((x) => (x.id === o.id ? { ...x, label: e.target.value } : x)) })}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    addOption();
                  }}
                />
                <IconButton label={`Move option ${i + 1} up`} onClick={() => set({ options: moved(q.options, i, -1) })} disabled={!i}>
                  <ArrowUp className="h-4 w-4" />
                </IconButton>
                <IconButton label={`Delete option ${i + 1}`} onClick={() => set({ options: q.options.filter((x) => x.id !== o.id) })}>
                  <X className="h-4 w-4" />
                </IconButton>
              </div>
            ))}
            <Button size="sm" variant="ghost" onClick={addOption} disabled={q.options.length >= FORM_LIMITS.options}>
              <Plus className="h-3.5 w-3.5" /> Add an option
            </Button>
          </div>
        )}
        {scale && (
          <div className="flex gap-3">
            <input className="input" dir="auto" value={q.low} maxLength={FORM_LIMITS.label} placeholder="Lowest, e.g. Not likely" aria-label="What the lowest score means" onChange={(e) => set({ low: e.target.value })} />
            <input className="input" dir="auto" value={q.high} maxLength={FORM_LIMITS.label} placeholder="Highest, e.g. Very likely" aria-label="What the highest score means" onChange={(e) => set({ high: e.target.value })} />
          </div>
        )}
        <div className="flex flex-wrap gap-x-6 gap-y-3">
          <Toggle checked={q.optional} onChange={(optional) => set({ optional })} label="Can be skipped" />
          {choices && <Toggle checked={q.other} onChange={(other) => set({ other })} label="Add “Other” with a line of text" />}
          {choices && <Toggle checked={q.shuffle} onChange={(shuffle) => set({ shuffle })} label="Mix the order" help="The first option gets picked more often otherwise." />}
          {q.type === "one" && <Toggle checked={!!q.source} onChange={(source) => set({ source })} label="Asks where people come from" help="The results compare it with the source OpenRev measured, and it's suggested for sales without a source." />}
        </div>
      </div>
    </Card>
  );
}

// ---- look -------------------------------------------------------------------------------

/** One of a few, as buttons in a row. */
function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label}>
      <span className="label">{label}</span>
      <div className="flex flex-wrap gap-2">
        {options.map(([v, text]) => (
          <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)} className={cx("rounded-lg border px-3 py-1.5 text-sm", v === value ? "border-brand-600 bg-brand-50 font-medium text-brand-700 dark:bg-brand-500/10 dark:text-brand-300" : "border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800")}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

type Setter = { config: FormConfig; set: (change: Partial<FormConfig>) => void };
const WORDS: [keyof FormConfig["words"], string][] = [["next", "Next question"], ["send", "Send"], ["skip", "Skip"], ["other", "The option “Other”"], ["close", "Close, for screen readers"], ["thanks", "Thank-you"]];

function Look({ config, set }: Setter) {
  const { look, words } = config;
  const inApp = config.when.on === "app";
  const change = (next: Partial<FormConfig["look"]>) => set({ look: { ...look, ...next } });
  // Typed in full before it's taken: half a colour isn't one.
  const [color, setColor] = useState(look.color);
  const pick = (value: string) => {
    setColor(value);
    if (/^#[0-9a-f]{6}$/i.test(value)) change({ color: value.toLowerCase() });
  };
  return (
    <Card className="space-y-6 p-5">
      {inApp && <p className="text-sm text-zinc-500">In your app it's a sheet with the phone's own font. The preview shows the questions and the color.</p>}
      {!inApp && <Choice label="Shape" value={look.shape} onChange={(shape) => change({ shape })} options={[["card", "Card in the corner"], ["full", "Over the whole page"]]} />}
      {!inApp && look.shape === "card" && <Choice label="Corner" value={look.side} onChange={(side) => change({ side })} options={[["left", "Left"], ["right", "Right"]]} />}
      <Choice label="Theme" value={look.theme} onChange={(theme) => change({ theme })} options={[["auto", "Like the visitor's device"], ["light", "Light"], ["dark", "Dark"]]} />
      <div>
        <span className="label">Color</span>
        <div className="flex items-center gap-2">
          <input type="color" className="h-9 w-12 cursor-pointer rounded-lg border border-zinc-300 bg-transparent p-1 dark:border-zinc-700" value={look.color} aria-label="Pick a color" onChange={(e) => pick(e.target.value)} />
          <input className="input !w-32 font-mono" value={color} maxLength={7} aria-label="The color as #rrggbb" onChange={(e) => pick(e.target.value)} onBlur={() => setColor(look.color)} />
        </div>
        <p className="help">Made darker or lighter for thin lines where it would be hard to see.</p>
      </div>
      <fieldset>
        <legend className="label">Words, in your visitors' language</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {WORDS.map(([key, label]) => (
            <label key={key} className="block text-xs text-zinc-500">
              {label}
              <input className="input mt-1" dir="auto" value={words[key]} maxLength={key === "thanks" ? FORM_LIMITS.thanks : FORM_LIMITS.word} onChange={(e) => set({ words: { ...words, [key]: e.target.value } })} />
            </label>
          ))}
        </div>
      </fieldset>
      <Toggle checked={look.credit} onChange={(credit) => change({ credit })} label="Say “Made with OpenRev” under the form" help="Only if you like. It's off." />
    </Card>
  );
}

// ---- when and where ---------------------------------------------------------------------

function When({ config, set, id, wasInApp }: Setter & { id: string; wasInApp: boolean }) {
  const { when } = config;
  const { site } = useSite();
  const inApp = when.on === "app";
  // Only a website that has apps is offered them.
  const triggers = TRIGGERS.filter((t) => t.value !== "app" || inApp || !!site?.settings.appIds?.length);
  const change = (next: Partial<FormConfig["when"]>) => set({ when: { ...when, ...next } });
  const number = (key: "seconds" | "percent", min: number, max: number, unit: string) => (
    <span className="mt-2 flex items-center gap-2 text-sm">
      <input className="input !w-24" type="number" min={min} max={max} value={when[key]} aria-label={unit} onChange={(e) => change({ [key]: Math.min(max, Math.max(min, Math.round(Number(e.target.value)) || min)) })} /> {unit}
    </span>
  );
  return (
    <Card className="space-y-6 p-5">
      <fieldset>
        <legend className="label">What opens it</legend>
        <div className="space-y-2">
          {triggers.map((t) => (
            <div key={t.value} className={cx("rounded-xl border p-3", when.on === t.value ? "border-brand-500 bg-brand-50/40 dark:bg-brand-500/5" : "border-zinc-200 dark:border-zinc-800")}>
              <label className="flex cursor-pointer items-start gap-3">
                <input type="radio" name="trigger" className="mt-1 accent-brand-600" checked={when.on === t.value} onChange={() => set({ when: { ...when, on: t.value, ...(t.value === "sale" && { seconds: Math.min(when.seconds, 2) }) }, ...(t.value === "sale" && config.repeat === "visit" && { repeat: "until" }) })} />
                <span>
                  <span className="block text-sm font-medium">{t.label}</span>
                  <span className="block text-xs text-zinc-500">{t.help}</span>
                </span>
              </label>
              {when.on === t.value && (
                <div className="pl-7">
                  {t.value === "sale" && (
                    <div className="mt-2 space-y-3">
                      {number("seconds", 0, FORM_LIMITS.seconds, "seconds after the page opens")}
                      <PageList label="Pages that buyers see after paying (optional)" help="Such as /thank-you. OpenRev recognizes the way back from many checkouts by itself. Other buyers are asked when they are next on your website, for 30 days after the sale." value={when.pages} example="/thank-you" onChange={(pages) => change({ pages })} />
                    </div>
                  )}
                  {t.value === "seconds" && number("seconds", 0, FORM_LIMITS.seconds, "seconds on the page")}
                  {t.value === "scroll" && number("percent", 1, 100, "percent of the page")}
                  {t.value === "click" && (
                    <label className="mt-2 block text-xs text-zinc-500">
                      The button or link, as a CSS selector
                      <input className="input mt-1 font-mono" value={when.selector} maxLength={FORM_LIMITS.selector} placeholder="#feedback" spellCheck={false} onChange={(e) => change({ selector: e.target.value })} />
                      <span className="mt-1 block">
                        For example <code className="code">{`<button id="feedback">Feedback</button>`}</code> is <code className="code">#feedback</code>.
                      </span>
                    </label>
                  )}
                  {t.value === "code" && (
                    <p className="mt-2 text-xs text-zinc-500">
                      Call <code className="code [overflow-wrap:anywhere]">{`openrev("showForm", "${id}")`}</code>
                    </p>
                  )}
                  {t.value === "app" && (
                    <p className="mt-2 text-xs text-zinc-500">
                      Your app opens it with this id: <code className="code [overflow-wrap:anywhere]">{id}</code>
                    </p>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        {!inApp && <p className="help">A visitor who turned on Do Not Track or Global Privacy Control only gets a form they click for.</p>}
      </fieldset>
      {!askedFor(when.on) ? (
        <Choice label="How often" value={config.repeat} onChange={(repeat) => set({ repeat })} options={[["until", "Until they answer or close it"], ["once", "One time"], ...(when.on === "sale" ? [] : [["visit", "In every visit"] as [Repeat, string]])]} />
      ) : (
        <Choice label="How many answers" value={config.repeat === "visit" ? "visit" : "until"} onChange={(repeat) => set({ repeat })} options={[["until", "One per visitor"], ["visit", "One per visit"]]} />
      )}
      {/* In an app there are no pages to choose, so the list is empty, and that means all of them. */}
      {wasInApp && !askedFor(when.on) && !config.include.length && <p className="text-sm">On your website, this form can open on every page. To keep it to some of them, write them here.</p>}
      {!inApp && <PageList label="Only on these pages" help="One per line, * is anything. Empty means every page." value={config.include} onChange={(include) => set({ include })} />}
      {!inApp && <PageList label="Not on these pages" help="For example your checkout: /checkout*" value={config.exclude} onChange={(exclude) => set({ exclude })} />}
    </Card>
  );
}
