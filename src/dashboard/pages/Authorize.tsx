import { ShieldAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Button, cx, ErrorBox, Loading } from "../components/ui";
import { TestPermission } from "../components/TestPermission";
import { api, ApiError } from "../lib/api";
import { SUGGESTED } from "../lib/test-limits";
import { AuthCard } from "./Auth";

/**
 * The page an assistant (ChatGPT, Claude...) sends people to so they can connect it: who asks, what it can read, and
 * for which websites. The server checks the app's request, and again when the person allows it
 * (src/server/routes/assistants.ts); this page passes on the query string it was opened with.
 */

interface Consent {
  app: {
    name: string;
    /** The address where the app describes itself, if it does. */
    source: string | null;
    /** Where the person goes back to: the host, and the whole address. */
    host: string;
    address: string;
    /** Whether that's an app on the person's own computer. */
    local: boolean;
  };
  user: { id: string; email: string };
  sites: { id: string; name: string; domain: string; revenue: boolean; admin: boolean }[];
  /** What the two boxes are called. An assistant without one is told this name too. */
  names: { people: string; answers: string; tests: string };
  cancel: string;
}

/** Goes back to the app. The server only gives addresses the app registered; anything but http(s) is never opened. */
function leave(address: string) {
  if (/^https?:\/\//i.test(address)) window.location.assign(address);
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <p className="min-w-0">{children}</p>
    </div>
  );
}

/**
 * Whether the page has been in front for a second, since `shown`. A site could open a window over this page and have
 * the person double-click there: the window closes on the first click, and the second one lands here.
 */
function useSettled(shown: boolean): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!shown) return;
    let timer: number | undefined;
    const restart = () => {
      window.clearTimeout(timer);
      setSettled(false);
      if (document.visibilityState === "visible" && document.hasFocus()) timer = window.setTimeout(() => setSettled(true), 1000);
    };
    restart();
    const events = [[window, "focus"], [window, "blur"], [document, "visibilitychange"]] as const;
    for (const [target, name] of events) target.addEventListener(name, restart);
    return () => {
      window.clearTimeout(timer);
      for (const [target, name] of events) target.removeEventListener(name, restart);
    };
  }, [shown]);
  return settled;
}

export function AuthorizePage() {
  const [query] = useState(() => window.location.search.slice(1));
  const [consent, setConsent] = useState<Consent | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [extras, setExtras] = useState({ people: false, answers: false });
  const [testing, setTesting] = useState(false);
  const [limits, setLimits] = useState(SUGGESTED);
  /** Websites taken out again, of the ones where it could start tests. */
  const [without, setWithout] = useState<string[]>([]);
  const [failed, setFailed] = useState<unknown>(null);
  const [leaving, setLeaving] = useState<"allow" | "cancel" | null>(null);

  const settled = useSettled(!!consent);

  useEffect(() => {
    let shown = true;
    api<Consent>("/api/assistants/request", { body: { query } }).then(
      // Nothing is ticked at first, also with a single website: one click never gives access.
      (answer) => shown && setConsent(answer),
      (err) => shown && setError(err),
    );
    return () => {
      shown = false;
    };
  }, [query]);

  if (error) {
    const back = error instanceof ApiError ? (error.data as { back?: { url: string; host: string } } | undefined)?.back : undefined;
    return (
      <AuthCard title="This app can't be connected">
        <div className="space-y-4">
          <ErrorBox error={error} />
          {back && (
            <Button className="w-full" onClick={() => leave(back.url)}>
              <span className="min-w-0 break-all">Go back to {back.host}</span>
            </Button>
          )}
          <p className="text-center text-sm">
            <Link href="/" className="font-medium text-brand-600 hover:underline">
              Go to my dashboard
            </Link>
          </p>
        </div>
      </AuthCard>
    );
  }
  if (!consent) return <Loading className="min-h-screen" />;

  const { app, user, sites, names } = consent;
  const all = picked.length === sites.length;
  const mine = sites.filter((site) => site.admin && picked.includes(site.id));
  const tests = testing && mine.length > 0;
  const testSites = mine.filter((site) => !without.includes(site.id)).map((site) => site.id);
  const allow = async () => {
    setLeaving("allow");
    setFailed(null);
    try {
      const { url } = await api<{ url: string }>("/api/assistants/allow", { body: { query, sites: picked, user: user.id, ...extras, ...(tests ? { tests: { ...limits, sites: testSites } } : {}) } });
      leave(url);
    } catch (err) {
      setFailed(err);
      setLeaving(null);
    }
  };

  return (
    <AuthCard wide title={<>Connect <bdi>{app.name}</bdi>?</>} subtitle={<span className="break-words">It wants to read your OpenRev reports. You're signed in as {user.email}.</span>}>
      <div className="space-y-5">
        <dl className="space-y-3 rounded-lg bg-zinc-50 p-4 text-sm dark:bg-zinc-800/50">
          {app.source && (
            <div>
              <dt className="text-xs text-zinc-500">App from</dt>
              <dd className="max-h-24 overflow-y-auto font-medium break-all">{app.source}</dd>
            </div>
          )}
          <div>
            <dt className="text-xs text-zinc-500">Access goes to</dt>
            <dd className="font-medium break-all">{app.local ? "An app on your computer" : app.host}</dd>
            <dd className="max-h-24 overflow-y-auto text-xs break-all text-zinc-500">{app.address}</dd>
          </div>
        </dl>
        <Warning>
          The app chose its name itself, and OpenRev can't check it. Only continue if you started connecting it just now
          {app.local ? " on this computer." : ", and you know the address above."}
        </Warning>

        <div>
          <h2 className="text-sm font-medium">It can read</h2>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-zinc-600 dark:text-zinc-400">
            <li>how many people visit, where they come from and what they do</li>
            {sites.some((site) => site.revenue) && (
              <li>
                <b className="font-medium text-zinc-900 dark:text-zinc-100">revenue</b>, payments and how many customers you have
              </li>
            )}
            <li>how many people picked each answer in your forms</li>
          </ul>
          <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-400">{tests ? "It can't change anything but tests." : "It can't change anything."}</p>
        </div>

        <fieldset>
          <legend className="text-sm font-medium">Also let it read</legend>
          <div className="mt-2 divide-y divide-zinc-100 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {(
              [
                ["people", "Who visited and who paid, and what each of them did."],
                ["answers", "What people wrote in your forms, word for word."],
              ] as const
            ).map(([key, help]) => (
              <label key={key} className="flex cursor-pointer items-start gap-3 px-3 py-2.5 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-brand-600"
                  checked={extras[key]}
                  onChange={(e) => setExtras({ ...extras, [key]: e.target.checked })}
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{names[key]}</span>
                  <span className="block text-xs text-zinc-500">{help}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset>
          <div className="flex items-baseline justify-between gap-3">
            <legend className="float-left text-sm font-medium">On these websites</legend>
            {sites.length > 1 && (
              <button type="button" className="text-sm font-medium text-brand-600 hover:underline" onClick={() => setPicked(all ? [] : sites.map((site) => site.id))}>
                {all ? "Select none" : `Select all ${sites.length}`}
              </button>
            )}
          </div>
          {sites.length ? (
            <div className="mt-2 max-h-72 divide-y divide-zinc-100 overflow-y-auto rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
              {sites.map((site) => (
                <label key={site.id} className="flex cursor-pointer items-start gap-3 px-3 py-2.5 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 shrink-0 accent-brand-600"
                    checked={picked.includes(site.id)}
                    onChange={(e) => setPicked(e.target.checked ? [...picked, site.id] : picked.filter((id) => id !== site.id))}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium break-words">{site.name}</span>
                    {site.name !== site.domain && <span className="block text-xs break-all text-zinc-500">{site.domain}</span>}
                  </span>
                  <span className={cx("shrink-0 text-xs", site.revenue ? "text-zinc-600 dark:text-zinc-400" : "text-zinc-500")}>{site.revenue ? "with revenue" : "without revenue"}</span>
                </label>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-sm text-zinc-500">You don't have any websites yet. Add one first, then connect the app again.</p>
          )}
          {sites.some((site) => !site.revenue) && <p className="mt-1.5 text-xs text-zinc-500">Without revenue: you can't see it there, so the app can't either.</p>}
        </fieldset>

        {sites.some((site) => site.admin) && (
          <fieldset>
            <legend className="text-sm font-medium">Also let it change</legend>
            <div className="mt-2 rounded-lg border border-zinc-200 dark:border-zinc-800">
              <label className={cx("flex items-start gap-3 px-3 py-2.5 text-sm", mine.length ? "cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/50" : "opacity-60")}>
                <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-brand-600" disabled={!mine.length} checked={tests} onChange={(e) => setTesting(e.target.checked)} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{names.tests}</span>
                  <span className="block text-xs text-zinc-500">{mine.length ? "You set what it may do, on which pages, and how many tests at a time." : "First pick a website above where you're an owner or admin."}</span>
                </span>
              </label>
              {tests && <TestPermission sites={mine} picked={testSites} onPick={(ids) => setWithout(mine.filter((site) => !ids.includes(site.id)).map((site) => site.id))} limits={limits} onChange={setLimits} />}
            </div>
          </fieldset>
        )}

        <ErrorBox error={failed} />
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button
            className="flex-1"
            loading={leaving === "cancel"}
            disabled={!!leaving}
            onClick={() => {
              setLeaving("cancel");
              leave(consent.cancel);
            }}
          >
            Cancel
          </Button>
          <Button variant="primary" className="flex-1" loading={leaving === "allow"} disabled={!picked.length || !!leaving || !settled} onClick={allow}>
            Allow
          </Button>
        </div>
        <p className="text-center text-xs text-zinc-500">You can disconnect it at any time on your Account page.</p>
      </div>
    </AuthCard>
  );
}
