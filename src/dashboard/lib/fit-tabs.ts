/** Space between two tabs, in pixels: `gap-1`. */
export const TAB_GAP = 4;

/**
 * How many tabs fit into a row, from the first on. All of them, or as many as leave room for "More" (`more`, in pixels)
 * and for what's always there (`pinned`, 0: nothing).
 */
export function fitTabs(widths: number[], room: number, more: number, pinned: number): number {
  const last = pinned ? pinned + TAB_GAP : 0;
  const all = widths.reduce((sum, w) => sum + w + TAB_GAP, -TAB_GAP);
  if (all + last <= room) return widths.length;
  let left = room - last - more;
  let n = 0;
  while (n < widths.length && widths[n] + TAB_GAP <= left) left -= widths[n++] + TAB_GAP;
  return n;
}
