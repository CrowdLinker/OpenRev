/** Small helpers. Text only ever goes in as text: it comes from visitors. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: { class?: string; text?: string; label?: string; [attribute: `data-${string}`]: string } = {}, ...children: (Node | null)[]): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (name === "text") made.textContent = value;
    else made.setAttribute(name === "label" ? "aria-label" : name, value);
  }
  made.append(...children.filter((c): c is Node => !!c));
  return made;
}

export function button(text: string, onClick: () => void, props: { class?: string; label?: string } = {}) {
  const made = el("button", { ...props, text });
  made.type = "button";
  made.addEventListener("click", onClick);
  return made;
}

/** One of several, such as the speed. */
export function choice<T extends string>(label: string, options: { value: T; text: string }[], onPick: (value: T) => void, picked = options[0]?.value) {
  const box = el("div", { class: "choice", label });
  box.setAttribute("role", "group");
  const buttons = options.map(({ value, text }) => {
    const made = button(text, () => pick(value));
    made.setAttribute("aria-pressed", String(value === picked));
    return { value, made };
  });
  const pick = (value: T) => {
    for (const b of buttons) b.made.setAttribute("aria-pressed", String(b.value === value));
    onPick(value);
  };
  box.append(...buttons.map((b) => b.made));
  return box;
}

const SVG = "http://www.w3.org/2000/svg";
export function icon(path: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(SVG, "path");
  shape.setAttribute("d", path);
  svg.append(shape);
  return svg;
}

export const message = (title: string, text = "") => el("div", { class: "message" }, el("h1", { text: title }), text ? el("p", { text }) : null);
