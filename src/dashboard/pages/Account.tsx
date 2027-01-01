import { useEffect, useState, type ReactNode } from "react";
import { Smartphone } from "lucide-react";
import { useLocationProperty } from "wouter/use-browser-location";
import { encode } from "uqr";
import { AssistantsSection, RemainingAccess } from "../components/Assistants";
import { Badge, Button, CopyButton, ErrorBox, Field, Loading, Modal, Section, Toggle } from "../components/ui";
import { api, useApi } from "../lib/api";
import { PHONE_RIGHTS, type PhoneRight } from "../../shared/phone-rights";
import { publicBase } from "../lib/base";
import { useAuth } from "../lib/context";
import { bucketLabel, dateTime, num } from "../lib/format";
import type { Row } from "../lib/types";
import { KeysList } from "./Settings";

export function AccountPage() {
  const { user, instance, refresh } = useAuth();
  const [name, setName] = useState(user?.name ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [emailPassword, setEmailPassword] = useState("");
  const [profileMsg, setProfileMsg] = useState<unknown>(null);
  const emailChanged = email.trim().toLowerCase() !== (user?.email ?? "");
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [pwMsg, setPwMsg] = useState<unknown>(null);
  const [pwOk, setPwOk] = useState(false);

  // Reloads the list of tokens once a phone has signed in.
  const [paired, setPaired] = useState(0);
  const showsPhone = usePhoneSection();

  const proxy = instance?.proxyAuth;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Account</h1>
      {proxy ? (
        // With proxy sign-in, the name, email and password belong to the proxy's account.
        <Section title="Profile">
          <div className="space-y-1 text-sm">
            <div className="font-medium">{user?.name || user?.email}</div>
            <div className="text-zinc-500">{user?.email}</div>
          </div>
          <p className="mt-4 text-sm text-zinc-500">
            You sign in to OpenRev through your organization's sign-in page. Change your name, email or password there
            {proxy.accountUrl ? (
              <>
                {" "}
                (
                <a className="text-brand-600 hover:underline" href={proxy.accountUrl}>
                  Account and workspaces
                </a>
                )
              </>
            ) : null}
            .
          </p>
        </Section>
      ) : (
        <>
          <Section title="Profile">
            <form
              className="grid gap-4 sm:grid-cols-2"
              onSubmit={async (e) => {
                e.preventDefault();
                setProfileMsg(null);
                try {
                  await api("/api/account", { method: "PATCH", body: { name, email, current: emailChanged ? emailPassword : undefined } });
                  setEmailPassword("");
                  refresh();
                  setProfileMsg("Saved ✓");
                } catch (err) {
                  setProfileMsg(err);
                }
              }}
            >
              <Field label="Name">
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label="Email">
                <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              </Field>
              {emailChanged && (
                <Field label="Current password" help="Required to change your email">
                  <input className="input" type="password" autoComplete="current-password" value={emailPassword} onChange={(e) => setEmailPassword(e.target.value)} required />
                </Field>
              )}
              <div className="flex items-center gap-3 sm:col-span-2">
                <Button variant="primary" type="submit">
                  Save
                </Button>
                {typeof profileMsg === "string" ? <span className="text-sm text-money-600">{profileMsg}</span> : <ErrorBox error={profileMsg} />}
              </div>
            </form>
          </Section>
          <Section
            title="Password"
            description="A new password signs you out everywhere else and disconnects your assistants. API keys and account tokens keep working."
          >
            <form
              className="grid gap-4 sm:grid-cols-2"
              onSubmit={async (e) => {
                e.preventDefault();
                setPwMsg(null);
                setPwOk(false);
                try {
                  await api("/api/account/password", { body: { current, password } });
                  setPwOk(true);
                  setCurrent("");
                  setPassword("");
                } catch (err) {
                  setPwMsg(err);
                }
              }}
            >
              <Field label="Current password">
                <input className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
              </Field>
              <Field label="New password">
                <input className="input" type="password" autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
              <div className="flex items-center gap-3 sm:col-span-2">
                <Button variant="primary" type="submit">
                  Change password
                </Button>
                {pwOk && <span className="text-sm text-money-600">Password changed ✓</span>}
                <ErrorBox error={pwMsg} />
              </div>
            </form>
            {pwOk && (
              <div className="mt-4">
                <RemainingAccess />
              </div>
            )}
          </Section>
        </>
      )}
      {showsPhone && <PhoneSection onPaired={() => setPaired((n) => n + 1)} />}
      {/* A new password ends the connections: the list loads again. */}
      <AssistantsSection key={String(pwOk)} />
      <Section title="Account tokens" description="Account tokens (ort_…) work across all your websites with the API, CLI tools and MCP. Pass websiteId with each request.">
        <KeysList version={paired} label="Account token" listPath="/api/account/tokens" createPath="/api/account/tokens" deletePath={(id) => `/api/account/tokens/${id}`} />
      </Section>
      {user?.is_admin ? <AdminSection signupEnabled={!!instance?.signupEnabled} proxy={!!proxy} onChange={refresh} /> : null}
      {user?.is_admin ? <UsageSection /> : null}
      <p className="text-center text-xs text-zinc-400">
        OpenRev {instance?.version} · running on {instance?.platform}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Phone app: a QR code that signs a phone in, without typing an address or a token
// ---------------------------------------------------------------------------

/** An app's page in the App Store. While it's empty, the section only shows at /account#phone-app. */
const APP_STORE_URL = "";
const usePhoneSection = () => useLocationProperty(() => window.location.hash) === "#phone-app" || !!APP_STORE_URL;

/** What the QR code says: where this instance is, and a one-time code to exchange at POST /api/v1/pair. */
export const pairingLink = (base: string, code: string) => `openrev://connect?url=${encodeURIComponent(base)}&code=${code}`;

/** Always dark on white: scanners read inverted codes badly. */
function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { ecc: "M", border: 2 });
  let path = "";
  data.forEach((row, y) => row.forEach((on, x) => on && (path += `M${x} ${y}h1v1h-1z`)));
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code to connect the OpenRev app" shapeRendering="crispEdges" className="h-48 w-48 shrink-0 rounded-xl bg-white">
      <path d={path} fill="#18181b" />
    </svg>
  );
}

function PhoneSection({ onPaired }: { onPaired: () => void }) {
  const [pairing, setPairing] = useState<{ id: string; code: string; until: number } | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "waiting" | "paired" | "expired">("idle");
  const [error, setError] = useState<unknown>(null);
  const [rights, setRights] = useState<PhoneRight[]>([]);

  const start = async () => {
    setError(null);
    setStatus("loading");
    try {
      const { id, code, expiresIn } = await api<{ id: string; code: string; expiresIn: number }>("/api/account/pairing", { body: { rights } });
      // By this computer's clock, which may not agree with the server's.
      setPairing({ id, code, until: Date.now() + expiresIn });
      setStatus("waiting");
    } catch (err) {
      setError(err);
      setStatus("idle");
    }
  };

  // While the code shows, look every 3 seconds whether it has become a phone's token, until it runs out.
  useEffect(() => {
    if (status !== "waiting" || !pairing) return;
    const looks = new AbortController();
    const look = async () => {
      const list = await api<{ tokens: Row[] }>("/api/account/tokens", { signal: looks.signal }).catch(() => null);
      if (looks.signal.aborted || !list?.tokens.some((token) => token.id === pairing.id)) return;
      setStatus("paired");
      onPaired();
    };
    const every = setInterval(look, 3000);
    // A phone that connects at the last moment still counts, but a server that doesn't answer can't keep a dead code here.
    let giveUp: number | undefined;
    const over = window.setTimeout(() => {
      clearInterval(every);
      giveUp = window.setTimeout(() => setStatus("expired"), 5000);
      void look().then(() => !looks.signal.aborted && setStatus((now) => (now === "waiting" ? "expired" : now)));
    }, pairing.until - Date.now());
    return () => {
      looks.abort();
      clearInterval(every);
      clearTimeout(over);
      clearTimeout(giveUp);
    };
  }, [status, pairing]); // eslint-disable-line react-hooks/exhaustive-deps

  const link = pairing ? pairingLink(publicBase(), pairing.code) : "";
  return (
    <Section title="Phone app" description="Your numbers on your iPhone and iPad, without typing an address or a token.">
      {status === "waiting" ? (
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
          <QrCode text={link} />
          <div className="space-y-3 text-sm">
            <ol className="list-decimal space-y-1 pl-4 text-zinc-600 dark:text-zinc-400">
              <li>
                Open the{" "}
                {APP_STORE_URL ? (
                  <a className="text-brand-600 hover:underline" href={APP_STORE_URL} target="_blank" rel="noreferrer">
                    OpenRev app
                  </a>
                ) : (
                  "OpenRev app"
                )}{" "}
                and tap Scan code.
              </li>
              <li>Point it at this code.</li>
            </ol>
            <p className="text-zinc-500">The code works once, for 10 minutes. Whoever scans it is signed in as you, so don't share it.</p>
            {rights.length > 0 && (
              <ul className="list-disc pl-4 text-zinc-500">
                {rights.map((right) => (
                  <li key={right}>{PHONE_RIGHTS[right].label}</li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <a className="font-medium text-brand-600 hover:underline" href={link}>
                Open in the app on this device
              </a>
              <CopyButton text={link} label="Copy link" />
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <div className="w-full space-y-3">
            {Object.entries(PHONE_RIGHTS).map(([name, { label, help }]) => {
              const right = name as PhoneRight;
              return <Toggle key={right} checked={rights.includes(right)} onChange={(on) => setRights((now) => [...now.filter((r) => r !== right), ...(on ? [right] : [])])} disabled={status === "loading"} label={label} help={help} />;
            })}
            <p className="text-xs text-zinc-500">To change this later, connect the phone again.</p>
          </div>
          <Button variant="secondary" loading={status === "loading"} onClick={start}>
            <Smartphone className="h-4 w-4" /> {status === "paired" ? "Connect another device" : status === "expired" ? "Show a new code" : "Show QR code"}
          </Button>
          {status === "paired" && <span className="text-sm text-money-600">Connected ✓ To disconnect it, delete its token below.</span>}
          {status === "expired" && <span className="text-sm text-zinc-500">The code expired.</span>}
          <ErrorBox error={error} />
        </div>
      )}
    </Section>
  );
}

/** `proxy`: proxy sign-in is on. There's no sign-up or password then, and the proxy decides who its people's admins are. */
function AdminSection({ signupEnabled, proxy, onChange }: { signupEnabled: boolean; proxy: boolean; onChange: () => void }) {
  const { user } = useAuth();
  const { data, reload } = useApi<{ users: Row[] }>("/api/admin/users");
  const [link, setLink] = useState<{ url: string; email: string } | null>(null);
  const [linkError, setLinkError] = useState<unknown>(null);
  // One link request at a time: each new link replaces the last, so a slower earlier answer would show a dead link.
  const [linkPending, setLinkPending] = useState<string | null>(null);
  return (
    <Section title="Instance administration" description="Only visible to instance admins.">
      {proxy ? (
        <p className="text-sm text-zinc-500">People join and leave through your organization's sign-in page. Owners and admins there are admins here.</p>
      ) : (
        <Toggle
          checked={signupEnabled}
          onChange={async (v) => {
            await api("/api/admin/settings", { method: "PATCH", body: { signupEnabled: v } });
            onChange();
          }}
          label="Allow public sign-ups"
          help="When off, people can only join with an invitation."
        />
      )}
      <div className="mt-5 divide-y divide-zinc-100 dark:divide-zinc-800">
        {data?.users.map((u) => (
          <div key={String(u.id)} className="flex items-center gap-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <div className="font-medium">
                {u.name || u.email} {u.is_admin ? <Badge color="brand">admin</Badge> : null}
                {proxy && u.proxy_role === "removed" ? <Badge>removed</Badge> : null}
              </div>
              <div className="text-xs text-zinc-500">
                {u.email} · joined {dateTime(Number(u.created_at))}
              </div>
            </div>
            {u.id !== user?.id && (
              <>
                {!(proxy && u.proxy_role) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      await api(`/api/admin/users/${u.id}`, { method: "PATCH", body: { is_admin: !u.is_admin } });
                      reload();
                    }}
                  >
                    {u.is_admin ? "Remove admin" : "Make admin"}
                  </Button>
                )}
                {!proxy && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={linkPending !== null}
                    loading={linkPending === u.id}
                    onClick={async () => {
                      if (linkPending !== null) return;
                      setLinkPending(u.id);
                      setLinkError(null);
                      try {
                        setLink(await api<{ url: string; email: string }>(`/api/admin/users/${u.id}/password-link`, { body: {} }));
                      } catch (err) {
                        setLinkError(err);
                      } finally {
                        setLinkPending(null);
                      }
                    }}
                  >
                    Password link
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    if (!confirm(`Delete ${u.email}?`)) return;
                    await api(`/api/admin/users/${u.id}`, { method: "DELETE" });
                    reload();
                  }}
                >
                  Delete
                </Button>
              </>
            )}
          </div>
        ))}
      </div>
      <ErrorBox error={linkError} />
      <Modal open={!!link} onClose={() => setLink(null)} title="Password link">
        {link && (
          <div className="space-y-3">
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Send this link to {link.email} yourself. It sets their password once, within 24 hours, and signs them out everywhere. Anyone with the link can use
              it, so send it privately.
            </p>
            <div className="flex items-center gap-2 rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
              <code className="code flex-1 truncate">{link.url}</code>
              <CopyButton text={link.url} />
            </div>
          </div>
        )}
      </Modal>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Usage (instance admins): pageviews across the whole instance, from GET /api/usage
// ---------------------------------------------------------------------------

const USAGE_DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/api/README.md#instance-usage";

interface UsageMonth {
  month: string;
  pageviews: number;
}

interface UsageReport {
  months: UsageMonth[];
  sites: { id: string; name: string; domain: string; months: UsageMonth[] }[];
  problems?: { site: string; day: string; since: string; differs: string[] }[];
  full?: { since: string; size: number; max: number };
  waitingDays?: number;
}

/** "2026-12" → "Dec 2026" */
const monthLabel = (month: string) => bucketLabel(`${month}-01`, "month", true);

function UsageTile({ label, month }: { label: string; month: UsageMonth }) {
  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="text-xs font-medium text-zinc-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular">{num(month.pageviews, false)}</div>
      <div className="text-xs text-zinc-500">{monthLabel(month.month)}</div>
    </div>
  );
}

function UsageBar({ label, note, value, max }: { label: ReactNode; note?: string; value: number; max: number }) {
  return (
    <div className="relative flex items-center justify-between gap-3 px-2 py-1.5 text-sm">
      <span className="absolute inset-y-0.5 left-0 rounded-md bg-brand-100/70 dark:bg-brand-500/15" style={{ width: `${max > 0 ? (value / max) * 100 : 0}%` }} />
      <span className="relative min-w-0 truncate">
        {label}
        {note && <span className="ml-1.5 text-xs text-zinc-500">{note}</span>}
      </span>
      <span className="relative shrink-0 font-medium tabular">{num(value, false)}</span>
    </div>
  );
}

function UsageSection() {
  // The current month and the 11 before it.
  const { data, error } = useApi<UsageReport>("/api/usage?months=11");
  const months = data?.months ?? [];
  const current = months[months.length - 1];
  const previous = months[months.length - 2];
  const max = Math.max(0, ...months.map((m) => m.pageviews));
  const sites = (data?.sites ?? [])
    .map((s) => ({ ...s, pageviews: s.months[s.months.length - 1]?.pageviews ?? 0 }))
    .sort((a, b) => b.pageviews - a.pageviews || a.name.localeCompare(b.name));
  const siteMax = Math.max(0, ...sites.map((s) => s.pageviews));
  return (
    <Section
      title="Usage"
      description="Pageviews on all websites of this instance, per calendar month in UTC. Goals, other events and engagement aren't counted. Only visible to instance admins."
    >
      {error ? (
        <ErrorBox error={error} />
      ) : !current || !previous ? (
        <Loading />
      ) : (
        <div className="space-y-6">
          {data?.problems?.map((p) => (
            <div key={p.site} className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              <p>
                Since {p.since.slice(0, 10)}, OpenRev fails to add up, archive or delete the visits of <strong>{data.sites.find((s) => s.id === p.site)?.name ?? p.site}</strong> on{" "}
                {p.day}. Until that's solved, its old visits stay and the database keeps growing. RETENTION_DAYS, if it's set, deletes a day that can't be added up for three days, without keeping its totals.
              </p>
              <p className="mt-1 break-words text-xs">{p.differs.join("; ")}</p>
            </div>
          ))}
          {data?.full ? (
            <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              The database is {(data.full.size / 1e9).toFixed(1)} GB, more than <code>RAW_MAX_GB</code>, and since {data.full.since.slice(0, 10)} there are no more old visits to delete. It keeps growing.
            </p>
          ) : null}
          {!!data?.waitingDays && (
            <p className="text-sm text-zinc-500">
              {num(data.waitingDays, false)} {data.waitingDays === 1 ? "day is" : "days are"} older than RETENTION_DAYS, and will be deleted once {data.waitingDays === 1 ? "it's" : "they're"} added up.
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <UsageTile label="This month so far" month={current} />
            <UsageTile label="Last month" month={previous} />
          </div>
          <div>
            <h4 className="mb-2 text-sm font-medium">Last 12 months</h4>
            <div className="space-y-0.5">
              {[...months].reverse().map((m, i) => (
                <UsageBar key={m.month} label={monthLabel(m.month)} note={i === 0 ? "so far" : undefined} value={m.pageviews} max={max} />
              ))}
            </div>
          </div>
          <div>
            <h4 className="mb-2 text-sm font-medium">This month by website</h4>
            {sites.length ? (
              <div className="space-y-0.5">
                {sites.map((s) => (
                  <UsageBar key={s.id} label={s.name} note={s.name !== s.domain ? s.domain : undefined} value={s.pageviews} max={siteMax} />
                ))}
              </div>
            ) : (
              <p className="text-sm text-zinc-500">No websites yet.</p>
            )}
          </div>
          <p className="text-xs text-zinc-500">
            Also available from the API:{" "}
            <a className="text-brand-600 hover:underline" href={USAGE_DOCS} target="_blank" rel="noreferrer">
              GET /api/usage
            </a>
            .
          </p>
        </div>
      )}
    </Section>
  );
}
