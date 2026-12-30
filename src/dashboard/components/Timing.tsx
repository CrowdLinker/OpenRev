import { CalendarClock, History } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num, pct } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import type { RangeInfo } from "../lib/types";
import { RangeNote } from "./RangeNote";
import { Card, cx, Empty, ErrorBox, Spinner, Tabs } from "./ui";

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
const HOURS = Array.from({ length: 24 }, (_, h) => h);
type Week = Record<(typeof DAYS)[number], number[]>;

interface Grid {
  from: number | null;
  from_date: string | null;
  enough: boolean;
  missing: "days" | "amount" | null;
  times: Week;
  total: number;
}
interface Buyers {
  revenue?: number;
  payments?: number;
  customers?: number;
}
interface Group extends Buyers {
  visitors: number;
  conversion_rate?: number;
  revenue_per_visitor?: number;
}
interface TimingReport {
  range: RangeInfo;
  currency: string;
  new: Group | null;
  returning: Group | null;
  unknown: Buyers | null;
  renewal_revenue?: number;
  refunds?: number;
  hours: { visitors: Grid & { people: number; visitors: Week }; payments?: (Grid & { payments: Week; revenue: Week }) | null };
}

/** True once the element is close to the screen. These reports are at the bottom, and read all visits of the period. */
function useNear() {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") return setNear(true);
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "400px" });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, near] as const;
}

/** Who comes back, and when people come and buy. */
export function TimingPanels() {
  const { statsBase } = useSite();
  const [q] = useDashQuery();
  const [ref, near] = useNear();
  const report = useApi<TimingReport>(near ? `${statsBase}/timing?${toSearch({ ...q, interval: undefined })}` : null);
  const d = report.data;
  return (
    <div ref={ref} className="grid grid-cols-1 gap-4 lg:col-span-2 lg:grid-cols-3">
      <Card className="p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">New and returning visitors {near && report.loading && <Spinner className="h-3.5 w-3.5" />}</h3>
        {report.error ? <ErrorBox error={report.error} /> : d ? <WhoComesBack d={d} /> : <div className="h-56" />}
      </Card>
      <Card className="p-4 lg:col-span-2">{report.error ? <ErrorBox error={report.error} /> : d ? <Hours d={d} loading={report.loading} /> : <div className="h-56" />}</Card>
    </div>
  );
}

function WhoComesBack({ d }: { d: TimingReport }) {
  const { canSeeRevenue } = useSite();
  const m = (v: number | undefined) => money(v ?? 0, d.currency);
  if (!d.new || !d.returning)
    return (
      <Empty title="Not known in cookieless mode">
        Without cookies, everyone gets a new id each day. So OpenRev can't tell who had been here before.
      </Empty>
    );
  const visitors = d.new.visitors + d.returning.visitors;
  if (!visitors && !d.new.payments && !d.returning.payments) return <Empty title="No visitors in this period" />;
  const groups = [
    { label: "New", help: "Their first visit was in this period", dot: "bg-brand-500", ...d.new },
    { label: "Returning", help: "They had been here before", dot: "bg-brand-300 dark:bg-brand-800", ...d.returning },
  ];
  const rest = [
    !!d.renewal_revenue && `${m(d.renewal_revenue)} from renewals`,
    !!d.unknown?.revenue && `${m(d.unknown.revenue)} from sales without a known visitor`,
  ].filter(Boolean);
  return (
    <>
      <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-full">
        {groups.map((g) => g.visitors > 0 && <div key={g.label} className={g.dot} style={{ width: `${(g.visitors / visitors) * 100}%` }} />)}
      </div>
      <dl className="mt-4 space-y-4">
        {groups.map((g) => (
          <div key={g.label}>
            <dt className="flex items-center gap-1.5 text-xs font-medium text-zinc-500" title={g.help}>
              <span className={cx("h-2 w-2 rounded-full", g.dot)} /> {g.label}
              {g.label === "Returning" && d.range.estimated && " (about)"}
            </dt>
            <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-3">
              <span className="text-xl font-semibold tabular">{num(g.visitors)}</span>
              <span className="text-xs text-zinc-500 tabular">{pct(visitors ? g.visitors / visitors : 0, 0)} of visitors</span>
            </dd>
            {canSeeRevenue && (
              <dd className="mt-0.5 text-xs text-zinc-500 tabular">
                <span className="font-medium text-money-600 dark:text-money-400">{m(g.revenue)}</span> · {pct(g.conversion_rate ?? 0, 2)} bought · {money(g.revenue_per_visitor ?? 0, d.currency, { cents: true })} per visitor
              </dd>
            )}
          </div>
        ))}
      </dl>
      {canSeeRevenue && (rest.length > 0 || !!d.refunds) && (
        <p className="mt-4 border-t border-zinc-100 pt-3 text-xs text-zinc-500 dark:border-zinc-800">
          {rest.length > 0 && <>Not in here: {rest.join(", and ")}. </>}
          {!!d.refunds && <>Refunds of {m(d.refunds)} aren't taken off.</>}
        </p>
      )}
    </>
  );
}

const hour = (h: number) => `${h % 12 || 12} ${h % 24 < 12 ? "am" : "pm"}`;
const dayName = (d: string) => d[0].toUpperCase() + d.slice(1);

/** The weekday and the hour with the most, per time they were in the period. Whole rows and columns: one cell alone is often chance. */
function busiest(amount: Week, times: Week) {
  const per = (cells: [number, number][]) => cells.reduce((sum, [n, t]) => sum + (t ? n / t : 0), 0);
  const top = <T,>(list: readonly T[], of: (x: T) => number) => list.reduce((best, x) => (of(x) > of(best) ? x : best));
  return {
    day: top(DAYS, (d) => per(HOURS.map((h) => [amount[d][h], times[d][h]]))),
    hour: top(HOURS, (h) => per(DAYS.map((d) => [amount[d][h], times[d][h]]))),
  };
}

function Hours({ d, loading }: { d: TimingReport; loading: boolean }) {
  const { canSeeRevenue, meta } = useSite();
  const [q] = useDashQuery();
  const [picked, setPicked] = useState<"visitors" | "revenue">("visitors");
  const [at, setAt] = useState<{ day: (typeof DAYS)[number]; hour: number } | null>(null);
  /** Where the Tab key gets into the grid. From there the arrow keys go on, so it isn't 168 stops. */
  const [stop, setStop] = useState<{ day: (typeof DAYS)[number]; hour: number }>({ day: DAYS[0], hour: 0 });
  const sales = canSeeRevenue ? d.hours.payments : null;
  const what = sales && picked === "revenue" ? "revenue" : "visitors";
  const grid = what === "revenue" ? sales! : d.hours.visitors;
  const amount = what === "revenue" ? sales!.revenue : d.hours.visitors.visitors;
  const per = (day: (typeof DAYS)[number], h: number) => (grid.times[day][h] ? amount[day][h] / grid.times[day][h] : 0);
  const max = Math.max(...DAYS.flatMap((day) => HOURS.map((h) => per(day, h))));
  const show = (n: number) => (what === "revenue" ? money(n, d.currency) : n > 0 && n < 10 ? String(Number(n.toFixed(1))) : num(n));
  const imported = !q.filters.length && (meta?.imports ?? []).some((i) => i.date_from <= d.range.toDate && d.range.fromDate <= i.date_to);

  const soFar = what === "revenue" ? sales!.total : d.hours.visitors.people;
  /** All about an hour, after its name. */
  const about = (day: (typeof DAYS)[number], h: number) => {
    const times = grid.times[day][h];
    if (!times) return "not in this period.";
    const n = sales?.payments[day][h] ?? 0;
    return `${show(per(day, h))} ${what === "revenue" ? "on average" : "visitors on average"}, ${show(amount[day][h])} in all${what === "revenue" ? ` from ${num(n, false)} ${n === 1 ? "sale" : "sales"}` : ""}. This hour was in here ${times === 1 ? "once" : `${times} times`}.`;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTableElement>) => {
    const by = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0], Home: [0, -24], End: [0, 24] }[e.key];
    if (!by) return;
    e.preventDefault();
    const row = Math.min(6, Math.max(0, DAYS.indexOf(stop.day) + by[0]));
    const col = Math.min(23, Math.max(0, stop.hour + by[1]));
    e.currentTarget.querySelector<HTMLElement>(`[data-hour="${row}-${col}"]`)?.focus();
  };

  let summary: ReactNode;
  if (!grid.total) summary = what === "revenue" ? "No sales in this period." : "No visitors in this period.";
  else if (grid.missing === "amount")
    summary = `Too early to read a pattern: ${num(soFar, false)} ${what === "revenue" ? (soFar === 1 ? "sale" : "sales") : soFar === 1 ? "visitor" : "visitors"} so far. Wait for about ${what === "revenue" ? 100 : 500}, or pick a longer period.`;
  else if (grid.missing === "days") summary = "Too early to read a pattern: every weekday should be in here at least twice. Pick 2 weeks or more.";
  else {
    const top = busiest(amount, grid.times);
    summary = `${what === "revenue" ? "Most revenue comes" : "Most visitors come"} on ${dayName(top.day)}s, and between ${hour(top.hour)} and ${hour(top.hour + 1)}.`;
  }
  return (
    <>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          When people come{sales ? " and buy" : ""} {loading && <Spinner className="h-3.5 w-3.5" />}
        </h3>
        {sales && (
          <Tabs
            tabs={[
              { value: "visitors", label: "Visitors" },
              { value: "revenue", label: "Revenue" },
            ]}
            value={what}
            onChange={setPicked}
          />
        )}
      </div>
      <p className={cx("mb-3 text-xs", grid.enough ? "text-zinc-500" : "text-amber-700 dark:text-amber-400")}>{summary}</p>
      <table className="w-full table-fixed border-separate border-spacing-px sm:border-spacing-0.5" role="grid" onPointerLeave={() => setAt(null)} onKeyDown={onKeyDown}>
        <caption className="sr-only">
          {what === "revenue" ? "Revenue" : "Visitors"} per weekday and hour, on average, in the timezone {d.range.timezone}. The arrow keys go from hour to hour.
        </caption>
        <thead>
          <tr>
            <td className="w-8 sm:w-10" />
            {HOURS.map((h) => (
              <th key={h} scope="col" className="relative h-4 p-0 text-[10px] font-normal text-zinc-400">
                {/* Every third hour, and on a phone every sixth. */}
                <span aria-hidden className={cx("absolute bottom-0.5 left-0 whitespace-nowrap", h % 6 ? (h % 3 ? "hidden" : "hidden sm:inline") : "")}>
                  {hour(h)}
                </span>
                <span className="sr-only">{hour(h)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {DAYS.map((day, row) => (
            <tr key={day}>
              <th scope="row" className="p-0 text-left text-[11px] font-normal text-zinc-500">
                {dayName(day).slice(0, 3)}
              </th>
              {HOURS.map((h) => {
                const n = per(day, h);
                const here = at?.day === day && at.hour === h;
                return (
                  <td
                    key={h}
                    role="gridcell"
                    data-hour={`${row}-${h}`}
                    tabIndex={stop.day === day && stop.hour === h ? 0 : -1}
                    className={cx("relative h-6 outline-none overflow-hidden rounded-[3px] p-0 sm:h-7", grid.times[day][h] ? "bg-zinc-100 dark:bg-zinc-800" : "bg-transparent", here && "ring-2 ring-zinc-900 dark:ring-white")}
                    onPointerEnter={() => setAt({ day, hour: h })}
                    onClick={() => setAt({ day, hour: h })}
                    onFocus={() => {
                      setStop({ day, hour: h });
                      setAt({ day, hour: h });
                    }}
                    onBlur={() => setAt(null)}
                  >
                    {/* From 0.15 on, so that a little can be told from nothing. */}
                    {n > 0 && <span className={cx("absolute inset-0", what === "revenue" ? "bg-money-500" : "bg-brand-500")} style={{ opacity: 0.15 + 0.85 * (n / max) }} />}
                    <span className="sr-only">{about(day, h)}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 min-h-8 text-xs text-zinc-500 sm:min-h-4" aria-hidden>
        {at ? (
          <>
            <span className="font-medium text-zinc-700 dark:text-zinc-300">
              {dayName(at.day)}, {hour(at.hour)} to {hour(at.hour + 1)}:
            </span>{" "}
            {about(at.day, at.hour)}
          </>
        ) : (
          <>
            Average per hour, in {d.range.timezone.replaceAll("_", " ")} time.{what === "revenue" && " Without renewals, which are charged automatically."}
          </>
        )}
      </p>
      {grid.from_date && grid.from_date > d.range.fromDate && !d.range.limitedFrom && (
        <p className="mt-1 flex items-start gap-1.5 text-xs text-zinc-500">
          <CalendarClock className="mt-px h-3.5 w-3.5 shrink-0" /> Counts from {grid.from_date} on, the day of the first {what === "revenue" ? "sale" : "visit"} that OpenRev has.
        </p>
      )}
      {imported && (
        <p className="mt-1 flex items-start gap-1.5 text-xs text-zinc-500">
          <History className="mt-px h-3.5 w-3.5 shrink-0" /> Imported history isn't in these two: it has no hours, and doesn't say who came back.
        </p>
      )}
      {d.range.limitedFrom && <RangeNote range={d.range} what="With filters, this" />}
    </>
  );
}
