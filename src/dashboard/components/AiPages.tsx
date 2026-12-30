import { useState } from "react";
import { useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { money, num } from "../lib/format";
import { toSearch, useDashQuery } from "../lib/query";
import { Card, cx, Empty, ErrorBox, Spinner, Tabs } from "./ui";

interface AiPageRow {
  path: string;
  reads: number;
  ai_training: number;
  ai_search: number;
  ai_user: number;
  visitors: number;
  customers?: number;
  revenue?: number;
}
interface AiPagesResponse {
  currency: string;
  rows: AiPageRow[];
  total: number;
  from: string | null;
}
type Sort = Exclude<keyof AiPageRow, "path">;

const PAGE = 50;
const MOST = 500;

/** One row per page: how often AI read it, who came from AI assistants, how many of them bought, and the revenue. */
export function AiPages({ reads, editor }: { reads: boolean; editor: boolean }) {
  const { statsBase, meta, canSeeRevenue } = useSite();
  const [q] = useDashQuery();
  const [picked, setSort] = useState<Sort>(reads ? "reads" : "visitors");
  const [show, setShow] = useState<"all" | "unvisited">("all");
  const [limit, setLimit] = useState(PAGE);
  const sort = canSeeRevenue || (picked !== "customers" && picked !== "revenue") ? picked : "reads";
  const { data, error, loading } = useApi<AiPagesResponse>(
    `${statsBase}/crawlers/pages?${toSearch(q, { page_sort: sort, unvisited: reads && show === "unvisited" ? "1" : undefined, limit: String(limit) })}`,
  );

  const cols: { key: Sort; label: string; help: string; money?: boolean; wide?: boolean }[] = [
    ...(reads
      ? [
          { key: "reads" as const, label: "AI reads", help: "How often AI crawlers and assistants requested the page" },
          { key: "ai_training" as const, label: "Training", help: "Of these, by crawlers that collect pages to train AI models", wide: true },
          { key: "ai_search" as const, label: "AI search", help: "Of these, by crawlers that index pages for AI answers", wide: true },
          { key: "ai_user" as const, label: "For a person", help: "Of these, by an assistant because someone asked about the page", wide: true },
        ]
      : []),
    { key: "visitors", label: "Visitors", help: "People who came from an AI assistant and started their visit on this page. Clicks on ads there don't count" },
    ...(canSeeRevenue
      ? [
          { key: "customers" as const, label: "Buyers", help: "How many of these visitors bought for the first time" },
          { key: "revenue" as const, label: "Revenue", help: "What the visits from AI to this page brought in", money: true },
        ]
      : []),
  ];
  const value = (r: AiPageRow, c: (typeof cols)[number]) => (c.money ? money(r[c.key] ?? 0, data?.currency) : num(r[c.key] ?? 0, false));

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">What AI reads, and what it brings you</h3>
          <p className="text-xs text-zinc-500">
            {reads ? "Each row is a page: how often AI read it, how many visitors AI assistants sent to it" : "Each row is a page: how many visitors AI assistants sent to it"}
            {canSeeRevenue ? ", how many of them bought, and the revenue." : "."}
          </p>
        </div>
        {reads && (
          <Tabs
            tabs={[
              { value: "all", label: "All pages" },
              { value: "unvisited", label: "Read, no visitors" },
            ]}
            value={show}
            onChange={(v) => {
              setShow(v);
              setLimit(PAGE);
            }}
          />
        )}
      </div>
      {!reads && (
        <p className="mt-2 text-xs text-zinc-500">
          {meta?.crawlers
            ? "Your server reported no crawler requests in this period, so how often AI read each page isn't here."
            : `How often AI reads each page isn't known yet, because crawlers don't run the tracking script. ${editor ? "Add a few lines to your server to see it: open the setup below." : "An admin of this website can set it up on this page."}`}
        </p>
      )}
      <div className="mt-3">
        {error ? (
          <ErrorBox error={error} />
        ) : !data ? (
          <Spinner />
        ) : !data.rows.length ? (
          <Empty title={show === "unvisited" ? "AI sent visitors to every page it read" : "No pages in this period"} />
        ) : (
          <div className={cx("overflow-x-auto transition-opacity", loading && "opacity-60")}>
            <table className="w-full text-sm [&_td+td]:pl-4 [&_th+th]:pl-4">
              <thead className="text-xs whitespace-nowrap text-zinc-500">
                <tr>
                  <th className="hidden pb-2 text-left font-medium sm:table-cell">Page</th>
                  {cols.map((c) => (
                    <th key={c.key} className={cx("pb-2 text-right font-medium", c.wide && "hidden lg:table-cell")} aria-sort={sort === c.key ? "descending" : undefined}>
                      <button className={cx("hover:text-zinc-900 dark:hover:text-zinc-100", sort === c.key && "text-zinc-900 dark:text-zinc-100")} title={`${c.help}. Click to sort`} onClick={() => setSort(c.key)}>
                        {c.label}
                        {sort === c.key ? " ↓" : ""}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              {data.rows.map((r) => (
                <tbody key={r.path} className="border-t border-zinc-100 dark:border-zinc-800">
                  {/* On a phone, the page has a line of its own above its numbers. */}
                  <tr className="sm:hidden">
                    <td colSpan={cols.length} className="max-w-0 truncate pt-2 font-medium" title={r.path}>
                      {r.path}
                    </td>
                  </tr>
                  <tr>
                    <td className="hidden max-w-0 truncate py-2 sm:table-cell sm:w-2/5" title={r.path}>
                      {r.path}
                    </td>
                    {cols.map((c) => (
                      <td key={c.key} className={cx("pt-0.5 pb-2 text-right whitespace-nowrap tabular sm:pt-2", c.wide && "hidden text-zinc-500 lg:table-cell", c.money && "font-medium", !r[c.key] && "text-zinc-400 dark:text-zinc-600")}>
                        {value(r, c)}
                      </td>
                    ))}
                  </tr>
                </tbody>
              ))}
            </table>
          </div>
        )}
      </div>
      {data && data.total > data.rows.length && (
        <div className="mt-2 flex items-center gap-3 text-xs text-zinc-500">
          <span>
            {num(data.rows.length, false)} of {num(data.total, false)} pages
          </span>
          {limit < MOST && (
            <button className="font-medium text-brand-600 hover:underline" onClick={() => setLimit(MOST)}>
              Show more
            </button>
          )}
        </div>
      )}
      {data?.from && <p className="mt-2 text-xs text-zinc-500">This table starts on {data.from}. Of the days before, only daily totals are used, and those don't say which page a visitor from AI started on.</p>}
    </Card>
  );
}
