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
 * `sheet` is what it scrolls: the whole page. `onView` draws; it has to give both their size, as the place under the
 * fingers is kept after it. `area` is where the fingers may be. `onTap` hears where on the page, in its own pixels.
 */
export function zoomable(scroller: HTMLElement, sheet: HTMLElement, { area = scroller, fit, onView, onTap }: { area?: HTMLElement; fit: () => number; onView: (view: View) => void; onTap: (x: number, y: number) => void }) {
  let zoom = 1;
  let scale = 1;
  /** Where a point of the screen is on the page. */
  const at = (x: number, y: number) => {
    const box = sheet.getBoundingClientRect();
    return [(x - box.left) / scale, (y - box.top) / scale] as const;
  };
  /** Zooms, and keeps what's at (x, y) of the screen where it is. */
  const zoomTo = (to: number, x: number, y: number) => {
    const [left, top] = at(x, y);
    zoom = Math.min(MOST_ZOOM, Math.max(1, to));
    scale = fit() * zoom;
    onView({ scale, zoom });
    // The page and what it's in may have another place now.
    const box = sheet.getBoundingClientRect();
    scroller.scrollBy({ left: box.left + left * scale - x, top: box.top + top * scale - y, behavior: "instant" });
  };
  /** The same zoom on a screen of another size: what's at the top stays there. */
  const refit = () => {
    const before = { scale, left: scroller.scrollLeft, top: scroller.scrollTop };
    scale = fit() * zoom;
    onView({ scale, zoom });
    scroller.scrollTo({ left: (before.left / before.scale) * scale, top: (before.top / before.scale) * scale, behavior: "instant" });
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
    zoomTo((pinch.zoom * now.apart) / pinch.apart, now.x, now.y);
  };
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) area.addEventListener(type, touch, { passive: false });
  // Safari's own zoom of the whole page.
  area.addEventListener("gesturestart", (e) => e.preventDefault());
  // The same with a mouse or a touchpad, for an app on a computer.
  area.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomTo(zoom * Math.exp(-e.deltaY / 200), e.clientX, e.clientY);
    },
    { passive: false },
  );

  let last = { time: 0, x: 0, y: 0 };
  let waiting: ReturnType<typeof setTimeout> | undefined;
  area.addEventListener("click", (e) => {
    if (Date.now() - pinched < 400) return;
    const [x, y] = [e.clientX, e.clientY];
    const twice = e.timeStamp - last.time < 300 && Math.hypot(x - last.x, y - last.y) < 40;
    last = { time: twice ? 0 : e.timeStamp, x, y };
    clearTimeout(waiting);
    if (twice) zoomTo(zoom > 1 ? 1 : 2.5, x, y);
    else waiting = setTimeout(() => onTap(...at(x, y)), 300);
  });

  new ResizeObserver(refit).observe(area);
  return { refit, view: (): View => ({ scale, zoom }) };
}
