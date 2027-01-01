import { Flame } from "lucide-react";
import { lazy, useCallback, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { Later } from "../components/Boundary";
import { PeriodPicker } from "../components/Filters";
import { PictureWait } from "../components/PictureWait";
import { useReplay, WatchLink } from "../components/RecordingsLink";
import { Card, cx, DeviceIcon, Empty, ErrorBox, Loading, Spinner, Tabs } from "../components/ui";
import { api, useApi } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import { dateTime, num, pct } from "../lib/format";
import { amount, byElement, heatColor, reached, type Place, type Spot, type Who } from "../lib/heat";
import { toSearch, useDashQuery } from "../lib/query";

const Picture = lazy(() => import("../components/HeatPicture"));

const MAPS = [
  { value: "click", label: "Clicks", none: "Nobody clicked on this page in this time." },
  { value: "scroll", label: "Scrolling", none: "" },
  { value: "rage", label: "Rage clicks", none: "Nobody clicked in anger: three quick clicks in one place." },
  { value: "dead", label: "Dead clicks", none: "Every click on a button or link did something." },
] as const;
const DEVICES = ["desktop", "mobile", "tablet"] as const;
type Device = (typeof DEVICES)[number];

interface Answer {
  path: string;
  device: Device;
  on: boolean;
  views: { all: number; buyers?: number };
  depth: Place[];
  places: Place[];
  picture: { id: string; taken_at: number } | null;
  devices: Record<Device, number>;
}

export function HeatmapsPage() {
  const { apiBase, meta, role, canSeeRevenue } = useSite();
  const { heatmaps, watch } = useReplay();
  const [q] = useDashQuery();
  const [, navigate] = useLocation();
  const asked = new URLSearchParams(useSearch());
  const [map, setMap] = useState<(typeof MAPS)[number]["value"]>("click");
  const [who, setWho] = useState<Who>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [failed, setFailed] = useState<Error | null>(null);
  const [found, setFound] = useState<{ spots: Spot[]; elsewhere: number } | null>(null);
  const onSpots = useCallback((f: { spots: Spot[]; elsewhere: number } | null) => setFound(f), []);
  const base = apiBase && meta && watch ? `${apiBase}/heatmaps` : null;
  const pages = useApi<{ pages: { path: string; views: number }[] }>(base && `${base}?${toSearch({ ...q, filters: [] })}`);
  const path = asked.get("path") || pages.data?.pages[0]?.path || "";
  const wanted = asked.get("device") as Device | null;
  const device: Device = wanted && DEVICES.includes(wanted) ? wanted : "desktop";
  const { data: last, loading, error, reload } = useApi<Answer>(base && path ? `${base}?${toSearch({ ...q, filters: [] }, { path, device })}` : null);
  // Until the answer for another page or device is there, the last one is still here.
  const data = last?.path === path.slice(0, 2048) && last.device === device ? last : undefined;

  if (!meta) return <Loading />;
  if (!watch) return <Empty title="Only owners and admins can see heatmaps" icon={<Flame className="h-6 w-6" />}>An owner or admin can let viewers in under Settings → Session replay.</Empty>;
  const removePicture = async (id: string) => {
    if (!confirm("Delete this picture? The next visitor who opens this page makes a new one. The numbers stay.")) return;
    setFailed(null);
    await api(`${base}/pictures/${id}`, { method: "DELETE" }).catch(setFailed);
    reload();
  };
  const go = (change: Record<string, string>) => {
    setSelected(null);
    navigate(`/heatmaps?${toSearch(q, { path, device, ...change })}`, { replace: true });
  };
  if (pages.error) return <ErrorBox error={pages.error} />;
  if (!pages.data) return <Loading />;
  if (!pages.data.pages.length && !asked.get("path")) {
    return (
      <div className="space-y-4">
        <div className="flex justify-end">
          <PeriodPicker storageKey={meta.site.id} />
        </div>
        <Empty title={heatmaps ? "No heatmaps yet" : "Heatmaps are off"} icon={<Flame className="h-6 w-6" />}>
          {heatmaps ? "They fill up as people visit your pages, from now on." : canEdit(role) ? "Turn them on in Settings → Session replay." : "An owner or admin can turn them on in Settings → Session replay."}
        </Empty>
      </div>
    );
  }
  const list = pages.data.pages.some((p) => p.path === path) ? pages.data.pages : [{ path, views: 0 }, ...pages.data.pages];
  const chosen = MAPS.find((m) => m.value === map)!;
  const views = data ? amount(data.views, who) : 0;
  const labels = new Map((data?.picture ? (found?.spots ?? []) : []).map((s) => [s.target, s.label]));
  const places = (data?.places ?? []).filter((p) => p.kind === map && amount(p, who) > 0).sort((a, b) => amount(b, who) - amount(a, who));
  const total = places.reduce((sum, p) => sum + amount(p, who), 0);
  // Without a picture, or with one that can't be drawn, the list has every place.
  const shown = data?.picture && found ? places.filter((p) => labels.has(p.target)) : places.filter((p) => p.target);
  const elsewhere = total - shown.reduce((sum, p) => sum + amount(p, who), 0);
  const rows = byElement(shown, who);
  const saw = data ? reached(data.depth, who) : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <select className="input !w-auto max-w-full" aria-label="Page" value={path} onChange={(e) => go({ path: e.target.value })}>
          {list.map((p) => (
            <option key={p.path} value={p.path}>
              {p.path} ({num(p.views, false)})
            </option>
          ))}
        </select>
        <PeriodPicker storageKey={meta.site.id} />
      </div>
      <Card className="p-3 sm:p-4">
        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Tabs
            tabs={MAPS.map(({ value, label }) => ({ value, label }))}
            value={map}
            onChange={(v) => {
              setMap(v);
              setSelected(null);
            }}
          />
          <div className="flex gap-1" role="group" aria-label="Device">
            {DEVICES.map((d) => (
              <button
                key={d}
                aria-pressed={device === d}
                aria-label={d}
                title={d}
                onClick={() => go({ device: d })}
                className={cx("flex items-center gap-1.5 rounded-md px-2 py-1 text-xs tabular", device === d ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900" : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800")}
              >
                <DeviceIcon device={d} className="h-3.5 w-3.5" /> {num((last?.path === path.slice(0, 2048) && last.devices[d]) || 0, false)}
              </button>
            ))}
          </div>
          {canSeeRevenue && (
            <select className="input !w-auto !py-1 text-sm" aria-label="Whose" value={who} onChange={(e) => setWho(e.target.value as Who)}>
              <option value="all">Everyone</option>
              <option value="buyers">Visitors who bought</option>
              <option value="others">Visitors who didn't buy</option>
            </select>
          )}
          <span className="text-sm text-zinc-500">
            {num(views, false)} page {views === 1 ? "view" : "views"}
          </span>
          {loading && <Spinner />}
          <WatchLink find={{ page: path }} label="Watch visits to this page" className="ml-auto" />
        </div>
        <ErrorBox error={error ?? failed} />
        {!data && !error && (
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] lg:gap-4">
            <PictureWait device={device} />
          </div>
        )}
        {data && (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_300px]">
            <div className="min-w-0">
              {data.picture && base ? (
                <>
                  <Later fallback={<PictureWait device={device} />}>
                    <Picture src={`${base}/pictures/${data.picture.id}`} places={data.places} depth={data.depth} map={map} who={who} selected={selected} onSpots={onSpots} wait={<PictureWait device={device} />} />
                  </Later>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
                    <span>
                      The page as it was on {dateTime(data.picture.taken_at, meta.site.timezone)}
                      {canEdit(role) && (
                        <button className="ml-2 underline hover:text-zinc-900 dark:hover:text-zinc-100" onClick={() => removePicture(data.picture!.id)}>
                          Delete picture
                        </button>
                      )}
                    </span>
                    <span className="flex items-center gap-1.5">
                      Few <span className="h-2 w-24 rounded-full" style={{ background: `linear-gradient(to right, rgb(${heatColor(0).join(",")}), rgb(${heatColor(1).join(",")}))` }} /> Many
                    </span>
                  </div>
                </>
              ) : (
                <Empty title={views ? "No picture of this page yet" : "Nothing measured here"} icon={<Flame className="h-6 w-6" />}>
                  {views ? "The next visit to this page makes one. The numbers are in the list." : "Try another device or a longer time."}
                </Empty>
              )}
            </div>
            <div className="scrollbar-thin max-h-[72vh] overflow-y-auto text-sm">
              {map === "scroll" ? (
                <table className="w-full">
                  <caption className="mb-2 text-left font-semibold">How far down people got</caption>
                  <tbody>
                    {saw.map((s, i) => (
                      <tr key={i}>
                        <td className="py-1 text-zinc-500 tabular">{i ? `${i * 10}% down` : "Top"}</td>
                        <td className="py-1 text-right tabular">{pct(s)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <>
                  <h3 className="mb-2 font-semibold">{chosen.label} by place</h3>
                  {!total && <p className="text-zinc-500">{views ? chosen.none : ""}</p>}
                  <ol className="space-y-0.5">
                    {rows.slice(0, 50).map((p) => (
                      <li key={p.target}>
                        <button
                          aria-pressed={selected === p.target}
                          title={p.target.split("@")[0]}
                          onClick={() => setSelected(selected === p.target ? null : p.target)}
                          className={cx("flex w-full items-baseline justify-between gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800", selected === p.target && "bg-zinc-100 dark:bg-zinc-800")}
                        >
                          <span className={cx("min-w-0 truncate", !labels.has(p.target) && "font-mono text-xs")}>{labels.get(p.target) ?? p.target.split("@")[0]}</span>
                          <span className="shrink-0 tabular">
                            {num(p.n, false)} <span className="text-xs text-zinc-500">{pct(p.n / total)}</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ol>
                  {elsewhere > 0 && (
                    <p className="mt-2 px-2 text-xs text-zinc-500">
                      {num(elsewhere, false)} elsewhere: in a menu that's closed on the picture, or on a part of the page that changed.
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
