import { BarChart3, Bot, ClipboardList, DollarSign, EyeOff, Gauge, HeartPulse, Megaphone, Filter as FunnelIcon, Flame, FlaskConical, Radio, Repeat, Settings, Users, Video } from "lucide-react";
import type { ComponentType } from "react";
import { Link, Route, Switch, useLocation } from "wouter";
import { Boundary } from "../components/Boundary";
import { useReplay } from "../components/RecordingsLink";
import { url } from "../lib/base";
import { cx, Empty, ErrorBox, Loading } from "../components/ui";
import { useApi } from "../lib/api";
import { canEdit, SiteContext, useSite } from "../lib/context";
import type { Role, ShareSection, Site, SiteMeta } from "../lib/types";
import { CrawlersPage } from "./Crawlers";
import { DashboardPage } from "./Dashboard";
import { FormEditorPage } from "./FormEditor";
import { FormResultsPage } from "./FormResults";
import { FormsPage } from "./Forms";
import { FunnelsPage } from "./Funnels";
import { HealthPage } from "./Health";
import { HeatmapsPage } from "./Heatmaps";
import { MrrPage } from "./Mrr";
import { RealtimePage } from "./Realtime";
import { RecordingPage, RecordingsPage } from "./Recordings";
import { RevenuePage } from "./Revenue";
import { SocialPage } from "./Social";
import { SellerReportPage } from "./SellerReports";
import { SettingsPage } from "./Settings";
import { SpeedPage } from "./Speed";
import { TestEditorPage } from "./TestEditor";
import { TestPage } from "./Test";
import { TestsPage } from "./Tests";
import { VisitorProfilePage, VisitorsPage } from "./Visitors";

export function SiteNav({
  isPublic = false,
  role,
  hideRevenue,
  crawlers = true,
  social = true,
  visitors = !isPublic,
  speed = !isPublic,
  sections,
}: {
  isPublic?: boolean;
  role: Role | null;
  hideRevenue?: boolean;
  crawlers?: boolean;
  social?: boolean;
  /** Share links have no Visitors tab, except on a demo instance. */
  visitors?: boolean;
  speed?: boolean;
  /** On a share link: the tabs its website shares (Settings → Public dashboard). */
  sections?: readonly ShareSection[];
}) {
  const [location] = useLocation();
  const replay = useReplay();
  const { pageBase } = useSite();
  const items: { href: string; label: string; icon: typeof BarChart3; section?: ShareSection; match?: (l: string) => boolean; reload?: string }[] = [
    { href: "/", label: "Dashboard", icon: BarChart3, section: "dashboard" as const, match: (l: string) => l === "/" || l === "" },
    { href: "/realtime", label: "Realtime", icon: Radio, section: "realtime" as const },
    ...(visitors ? [{ href: "/visitors", label: "Visitors", icon: Users, section: "visitors" as const }] : []),
    ...(replay.on && replay.watch ? [{ href: "/recordings", label: "Recordings", icon: Video, section: "recordings" as const }] : []),
    // Loaded anew: it has a content policy of its own (lib/page-policy.ts).
    ...(replay.heatmaps && replay.watch && pageBase ? [{ href: "/heatmaps", label: "Heatmaps", icon: Flame, section: "heatmaps" as const, reload: url(`${pageBase}/heatmaps`) }] : []),
    ...(hideRevenue
      ? []
      : [
          { href: "/revenue", label: "Revenue", icon: DollarSign, section: "revenue" as const },
          { href: "/mrr", label: "MRR", icon: Repeat, section: "mrr" as const },
        ]),
    { href: "/funnels", label: "Funnels", icon: FunnelIcon, section: "funnels" as const },
    ...(isPublic ? [] : [{ href: "/forms", label: "Forms", icon: ClipboardList }, { href: "/tests", label: "Tests", icon: FlaskConical }]),
    ...(social ? [{ href: "/social", label: "Social", icon: Megaphone, section: "social" as const }] : []),
    ...(crawlers ? [{ href: "/crawlers", label: "Crawlers", icon: Bot, section: "crawlers" as const }] : []),
    ...(speed ? [{ href: "/speed", label: "Speed", icon: Gauge, section: "speed" as const }] : []),
    // On a share link only when `sections` has it.
    ...(!isPublic || sections?.includes("health") ? [{ href: "/health", label: "Health", icon: HeartPulse, section: "health" as const }] : []),
    ...(!isPublic && canEdit(role) ? [{ href: "/settings", label: "Settings", icon: Settings }] : []),
  ].filter((item) => !sections || !item.section || sections.includes(item.section));
  return (
    <nav className="print:hidden scrollbar-thin -mx-1 mb-5 flex gap-1 overflow-x-auto border-b border-zinc-200 dark:border-zinc-800">
      {items.map((item) => {
        const active = item.match ? item.match(location) : location.startsWith(item.href);
        const Icon = item.icon;
        const look = cx(
          "-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition",
          active ? "border-brand-600 text-zinc-900 dark:text-white" : "border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200",
        );
        const inside = (
          <>
            <Icon className="h-4 w-4" />
            {item.label}
          </>
        );
        return item.reload ? (
          <a key={item.href} href={item.reload} className={look}>
            {inside}
          </a>
        ) : (
          <Link key={item.href} href={item.href} className={look}>
            {inside}
          </Link>
        );
      })}
    </nav>
  );
}

/** A revenue page (Revenue, MRR), or a note for viewers who can't see revenue and opened its address. */
export function RevenueOnly({ page: Page }: { page: ComponentType }) {
  const { canSeeRevenue, isPublic } = useSite();
  if (canSeeRevenue) return <Page />;
  return (
    <Empty title="Revenue is hidden" icon={<EyeOff className="h-6 w-6" />}>
      {isPublic ? "This dashboard doesn't share revenue." : "An owner, or an admin who can see revenue, can turn on “Can see revenue” for you in Settings → Team."}
    </Empty>
  );
}

export function SiteLayout({ siteId }: { siteId: string }) {
  const site = useApi<{ site: Site; role: Role; canSeeRevenue: boolean }>(`/api/sites/${siteId}`);
  const meta = useApi<SiteMeta>(`/api/sites/${siteId}/stats/meta?goals=0`);
  const [location] = useLocation();
  if (site.loading && !site.data) return <Loading />;
  if (site.error) return <ErrorBox error={site.error} />;
  const ctx = {
    statsBase: `/api/sites/${siteId}/stats`,
    apiBase: `/api/sites/${siteId}`,
    pageBase: `/sites/${siteId}`,
    site: site.data?.site ?? null,
    meta: meta.data ?? null,
    role: site.data?.role ?? null,
    isPublic: false,
    // The member's own "Can see revenue" (always on for owners); what a share link hides doesn't apply here.
    canSeeRevenue: !!site.data?.canSeeRevenue,
    reloadSite: site.reload,
    reloadMeta: meta.reload,
  };
  return (
    <SiteContext.Provider value={ctx}>
      <SiteNav role={ctx.role} hideRevenue={!ctx.canSeeRevenue} />
      <Boundary at={location}>
        <Switch>
          <Route path="/" component={DashboardPage} />
          <Route path="/realtime" component={RealtimePage} />
          <Route path="/visitors" component={VisitorsPage} />
          <Route path="/visitors/:visitorId">{(p) => <VisitorProfilePage visitorId={p.visitorId} />}</Route>
          <Route path="/recordings" component={RecordingsPage} />
          <Route path="/recordings/:id">{(p) => <RecordingPage id={p.id} />}</Route>
          <Route path="/heatmaps" component={HeatmapsPage} />
          <Route path="/revenue">{() => <RevenueOnly page={RevenuePage} />}</Route>
          <Route path="/mrr">{() => <RevenueOnly page={MrrPage} />}</Route>
          <Route path="/funnels" component={FunnelsPage} />
          {/* By the website that has loaded: until then the page still shows, and saves to, the one before. */}
          <Route path="/forms">{() => <FormsPage key={ctx.site?.id} />}</Route>
          <Route path="/forms/:id">{(p) => <FormResultsPage key={p.id} id={p.id} />}</Route>
          <Route path="/forms/:id/edit">{(p) => <FormEditorPage key={p.id} id={p.id} />}</Route>
          <Route path="/tests">{() => <TestsPage key={ctx.site?.id} />}</Route>
          <Route path="/tests/new">{() => <TestEditorPage key={ctx.site?.id} />}</Route>
          <Route path="/tests/:id">{(p) => <TestPage key={p.id} id={p.id} />}</Route>
          <Route path="/tests/:id/edit">{(p) => <TestEditorPage key={p.id} id={p.id} />}</Route>
          <Route path="/social" component={SocialPage} />
          <Route path="/crawlers" component={CrawlersPage} />
          <Route path="/reports/:reportId">{(p) => <SellerReportPage key={p.reportId} reportId={p.reportId} />}</Route>
          <Route path="/speed" component={SpeedPage} />
          <Route path="/health" component={HealthPage} />
          <Route path="/settings/:tab?">{(p) => <SettingsPage tab={p.tab} />}</Route>
        </Switch>
      </Boundary>
    </SiteContext.Provider>
  );
}
