import type { ReactNode } from "react";
import { TEST_WEEKS } from "../../shared/test-rules";
import type { TestLimits } from "../lib/test-limits";
import { PageList } from "./PageList";

/** One box to tick, or one of several to choose from, with a sentence about it. */
export function Tick({ radio, checked, onChange, label, children }: { radio?: boolean; checked: boolean; onChange: (v: boolean) => void; label: ReactNode; children?: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 text-sm">
      <input type={radio ? "radio" : "checkbox"} className="mt-0.5 h-4 w-4 shrink-0 accent-brand-600" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0 flex-1">
        <span className="block font-medium break-words">{label}</span>
        {children && <span className="block text-xs text-zinc-500">{children}</span>}
      </span>
    </label>
  );
}

/** What an assistant may do with tests: on which of the websites, and within which limits. On the consent page. */
export function TestPermission({ sites, picked, onPick, limits, onChange }: { sites: { id: string; name: string }[]; picked: string[]; onPick: (ids: string[]) => void; limits: TestLimits; onChange: (v: TestLimits) => void }) {
  const set = (more: Partial<TestLimits>) => onChange({ ...limits, ...more });
  return (
    <div className="space-y-4 border-t border-zinc-100 px-3 py-4 dark:border-zinc-800">
      {/* A single one can still be unticked, from when there were more. */}
      {(sites.length > 1 || !picked.length) && (
        <div className="space-y-2">
          <div className="label">On which websites</div>
          {sites.map((site) => (
            <Tick key={site.id} label={site.name} checked={picked.includes(site.id)} onChange={(on) => onPick(on ? [...picked, site.id] : picked.filter((id) => id !== site.id))} />
          ))}
        </div>
      )}
      <div className="space-y-3" role="radiogroup" aria-label="What it may do">
        <Tick radio checked={!limits.start} onChange={() => set({ start: false })} label="Drafts only">
          Visitors don't see a draft. You look at it, and start it yourself.
        </Tick>
        <Tick radio checked={limits.start} onChange={() => set({ start: true })} label="Drafts, and start and stop those it checked itself">
          Half of the visitors then see its new version, without anyone else looking first. The owners get an email. It can't pick a winner: OpenRev decides, at the planned end.
        </Tick>
      </div>
      <PageList label="Only on these pages" help="One per line, such as /landing or /blog/*. A * alone is every page." example={"/landing\n/blog/*"} value={limits.pages} onChange={(pages) => set({ pages })} />
      <PageList label="Never on these pages" help="A suggestion: where a mistake would cost the most. Change it as you like." value={limits.not} onChange={(not) => set({ not })} />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="label">Tests at the same time</span>
          <select className="input" value={limits.live} onChange={(e) => set({ live: Number(e.target.value) })}>
            {[1, 2, 3, 5, 10].map((n) => (
              <option key={n} value={n}>
                At most {n}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">Longest test</span>
          <select className="input" value={limits.weeks} onChange={(e) => set({ weeks: Number(e.target.value) })}>
            {Array.from({ length: TEST_WEEKS.max - TEST_WEEKS.min + 1 }, (_, i) => TEST_WEEKS.min + i).map((n) => (
              <option key={n} value={n}>
                {n} weeks
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );
}
