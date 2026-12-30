import type { FormConfig } from "../../shared/forms";
import { OTHER_OPTION } from "../../shared/forms";
import { useApi } from "../lib/api";
import type { Site } from "../lib/types";
import { ErrorBox, Field, Toggle } from "./ui";

type Config = Record<string, unknown>;

/** What a "New answer" alert is for: which form, which answers, and whether the text goes along. */
export function AnswerAlert({ site, config, onChange }: { site: Site; config: Config; onChange: (c: Config) => void }) {
  const list = useApi<{ forms: { id: string; name: string; responses: number | null }[] }>(`/api/sites/${site.id}/forms`);
  const id = String(config.form ?? "");
  const one = useApi<{ form: { id: string; config: FormConfig } }>(id ? `/api/sites/${site.id}/forms/${id}` : null);
  // Only buyers see the others, and this member may not know who they are.
  const forms = list.data?.forms.filter((f) => f.responses !== null) ?? [];
  const questions = (one.data?.form.id === id && one.data.form.config.questions) || [];
  const choices = questions.filter((q) => q.type === "one" || q.type === "many");
  const only = String(config.only ?? "");
  const set = (c: Config) => onChange({ ...config, ...c });
  const pickForm = (form: string) => set({ form, question: "", option: "", only: only === "option" ? "" : only });
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Form">
          <select className="input" aria-label="Form" value={id} onChange={(e) => pickForm(e.target.value)}>
            <option value="">All forms</option>
            {forms.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
            {id && list.data && !forms.some((f) => f.id === id) && <option value={id}>A deleted form</option>}
          </select>
        </Field>
        <Field label="Answers">
          <select className="input" aria-label="Answers" value={only} onChange={(e) => set({ only: e.target.value, question: "", option: "" })}>
            <option value="">All answers</option>
            <option value="low">Only low scores</option>
            {(choices.length > 0 || only === "option") && <option value="option">Only one option</option>}
          </select>
        </Field>
      </div>
      {only === "low" && <p className="text-xs text-zinc-500">0 to 6 on a scale to 10, or 1 or 2 stars.</p>}
      {only === "option" && (
        <Field label="Option">
          <select
            className="input"
            aria-label="Option"
            value={config.option ? `${config.question} ${config.option}` : ""}
            onChange={(e) => {
              const [question, option] = e.target.value.split(" ");
              set({ question, option });
            }}
          >
            <option value="">Pick an option</option>
            {choices.map((q) => (
              <optgroup key={q.id} label={q.title}>
                {[...q.options, ...(q.other ? [{ id: OTHER_OPTION, label: one.data!.form.config.words.other }] : [])].map((o) => (
                  <option key={o.id} value={`${q.id} ${o.id}`}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </Field>
      )}
      <Toggle
        checked={config.includeText === true}
        onChange={(v) => set({ includeText: v })}
        label="Include written text"
        help="Sends what visitors wrote. OpenRev can't delete it there later."
      />
      <ErrorBox error={list.error ?? one.error} />
    </div>
  );
}
