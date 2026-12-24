import { Flame, Play } from "lucide-react";
import { Link } from "wouter";
import { url } from "../lib/base";
import { canEdit, useSite } from "../lib/context";
import { toSearch, useDashQuery } from "../lib/query";
import { cx } from "./ui";

/** Whether this website records visits, and whether this person may watch. Never on share links. */
export function useReplay(): { on: boolean; heatmaps: boolean; watch: boolean } {
  const { site, role, isPublic } = useSite();
  const replay = (site?.settings as { replay?: { enabled?: boolean; viewers?: boolean; heatmaps?: boolean } } | undefined)?.replay;
  return { on: !!replay?.enabled, heatmaps: !!replay?.heatmaps, watch: !isPublic && !!role && (canEdit(role) || !!replay?.viewers) };
}

/** A recording's own page. A link that loads the page anew: it has a content policy of its own (lib/page-policy.ts). */
export const recordingLink = (siteId: string, id: string) => url(`/sites/${siteId}/recordings/${id}`);

/** "Watch": the recordings behind a sale, a goal, a page or a funnel step. Nothing when replay is off. */
export function WatchLink({ find, label = "Watch", className }: { find: Record<string, string>; label?: string; className?: string }) {
  const { on, watch } = useReplay();
  const [q] = useDashQuery();
  if (!on || !watch) return null;
  return (
    <Link href={`/recordings?${toSearch(q, find)}`} className={cx("inline-flex items-center gap-1 text-xs text-brand-600 hover:underline dark:text-brand-400", className)}>
      <Play className="h-3 w-3" /> {label}
    </Link>
  );
}

/** The heatmap of a page. A link that loads the page anew, like a recording's. */
export function HeatmapLink({ path }: { path: string }) {
  const { heatmaps, watch } = useReplay();
  const { site } = useSite();
  const [q] = useDashQuery();
  if (!heatmaps || !watch || !site) return null;
  return (
    <a href={url(`/sites/${site.id}/heatmaps?${toSearch({ ...q, filters: [] }, { path })}`)} className="inline-flex items-center gap-1 text-xs text-brand-600 hover:underline dark:text-brand-400">
      <Flame className="h-3 w-3" /> Heatmap of this page
    </a>
  );
}
