export interface User {
  id: string;
  email: string;
  name: string | null;
  is_admin: number;
}

export interface Instance {
  version: string;
  platform: string;
  hasUsers: boolean;
  signupEnabled: boolean;
  emailEnabled: boolean;
  /** "Forgot password?" can email a reset link (email works, and the instance knows its public address). */
  passwordReset: boolean;
  /** The instance has a Google OAuth client: "Connect with Google" is offered for GA4 and Search Console. */
  googleOAuth: boolean;
  /** The same for Google Ads, which its operator turns on apart. */
  googleAds?: boolean;
  /** META_ADS: Meta Ads can be connected. */
  metaAds?: boolean;
  /** A demo instance (DEMO_MODE): share links can also show the tabs in DEMO_SECTIONS. */
  demoMode?: boolean;
  /** TRACKER_URL: where the tracking script is loaded from in snippets. Null: this instance's own address. */
  trackerUrl?: string | null;
  /**
   * Set when a trusted proxy signs people in (PROXY_AUTH_SECRET): OpenRev's own sign-in, sign-up, password and
   * invitation pages are off. The proxy's login, logout and account pages, null when not configured.
   */
  proxyAuth?: { loginUrl: string | null; logoutUrl: string | null; accountUrl: string | null };
}

export type AttributionModel = "last_non_direct" | "last_touch" | "first_touch";

export interface SiteSettings {
  /** There since the first form went live. */
  forms?: object;
  allowedHostnames?: string[];
  excludedIps?: string[];
  excludedPaths?: string[];
  excludedCountries?: string[];
  excludedHostnames?: string[];
  cookieless?: boolean;
  /** Measure how fast pages load for visitors. */
  speed?: boolean;
  siteCheck?: boolean;
  uptime?: boolean;
  uptimePath?: string;
  errors?: boolean;
  allowLocalhost?: boolean;
  countTestPayments?: boolean;
  /** The set-up checklist was closed. */
  hideSetup?: boolean;
  strictHostnames?: boolean;
  kpiGoal?: string | null;
  attribution?: AttributionModel;
  /** "Hide revenue on the public dashboard". Members follow their own "Can see revenue" instead. */
  hideRevenue?: boolean;
  shareCosts?: boolean;
  /** Mobile apps (bundle ids, package names) allowed to send events with the SDK. */
  appIds?: string[];
  /** The tabs the public dashboard shows. Unset: all of them. */
  shareSections?: ShareSection[];
}

/** The tabs a public share link can show, in the dashboard's order. */
export const SHARE_SECTIONS = ["dashboard", "realtime", "visitors", "recordings", "heatmaps", "revenue", "mrr", "funnels", "tests", "social", "crawlers", "speed", "health"] as const;
export type ShareSection = (typeof SHARE_SECTIONS)[number];
/** The ones the public dashboard shows until someone picks. */
export const DEFAULT_SECTIONS: readonly ShareSection[] = SHARE_SECTIONS.filter((s) => s !== "tests");
/** Tabs that share links have on a demo instance only (DEMO_MODE). The server decides it: services/sites.ts. */
export const DEMO_SECTIONS: readonly ShareSection[] = ["visitors", "recordings", "heatmaps", "speed", "health"];

export interface Site {
  id: string;
  domain: string;
  name: string;
  timezone: string;
  currency: string;
  settings: SiteSettings;
  share_token: string | null;
  /** A share link that shows revenue exists, but this member can't see revenue, so its token isn't sent. */
  share_link_hidden?: boolean;
  created_at: number;
}

export type Role = "owner" | "admin" | "viewer";

export interface SiteSummary {
  id: string;
  name: string;
  domain: string;
  currency: string;
  timezone: string;
  role: Role;
  /** Whether the signed-in member sees revenue here. When not, `revenue` is left out. */
  canSeeRevenue: boolean;
  visitors: number;
  revenue?: number;
  online: number;
  series: { date: string; visitors: number; revenue?: number }[];
}

export interface RangeInfo {
  period: string;
  from: number;
  to: number;
  fromDate: string;
  toDate: string;
  interval: "hour" | "day" | "week" | "month";
  timezone: string;
  /** Visitors are an estimate, counted from daily totals. */
  estimated?: boolean;
  /** The report only covers visits from this date on: of the days before, only daily totals are kept. */
  limitedFrom?: string;
}

export interface Metrics {
  visitors: number;
  new_visitors: number;
  returning_visitors: number;
  sessions: number;
  pageviews: number;
  bounce_rate: number;
  avg_session_duration: number;
  revenue: number;
  refunds: number;
  new_revenue: number;
  renewal_revenue: number;
  payments: number;
  customers: number;
  conversion_rate: number;
  revenue_per_visitor: number;
  kpi?: { goal: string; conversions: number; visitors: number; conversion_rate: number } | null;
}

export interface Overview {
  range: RangeInfo;
  currency: string;
  current: Metrics;
  previous: Metrics | null;
}

export interface Point {
  date: string;
  start: number;
  visitors: number;
  sessions: number;
  pageviews: number;
  bounce_rate: number;
  avg_session_duration: number;
  revenue: number;
  payments: number;
  customers: number;
  conversions?: number;
}

export interface Timeseries {
  range: RangeInfo;
  currency: string;
  interval: RangeInfo["interval"];
  points: Point[];
}

export interface BreakdownRow {
  value: string;
  meta?: string | null;
  visitors: number;
  sessions?: number;
  pageviews?: number;
  bounce_rate?: number;
  avg_session_duration?: number;
  completions?: number;
  /** Pages, with one goal as a filter: people who had seen the page before they reached it. */
  goal_visitors?: number;
  revenue: number;
  payments: number;
  customers: number;
  conversion_rate: number;
  revenue_per_visitor: number;
}

export interface Filter {
  dim: string;
  op: "is" | "is_not" | "contains" | "not_contains";
  values: string[];
}

export interface FunnelStep {
  type: "page" | "goal" | "payment";
  value?: string;
  match?: "equals" | "contains" | "starts_with";
  label?: string;
}

export interface Funnel {
  id: string;
  name: string;
  steps: FunnelStep[];
}

export interface FunnelResult {
  step: FunnelStep;
  visitors: number;
  revenue: number;
  conversion_rate: number;
  step_conversion_rate: number;
  dropoff: number;
}

export interface SiteMeta {
  site: {
    id: string;
    name: string;
    domain: string;
    timezone: string;
    currency: string;
    kpiGoal: string | null;
    attribution: AttributionModel;
    created_at: number;
  };
  /**
   * Whether this viewer sees revenue: off on share links that hide it, and for members without
   * "Can see revenue". The server then leaves revenue out of every response (amounts, payments, customer counts).
   */
  canSeeRevenue: boolean;
  funnels: Funnel[];
  /** Completed history imports (Plausible, Google Analytics). */
  imports?: { source: "plausible" | "ga4"; date_from: string; date_to: string }[];
  /** Google Search Console is connected. */
  searchConsole?: boolean;
  /** The website's server has reported crawler requests. */
  crawlers?: boolean;
  /** Members only: an app has reported installs. */
  installs?: boolean;
  /** There are costs this viewer may see. */
  showCosts?: boolean;
  /** Posts on X or Hacker News were found. */
  social?: boolean;
  /** The dashboard has the Visitors tab: always for members, on share links only on a demo instance. */
  visitors?: boolean;
  /** On a demo instance's share link: whether the website records visits, has heatmaps and measures speed. */
  recordings?: boolean;
  heatmaps?: boolean;
  speed?: boolean;
  /** The tabs this viewer has: all for members; on a share link, the ones its website shares. */
  sections?: ShareSection[];
}

export interface Note {
  id: string;
  ts: number;
  text: string;
  url: string | null;
}

export type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
