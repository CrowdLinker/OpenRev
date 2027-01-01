import { createContext, useContext } from "react";
import { useApi } from "./api";
import type { Instance, Role, Site, SiteMeta, User } from "./types";

export interface AuthState {
  user: User | null;
  instance: Instance | null;
  /** Re-fetches the signed-in user and instance info; resolves once both are updated. */
  refresh: () => Promise<void>;
}
export const AuthContext = createContext<AuthState>({ user: null, instance: null, refresh: async () => {} });
export const useAuth = () => useContext(AuthContext);

export interface SiteState {
  /** Base URL for stats endpoints (private dashboard or public share link) */
  statsBase: string;
  /** What `statsBase` is under, for recordings and heatmaps: /api/sites/:id or /api/share/:token. */
  apiBase: string;
  /** Where this dashboard's own pages are: /sites/:id or /share/:token. */
  pageBase: string;
  site: Site | null;
  meta: SiteMeta | null;
  role: Role | null;
  isPublic: boolean;
  /** Whether this viewer sees revenue. When not, the API leaves it out: hide the cards, tabs and columns. */
  canSeeRevenue: boolean;
  reloadSite: () => void;
  reloadMeta: () => void;
}
export const SiteContext = createContext<SiteState>({
  statsBase: "",
  apiBase: "",
  pageBase: "",
  site: null,
  meta: null,
  role: null,
  isPublic: false,
  canSeeRevenue: false,
  reloadSite: () => {},
  reloadMeta: () => {},
});
export const useSite = () => useContext(SiteContext);

/** The names of the website's goals, to pick from. Empty until they're there. */
export function useGoalNames(): string[] {
  const { statsBase } = useSite();
  return useApi<{ goals: string[] }>(statsBase ? `${statsBase}/goal-names` : null).data?.goals ?? [];
}

export function canEdit(role: Role | null) {
  return role === "owner" || role === "admin";
}
