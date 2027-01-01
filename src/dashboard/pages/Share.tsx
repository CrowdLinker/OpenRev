import { useEffect, useRef, useState, type ComponentType } from "react";
import { Redirect, Route, Switch, useLocation } from "wouter";
import { Boundary } from "../components/Boundary";
import { Logo, useTheme } from "../components/Shell";
import { Button, Empty, ErrorBox, Favicon, Loading } from "../components/ui";
import { api, ApiError, useApi } from "../lib/api";
import { SiteContext } from "../lib/context";
import { keepShareKey } from "../lib/share-key";
import type { ShareSection, SiteMeta } from "../lib/types";
import { EyeOff, Moon, Sun } from "lucide-react";
import { CrawlersPage } from "./Crawlers";
import { DashboardPage } from "./Dashboard";
import { FunnelsPage } from "./Funnels";
import { HealthPage } from "./Health";
import { HeatmapsPage } from "./Heatmaps";
import { RealtimePage } from "./Realtime";
import { MrrPage } from "./Mrr";
import { RecordingPage, RecordingsPage } from "./Recordings";
import { RevenuePage } from "./Revenue";
import { SocialPage } from "./Social";
import { SpeedPage } from "./Speed";
import { SharedTestPage } from "./Test";
import { TestsPage } from "./Tests";
import { RevenueOnly, SiteNav } from "./SiteLayout";
import { VisitorProfilePage, VisitorsPage } from "./Visitors";

/** Where each tab lives on a share link. */
const SECTION_PATHS: Record<ShareSection, string> = {
  dashboard: "/",
  realtime: "/realtime",
  visitors: "/visitors",
  revenue: "/revenue",
  mrr: "/mrr",
  funnels: "/funnels",
  tests: "/tests",
  social: "/social",
  crawlers: "/crawlers",
  recordings: "/recordings",
  heatmaps: "/heatmaps",
  speed: "/speed",
  health: "/health",
};

function NotShared() {
  return (
    <Empty title="Not shared" icon={<EyeOff className="h-6 w-6" />}>
      This public dashboard doesn't show this page.
    </Empty>
  );
}

/** Asks for the link's password. Nothing about the website shows before it was right. */
function AskPassword({ token, onOpen }: { token: string; onOpen: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  return (
    <form
      className="card mx-auto mt-24 w-[calc(100%-2rem)] max-w-sm space-y-4 p-6"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(undefined);
        try {
          const { key } = await api<{ key: string | null }>(`/api/share/${token}/unlock`, { body: { password } });
          if (key) keepShareKey(token, key);
          onOpen();
        } catch (err) {
          setError(err);
        }
        setBusy(false);
      }}
    >
      <h1 className="text-lg font-semibold">This dashboard has a password</h1>
      <p className="text-sm text-zinc-500">The person who sent you the link has it.</p>
      <input className="input" type="password" aria-label="Password" autoFocus autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
      {!!error && <ErrorBox error={error} />}
      <Button variant="primary" className="w-full" loading={busy} disabled={!password}>
        Open the dashboard
      </Button>
    </form>
  );
}

/** Public, read-only dashboard: /share/:token */
export function SharePage({ token }: { token: string }) {
  const meta = useApi<SiteMeta>(`/api/share/${token}/stats/meta?goals=0`);
  const [dark, toggle] = useTheme();
  const [location] = useLocation();
  const { reload } = meta;
  useEffect(() => {
    // A report was refused as if the link didn't exist: asks for the page's own data again, which shows what it is now.
    if (meta.error) return;
    window.addEventListener("openrev:share-closed", reload);
    return () => window.removeEventListener("openrev:share-closed", reload);
  }, [reload, meta.error]);
  const counted = useRef(false);
  const loaded = !!meta.data;
  useEffect(() => {
    // Once per page load. Only that it was opened is counted, not by whom, and the page doesn't need the answer.
    if (!loaded || counted.current) return;
    counted.current = true;
    api(`/api/share/${token}/open`, { method: "POST" }).catch(() => {});
  }, [loaded, token]);
  if (meta.loading && !meta.data) return <Loading className="min-h-screen" />;
  if (meta.error instanceof ApiError && (meta.error.data as { password?: boolean } | undefined)?.password) return <AskPassword token={token} onOpen={meta.reload} />;
  if (meta.error) {
    return (
      <div className="mx-auto max-w-md py-24">
        <ErrorBox error={meta.error} />
      </div>
    );
  }
  const ctx = {
    statsBase: `/api/share/${token}/stats`,
    apiBase: `/api/share/${token}`,
    pageBase: `/share/${token}`,
    site: null,
    meta: meta.data ?? null,
    role: null,
    isPublic: true,
    // Off when the link hides revenue: the server leaves revenue out of every response.
    canSeeRevenue: !!meta.data?.canSeeRevenue,
    reloadSite: () => {},
    reloadMeta: meta.reload,
  };
  // The tabs this link shows. The server refuses the others' data too.
  const sections = meta.data?.sections ?? [];
  const page = (section: ShareSection, Page: ComponentType) => (sections.includes(section) ? Page : NotShared);
  const first = sections[0];
  return (
    <SiteContext.Provider value={ctx}>
      <div className="min-h-screen">
        <header className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
          <div className="mx-auto flex h-14 max-w-7xl items-center gap-3 px-4 sm:px-6">
            <Favicon domain={meta.data?.site.domain} size={20} />
            <span className="min-w-0 truncate font-semibold">{meta.data?.site.name}</span>
            <span className="hidden min-w-0 truncate text-sm text-zinc-500 sm:inline">{meta.data?.site.domain}</span>
            <div className="flex-1" />
            <button onClick={toggle} className="shrink-0 rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label="Toggle theme">
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <a href="https://github.com/CrowdLinker/OpenRev" target="_blank" rel="noreferrer" className="shrink-0 text-xs text-zinc-500 hover:text-zinc-900">
              <Logo className="text-sm" compact />
            </a>
          </div>
        </header>
        <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
          <SiteNav
            isPublic
            role={null}
            hideRevenue={!ctx.canSeeRevenue}
            crawlers={!!meta.data?.crawlers}
            social={!!meta.data?.social}
            visitors={!!meta.data?.visitors}
            speed={!!meta.data?.speed}
            sections={sections}
          />
          <Boundary at={location}>
            <Switch>
              {/* Without the Dashboard tab, the link opens on the first tab it shares. */}
              <Route path="/">
                {sections.includes("dashboard") ? <DashboardPage /> : first ? <Redirect to={SECTION_PATHS[first]} replace /> : <NotShared />}
              </Route>
              <Route path="/realtime" component={page("realtime", RealtimePage)} />
              {/* Only on a demo instance (DEMO_MODE) that shares the tab: share links never list visitors otherwise. */}
              <Route path="/visitors" component={meta.data?.visitors ? VisitorsPage : NotShared} />
              <Route path="/visitors/:visitorId">{(p) => (meta.data?.visitors ? <VisitorProfilePage visitorId={p.visitorId} /> : <NotShared />)}</Route>
              <Route path="/revenue">{() => (sections.includes("revenue") ? <RevenueOnly page={RevenuePage} /> : <NotShared />)}</Route>
              <Route path="/mrr">{() => (sections.includes("mrr") ? <RevenueOnly page={MrrPage} /> : <NotShared />)}</Route>
              <Route path="/funnels" component={page("funnels", FunnelsPage)} />
              <Route path="/tests" component={page("tests", TestsPage)} />
              <Route path="/tests/:id">{(p) => (sections.includes("tests") ? <SharedTestPage key={p.id} id={p.id} /> : <NotShared />)}</Route>
              <Route path="/social" component={page("social", SocialPage)} />
              <Route path="/crawlers" component={page("crawlers", CrawlersPage)} />
              {/* These four too: only a demo instance has them among its sections. */}
              <Route path="/recordings" component={page("recordings", RecordingsPage)} />
              <Route path="/recordings/:id">{(p) => (sections.includes("recordings") ? <RecordingPage id={p.id} /> : <NotShared />)}</Route>
              <Route path="/heatmaps" component={page("heatmaps", HeatmapsPage)} />
              <Route path="/speed" component={page("speed", SpeedPage)} />
              <Route path="/health" component={page("health", HealthPage)} />
            </Switch>
          </Boundary>
        </main>
      </div>
    </SiteContext.Provider>
  );
}
