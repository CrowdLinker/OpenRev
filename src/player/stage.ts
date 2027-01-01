/** What holds the recorded page on the screen: it fits at first, two fingers zoom, one moves it, and two taps zoom too. */

export const MOST_ZOOM = 6;

export interface View {
  /** Screen pixels per pixel of the page. */
  scale: number;
  /** How much of `scale` is zoom. */
  zoom: number;
}

/**
 * `fit` says how big the page is at a zoom of 1. The browser scrolls `scroller` itself, so moving feels as everywhere.
 * `onView` draws; it has to give the contents their size, as the place under the fingers is kept after it.
 */
export function zoomable(scroller: HTMLElement, { fit, onView, onTap }: { fit: () => number; onView: (view: View) => void; onTap: (x: number, y: number) => void }) {
  let zoom = 1;
  let scale = 1;
  /** Zooms, and keeps what's at (x, y) of the scroller where it is. */
  const zoomTo = (to: number, x = scroller.clientWidth / 2, y = scroller.clientHeight / 2) => {
    const before = scale;
    zoom = Math.min(MOST_ZOOM, Math.max(1, to));
    scale = fit() * zoom;
    const [left, top] = [((scroller.scrollLeft + x) / before) * scale - x, ((scroller.scrollTop + y) / before) * scale - y];
    onView({ scale, zoom });
    scroller.scrollTo({ left, top, behavior: "instant" });
  };

  const at = (x: number, y: number) => {
    const box = scroller.getBoundingClientRect();
    return [x - box.left, y - box.top] as const;
  };
  let pinch: { apart: number; zoom: number } | null = null;
  const two = (e: TouchEvent) => {
    const [a, b] = [e.touches[0], e.touches[1]];
    return { apart: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)), x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
  };
  let pinched = 0;
  const touch = (e: TouchEvent) => {
    if (e.touches.length !== 2) {
      pinch = null;
      return;
    }
    e.preventDefault();
    pinched = Date.now();
    const now = two(e);
    pinch ??= { apart: now.apart, zoom };
    zoomTo((pinch.zoom * now.apart) / pinch.apart, ...at(now.x, now.y));
  };
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) scroller.addEventListener(type, touch, { passive: false });
  // Safari's own zoom of the whole page.
  scroller.addEventListener("gesturestart", (e) => e.preventDefault());
  // The same with a mouse or a touchpad, for an app on a computer.
  scroller.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomTo(zoom * Math.exp(-e.deltaY / 200), ...at(e.clientX, e.clientY));
    },
    { passive: false },
  );

  let last = { time: 0, x: 0, y: 0 };
  let waiting: ReturnType<typeof setTimeout> | undefined;
  scroller.addEventListener("click", (e) => {
    if (Date.now() - pinched < 400) return;
    const [x, y] = at(e.clientX, e.clientY);
    const twice = e.timeStamp - last.time < 300 && Math.hypot(x - last.x, y - last.y) < 40;
    last = { time: twice ? 0 : e.timeStamp, x, y };
    clearTimeout(waiting);
    if (twice) zoomTo(zoom > 1 ? 1 : 2.5, x, y);
    else waiting = setTimeout(() => onTap(x, y), 300);
  });

  new ResizeObserver(() => zoomTo(zoom)).observe(scroller);
  return { refit: () => zoomTo(zoom), view: (): View => ({ scale, zoom }) };
}
