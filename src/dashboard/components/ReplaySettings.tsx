import { useState } from "react";
import { api, useApi } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { num } from "../lib/format";
import type { Site } from "../lib/types";
import { Badge, Button, ErrorBox, Field, Loading, Section, Toggle } from "./ui";

interface Settings {
  enabled: boolean;
  sample: number;
  monthlyLimit: number;
  keepDays: number;
  maskText: "personal" | "all";
  mask: string[];
  block: string[];
  unmask: string[];
  excludedPaths: string[];
  checkoutPaths: string[];
  cookieless: boolean;
  viewers: boolean;
  heatmaps: boolean;
}
interface Usage {
  recordings: number;
  bytes: number;
  month: number;
  monthlyLimit: number;
  full: boolean;
  replacing: boolean;
  fullToday: boolean;
  stoppedToday: boolean;
  /** All websites of this OpenRev, when they share a limit. */
  together: { month: number; monthlyLimit: number; full: boolean; stoppedToday: boolean } | null;
}
interface Answer {
  storage: { ready: boolean; kind: string | null; problem: string | null; platform: string };
  settings: Settings;
  max: { monthlyLimit: number; keepDays: number };
  usage: Usage;
}

const GUIDE = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/features/session-replay.md";
const LISTS = ["mask", "block", "unmask", "excludedPaths", "checkoutPaths"] as const;
type List = (typeof LISTS)[number];
const lines = (text: string) => text.split("\n").map((x) => x.trim()).filter(Boolean);
const size = (bytes: number) => (bytes < 1e6 ? `${num(Math.ceil(bytes / 1000), false)} KB` : bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(1)} GB`);

const STORAGE: Record<string, string> = {
  cloudflare: "Create an R2 bucket and add it to your Worker as REPLAY.",
  vercel: "Add an S3-compatible bucket with the REPLAY_S3_ variables. Vercel has no lasting disk.",
};

export function ReplaySettings({ site }: { site: Site }) {
  const { data, error } = useApi<Answer>(`/api/sites/${site.id}/replay`);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Loading />;
  return data.storage.ready ? <Form key={site.id} site={site} answer={data} /> : <NoStorage storage={data.storage} />;
}

function NoStorage({ storage }: { storage: Answer["storage"] }) {
  return (
    <Section title="Session replay" description="Watch what visitors did before they bought, and where others left.">
      <div className="space-y-3 text-sm">
        <p>
          <b>First, recordings need a place to go.</b> They're too big for the database. {STORAGE[storage.platform] ?? "Set REPLAY_DIR to a folder that survives a restart, or add an S3-compatible bucket with the REPLAY_S3_ variables."}
        </p>
        <ErrorBox error={storage.problem} />
        <a className="font-medium text-brand-600 hover:underline" href={`${GUIDE}#storage`} target="_blank" rel="noreferrer">
          How to set it up
        </a>
      </div>
    </Section>
  );
}

/** What a limit does right now, the most serious one only. */
function usageNote(u: Usage): string | null {
  const all = u.together;
  if (all?.monthlyLimit === 0) return "REPLAY_MONTHLY_MAX is 0 on this server, so nothing is recorded.";
  if (all?.stoppedToday) return "Today's uploads of all websites here together reached their limit, so nothing more is recorded until tomorrow (UTC).";
  if (all?.full && !u.replacing) return "The websites here reached their shared limit for this month, and every recording left of this one matters, so nothing more is recorded until next month. Raising this website's limit doesn't change that.";
  if (all?.full) return "The websites here reached their shared limit for this month. Only visits that reach a goal or a checkout are still recorded, in place of this website's oldest ordinary ones. Raising this website's limit doesn't change that.";
  if (u.stoppedToday) return "Today's uploads reached their limit, so nothing more is recorded until tomorrow (UTC).";
  if (u.full && !u.replacing) return "This month's limit is reached and every recording left matters, so nothing more is recorded until next month. Raise the limit, or delete recordings.";
  if (u.full) return "This month's limit is reached. Only visits that reach a goal or a checkout are still recorded, in place of the oldest ordinary ones.";
  if (u.fullToday) return "Today's share of ordinary visits is used up. Visits that reach a goal or a checkout are still recorded.";
  return null;
}

function Form({ site, answer }: { site: Site; answer: Answer }) {
  const { role, reloadSite } = useSite();
  const [saved, setSaved] = useState(answer.settings);
  const [usage, setUsage] = useState(answer.usage);
  const [form, setForm] = useState(answer.settings);
  const [lists, setLists] = useState(() => Object.fromEntries(LISTS.map((k) => [k, answer.settings[k].join("\n")])) as Record<List, string>);
  const [busy, setBusy] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const editable = canEdit(role);
  const set = (change: Partial<Settings>) => setForm((f) => ({ ...f, ...change }));

  const save = async (change: Partial<Settings> = {}) => {
    setBusy("save");
    setError(null);
    setDone(false);
    const body = { ...form, ...Object.fromEntries(LISTS.map((k) => [k, lines(lists[k])])), ...change };
    try {
      const next = await api<{ settings: Settings; usage: Usage }>(`/api/sites/${site.id}/replay`, { method: "PATCH", body });
      setSaved(next.settings);
      // The menu and the "Watch" links go by the website's own settings.
      reloadSite();
      setForm(next.settings);
      setLists(Object.fromEntries(LISTS.map((k) => [k, next.settings[k].join("\n")])) as Record<List, string>);
      setUsage(next.usage);
      setDone(true);
      setTimeout(() => setDone(false), 2000);
    } catch (err) {
      setError(err);
    } finally {
      setBusy("");
    }
  };
  const removeAll = async () => {
    if (!confirm(`Delete all ${num(usage.recordings, false)} recordings of ${site.name}, with the pictures heatmaps use? This can't be undone.`)) return;
    setBusy("delete");
    setError(null);
    try {
      await api(`/api/sites/${site.id}/replay/recordings`, { method: "DELETE" });
      setUsage((await api<Answer>(`/api/sites/${site.id}/replay`)).usage);
    } catch (err) {
      setError(err);
    } finally {
      setBusy("");
    }
  };

  const area = (key: List, label: string, help: string, placeholder: string) => (
    <Field label={label} help={help}>
      <textarea aria-label={label} className="input min-h-20 font-mono text-xs" value={lists[key]} placeholder={placeholder} onChange={(e) => setLists({ ...lists, [key]: e.target.value })} />
    </Field>
  );
  const number = (key: "sample" | "monthlyLimit" | "keepDays", label: string, help: string, min: number, max: number) => (
    <Field label={label} help={help}>
      <input aria-label={label} type="number" className="input" min={min} max={max} value={Number.isNaN(form[key]) ? "" : form[key]} onChange={(e) => set({ [key]: e.target.valueAsNumber })} />
    </Field>
  );
  const note = saved.enabled ? usageNote(usage) : null;

  return (
    <fieldset disabled={!editable || !!busy} className="min-w-0 space-y-6">
      <Section title="Session replay" description="Watch what visitors did before they bought, and where others left." actions={<Badge color={saved.enabled ? "green" : "zinc"}>{saved.enabled ? "On" : "Off"}</Badge>}>
        <div className="space-y-4 text-sm">
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              <b>Never recorded:</b> what people type, password and card fields, and other websites' frames. Ticked boxes and chosen buttons are visible, unless you hide them.
            </li>
            <li>
              <b>Hidden in the page's text:</b> {form.maskText === "all" ? "everything." : "email addresses and all digits."}
            </li>
            <li>
              <b>Never recorded at all:</b> visitors who send Do Not Track or Global Privacy Control{form.cookieless ? "." : ", or who are tracked without cookies."}
            </li>
          </ul>
          {form.maskText === "personal" && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950/40">
              <p>
                <b>Names and addresses in the page's text are visible.</b> OpenRev can't tell a name from other words. If your pages show them, for example "Hello Jane" or a delivery address, hide all text, or add those places under "Also hide".
              </p>
              <Button size="sm" className="mt-2" onClick={() => set({ maskText: "all" })}>
                Hide all text
              </Button>
            </div>
          )}
          {form.maskText === "all" && (
            <Button size="sm" onClick={() => set({ maskText: "personal" })}>
              Hide only emails and digits
            </Button>
          )}
          <p className="text-zinc-500">Tell your visitors about it in your privacy policy. In many countries you need their consent first.</p>
          <div className="flex flex-wrap items-center gap-3">
            {saved.enabled ? (
              <Button onClick={() => save({ enabled: false })} loading={busy === "save"}>
                Turn off
              </Button>
            ) : (
              <Button variant="primary" onClick={() => save({ enabled: true })} loading={busy === "save"}>
                Turn on session replay
              </Button>
            )}
            {form.maskText !== saved.maskText && saved.enabled && <span className="text-xs text-zinc-500">Save below to apply this.</span>}
          </div>
        </div>
      </Section>

      <Section title="Heatmaps" description="Where people click and how far they scroll, for those who bought and those who didn't." actions={<Badge color={saved.heatmaps ? "green" : "zinc"}>{saved.heatmaps ? "On" : "Off"}</Badge>}>
        <div className="space-y-4 text-sm">
          <p>They work with or without recordings. Up to 1,000 page views a day are measured. One visit now and then sends a picture of the page, with the same things hidden as in recordings: names in the text stay visible unless you hide them. What you hide and leave out below counts for both.</p>
          <Button variant={saved.heatmaps ? "secondary" : "primary"} onClick={() => save({ heatmaps: !saved.heatmaps })} loading={busy === "save"}>
            {saved.heatmaps ? "Turn off heatmaps" : "Turn on heatmaps"}
          </Button>
        </div>
      </Section>

      {(saved.enabled || usage.recordings > 0) && <Section title="Use" description="Recordings of this website.">
        <div className="space-y-3 text-sm">
          <p>
            <b>{num(usage.month, false)}</b> of {num(usage.monthlyLimit, false)} this month (UTC). {num(usage.recordings, false)} kept, {size(usage.bytes)}.
          </p>
          {usage.together && (
            <p>
              All websites here share {num(usage.together.monthlyLimit, false)} recordings a month, <b>{num(usage.together.month, false)}</b> used.
            </p>
          )}
          <div className="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
            <div className="h-full rounded-full bg-brand-600" style={{ width: `${Math.min(100, (usage.month / usage.monthlyLimit) * 100)}%` }} />
          </div>
          {note && <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950/40">{note} Visits are still counted.</p>}
          {usage.recordings > 0 && (
            <Button size="sm" variant="danger" onClick={removeAll} loading={busy === "delete"}>
              Delete all recordings
            </Button>
          )}
        </div>
      </Section>}

      <Section title="What to record" description="Visits that reach a goal or a checkout are recorded from then on, also when they're not in the share.">
        <div className="grid gap-5 sm:grid-cols-3">
          {number("sample", "Share of visits (%)", "100 records every visit until a limit is reached.", 0, 100)}
          {number("monthlyLimit", "Recordings per month", "When it's reached, only visits that matter are recorded.", 10, answer.max.monthlyLimit)}
          {number("keepDays", "Delete after (days)", `${answer.max.keepDays} at most.`, 1, answer.max.keepDays)}
        </div>
        <div className="mt-5 grid gap-5 sm:grid-cols-2">
          {area("checkoutPaths", "Checkout pages", "One path per line. * stands for anything.", "/checkout*")}
          {area("excludedPaths", "Pages never to record", "One path per line. Pages you exclude from tracking are left out already. Visitors can read this list in their browser.", "/account/*")}
        </div>
        <div className="mt-5 space-y-4">
          <Toggle checked={form.cookieless} onChange={(cookieless) => set({ cookieless })} label="Also record visitors tracked without cookies" help="That includes people who haven't answered your consent question yet." />
          <Toggle checked={form.viewers} onChange={(viewers) => set({ viewers })} label="Viewers can watch recordings and see heatmaps" help="Otherwise only owners and admins can. Share links never show recordings." />
        </div>
      </Section>

      <Section title="What to hide" description="CSS selectors, one per line. If one of the first two is wrong, nothing is recorded, so that nothing shows by mistake.">
        <div className="grid gap-5 sm:grid-cols-3">
          {area("mask", "Also hide", "The text in these becomes ***. Or mark elements with data-openrev-mask.", ".customer-name")}
          {area("block", "Leave out", "Only an empty box remains. Or use data-openrev-block.", "#chat")}
          {area("unmask", "Show", "Text shown as it is, such as prices. Typed text stays hidden. Or use data-openrev-unmask.", ".price")}
        </div>
        <div className="mt-5 flex items-center gap-3">
          <Button variant="primary" loading={busy === "save"} onClick={() => save()}>
            Save changes
          </Button>
          {done && <span className="text-sm text-money-600">Saved ✓</span>}
          <div className="flex-1">
            <ErrorBox error={error} />
          </div>
        </div>
      </Section>
    </fieldset>
  );
}
