import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, useApi } from "../lib/api";
import { useAuth, useSite } from "../lib/context";
import { money, num } from "../lib/format";
import { ConnectGoogleButton, disconnectGoogle, ServiceAccountOption, useGoogleReturn, type GoogleConnections } from "./Google";
import { Button, ErrorBox, Field, Section, Spinner } from "./ui";

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/revenue/ad-accounts.md";
const META_DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/revenue/meta-ads.md";
/** What to paste as Google Ads' final URL suffix, so that visits also say which ad group and ad they came from. */
export const GOOGLE_SUFFIX = "campaign_id={campaignid}&ad_group_id={adgroupid}&ad_id={creative}";

interface Account {
  ad_platform: Platform;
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
  unmatched: { ad_platform: Platform; campaign_id: string; campaign: string; cost: number; clicks: number; reason: "auto_tagging_off" | "no_visits" }[];
  ad_groups: Partial<Record<Platform, boolean>>;
}
interface Choice {
  id: string;
  name: string;
  currency: string;
}

type Platform = "google_ads" | "meta_ads";
const NAMES: Record<Platform, string> = { google_ads: "Google Ads", meta_ads: "Meta Ads" };

/** A website's ad account on one platform: connecting, reading and disconnecting it. `secret` is what's pasted to connect. */
function useAdAccount(platform: Platform, status: { data?: Status | null; reload: () => void }, secret: object) {
  const { site, reloadMeta } = useSite();
  const [choices, setChoices] = useState<Choice[]>([]);
  const [busy, setBusy] = useState<"connect" | "sync" | null>(null);
  const [failure, setFailure] = useState<{ err: unknown; read?: boolean } | null>(null);
  const setError = useCallback((err: unknown) => setFailure(err ? { err } : null), []);
  const base = `/api/sites/${site?.id}/ads/${platform}`;
  const account = status.data?.accounts.find((a) => a.ad_platform === platform);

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
      setFailure({ err, read: true });
    } finally {
      setBusy(null);
      status.reload();
      reloadMeta();
    }
  };
  /** True once the account is connected; false while there's one to choose, or after an error. */
  const connect = async (id?: string): Promise<boolean> => {
    setBusy("connect");
    setError(null);
    try {
      const res = await api<{ account: Account | null; accounts?: Choice[] }>(base, { body: { ...secret, account: id } });
      if (!res.account) {
        setChoices(res.accounts ?? []);
        setBusy(null);
        return false;
      }
      setChoices([]);
      status.reload();
      void sync();
      return true;
    } catch (err) {
      setError(err);
      setBusy(null);
      return false;
    }
  };
  const disconnect = async (): Promise<boolean> => {
    if (!confirm(`Disconnect ${NAMES[platform]} and delete the costs read from it? Costs you added by hand count again.`)) return false;
    setError(null);
    await api(base, { method: "DELETE" }).catch(setError);
    setChoices([]);
    status.reload();
    reloadMeta();
    return true;
  };
  // A failed read is already said with the account.
  const said = failure?.read && failure.err instanceof Error && failure.err.message === account?.last_error;
  const error = said ? null : failure?.err;
  return { account, choices, setChoices, busy, error, setError, sync, connect, disconnect };
}
type AdAccountState = ReturnType<typeof useAdAccount>;

/** The ad accounts to choose from, when there are several. */
function Picker({ ads, onConnect, children }: { ads: AdAccountState; onConnect: (id: string) => void; children?: ReactNode }) {
  const [chosen, setChosen] = useState("");
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Ad account">
        <select className="input" value={chosen} onChange={(e) => setChosen(e.target.value)}>
          <option value="">Choose…</option>
          {ads.choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.id}, {c.currency})
            </option>
          ))}
        </select>
      </Field>
      <Button variant="primary" loading={ads.busy === "connect"} disabled={!chosen} onClick={() => onConnect(chosen)}>
        Connect
      </Button>
      {children}
    </div>
  );
}

/** What's connected and how far it's read. */
function Connected({ account }: { account: Account }) {
  return (
    <>
      <div>
        Connected to <b>{account.account_name ?? account.account_id}</b> ({account.account_id}, {account.currency}).{" "}
        <span className="text-zinc-500">
          {account.oldest && account.newest ? `Costs from ${account.oldest} to ${account.newest}.` : "Nothing read yet."} Costs you added by hand for the same campaigns don&apos;t count on these days.
        </span>
      </div>
      {account.last_error && <ErrorBox error={`Last read failed: ${account.last_error}`} />}
    </>
  );
}

/** Settings → Data: the ad accounts costs are read from. */
export function AdAccounts() {
  const { site, canSeeRevenue } = useSite();
  const allowed = !!site && canSeeRevenue;
  const metaOn = !!useAuth().instance?.metaAds;
  const status = useApi<Status>(allowed ? `/api/sites/${site!.id}/ads` : null);
  if (!allowed) return null;
  return (
    <>
      <GoogleAds status={status} />
      {(metaOn || status.data?.accounts.some((a) => a.ad_platform === "meta_ads")) && <MetaAds status={status} />}
    </>
  );
}
type StatusApi = { data?: Status | null; loading: boolean; reload: () => void };

function GoogleAds({ status }: { status: StatusApi }) {
  const { site } = useSite();
  const oauth = !!useAuth().instance?.googleAds;
  const google = useApi<GoogleConnections>(oauth ? `/api/sites/${site!.id}/google` : null);
  const returned = useGoogleReturn("google-ads");
  const [key, setKey] = useState("");
  const ads = useAdAccount("google_ads", status, { key: key || undefined });
  const { account, busy, error, setError } = ads;
  const anchor = useRef<HTMLDivElement>(null);
  const signedIn = !!google.data?.connections["google-ads"];
  const connect = async (id?: string) => {
    if (await ads.connect(id)) setKey("");
  };

  useEffect(() => {
    if (!returned) return;
    setError(returned.error);
    anchor.current?.scrollIntoView({ block: "start" });
  }, [returned, setError]);
  // Back from Google: with one account there's nothing to choose.
  const asked = useRef(false);
  useEffect(() => {
    // Signed in again for a connected account: it's read with the new sign-in from now on.
    if (!signedIn || !status.data || asked.current || (account && !returned?.connected)) return;
    asked.current = true;
    void connect(account?.account_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, account, status.data, returned]);

  const picker = ads.choices.length > 0 && (
    <Picker ads={ads} onConnect={connect}>
      {signedIn && !key && (
        <Button
          variant="ghost"
          onClick={async () => {
            if (!account) await disconnectGoogle(site!.id, "google-ads", { revoke: false }).catch(setError);
            ads.setChoices([]);
            google.reload();
          }}
        >
          Cancel
        </Button>
      )}
    </Picker>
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
            ads.setChoices([]);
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
            <Connected account={account} />
            {picker}
            <Matching status={status.data!} account={account} />
            <div className="flex flex-wrap gap-2">
              <Button loading={busy === "sync"} disabled={!!busy} onClick={() => ads.sync(true)}>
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
                  // Choosing an account again takes a new sign-in, which opens this page anew.
                  asked.current = true;
                  if (await ads.disconnect()) google.reload();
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
          <ErrorBox error={error} />
        </div>
      </Section>
    </div>
  );
}

/** What to paste as an ad's URL parameters at Meta: Meta adds nothing by itself that says which ad it was. */
export const META_PARAMETERS =
  "utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.name}}&campaign_id={{campaign.id}}&ad_group_id={{adset.id}}&ad_id={{ad.id}}";

function MetaAds({ status }: { status: StatusApi }) {
  const [token, setToken] = useState("");
  const ads = useAdAccount("meta_ads", status, { token });
  const { account, busy } = ads;
  const connect = async (id?: string) => {
    if (await ads.connect(id)) setToken("");
  };
  const form = (
    <div className="space-y-4">
      {!account && (
        <p className="text-zinc-600 dark:text-zinc-400">
          In Meta&apos;s Business settings, add a <b>system user</b>, assign your ad account to it, and generate a token with the permission <b>ads_read</b>. The setup guide has every step.
        </p>
      )}
      <Field label={account ? "New access token" : "Access token"}>
        <input
          type="password"
          autoComplete="off"
          className="input"
          value={token}
          onChange={(e) => {
            setToken(e.target.value);
            ads.setChoices([]);
          }}
        />
      </Field>
      {ads.choices.length > 0 ? (
        <Picker ads={ads} onConnect={connect} />
      ) : (
        <Button variant={account ? "secondary" : "primary"} loading={busy === "connect"} disabled={!token.trim() || !!busy} onClick={() => connect(account?.account_id)}>
          {account ? "Use this token" : "Connect"}
        </Button>
      )}
    </div>
  );
  return (
    <Section
      title="Meta Ads"
      description={
        <>
          The same for ads on Facebook and Instagram. OpenRev only reads.{" "}
          <a className="text-brand-600 hover:underline" href={META_DOCS} target="_blank" rel="noreferrer">
            Setup guide
          </a>
        </>
      }
    >
      {status.loading && !status.data ? (
        <Spinner />
      ) : (
        <div className="space-y-3 text-sm">
          {account ? (
            <>
              <Connected account={account} />
              {account.last_error ? (
                form
              ) : (
                <details>
                  <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">Replace the access token</summary>
                  <div className="mt-3">{form}</div>
                </details>
              )}
              <Matching status={status.data!} account={account} />
              <div className="flex flex-wrap gap-2">
                <Button loading={busy === "sync"} disabled={!!busy} onClick={() => ads.sync(true)}>
                  Read now
                </Button>
                <Button variant="ghost" disabled={!!busy} onClick={ads.disconnect}>
                  Disconnect
                </Button>
              </div>
            </>
          ) : (
            form
          )}
        </div>
      )}
      <div className="mt-3">
        <ErrorBox error={ads.error} />
      </div>
    </Section>
  );
}

/** Campaigns whose visits can't be recognised, and how to fix the tagging. */
function Matching({ status, account }: { status: Status; account: Account }) {
  const meta = account.ad_platform === "meta_ads";
  const off = account.auto_tagging === false;
  const unmatched = status.unmatched.filter((u) => u.ad_platform === account.ad_platform);
  const paste = <code className="mt-2 block rounded bg-zinc-100 p-2 text-xs break-all select-all dark:bg-zinc-900">{meta ? META_PARAMETERS : GOOGLE_SUFFIX}</code>;
  return (
    <>
      {(off || unmatched.length > 0) && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/40">
          <p className="font-medium">{unmatched.length ? "These campaigns have clicks, but no visits OpenRev can match" : "Auto-tagging is off"}</p>
          {unmatched.length > 0 && (
            <ul className="mt-1.5 space-y-0.5">
              {unmatched.slice(0, 10).map((u) => (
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
            {meta
              ? "Paste this into the URL parameters of their ads in Meta Ads Manager (in the ad, under Tracking). Ads that lead to a form, a chat or an app store never bring visits."
              : off
                ? "Turn on auto-tagging in Google Ads (Admin → Account settings → Auto-tagging). Google then adds the campaign to every link."
                : "Open the page their ads lead to with ?gad_campaignid=1 behind its address. If that disappears while the page loads, a redirect drops it. If it stays, check that the page has the OpenRev script."}
          </p>
          {meta && paste}
        </div>
      )}
      {!status.ad_groups[account.ad_platform] && !(meta && unmatched.length > 0) && (
        <details className="rounded-lg border border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <summary className="cursor-pointer font-medium text-zinc-600 select-none dark:text-zinc-400">{meta ? "See revenue by campaign, ad set and ad" : "See revenue by ad group too"}</summary>
          <p className="mt-2 text-zinc-600 dark:text-zinc-400">
            {meta ? (
              <>Meta&apos;s links don&apos;t say which ad they are. Paste this into the <b>URL parameters</b> of your ads in Meta Ads Manager (in the ad, under Tracking):</>
            ) : (
              <>Google only adds the campaign by itself. For ad groups, paste this as the <b>final URL suffix</b> in Google Ads (Admin → Account settings → Tracking Template):</>
            )}
          </p>
          {paste}
        </details>
      )}
    </>
  );
}
