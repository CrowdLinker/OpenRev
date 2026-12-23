import { useEffect, useRef, useState } from "react";
import { api, useApi } from "../lib/api";
import { useAuth, useSite } from "../lib/context";
import { money, num } from "../lib/format";
import { ConnectGoogleButton, disconnectGoogle, ServiceAccountOption, useGoogleReturn, type GoogleConnections } from "./Google";
import { Button, ErrorBox, Field, Section, Spinner } from "./ui";

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/revenue/ad-accounts.md";
/** What to paste as Google Ads' final URL suffix, so that visits also say which ad group and ad they came from. */
export const GOOGLE_SUFFIX = "campaign_id={campaignid}&ad_group_id={adgroupid}&ad_id={creative}";

interface Account {
  ad_platform: "google_ads";
  account_id: string;
  account_name: string | null;
  currency: string;
  timezone: string;
  auto_tagging: boolean | null;
  oldest: string | null;
  newest: string | null;
  last_error: string | null;
}
interface Status {
  currency: string;
  accounts: Account[];
  since: string | null;
  unmatched: { campaign_id: string; campaign: string; cost: number; clicks: number; reason: "auto_tagging_off" | "no_visits" }[];
  ad_groups: { google_ads?: boolean };
}
interface Choice {
  id: string;
  name: string;
  currency: string;
}

/** Settings → Data: the ad accounts costs are read from. */
export function AdAccounts() {
  const { site, canSeeRevenue, reloadMeta } = useSite();
  const allowed = !!site && canSeeRevenue;
  const oauth = !!useAuth().instance?.googleAds;
  const status = useApi<Status>(allowed ? `/api/sites/${site!.id}/ads` : null);
  const google = useApi<GoogleConnections>(allowed && oauth ? `/api/sites/${site!.id}/google` : null);
  const returned = useGoogleReturn("google-ads");
  const [key, setKey] = useState("");
  const [choices, setChoices] = useState<Choice[]>([]);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState<"connect" | "sync" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const base = `/api/sites/${site?.id}/ads/google_ads`;
  const account = status.data?.accounts.find((a) => a.ad_platform === "google_ads");
  const signedIn = !!google.data?.connections["google-ads"];

  const sync = async (recent = false) => {
    setBusy("sync");
    setError(null);
    try {
      for (let i = 0; i < 60; i++) {
        const { done } = await api<{ done: boolean }>(`${base}/sync`, { body: { recent: recent && i === 0 } });
        status.reload();
        if (done) break;
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
      status.reload();
      reloadMeta();
    }
  };
  const connect = async (id?: string) => {
    setBusy("connect");
    setError(null);
    try {
      const res = await api<{ account: Account | null; accounts?: Choice[] }>(base, { body: { key: key || undefined, account: id } });
      if (!res.account) {
        setChoices(res.accounts ?? []);
        setBusy(null);
        return;
      }
      setKey("");
      setChoices([]);
      setChosen("");
      status.reload();
      await sync();
    } catch (err) {
      setError(err);
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!returned) return;
    setError(returned.error);
    anchor.current?.scrollIntoView({ block: "start" });
  }, [returned]);
  // Back from Google: with one account there's nothing to choose.
  const asked = useRef(false);
  useEffect(() => {
    // Signed in again for a connected account: it's read with the new sign-in from now on.
    if (!signedIn || !status.data || asked.current || (account && !returned?.connected)) return;
    asked.current = true;
    void connect(account?.account_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, account, status.data, returned]);

  if (!allowed) return null;
  const picker = choices.length > 0 && (
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Ad account">
        <select className="input" value={chosen} onChange={(e) => setChosen(e.target.value)}>
          <option value="">Choose…</option>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.id}, {c.currency})
            </option>
          ))}
        </select>
      </Field>
      <Button variant="primary" loading={busy === "connect"} disabled={!chosen} onClick={() => connect(chosen)}>
        Connect
      </Button>
      {signedIn && !key && (
        <Button
          variant="ghost"
          onClick={async () => {
            if (!account) await disconnectGoogle(site!.id, "google-ads", { revoke: false }).catch(setError);
            setChoices([]);
            google.reload();
          }}
        >
          Cancel
        </Button>
      )}
    </div>
  );
  const keyForm = (
    <div className="space-y-4 text-sm">
      <p className="text-zinc-600 dark:text-zinc-400">
        In Google Cloud, enable the Google Ads API, apply for Explorer access on its Overview page, and create a <b>service account</b> with a JSON key. In Google Ads, open
        Admin → Access and security and add the service account&apos;s email with read-only access.
      </p>
      <Field label="Service account key (JSON)">
        <input
          type="file"
          accept=".json,application/json"
          className="input py-1.5"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            setKey(await f.text());
            setChoices([]);
            setError(null);
          }}
        />
      </Field>
      {key && picker ? picker : (
        <Button variant="primary" loading={busy === "connect"} disabled={!key} onClick={() => connect()}>
          Connect
        </Button>
      )}
    </div>
  );

  return (
    <div ref={anchor} className="scroll-mt-4">
      <Section
        title="Google Ads"
        description={
          <>
            Read what your campaigns cost every day, next to the revenue they bring. OpenRev only reads.{" "}
            <a className="text-brand-600 hover:underline" href={DOCS} target="_blank" rel="noreferrer">
              Setup guide
            </a>
          </>
        }
      >
        {status.loading && !status.data ? (
          <Spinner />
        ) : account ? (
          <div className="space-y-3 text-sm">
            <div>
              Connected to <b>{account.account_name ?? account.account_id}</b> ({account.account_id}, {account.currency}).{" "}
              <span className="text-zinc-500">
                {account.oldest && account.newest ? `Costs from ${account.oldest} to ${account.newest}.` : "Nothing read yet."} Costs you added by hand for the same campaigns don&apos;t count on these days.
              </span>
            </div>
            {account.last_error && <ErrorBox error={`Last read failed: ${account.last_error}`} />}
            {picker}
            <Matching status={status.data!} account={account} />
            <div className="flex flex-wrap gap-2">
              <Button loading={busy === "sync"} disabled={!!busy} onClick={() => sync(true)}>
                Read now
              </Button>
              {oauth && account.last_error && (
                <ConnectGoogleButton siteId={site!.id} purpose="google-ads" variant="secondary" disabled={!!busy} onError={setError}>
                  Connect with Google again
                </ConnectGoogleButton>
              )}
              <Button
                variant="ghost"
                disabled={!!busy}
                onClick={async () => {
                  if (!confirm("Disconnect Google Ads and delete the costs read from it? Costs you added by hand count again.")) return;
                  await api(base, { method: "DELETE" }).catch(setError);
                  // Choosing an account again takes a new sign-in, which opens this page anew.
                  asked.current = true;
                  setChoices([]);
                  status.reload();
                  google.reload();
                  reloadMeta();
                }}
              >
                Disconnect
              </Button>
            </div>
          </div>
        ) : oauth ? (
          <div className="space-y-4 text-sm">
            {signedIn && !key ? (
              picker || (busy ? <Spinner /> : <Button onClick={() => connect()}>Choose an ad account</Button>)
            ) : (
              <>
                <p className="text-zinc-600 dark:text-zinc-400">
                  Sign in with a Google account that can open your Google Ads. Google&apos;s page asks to manage your campaigns, as it has no read-only choice for Ads. OpenRev never changes
                  anything.
                </p>
                <ConnectGoogleButton siteId={site!.id} purpose="google-ads" onError={setError} />
              </>
            )}
            <ServiceAccountOption>{keyForm}</ServiceAccountOption>
          </div>
        ) : (
          keyForm
        )}
        <div className="mt-3">
          {/* A failed read is already said above. */}
          <ErrorBox error={error instanceof Error && error.message === account?.last_error ? null : error} />
        </div>
      </Section>
    </div>
  );
}

/** Campaigns whose visits can't be recognised, and how to fix the tagging. */
function Matching({ status, account }: { status: Status; account: Account }) {
  const off = account.auto_tagging === false;
  return (
    <>
      {(off || status.unmatched.length > 0) && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/40">
          <p className="font-medium">{status.unmatched.length ? "These campaigns have clicks, but no visits OpenRev can match" : "Auto-tagging is off"}</p>
          {status.unmatched.length > 0 && (
            <ul className="mt-1.5 space-y-0.5">
              {status.unmatched.slice(0, 10).map((u) => (
                <li key={u.campaign_id} className="flex justify-between gap-3">
                  <span className="truncate">{u.campaign}</span>
                  <span className="shrink-0 text-zinc-500 tabular">
                    {num(u.clicks, false)} {u.clicks === 1 ? "click" : "clicks"}, {money(u.cost, status.currency)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-zinc-600 dark:text-zinc-400">
            {off
              ? "Turn on auto-tagging in Google Ads (Admin → Account settings → Auto-tagging). Google then adds the campaign to every link."
              : "Open the page their ads lead to with ?gad_campaignid=1 behind its address. If that disappears while the page loads, a redirect drops it. If it stays, check that the page has the OpenRev script."}
          </p>
        </div>
      )}
      {!status.ad_groups.google_ads && (
        <details className="rounded-lg border border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <summary className="cursor-pointer font-medium text-zinc-600 select-none dark:text-zinc-400">See revenue by ad group too</summary>
          <p className="mt-2 text-zinc-600 dark:text-zinc-400">
            Google only adds the campaign by itself. For ad groups, paste this as the <b>final URL suffix</b> in Google Ads (Admin → Account settings → Tracking Template):
          </p>
          <code className="mt-2 block rounded bg-zinc-100 p-2 text-xs break-all select-all dark:bg-zinc-900">{GOOGLE_SUFFIX}</code>
        </details>
      )}
    </>
  );
}
