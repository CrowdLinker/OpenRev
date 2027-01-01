import { ExternalLink, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, useApi, type ApiState } from "../lib/api";
import { url } from "../lib/base";
import { useSite } from "../lib/context";
import { num, timeAgo } from "../lib/format";
import { DEMO_SECTIONS, SHARE_SECTIONS, type Instance, type ShareSection, type Site } from "../lib/types";
import { Badge, Button, CopyButton, cx, ErrorBox, Field, Loading, Section, Toggle } from "./ui";

/** Share links for clients (Settings → General): one for each client or buyer, next to the public dashboard. */

interface ShareLink {
  id: string;
  name: string;
  sections: ShareSection[];
  revenue: boolean;
  costs: boolean;
  active: boolean;
  has_password: boolean;
  expires_at: number | null;
  opens: number;
  last_opened_at: number | null;
  url: string | null;
  token: string | null;
  /** It shows revenue, which this member can't see: no address, and nothing to change but switching it off. */
  hidden: boolean;
  /** Who made it, or turned revenue on. The link works on without them. */
  shared_by: { name: string | null; on_team: boolean; sees_revenue: boolean };
}
export interface ShareLinkList {
  links: ShareLink[];
  /** How often the public dashboard's own link was opened. */
  own: { opens: number; last_opened_at: number | null };
}

const SECTION_LABELS: Record<ShareSection, { label: string; help: string }> = {
  dashboard: { label: "Dashboard", help: "Traffic: visitors, pageviews, sources, pages, locations, devices, goals and search keywords." },
  realtime: { label: "Realtime", help: "Who's on the site right now." },
  visitors: { label: "Visitors", help: "Each visitor's profile and journey (demo instances only)." },
  revenue: { label: "Revenue", help: "Revenue, payments and lifetime value, with revenue by source." },
  mrr: { label: "MRR", help: "Recurring revenue, with new, expansion and churned MRR." },
  funnels: { label: "Funnels", help: "Your funnels, step by step." },
  tests: { label: "Tests", help: "A/B tests and flags that are or were on, with their results. No drafts." },
  social: { label: "Social", help: "Posts on X and Hacker News that sent visitors." },
  crawlers: { label: "Crawlers", help: "AI crawlers and bots reading the site." },
  recordings: { label: "Recordings", help: "Recorded visits (demo instances only)." },
  heatmaps: { label: "Heatmaps", help: "Clicks and scrolling on a picture of each page (demo instances only)." },
  speed: { label: "Speed", help: "How fast pages load for visitors (demo instances only)." },
  health: { label: "Health", help: "What's wrong with the website (demo instances only)." },
};

/** Which tabs a link shows. `locked`: a revenue tab this member can't add. `revenueOff`: why the revenue tabs don't show. */
export function TabPicker({
  picked,
  onChange,
  demo,
  locked,
  revenueOff,
}: {
  picked: ShareSection[];
  onChange: (picked: ShareSection[]) => void;
  demo: boolean;
  locked?: (s: ShareSection) => boolean;
  revenueOff?: string;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {SHARE_SECTIONS.filter((s) => demo || !DEMO_SECTIONS.includes(s)).map((s) => {
        const revenueTab = s === "revenue" || s === "mrr";
        const off = revenueTab && !!locked?.(s);
        return (
          <label key={s} className={cx("flex items-start gap-2 text-sm", off ? "cursor-not-allowed opacity-60" : "cursor-pointer")} title={off ? "Only members who can see revenue can add this tab" : undefined}>
            <input type="checkbox" className="mt-1" checked={picked.includes(s)} disabled={off} onChange={(e) => onChange(SHARE_SECTIONS.filter((x) => (x === s ? e.target.checked : picked.includes(x))))} />
            <span>
              <span className="font-medium">{SECTION_LABELS[s].label}</span>
              <span className="block text-xs text-zinc-500">{(revenueTab && revenueOff) || SECTION_LABELS[s].help}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

export function OpenCount({ opens, last }: { opens: number; last: number | null }) {
  return (
    <span className="text-xs text-zinc-500">
      {!opens ? "Not opened yet" : `Opened ${opens === 1 ? "once" : `${num(opens, false)} times`}${last ? `, last ${timeAgo(last)}` : ""}`}
    </span>
  );
}

const day = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/** The end of a day picked in the form, where the person who picks it is. */
const endOf = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d + 1).getTime() - 1;
};

function Status({ link }: { link: ShareLink }) {
  if (!link.active) return <Badge>Off</Badge>;
  if (link.expires_at && link.expires_at <= Date.now()) return <Badge color="amber">Ended</Badge>;
  return <Badge color="green">On</Badge>;
}

function SharedBy({ link }: { link: ShareLink }) {
  const { name, on_team, sees_revenue } = link.shared_by;
  const gone = !on_team ? "isn't on the team anymore" : link.revenue && !sees_revenue ? "can't see revenue anymore" : null;
  if (!gone) return <p className="text-xs text-zinc-500">Shared by {name}</p>;
  return (
    <p className="text-xs text-amber-600">
      Shared by {name ? `${name}, who ${gone}` : "someone whose account was deleted"}.{link.active && ` The link still works${link.revenue ? " and shows revenue" : ""}. Switch it off if it shouldn't.`}
    </p>
  );
}

const shows = (link: ShareLink, demo: boolean) =>
  [
    ...link.sections.filter((s) => (demo || !DEMO_SECTIONS.includes(s)) && (link.revenue || (s !== "revenue" && s !== "mrr"))).map((s) => SECTION_LABELS[s].label),
    link.revenue ? (link.costs ? "with revenue and costs" : "with revenue") : "no revenue",
    ...(link.has_password ? ["password"] : []),
    ...(link.expires_at ? [`until ${new Date(link.expires_at).toLocaleDateString()}`] : []),
  ].join(" · ");

export function ShareLinks({ site, list }: { site: Site; list: ApiState<ShareLinkList> }) {
  const [editing, setEditing] = useState<string>();
  const instance = useApi<Instance>("/api/instance");
  const demo = !!instance.data?.demoMode;
  const base = `/api/sites/${site.id}/share-links`;
  /** `open`: the form that saved is still there. If not, another may be, with something typed in it. */
  const done = (open: boolean) => {
    if (open) setEditing(undefined);
    list.reload();
  };
  const links = list.data?.links;
  return (
    <Section
      title="Links for clients"
      description="A link of its own for each client or buyer, with the tabs you pick. Each can be switched off, or get a new address, without touching the others."
      actions={
        editing !== "new" && (
          <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={() => setEditing("new")}>
            <Plus className="h-3.5 w-3.5" /> New link
          </Button>
        )
      }
    >
      {editing === "new" && <LinkForm base={base} demo={demo} onDone={done} onCancel={() => setEditing(undefined)} />}
      {/* A list that can't be loaded again stays, with the form that may be open in it. */}
      {!!list.error && <ErrorBox error={list.error} />}
      {!links ? (
        !list.error && <Loading />
      ) : !links.length ? (
        editing !== "new" && <p className="text-sm text-zinc-500">No links yet.</p>
      ) : (
        <ul className={cx("divide-y divide-zinc-100 dark:divide-zinc-800", editing === "new" && "mt-5 border-t border-zinc-200 dark:border-zinc-800")}>
          {links.map((link) => (
            <li key={link.id} className={cx("py-4 last:pb-0", editing !== "new" && "first:pt-0")}>
              {editing === link.id ? <LinkForm base={base} link={link} demo={demo} onDone={done} onCancel={() => setEditing(undefined)} /> : <LinkRow base={base} link={link} demo={demo} onEdit={() => setEditing(link.id)} onChange={list.reload} />}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function LinkRow({ base, link, demo, onEdit, onChange }: { base: string; link: ShareLink; demo: boolean; onEdit: () => void; onChange: () => void }) {
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const run = async (method: "PATCH" | "DELETE", body?: Record<string, unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await api(`${base}/${link.id}`, { method, body });
      onChange();
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 break-words text-sm font-medium">{link.name}</span>
        <Status link={link} />
        <span className="sm:ml-auto">
          <OpenCount opens={link.opens} last={link.last_opened_at} />
        </span>
      </div>
      <p className="text-xs text-zinc-500">{shows(link, demo)}</p>
      <SharedBy link={link} />
      {link.url ? (
        <div className="flex flex-wrap items-center gap-2">
          <code className="code min-w-0 flex-1 basis-60 truncate">{link.url}</code>
          <CopyButton text={link.url} />
          <a href={url(`/share/${link.token}`)} target="_blank" rel="noreferrer">
            <Button size="sm">
              <ExternalLink className="h-3.5 w-3.5" /> Open
            </Button>
          </a>
        </div>
      ) : (
        <p className="text-xs text-zinc-500">It shows revenue, so only members who can see revenue get its address or change it.</p>
      )}
      <div className="-ml-2.5 flex flex-wrap gap-1">
        {!link.hidden && (
          <Button size="sm" variant="ghost" onClick={onEdit}>
            Change
          </Button>
        )}
        {(link.active || !link.hidden) && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => run("PATCH", { active: !link.active })}>
            {link.active ? "Switch off" : "Switch on"}
          </Button>
        )}
        {!link.hidden && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => confirm(`Give “${link.name}” a new address? The one it has now stops working.`) && run("PATCH", { new_address: true })}>
            New address
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => confirm(`Delete the link “${link.name}”? It stops working at once.`) && run("DELETE")}>
          Delete
        </Button>
      </div>
      {!!error && <ErrorBox error={error} />}
    </div>
  );
}

function LinkForm({ base, link, demo, onDone, onCancel }: { base: string; link?: ShareLink; demo: boolean; onDone: (open: boolean) => void; onCancel: () => void }) {
  const { canSeeRevenue } = useSite();
  const [name, setName] = useState(link?.name ?? "");
  const [sections, setSections] = useState<ShareSection[]>(link?.sections ?? ["dashboard"]);
  const [revenue, setRevenue] = useState(!!link?.revenue);
  const [costs, setCosts] = useState(!!link?.costs);
  const [lastDay, setLastDay] = useState(link?.expires_at ? day(link.expires_at) : "");
  const [password, setPassword] = useState("");
  const [noPassword, setNoPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  const dayBefore = link?.expires_at ? day(link.expires_at) : "";
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api(link ? `${base}/${link.id}` : base, {
        method: link ? "PATCH" : "POST",
        body: {
          name,
          sections: sections.filter((s) => demo || !DEMO_SECTIONS.includes(s)),
          revenue,
          costs: revenue && costs,
          // A day that has passed is only sent when it was changed: the server takes no end date in the past.
          ...(lastDay !== dayBefore ? { expires_at: lastDay ? endOf(lastDay) : null } : {}),
          ...(password ? { password } : noPassword ? { password: null } : {}),
        },
      });
      onDone(open.current);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-5"
      // The last day of a link that has ended is in the past, and other changes must still save.
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Field label="Name" help="Only your team sees it.">
        <input className="input" value={name} maxLength={80} autoFocus placeholder="Client: Acme" onChange={(e) => setName(e.target.value)} />
      </Field>
      <div>
        <div className="label">What the link shows</div>
        <p className="help mb-3">Tabs you leave out disappear from the link, and their data isn't sent to it.</p>
        <TabPicker picked={sections} onChange={setSections} demo={demo} locked={(s) => !canSeeRevenue && !link?.sections.includes(s)} revenueOff={revenue ? undefined : "Needs “Show revenue”."} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Toggle
          checked={revenue}
          onChange={setRevenue}
          disabled={!canSeeRevenue}
          label="Show revenue"
          help={canSeeRevenue ? "On every tab you picked: amounts, payments and customer counts." : "Only members who can see revenue can turn this on."}
        />
        {revenue && <Toggle checked={costs} onChange={setCosts} label="Show costs and profit" help="What you spend, your profit and your return, on the Dashboard and Revenue tabs." />}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Last day (optional)" help="After this day the link stops working.">
          <input className="input" type="date" aria-label="Last day" min={day(Date.now())} value={lastDay} onChange={(e) => setLastDay(e.target.value)} />
        </Field>
        <Field label="Password (optional)" help={link?.has_password && !noPassword ? "The link has a password. Type a new one to change it." : "At least 8 characters. Send it another way than the link."}>
          <div className="flex gap-2">
            <input className="input min-w-0 flex-1" type="password" autoComplete="new-password" aria-label="Password" placeholder={link?.has_password && !noPassword ? "New password" : ""} value={password} onChange={(e) => setPassword(e.target.value)} />
            {link?.has_password && !password && (
              <Button type="button" variant="ghost" onClick={() => setNoPassword(!noPassword)}>
                {noPassword ? "Keep" : "Remove"}
              </Button>
            )}
          </div>
        </Field>
      </div>
      {!!error && <ErrorBox error={error} />}
      <div className="flex gap-2">
        <Button variant="primary" loading={busy} disabled={!name.trim() || !sections.length || (password.length > 0 && password.length < 8)}>
          {link ? "Save changes" : "Create link"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
