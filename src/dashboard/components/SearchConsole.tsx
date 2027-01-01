import { Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num, pct } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import { ConnectGoogleButton, disconnectGoogle, ServiceAccountOption, useGoogleOAuth, useGoogleProperties, useGoogleReturn, type GoogleConnections } from "./Google";
import { Button, Card, Empty, ErrorBox, Field, Section, Spinner } from "./ui";

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/features/search-console.md";

interface Connection {
  property: string;
  /** Read with the website's Google connection, or a service account key. */
  auth: "google" | "service_account";
  oldest: string | null;
  newest: string | null;
  backfilled: boolean;
  last_error: string | null;
}

/**
 * Settings → General: connect a website to Google Search Console, with "Connect with Google" when the instance has an
 * OAuth client, or a service account key.
 */
export function SearchConsoleSettings() {
  const { site, reloadMeta } = useSite();
  const oauth = useGoogleOAuth();
  const status = useApi<{ connection: Connection | null }>(site ? `/api/sites/${site.id}/search-console` : null);
  const google = useApi<GoogleConnections>(site && oauth ? `/api/sites/${site.id}/google` : null);
  const returned = useGoogleReturn("search-console");
  const [key, setKey] = useState("");
  const [properties, setProperties] = useState<string[]>([]);
  const [property, setProperty] = useState("");
  const [busy, setBusy] = useState<"connect" | "sync" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setError(returned?.error ?? null);
    // Back from Google: this section is at the bottom of the page.
    if (returned) anchor.current?.scrollIntoView({ block: "start" });
  }, [returned]);
  if (!site) return null;
  const base = `/api/sites/${site.id}/search-console`;
  const conn = status.data?.connection;
  /** Signed in with Google, property not chosen yet. */
  const pickProperty = oauth && !conn && !!google.data?.connections["search-console"];

  /** Connects with the service account key, or with the Google connection (`viaGoogle`). */
  const connect = async (viaGoogle: string | null = null) => {
    setBusy("connect");
    setError(null);
    try {
      await api(base, { body: viaGoogle ? { oauth: true, property: viaGoogle } : { key, property: property || undefined } });
      setKey("");
      setProperties([]);
      reloadMeta();
      status.reload();
      await sync();
    } catch (err) {
      // When no property matches the website, the server lists the ones the key can read.
      if (!viaGoogle) setProperties(((err as ApiError).data as { properties?: string[] } | undefined)?.properties ?? []);
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  /** Syncs history in rounds while the page is open (the scheduler also does it, more slowly). */
  const sync = async () => {
    setBusy("sync");
    setError(null);
    try {
      for (let i = 0; i < 100; i++) {
        const res = await api<{ backfilled: boolean; days: number }>(`${base}/sync`, { body: {} });
        status.reload();
        if (res.backfilled || !res.days) break;
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
      status.reload();
    }
  };

  return (
    <div ref={anchor} className="scroll-mt-4">
      <Section
        title="Google Search Console"
        description={
          <>
            See the Google searches that bring visitors, and an estimate of the revenue each keyword earns.{" "}
            <a className="text-brand-600 hover:underline" href={DOCS} target="_blank" rel="noreferrer">
              Setup guide
            </a>
          </>
        }
      >
        {conn ? (
          <div className="space-y-3 text-sm">
            <div>
              Connected to <b>{conn.property}</b> {conn.auth === "google" ? "with a Google account" : "with a service account"}.{" "}
              {conn.oldest && conn.newest ? (
                <span className="text-zinc-500">
                  Data from {conn.oldest} to {conn.newest}
                  {conn.backfilled ? "." : ", older days are still syncing."}
                </span>
              ) : (
                <span className="text-zinc-500">Nothing synced yet.</span>
              )}
            </div>
            {conn.last_error && <ErrorBox error={`Last sync failed: ${conn.last_error}`} />}
            <div className="flex flex-wrap gap-2">
              {!conn.backfilled && (
                <Button loading={busy === "sync"} disabled={!!busy} onClick={sync}>
                  Sync history now
                </Button>
              )}
              {/* Access revoked or expired: a new sign-in replaces the token and keeps the synced data. */}
              {conn.auth === "google" && (conn.last_error || (google.data && !google.data.connections["search-console"])) && (
                <ConnectGoogleButton siteId={site.id} purpose="search-console" variant="secondary" disabled={!!busy} onError={setError}>
                  Connect with Google again
                </ConnectGoogleButton>
              )}
              <Button
                variant="ghost"
                disabled={!!busy}
                onClick={async () => {
                  if (!confirm(`Disconnect Search Console and delete its synced data?${conn.auth === "google" ? " OpenRev's access to your Google account is revoked too." : ""}`)) return;
                  await api(base, { method: "DELETE" }).catch(setError);
                  status.reload();
                  google.reload();
                  reloadMeta();
                }}
              >
                Disconnect
              </Button>
            </div>
          </div>
        ) : pickProperty ? (
          <GooglePropertyPicker
            siteId={site.id}
            connectedBy={google.data?.connections["search-console"]?.connected_by ?? null}
            busy={busy === "connect"}
            onConnect={(p) => connect(p)}
            onCancel={async () => {
              // Not revoked at Google: that can end the account's other connections, and this one was never used.
              await disconnectGoogle(site.id, "search-console", { revoke: false }).catch(setError);
              google.reload();
            }}
            setError={setError}
          />
        ) : oauth ? (
          <div className="space-y-4 text-sm">
            <p className="text-zinc-600 dark:text-zinc-400">
              Sign in with a Google account that can open your property in Search Console. OpenRev only asks to read Search Console data, and you choose the property next.
            </p>
            <ConnectGoogleButton siteId={site.id} purpose="search-console" onError={setError} />
            <ServiceAccountOption>{serviceAccountForm()}</ServiceAccountOption>
          </div>
        ) : (
          serviceAccountForm()
        )}
        <div className="mt-3">
          <ErrorBox error={error} />
        </div>
      </Section>
    </div>
  );

  function serviceAccountForm() {
    return (
      <div className="space-y-4 text-sm">
        <p className="text-zinc-600 dark:text-zinc-400">
          Create a Google Cloud <b>service account</b>, enable the Search Console API, download a JSON key, then add the service account's email as a user in Search
          Console (Settings → Users and permissions, Restricted is enough). The same service account can import Google Analytics.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Service account key (JSON)">
            <input
              type="file"
              accept=".json,application/json"
              className="input py-1.5"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                // A new key may read other properties: the old list and error belong to the previous one.
                setKey(await f.text());
                setError(null);
                setProperties([]);
                setProperty("");
              }}
            />
          </Field>
          {properties.length > 0 && (
            <Field label="Property">
              <select className="input" value={property} onChange={(e) => setProperty(e.target.value)}>
                <option value="">Choose…</option>
                {properties.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <Button variant="primary" loading={busy === "connect"} disabled={!key || (properties.length > 0 && !property)} onClick={() => connect()}>
          Connect
        </Button>
      </div>
    );
  }
}

/** After "Connect with Google": the Search Console properties the account can read, the website's first. */
function GooglePropertyPicker({
  siteId,
  connectedBy,
  busy,
  onConnect,
  onCancel,
  setError,
}: {
  siteId: string;
  connectedBy: string | null;
  busy: boolean;
  onConnect: (property: string) => void;
  onCancel: () => void;
  setError: (e: unknown) => void;
}) {
  const list = useGoogleProperties(siteId, "search-console", true);
  const [property, setProperty] = useState("");
  const chosen = property || list.data?.match || "";
  return (
    <div className="space-y-4 text-sm">
      <p className="text-zinc-600 dark:text-zinc-400">
        Google is connected{connectedBy ? ` (by ${connectedBy})` : ""}. Choose the Search Console property for this website.
      </p>
      {list.loading && !list.data ? (
        <Spinner />
      ) : list.error ? (
        <ErrorBox error={list.error} />
      ) : !list.data?.properties.length ? (
        <p className="text-zinc-600 dark:text-zinc-400">
          This Google account can't see any Search Console property. Connect with an account that's a user on your property (Search Console → Settings → Users and
          permissions).
        </p>
      ) : (
        <Field label="Property">
          <select className="input" value={chosen} onChange={(e) => setProperty(e.target.value)}>
            {!chosen && <option value="">Choose…</option>}
            {list.data.properties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" loading={busy} disabled={!chosen} onClick={() => onConnect(chosen)}>
          Connect
        </Button>
        <ConnectGoogleButton siteId={siteId} purpose="search-console" variant="secondary" onError={setError}>
          Use another Google account
        </ConnectGoogleButton>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

interface KeywordRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  revenue: number;
  page: string;
}

interface OfPage {
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

/** What Google showed of the one landing page that the dashboard is filtered by. */
function PageSummary({ page, totals: t, previous: p, moved }: { page: string; totals: OfPage; previous: OfPage | null; moved: boolean }) {
  return (
    <div className="mb-3 space-y-0.5 text-sm">
      <p>
        Only <b className="font-medium break-all">{page}</b>, as in your filter: {num(t.clicks, false)} {t.clicks === 1 ? "click" : "clicks"}, shown {num(t.impressions, false)} {t.impressions === 1 ? "time" : "times"}.
      </p>
      <p>
        Click rate <b className="font-medium">{pct(t.ctr)}</b>
        {p && ` (${pct(p.ctr)} in the period before)`}, average position <b className="font-medium">{t.position.toFixed(1)}</b>
        {p && ` (${p.position.toFixed(1)} before)`}.
      </p>
      {moved && <p className="text-amber-700 dark:text-amber-400">The position changed a lot, and that alone changes the click rate. It doesn&apos;t say much about the page&apos;s title.</p>}
      <p className="text-xs text-zinc-500">Google leaves out rare search terms, so the total can be lower than in Search Console.</p>
    </div>
  );
}

/** Dashboard card: the top search keywords with their estimated revenue. */
export function SearchKeywords({ showRevenue }: { showRevenue: boolean }) {
  const { statsBase, meta } = useSite();
  const [q] = useDashQuery();
  const [sort, setSort] = useState<"clicks" | "revenue">("clicks");
  // The one filter that Search Console knows too.
  const [f] = q.filters;
  const page = q.filters.length === 1 && f.dim === "entry_page" && f.op === "is" && f.values.length === 1 ? f.values[0] : undefined;
  const filtered = q.filters.length > 0 && !page;
  const res = useApi<{ rows: KeywordRow[]; totals: OfPage & { revenue: number }; currency: string; page?: string; previous?: OfPage | null; position_changed?: boolean | null }>(
    meta?.searchConsole && !filtered ? `${statsBase}/search-keywords?${toSearch({ ...q, filters: [] }, { limit: "10", sort, page })}` : null,
  );
  if (!meta?.searchConsole) return null;
  const cur = res.data?.currency ?? meta.site.currency;

  return (
    <Card className="p-4 lg:col-span-2">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Search keywords</h3>
          <p className="text-xs text-zinc-500">
            From Google Search Console.{showRevenue ? " Revenue is estimated from the landing pages each keyword brought clicks to." : ""}
          </p>
        </div>
        {showRevenue && (
          <div className="flex gap-1 text-xs">
            {(["clicks", "revenue"] as const).map((s) => (
              <button key={s} className={`rounded-md px-2 py-1 font-medium ${sort === s ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900" : "text-zinc-500"}`} onClick={() => setSort(s)}>
                By {s}
              </button>
            ))}
          </div>
        )}
      </div>
      {filtered ? (
        <p className="py-6 text-center text-sm text-zinc-500">Search Console data can only be filtered by one entry page: clear the other filters to see keywords.</p>
      ) : res.loading && !res.data ? (
        // The room that ten keywords take.
        <div className="min-h-[554px]">
          <Spinner />
        </div>
      ) : res.error ? (
        <ErrorBox error={res.error} />
      ) : !res.data?.rows.length ? (
        <Empty title={page ? "No search data for this page and period" : "No search data for this period"} icon={<Search className="h-6 w-6" />}>
          Search Console reports with a delay of about two days{page ? ", and leaves out rare search terms" : ""}.
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          {res.data.page && <PageSummary page={res.data.page} totals={res.data.totals} previous={res.data.previous ?? null} moved={!!res.data.position_changed} />}
          <table className="w-full text-sm [&_td+td]:pl-4 [&_th+th]:pl-4">
            <thead className="text-xs whitespace-nowrap text-zinc-500">
              <tr>
                <th className="pb-2 text-left font-medium">Keyword</th>
                <th className="pb-2 text-right font-medium">Clicks</th>
                <th className="hidden pb-2 text-right font-medium sm:table-cell">CTR</th>
                <th className="hidden pb-2 text-right font-medium sm:table-cell">Position</th>
                {showRevenue && (
                  <th className="pb-2 text-right font-medium">
                    Revenue<span className="hidden sm:inline"> (est.)</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {res.data.rows.map((r) => (
                <tr key={r.query} className="border-t border-zinc-100 dark:border-zinc-800" title={`Top landing page: ${r.page}`}>
                  <td className="max-w-0 py-2">
                    <div className="break-words sm:truncate">{r.query}</div>
                    <div className="truncate text-xs text-zinc-500">{r.page}</div>
                  </td>
                  <td className="py-2 text-right tabular">{num(r.clicks, false)}</td>
                  <td className="hidden py-2 text-right tabular text-zinc-500 sm:table-cell">{pct(r.ctr)}</td>
                  <td className="hidden py-2 text-right tabular text-zinc-500 sm:table-cell">{r.position.toFixed(1)}</td>
                  {showRevenue && (
                    <td className={`py-2 text-right font-medium tabular ${r.revenue ? "text-money-600 dark:text-money-400" : "text-zinc-400"}`}>{r.revenue ? money(r.revenue, cur) : "—"}</td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
