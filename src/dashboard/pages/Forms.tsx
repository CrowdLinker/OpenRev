import { ClipboardList, Plus, Settings2 } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Badge, Button, Card, Empty, ErrorBox, Loading, Modal, Toggle } from "../components/ui";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { TEMPLATES } from "../lib/form-templates";
import { num } from "../lib/format";
import type { FormConfig, FormStatus } from "../../shared/forms";

export interface FormListItem {
  id: string;
  name: string;
  status: FormStatus;
  questions: number;
  on: FormConfig["when"]["on"];
  shown: number | null;
  responses: number | null;
}
interface WebsiteForms {
  forms: FormListItem[];
  settings: { textMonths: number; viewers: boolean; dailyMax: number };
  canEdit: boolean;
  limits: { forms: number; live: number; textMonths: number; dailyMax: number };
}

export function StatusBadge({ status }: { status: FormStatus }) {
  return <Badge color={status === "live" ? "green" : status === "paused" ? "amber" : "zinc"}>{status === "live" ? "Live" : status === "paused" ? "Paused" : "Draft"}</Badge>;
}

/** What opens a form, in a few words. */
export const OPENS: Record<FormConfig["when"]["on"], string> = {
  sale: "After a sale",
  seconds: "After some seconds",
  scroll: "Down the page",
  click: "With a click",
  leave: "When someone leaves",
  code: "From your code",
  app: "In your app",
};

export function FormsPage() {
  const { site } = useSite();
  const [, navigate] = useLocation();
  const { data, loading, error, reload } = useApi<WebsiteForms>(site ? `/api/sites/${site.id}/forms` : null);
  const [choosing, setChoosing] = useState(false);
  const [settings, setSettings] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<unknown>(null);

  const create = async (id: string) => {
    const template = TEMPLATES.find((t) => t.id === id);
    setBusy(id);
    setProblem(null);
    try {
      const { form } = await api<{ form: { id: string } }>(`/api/sites/${site!.id}/forms`, { body: { name: template?.name ?? "New form", config: template?.config ?? {} } });
      navigate(`/forms/${form.id}/edit`);
    } catch (err) {
      setProblem(err);
      setBusy(null);
    }
  };
  if (!site || (loading && !data)) return <Loading />;
  if (!data) return <ErrorBox error={error} />;

  const templates = (
    <div className="grid gap-3 text-left sm:grid-cols-2 lg:grid-cols-3">
      {[...TEMPLATES, { id: "", name: "Start empty", about: "Your own questions." }].map((t) => (
        <button key={t.id} type="button" disabled={busy !== null} onClick={() => create(t.id)} className="flex flex-col items-start justify-start rounded-xl border border-zinc-200 p-4 text-left transition hover:border-brand-500 hover:bg-brand-50/40 disabled:opacity-60 dark:border-zinc-800 dark:hover:border-brand-500 dark:hover:bg-brand-500/5">
          <span className="flex items-center gap-2 text-sm font-semibold">
            {t.id ? <ClipboardList className="h-4 w-4 shrink-0 text-brand-600 dark:text-brand-400" /> : <Plus className="h-4 w-4 shrink-0 text-zinc-400" />}
            {t.name}
          </span>
          <span className="mt-1 block text-sm text-zinc-500">{t.about}</span>
        </button>
      ))}
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Forms</h1>
          <p className="text-sm text-zinc-500">Ask your visitors one question, or a few. The answers show here, next to what OpenRev measures.</p>
        </div>
        {data.canEdit && (
          <div className="flex gap-2">
            <Button onClick={() => setSettings(true)}>
              <Settings2 className="h-4 w-4" /> Settings
            </Button>
            {!!data.forms.length && (
              <Button variant="primary" onClick={() => setChoosing(true)}>
                <Plus className="h-4 w-4" /> New form
              </Button>
            )}
          </div>
        )}
      </div>
      <ErrorBox error={error ?? (choosing ? null : problem)} />
      {data.forms.length ? (
        <Card className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {data.forms.map((f) => (
            <FormRow key={f.id} form={f} canEdit={data.canEdit} />
          ))}
        </Card>
      ) : (
        <Card className="p-6">
          {data.canEdit ? (
            <>
              <h2 className="mb-1 font-semibold">Pick one to start with</h2>
              <p className="mb-4 text-sm text-zinc-500">You can change everything before anyone sees it. Your website's code stays as it is.</p>
              {templates}
            </>
          ) : (
            <Empty title="No forms yet" icon={<ClipboardList className="h-6 w-6" />}>
              Owners and admins of this website can make one.
            </Empty>
          )}
        </Card>
      )}
      <Modal open={choosing} onClose={() => busy === null && setChoosing(false)} title="New form" wide>
        <div className="space-y-4">
          {templates}
          <ErrorBox error={problem} />
        </div>
      </Modal>
      <Modal open={settings} onClose={() => setSettings(false)} title="Settings for all forms">
        <FormSettings
          data={data}
          path={`/api/sites/${site.id}/forms/settings`}
          onDone={() => {
            setSettings(false);
            reload();
          }}
        />
      </Modal>
    </div>
  );
}

function FormRow({ form, canEdit }: { form: FormListItem; canEdit: boolean }) {
  const { shown, responses } = form;
  const numbers: [string, string][] =
    shown === null || responses === null
      ? []
      : [
          ["Shown", num(shown, false)],
          ["Answered", num(responses, false)],
          ["Share", shown ? `${Math.min(100, Math.round((responses / shown) * 100))}%` : "–"],
        ];
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-5 py-4">
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex items-center gap-2">
          {/* A draft has nothing to show yet, so it opens where it's made. */}
          <Link href={canEdit && form.status === "draft" ? `/forms/${form.id}/edit` : `/forms/${form.id}`} className="truncate font-medium hover:underline">
            {form.name}
          </Link>
          <StatusBadge status={form.status} />
        </div>
        <p className="text-xs text-zinc-500">
          {form.questions} question{form.questions === 1 ? "" : "s"} · {OPENS[form.on]}
        </p>
      </div>
      <dl className="flex gap-6 text-right">
        {numbers.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-zinc-500">{label}</dt>
            <dd className="tabular text-sm font-medium">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function FormSettings({ data, path, onDone }: { data: WebsiteForms; path: string; onDone: () => void }) {
  const [months, setMonths] = useState(String(data.settings.textMonths));
  const [daily, setDaily] = useState(String(data.settings.dailyMax));
  const [viewers, setViewers] = useState(data.settings.viewers);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const shorter = Number(months) > 0 && (!data.settings.textMonths || Number(months) < data.settings.textMonths);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(path, { method: "PATCH", body: { textMonths: Number(months), dailyMax: Number(daily), viewers } });
      onDone();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="block">
        <span className="label">Delete written answers after</span>
        <span className="flex items-center gap-2 text-sm">
          <input className="input !w-24" type="number" min={0} max={data.limits.textMonths} required value={months} onChange={(e) => setMonths(e.target.value)} /> months
        </span>
        <span className="help block">Only the text goes. What people picked stays in the results. 0 keeps the text.</span>
        {shorter && <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">Older text is deleted as soon as you save. This can't be undone.</span>}
      </label>
      <Toggle checked={viewers} onChange={setViewers} label="Viewers can read written answers" help="Otherwise only owners and admins can. Viewers see the totals." />
      <label className="block">
        <span className="label">Answers a day, at most</span>
        <input className="input !w-32" type="number" min={10} max={data.limits.dailyMax} required value={daily} onChange={(e) => setDaily(e.target.value)} />
        <span className="help block">For all forms of this website together. Anyone can send answers, so this stops a flood of spam.</span>
      </label>
      <ErrorBox error={error} />
      <div className="flex justify-end">
        <Button type="submit" variant="primary" loading={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}
