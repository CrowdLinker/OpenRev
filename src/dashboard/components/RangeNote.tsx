import { CalendarRange } from "lucide-react";
import type { RangeInfo } from "../lib/types";

/** Says when visitors are an estimate, or from which date a report counts: older days only have daily totals. */
export function RangeNote({ range, what = "This" }: { range?: Pick<RangeInfo, "estimated" | "limitedFrom">; what?: string }) {
  if (!range?.estimated && !range?.limitedFrom) return null;
  return (
    <p className="mt-1 flex items-start gap-1.5 px-2 pb-1 text-xs text-zinc-500">
      <CalendarRange className="mt-px h-3.5 w-3.5 shrink-0" />
      {range.limitedFrom
        ? `${what} covers visits from ${range.limitedFrom} on. Of the days before, only daily totals are kept.`
        : "Visitors are about right, not exact: older days are kept as daily totals. Visits, pageviews, goals and revenue are exact."}
    </p>
  );
}
