import { Replayer } from "@rrweb/replay";
import "@rrweb/replay/dist/style.css";
import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { url } from "../lib/base";
import { noticeClosedLink, shareHeaders } from "../lib/share-key";
import { num, pct } from "../lib/format";
import { bodyOf, drawSpots, heatColor, reached, rootOf, spotsOf, type Place, type Spot, type Who } from "../lib/heat";
import { readPart, toPlayable, type Playable } from "../lib/recording";
import { cx, Empty } from "./ui";

export interface Found {
  spots: Spot[];
  elsewhere: number;
}

/**
 * A page's picture with a heatmap over it. The picture is made like a recording's (lib/recording.ts): everything in it
 * is hostile, and it's drawn in a frame that runs nothing. Loaded only on the heatmaps page.
 * `onSpots` hears which places are on it, or null as long as it can't be shown. `wait` is there until then.
 */
export default function HeatPicture({ src, places, depth, map, who, selected, onSpots, wait }: { src: string; places: Place[]; depth: Place[]; map: string; who: Who; selected: string | null; onSpots: (found: Found | null) => void; wait: ReactNode }) {
  const [page, setPage] = useState<Playable | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const stop = new AbortController();
    setPage(null);
    onSpots(null);
    setError("");
    (async () => {
      const res = await fetch(url(src), { headers: shareHeaders(src), credentials: "same-origin", signal: stop.signal });
      if (!res.ok) noticeClosedLink(src, res.status, await res.json().catch(() => null));
      const part = res.ok ? await readPart(new Uint8Array(await res.arrayBuffer())) : null;
      const playable = part && toPlayable([part]);
      if (stop.signal.aborted) return;
      if (playable && playable.events.length > 1) setPage({ ...playable, events: playable.events.slice(0, 2) });
      else setError("The next visit to this page makes a new one.");
    })().catch((err) => !stop.signal.aborted && setError((err as Error).message));
    return () => stop.abort();
  }, [src, onSpots]);
  if (error) return <Broken>{error}</Broken>;
  return page ? (
    <Guard key={src} onFail={() => onSpots(null)}>
      <Picture {...{ page, places, depth, map, who, selected, onSpots }} />
    </Guard>
  ) : (
    wait
  );
}

const Broken = ({ children }: { children?: ReactNode }) => <Empty title="The picture of this page couldn't be shown">{children ?? "The list has the numbers. Delete the picture to get a new one."}</Empty>;

/** A picture is made by a visitor's browser, so anything can be in it. It mustn't take the page around it down. */
class Guard extends Component<{ children: ReactNode; onFail: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  componentDidCatch() {
    this.props.onFail();
  }
  render() {
    return this.state.failed ? <Broken /> : this.props.children;
  }
}

/** The size of the screen the picture was made on: the player says it too, but only once it has started. */
function screenOf(page: Playable): { width: number; height: number } {
  for (const e of page.events) {
    const { width, height } = (e.data ?? {}) as { width?: unknown; height?: unknown };
    if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) return { width, height };
  }
  return { width: 1280, height: 800 };
}

function Picture({ page, places, depth, map, who, selected, onSpots }: { page: Playable; places: Place[]; depth: Place[]; map: string; who: Who; selected: string | null; onSpots: (found: Found | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [size, setSize] = useState(() => screenOf(page));
  const [scale, setScale] = useState(0);
  const [tall, setTall] = useState(800);
  const [spots, setSpots] = useState<Spot[]>([]);
  const [top, setTop] = useState(0);
  const [hover, setHover] = useState<Spot | null>(null);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    // Pictures come from the website. Its server needn't learn where this dashboard is.
    const referrer = document.createElement("meta");
    referrer.name = "referrer";
    referrer.content = "no-referrer";
    document.head.append(referrer);
    const quiet = () => {};
    const replayer = new Replayer(page.events.map((e) => ({ ...e, timestamp: e.timestamp + 1 })) as never, {
      root: root.current!,
      UNSAFE_replayCanvas: false,
      triggerFocus: false,
      mouseTail: false,
      showWarning: false,
      logger: { log: quiet, warn: quiet },
    });
    frame.current = replayer.iframe;
    replayer.iframe.title = "The page";
    replayer.iframe.tabIndex = -1;
    replayer.iframe.setAttribute("aria-hidden", "true");
    replayer.iframe.inert = true;
    replayer.on("resize", (d) => setSize(d as { width: number; height: number }));
    replayer.pause(1);
    return () => {
      frame.current = null;
      replayer.destroy();
      referrer.remove();
    };
  }, [page]);

  useLayoutEffect(() => {
    const el = box.current!;
    const fit = () => setScale(Math.min(1, el.clientWidth / size.width, Math.max(320, window.innerHeight * 0.72) / Math.min(size.height, size.width * 1.6)));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    window.addEventListener("resize", fit);
    return () => {
      watch.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [size]);

  // Styles, fonts and pictures come in after the page: places move until they're there.
  const find = useCallback(() => {
    const doc = frame.current?.contentDocument;
    const body = doc && bodyOf(doc);
    if (!doc || !body) return;
    try {
      setTall(Math.min(50_000, Math.max(size.height, rootOf(doc)?.scrollHeight ?? 0, body.scrollHeight)));
      const found = spotsOf(doc, places, map, who);
      setSpots(found.spots);
      onSpots(found);
    } catch {
      setBroken(true);
    }
  }, [places, map, who, size, onSpots]);
  useEffect(() => {
    find();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const again = () => {
      clearTimeout(soon);
      soon = setTimeout(find, 100);
    };
    // "load" doesn't bubble. The player opens the frame's document anew when it starts, so it's asked again a little later.
    const listen = () => frame.current?.contentDocument?.addEventListener("load", again, true);
    listen();
    const timers = [100, 500, 1500, 4000].map((ms) =>
      setTimeout(() => {
        listen();
        find();
      }, ms),
    );
    // Parts that stay in place while the page scrolls have moved on it.
    const el = scroller.current;
    el?.addEventListener("scroll", again, { passive: true });
    return () => {
      timers.forEach(clearTimeout);
      clearTimeout(soon);
      frame.current?.contentDocument?.removeEventListener("load", again, true);
      el?.removeEventListener("scroll", again);
    };
  }, [find]);

  const height = Math.round(size.height * scale);
  const width = Math.round(size.width * scale);
  useEffect(() => {
    if (!scale) return;
    const el = scroller.current!;
    const move = () => {
      frame.current?.contentWindow?.scrollTo({ top: el.scrollTop / scale, behavior: "instant" });
      setTop(el.scrollTop / scale);
      setHover(null);
    };
    move();
    el.addEventListener("scroll", move, { passive: true });
    return () => el.removeEventListener("scroll", move);
  }, [scale, tall]);

  const drawn = map === "scroll" ? null : spots;
  useEffect(() => {
    if (canvas.current && drawn) drawSpots(canvas.current, drawn, { x: 0, y: top }, size.width, size.height, scale, selected);
  }, [drawn, top, size, scale, selected]);
  useEffect(() => {
    const spot = selected ? spots.find((s) => s.target === selected) : null;
    if (spot) scroller.current?.scrollTo({ top: (spot.y - size.height / 2) * scale, behavior: "smooth" });
    // Only when another one is picked, not when places are found anew.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const near = (e: MouseEvent) => {
    const at = e.currentTarget.getBoundingClientRect();
    const [x, y] = [(e.clientX - at.left) / scale, (e.clientY - at.top) / scale + top];
    const close = spots.map((s) => ({ s, d: Math.hypot(s.x - x, s.y - y) })).filter(({ d }) => d * scale < 24);
    setHover(close.sort((a, b) => a.d - b.d)[0]?.s ?? null);
  };
  const share = reached(depth, who);
  if (broken) throw new Error("This picture can't be measured");

  return (
    <div ref={box} className="flex justify-center">
      <div ref={scroller} tabIndex={0} role="group" aria-label="The page with the heatmap. The list has the same numbers." className="scrollbar-thin overflow-y-auto overflow-x-hidden rounded-lg border border-zinc-200 bg-white dark:border-zinc-700" style={{ width: width + 2, height: height + 2 }}>
        <div style={{ height: tall * scale }}>
          <div className="sticky top-0 overflow-hidden" style={{ width, height }} onMouseMove={drawn ? near : undefined} onMouseLeave={() => setHover(null)}>
            <div ref={root} className="[&_.replayer-mouse]:hidden" style={{ width: size.width, height: size.height, transform: `scale(${scale})`, transformOrigin: "0 0" }} />
            {/* A little dimmed, so that the colours stand out from the page's own. */}
            <div className="absolute inset-0 bg-white/40" />
            {drawn ? (
              <canvas ref={canvas} width={width} height={height} className="absolute inset-0" />
            ) : (
              share.map((s, i) => (
                <div
                  key={i}
                  className={cx("absolute inset-x-0", pct(s) !== pct(share[i - 1] ?? -1) && "border-t border-dashed border-zinc-700/60")}
                  style={{ top: ((tall / 10) * i - top) * scale, height: (tall / 10) * scale, background: `rgba(${heatColor(s).join(",")},${0.05 + 0.35 * s})` }}
                >
                  {/* Only where it changes. */}
                  {pct(s) !== pct(share[i - 1] ?? -1) && <span className="ml-2 mt-1 inline-block rounded bg-white px-1.5 py-0.5 text-xs font-medium text-zinc-900 shadow">{pct(s)} saw this</span>}
                </div>
              ))
            )}
            {hover && (
              <div className="pointer-events-none absolute z-10 max-w-60 rounded-md bg-zinc-900 px-2 py-1 text-xs text-white shadow-lg" style={{ left: Math.max(4, Math.min(width - 200, hover.x * scale + 14)), top: Math.max(4, (hover.y - top) * scale - 34) }}>
                <b>{num(hover.n, false)}</b> · {hover.label}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
