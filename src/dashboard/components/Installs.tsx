import { useEffect, useState } from "react";
import { api, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { Site } from "../lib/types";
import { useTrackerBase } from "./InstallGuide";
import { Button, Card, Empty, ErrorBox, Field, Loading, Section, Tabs } from "./ui";

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/app-installs.md";

type Group = "campaign" | "ad_group" | "ad";
type Basis = "play" | "meta" | "meta_sealed" | "apple_ads" | "website" | "none";

interface InstallRow {
  basis: Basis;
  source: string | null;
  campaign_id: string | null;
  campaign: string | null;
  ad_group_id: string | null;
  ad_group: string | null;
  ad_id: string | null;
  ad: string | null;
  installs: number;
  clicks: number;
  views: number;
  reinstalls: number;
  revenue?: number;
  customers?: number;
}

interface InstallReport {
  currency: string;
  installs: number;
  unknown: number;
  reinstalls: number;
  rows: InstallRow[];
  apple_totals: { network: string; network_id: string; source_identifier: string | null; installs: number; views: number; redownloads: number; reengagements: number }[];
}

/** What a row's source rests on, in a few words. */
const BASIS: Record<Basis, string> = {
  play: "From Google Play",
  meta: "From Google Play, opened with Meta's key",
  meta_sealed: "From Google Play. The ad's name needs Meta's key",
  apple_ads: "From Apple",
  website: "Came from your website",
  none: "No store or ad network said where these came from",
};

/** The ad as far as it's known: its name, else its number. */
function adName(r: InstallRow, group: Group): string | null {
  const levels: [string, string | null, string | null][] = [["Campaign", r.campaign, r.campaign_id]];
  if (group !== "campaign") levels.push(["Ad group", r.ad_group, r.ad_group_id]);
  if (group === "ad") levels.push(["Ad", r.ad, r.ad_id]);
  return levels.map(([label, name, id]) => name ?? (id && `${label} ${id}`)).filter(Boolean).join(" › ") || null;
}

const th = "px-2 py-1.5 text-right font-medium";
const td = "px-2 py-2 text-right tabular";

/** App installs by where they came from. Only once an app has reported some. */
export function InstallsCard() {
  const { statsBase, meta, isPublic, canSeeRevenue } = useSite();
  const [q] = useDashQuery();
  const [group, setGroup] = useState<Group>("campaign");
  const show = !isPublic && !!meta?.installs && !!statsBase;
  const report = useApi<InstallReport>(show ? `${statsBase}/installs?${toSearch({ ...q, filters: [] }, { group })}` : null);
  if (!show) return null;
  const d = report.data;
  return (
    <Card className="p-4 lg:col-span-2">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">App installs</h3>
          <p className="text-xs text-zinc-500">
            {d && `${num(d.installs, false)} ${d.installs === 1 ? "install" : "installs"}${d.unknown ? `, ${num(d.unknown, false)} of them from an unknown source` : ""}. `}
            Counted when the app is first opened. Filters don't change it.{" "}
            <a className="text-brand-600 hover:underline dark:text-brand-400" href={DOCS} target="_blank" rel="noreferrer">
              How it works
            </a>
          </p>
        </div>
        <Tabs
          tabs={[
            { value: "campaign", label: "Campaigns" },
            { value: "ad_group", label: "Ad groups" },
            { value: "ad", label: "Ads" },
          ]}
          value={group}
          onChange={setGroup}
        />
      </div>
      {!!report.error && <ErrorBox error={report.error} />}
      {!d ? (
        !report.error && <Loading />
      ) : !d.rows.length ? (
        <Empty title="No installs in this period" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-zinc-500">
              <tr>
                <th className="py-1.5 pr-2 text-left font-medium">Source</th>
                <th className={th}>Installs</th>
                <th className={th} title="Installs of people who saw the ad without tapping it">After a view</th>
                <th className={th} title="People who had the app before. Not in the installs.">Reinstalls</th>
                {canSeeRevenue && <th className={th} title="What these people have paid since, to date">Revenue since</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {d.rows.map((r) => {
                const ad = adName(r, group);
                return (
                  <tr key={[r.basis, r.source, r.campaign_id ?? r.campaign, r.ad_group_id ?? r.ad_group, r.ad_id ?? r.ad].join("|")}>
                    <td className="py-2 pr-2">
                      <div>
                        <span className="font-medium">{r.source ?? "Unknown"}</span>
                        {ad && <span className="text-zinc-600 dark:text-zinc-300"> · {ad}</span>}
                      </div>
                      <div className="text-xs text-zinc-500">{BASIS[r.basis]}</div>
                    </td>
                    <td className={`${td} font-medium`}>{num(r.installs, false)}</td>
                    <td className={td}>{r.views ? num(r.views, false) : "–"}</td>
                    <td className={td}>{r.reinstalls ? num(r.reinstalls, false) : "–"}</td>
                    {canSeeRevenue && (
                      <td className={td}>
                        {money(r.revenue ?? 0, d.currency)}
                        {!!r.customers && <div className="text-xs text-zinc-500">{num(r.customers, false)} paid</div>}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!!d?.apple_totals.length && (
        <div className="mt-5 border-t border-zinc-100 pt-4 dark:border-zinc-800">
          <h4 className="text-sm font-semibold">Totals from Apple</h4>
          <p className="mb-2 text-xs text-zinc-500">
            iPhones report these days later and without saying who installed the app. Some of these installs are in the table above too, so don't add them up.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="py-1.5 pr-2 text-left font-medium">Ad network</th>
                  <th className={th}>Installs</th>
                  <th className={th}>After a view</th>
                  <th className={th}>Reinstalls</th>
                  <th className={th} title="People who had the app and opened it from an ad">Came back</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {d.apple_totals.map((r) => (
                  <tr key={`${r.network_id} ${r.source_identifier}`}>
                    <td className="py-2 pr-2">
                      <span className="font-medium">{r.network}</span>
                      {r.source_identifier && <span className="text-zinc-500"> · code {r.source_identifier}</span>}
                    </td>
                    {[r.installs, r.views, r.redownloads, r.reengagements].map((n, i) => (
                      <td key={i} className={td}>{n || !i ? num(n, false) : "–"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}

interface Settings {
  meta_keys: string[];
  meta_keys_unreadable: boolean;
  sealed: number;
  app_store_ids: string[];
}

/** Settings → Tracking code: Meta's decryption keys, and the apps whose ad postbacks count. */
export function InstallSettings({ site }: { site: Site }) {
  const path = `/api/sites/${site.id}/installs`;
  const settings = useApi<Settings>(site.settings.appIds?.length ? path : null);
  const s = settings.data;
  const base = useTrackerBase();
  const [keys, setKeys] = useState("");
  const [apps, setApps] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (s) setApps(s.app_store_ids.join("\n"));
  }, [s]);
  // Without an app there's nothing to install.
  if (!site.settings.appIds?.length) return null;

  const save = async (what: "save" | "remove") => {
    setBusy(what);
    setError(null);
    try {
      await api(path, { method: "PATCH", body: what === "remove" ? { meta_keys: [] } : { app_store_ids: apps, ...(keys.trim() ? { meta_keys: keys } : {}) } });
      setKeys("");
      settings.reload();
      setSaved(what === "save");
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Section
      title="App installs"
      description={
        <>
          See which ad or link led to an install of your app. Both settings are optional.{" "}
          <a className="text-brand-600 hover:underline" href={DOCS} target="_blank" rel="noreferrer">
            How it works
          </a>
        </>
      }
    >
      <div className="space-y-4">
        <Field
          label="Meta's Install Referrer Decryption Key (Android)"
          help={
            <>
              Meta encrypts the name of the ad. The key is in Meta's App Dashboard, under App settings → Basic → Android. Several apps: one key per line.
              {!!s?.meta_keys.length && !s.meta_keys_unreadable && <> Saved: {s.meta_keys.join(", ")}. New keys replace {s.meta_keys.length === 1 ? "it" : "them"}.</>}
              {s?.meta_keys_unreadable && <span className="text-red-600 dark:text-red-400"> The saved keys can't be read, because OPENREV_SECRET changed. Enter them again.</span>}
              {!!s?.sealed && <> {num(s.sealed, false)} {s.sealed === 1 ? "install waits" : "installs wait"} for a key that fits.</>}
            </>
          }
        >
          <textarea className="input min-h-[40px] font-mono text-xs" rows={1} value={keys} onChange={(e) => setKeys(e.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
        <Field
          label="App Store ids (iPhone)"
          help="For Apple's totals: the number after “id” in your app's App Store link, one per line. Your app and your website need a small change too; the guide has both."
        >
          <textarea className="input min-h-[40px] font-mono text-xs" rows={1} value={apps} onChange={(e) => setApps(e.target.value)} placeholder="1234567890" />
        </Field>
        <Field label="Where your website forwards Apple's postbacks">
          <code className="code break-all">{`${base}/api/postbacks/${site.id}`}</code>
        </Field>
        {!!(error ?? settings.error) && <ErrorBox error={error ?? settings.error} />}
        <div className="flex gap-2">
          <Button variant="primary" loading={busy === "save"} onClick={() => save("save")}>
            {saved ? "Saved" : "Save"}
          </Button>
          {!!s?.meta_keys.length && (
            <Button loading={busy === "remove"} onClick={() => save("remove")}>
              Remove Meta's key{s.meta_keys.length > 1 ? "s" : ""}
            </Button>
          )}
        </div>
      </div>
    </Section>
  );
}
