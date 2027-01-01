/** The colours of a form's card. The server works them out (services/form-answers.ts), so that the file on the website doesn't have to. */

type Rgb = number[];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (c: Rgb) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const light = (c: Rgb) => {
  const [r, g, b] = c.map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
};
export const contrast = (a: string, b: string) => Math.max(light(rgb(a)), light(rgb(b))) / Math.min(light(rgb(a)), light(rgb(b)));

/** What the card is painted with. The same as in form-view.ts. */
export const CARDS = { light: "#ffffff", dark: "#1c1c1f" };

/** The owner's colour, changed as little as it takes to be told from the card. */
function seen(color: string, card: string, enough: number): string {
  let out = color;
  const to = contrast(card, "#000000") > contrast(card, "#ffffff") ? 0 : 255;
  while (contrast(out, card) < enough) out = hex(rgb(out).map((v) => (to ? Math.min(255, Math.ceil(v + (to - v) * 0.1)) : Math.floor(v * 0.9))));
  return out;
}

/** For lines and signs, for areas, and to write on those. A thin line needs more contrast than a button with a word on it. */
function on(color: string, card: string): [string, string, string] {
  const area = seen(color, card, 1.4);
  // Where neither white nor nearly black can be read, black can.
  return [seen(color, card, 3), area, ["#ffffff", "#111111"].find((ink) => contrast(area, ink) >= 4.5) ?? "#000000"];
}

export type Paint = { light: [string, string, string]; dark: [string, string, string] };
export const paint = (color: string): Paint => ({ light: on(color, CARDS.light), dark: on(color, CARDS.dark) });
