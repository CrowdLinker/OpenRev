/** Finds the places of a heatmap (src/tracker/heatmap.ts) on the picture of a page. */

export interface Place {
  kind: string;
  target: string;
  all: number;
  /** Left out for people who can't see revenue. */
  buyers?: number;
}
export type Who = "all" | "buyers" | "others";
export const amount = (p: { all: number; buyers?: number }, who: Who) => (who === "all" ? p.all : who === "buyers" ? (p.buyers ?? 0) : p.all - (p.buyers ?? 0));

export interface Spot {
  target: string;
  /** On the page, in its own pixels. */
  x: number;
  y: number;
  label: string;
  n: number;
}

/** The reader of recordings turns some elements into empty boxes and notes what they were. */
const nameOf = (el: Element) => (el.getAttribute("data-was") ?? el.localName).toLowerCase();

/** The element a place names, without giving the text of the place to the browser as a selector. */
export function elementAt(doc: Document, target: string): Element | null {
  const [start, ...steps] = target.slice(0, target.lastIndexOf("@")).split(">");
  let el: Element | null = start === "body" ? doc.body : doc.getElementById(start.slice(1));
  for (const step of steps) {
    const [, name, nth] = /^([a-z][a-z0-9-]*):nth-of-type\((\d+)\)$/.exec(step) ?? [];
    let left = Number(nth);
    el = (name && el && [...el.children].find((child) => nameOf(child) === name && --left === 0)) || null;
  }
  return el;
}

/** What to call an element: its text, as hidden as in the picture. */
export function labelOf(el: Element): string {
  const text = [el.textContent, el.getAttribute("aria-label"), el.getAttribute("alt"), el.getAttribute("placeholder")].map((t) => (t ?? "").replace(/\s+/g, " ").trim()).find(Boolean);
  const name = `<${nameOf(el)}>`;
  return !text ? name : text.length > 48 ? `${text.slice(0, 48)}…` : text;
}

/** Where the places are on the picture, and how many clicks weren't found on it: the page changed, or it's in a menu. */
export function spotsOf(doc: Document, places: Place[], kind: string, who: Who): { spots: Spot[]; elsewhere: number } {
  const spots: Spot[] = [];
  let elsewhere = 0;
  const view = doc.defaultView;
  for (const place of places) {
    const n = place.kind === kind ? amount(place, who) : 0;
    if (!n) continue;
    const [, x, y, cols, rows] = (/@(\d)\.(\d)\/(\d)\.(\d)$/.exec(place.target) ?? []).map(Number);
    const el = cols ? elementAt(doc, place.target) : null;
    const box = el?.getBoundingClientRect();
    if (!el || !box || !box.width || !box.height) {
      elsewhere += n;
      continue;
    }
    spots.push({ target: place.target, x: box.left + (view?.scrollX ?? 0) + ((x + 0.5) / cols) * box.width, y: box.top + (view?.scrollY ?? 0) + ((y + 0.5) / rows) * box.height, label: labelOf(el), n });
  }
  return { spots, elsewhere };
}

/** One row per element, with the place on it that has the most. `places` have the most first. */
export function byElement(places: Place[], who: Who): { target: string; n: number }[] {
  const rows = new Map<string, { target: string; n: number }>();
  for (const p of places) {
    const element = p.target.slice(0, p.target.lastIndexOf("@"));
    const row = rows.get(element);
    if (row) row.n += amount(p, who);
    else rows.set(element, { target: p.target, n: amount(p, who) });
  }
  return [...rows.values()].sort((a, b) => b.n - a.n);
}

/** The share that saw each tenth of the page, from how far each page view got. */
export function reached(depth: Place[], who: Who): number[] {
  const ended = Array.from({ length: 10 }, (_, i) => depth.filter((d) => Number(d.target) === i + 1).reduce((sum, d) => sum + amount(d, who), 0));
  const all = ended.reduce((a, b) => a + b, 0);
  let left = all;
  return ended.map((n) => {
    const share = all ? left / all : 0;
    left -= n;
    return share;
  });
}

/** One hue, light to dark. Alpha grows with it, so that the page shows through. */
const LIGHT = [255, 190, 120];
const DARK = [178, 24, 0];
export const heatColor = (share: number) => LIGHT.map((c, i) => Math.round(c + (DARK[i] - c) * share)) as [number, number, number];

export function drawSpots(canvas: HTMLCanvasElement, spots: Spot[], at: { x: number; y: number }, width: number, height: number, scale: number, selected: string | null) {
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  g.clearRect(0, 0, canvas.width, canvas.height);
  if (!spots.length || !canvas.width || !canvas.height) return;
  const max = Math.max(...spots.map((s) => s.n));
  const radius = Math.max(12, 26 * scale);
  for (const s of spots) {
    const [x, y] = [(s.x - at.x) * scale, (s.y - at.y) * scale];
    if (x < -radius || y < -radius || x > width * scale + radius || y > height * scale + radius) continue;
    const blob = g.createRadialGradient(x, y, 0, x, y, radius);
    blob.addColorStop(0, `rgba(0,0,0,${0.25 + 0.75 * (s.n / max)})`);
    blob.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = blob;
    g.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }
  const image = g.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 3; i < image.data.length; i += 4) {
    const a = image.data[i];
    if (!a) continue;
    const [r, gr, b] = heatColor(a / 255);
    image.data[i - 3] = r;
    image.data[i - 2] = gr;
    image.data[i - 1] = b;
    image.data[i] = Math.min(225, 40 + a);
  }
  g.putImageData(image, 0, 0);
  const picked = spots.find((s) => s.target === selected);
  if (!picked) return;
  g.beginPath();
  g.arc((picked.x - at.x) * scale, (picked.y - at.y) * scale, radius, 0, Math.PI * 2);
  g.lineWidth = 5;
  g.strokeStyle = "#fff";
  g.stroke();
  g.lineWidth = 2;
  g.strokeStyle = "#18181b";
  g.stroke();
}
