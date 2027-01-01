import { ChevronDown, Ellipsis, type LucideIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { fitTabs } from "../lib/fit-tabs";
import { cx, Dropdown, menuItemLook } from "./ui";

export interface NavTab {
  href: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  /** Loads the page anew, from this address. */
  reload?: string;
  /** Always in sight, at the end of the row. */
  pinned?: boolean;
}

/** The arrow after the name of a page in "More", with its gap. */
const ARROW = 20;

const look = (active: boolean) =>
  cx(
    "-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium whitespace-nowrap transition",
    active ? "border-brand-600 text-zinc-900 dark:text-white" : "border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200",
  );

function TabLink({ tab, className, onClick, children }: { tab: NavTab; className: string; onClick?: () => void; children: ReactNode }) {
  const props = { className, onClick, "data-tab": tab.href, "aria-current": tab.active ? ("page" as const) : undefined };
  return tab.reload ? (
    <a href={tab.reload} {...props}>
      {children}
    </a>
  ) : (
    <Link href={tab.href} {...props}>
      {children}
    </Link>
  );
}

/**
 * The tabs of a website. Those that don't fit are in "More", except on a phone, where the row scrolls. The ones in
 * "More" stay in the row unseen, as their widths are needed when the window grows.
 */
export function NavTabs({ tabs }: { tabs: NavTab[] }) {
  const nav = useRef<HTMLElement>(null);
  const row = tabs.filter((t) => !t.pinned);
  const pinned = tabs.filter((t) => t.pinned);
  const [fits, setFits] = useState(row.length);
  const names = tabs.map((t) => t.href).join(" ");
  // Before the browser paints, so nothing moves.
  useLayoutEffect(() => {
    const el = nav.current!;
    const inRow = [...el.querySelectorAll<HTMLElement>("[data-row] > [data-tab]")];
    const ends = [...el.querySelectorAll<HTMLElement>("[data-pinned]")];
    const phone = window.matchMedia("(width < 40rem)");
    const width = (tab: HTMLElement) => tab.getBoundingClientRect().width;
    const measure = () => {
      const widths = inRow.map(width);
      // Wide enough for any page's name, so that the tabs are the same ones on every page.
      const more = Math.max(...widths, 0) + ARROW;
      setFits(phone.matches ? widths.length : fitTabs(widths, el.clientWidth, more, ends.reduce((sum, tab) => sum + width(tab), 0)));
    };
    measure();
    const watch = new ResizeObserver(measure);
    for (const each of [el, ...inRow, ...ends]) watch.observe(each);
    return () => watch.disconnect();
  }, [names]);

  // On a phone, the row begins at the open tab. Only the row moves, and only when that tab isn't in sight already.
  const active = row.find((t) => t.active)?.href;
  useLayoutEffect(() => {
    const el = nav.current!;
    const tab = el.querySelector<HTMLElement>('[data-row] > [aria-current="page"]');
    if (!tab) return;
    const [all, own] = [el.getBoundingClientRect(), tab.getBoundingClientRect()];
    // Settings stays at the end, over the others.
    const end = el.querySelector("[data-pinned]")?.getBoundingClientRect().left ?? all.right;
    if (own.left < all.left || own.right > end) el.scrollLeft += (own.left + own.right - all.left - end) / 2;
  }, [active, fits, names]);

  const more = row.slice(fits);
  const current = more.find((t) => t.active);
  const CurrentIcon = current?.icon ?? Ellipsis;
  return (
    <nav ref={nav} className="print:hidden scrollbar-thin relative -mx-1 mb-5 flex gap-1 border-b border-zinc-200 max-sm:overflow-x-auto dark:border-zinc-800">
      <div data-row className="contents">
        {row.map((tab, i) => (
          <TabLink key={tab.href} tab={tab} className={cx(look(tab.active), i >= fits && "invisible absolute top-0 left-0")}>
            <tab.icon className="h-4 w-4" />
            {tab.label}
          </TabLink>
        ))}
      </div>
      {more.length > 0 && (
        <Dropdown
          align="right"
          button={(open) => (
            <button type="button" className={cx(look(!!current), "cursor-pointer")} aria-expanded={open} aria-label={current ? `More: ${current.label}` : undefined}>
              <CurrentIcon className="h-4 w-4" />
              {current?.label ?? "More"}
              <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
            </button>
          )}
        >
          {(close) =>
            more.map((tab) => (
              <TabLink key={tab.href} tab={tab} onClick={close} className={menuItemLook(tab.active)}>
                <tab.icon className="h-4 w-4 text-zinc-400" />
                {tab.label}
              </TabLink>
            ))
          }
        </Dropdown>
      )}
      {/* On a phone only its icon, which stays at the edge while the others scroll by. */}
      {pinned.map((tab) => (
        <div key={tab.href} data-pinned className="sticky right-0 -mb-px flex shrink-0 max-sm:border-l max-sm:border-zinc-200 max-sm:bg-zinc-50 max-sm:dark:border-zinc-800 max-sm:dark:bg-zinc-950">
          <TabLink tab={tab} className={cx(look(tab.active), "mb-0")}>
            <tab.icon className="h-4 w-4" />
            <span className="max-sm:sr-only">{tab.label}</span>
          </TabLink>
        </div>
      ))}
    </nav>
  );
}
