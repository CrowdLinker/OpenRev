import { num, pct } from "../dashboard/lib/format";
import { bodyOf, byElement, drawSpots, heatColor, reached, rootOf, spotsOf, type Place, type Spot, type Who } from "../dashboard/lib/heat";
import { readPart, toPlayable, type PlayEvent } from "../dashboard/lib/recording";
import { button, choice, el, message } from "./dom";
import { recordedPage } from "./page";
import { zoomable } from "./stage";

/** What GET /api/v1/heatmaps/page answers. */
export interface HeatmapData {
  page_views: { all: number; buyers?: number };
  few: boolean;
  places: Place[];
  depth: Place[];
  picture: { id: string } | null;
}

const MAPS = [
  { value: "click", text: "Clicks", none: "Nobody clicked on this page in this time." },
  { value: "scroll", text: "Scrolling", none: "" },
  { value: "rage", text: "Rage clicks", none: "Nobody clicked in anger: three quick clicks in one place." },
  { value: "dead", text: "Dead clicks", none: "Every click on a button or link did something." },
] as const;
const ROWS = 30;

/** The size of the screen the picture was made on. */
function screenOf(events: PlayEvent[]) {
  for (const { data } of events) {
    const { width, height } = data as { width?: unknown; height?: unknown };
    if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) return { width, height };
  }
  return { width: 390, height: 700 };
}

export async function showHeatmap(main: HTMLElement, data: HeatmapData, file: (name: string) => Promise<Uint8Array | null>) {
  const views = data.page_views.all;
  if (!data.picture) {
    main.replaceChildren(views ? message("No picture of this page yet", "The next visit to this page makes one.") : message("Nothing measured here", "Choose another device, page or time."));
    return () => {};
  }
  main.replaceChildren(message("Loading…"));
  const bytes = await file("picture");
  const part = bytes && (await readPart(bytes));
  const events = part ? toPlayable([part]).events.slice(0, 2) : [];
  if (events.length < 2) {
    main.replaceChildren(bytes ? message("The picture of this page couldn't be shown", "The next visit to this page makes a new one.") : message("The picture couldn't be loaded", "Go back and open it again."));
    return () => {};
  }
  try {
    stage(main, data, events);
  } catch {
    // Made by a visitor's browser, so anything can be in it.
    main.replaceChildren(message("The picture of this page couldn't be shown"));
  }
  return () => {};
}

function stage(main: HTMLElement, { page_views: views, few, places, depth }: HeatmapData, events: PlayEvent[]) {
  const buyers = typeof views.buyers === "number";
  const size = screenOf(events);
  let map: (typeof MAPS)[number]["value"] = "click";
  let who: Who = "all";
  let tall = size.height;
  /** What's at the top of the screen, in the page's own pixels. */
  let top = 0;
  let spots: Spot[] = [];
  let elsewhere = 0;
  let selected: string | null = null;
  /** What the list shows. */
  let listed = "";

  const root = el("div", { class: "page" });
  const canvas = el("canvas");
  const bands = el("div", { class: "bands" });
  const layer = el("div", { class: "layer" }, canvas, bands);
  const held = el("div", { class: "held" }, root, layer);
  const sheet = el("div", { class: "sheet" }, held);
  const scroller = el("div", { class: "stage" }, sheet);
  const room = el("div", { class: "room" }, scroller);
  const tip = el("p", { class: "tip" });
  tip.setAttribute("role", "status");
  const list = el("ol", { class: "list" });
  const listButton = button("", () => open(!!list.hidden), { class: "wide" });
  const open = (yes: boolean) => {
    list.hidden = !yes;
    listButton.setAttribute("aria-expanded", String(yes));
  };
  const show = () => {
    selected = null;
    find();
  };
  main.replaceChildren(
    ...(few ? [el("p", { class: "note", text: `Only ${num(views.all, false)} page views so far: don't conclude much from it.` })] : []),
    room,
    el(
      "div",
      { class: "controls" },
      tip,
      choice("What to show", [...MAPS], (value) => {
        map = value;
        show();
      }),
      el(
        "div",
        { class: "row" },
        buyers
          ? choice("Who", [{ value: "all", text: "Everyone" }, { value: "buyers", text: "Buyers" }], (value) => {
              who = value as Who;
              show();
            })
          : null,
        listButton,
      ),
    ),
    list,
  );
  open(false);

  const player = recordedPage(events, root);
  const doc = () => player.iframe.contentDocument;
  const zoom = zoomable(scroller, sheet, {
    area: room,
    // As wide as the screen. But a phone's page on a tablet isn't larger than needed to see a whole screen of it.
    fit: () => Math.max(0.01, Math.min(room.clientWidth / size.width, Math.max(1.25, room.clientHeight / size.height))),
    onView: ({ scale }) => {
      // The frame is as high as the screen it was recorded on. Made higher, the page would be another one: many have
      // parts that are as high as the screen. So what's seen of it isn't higher either.
      scroller.style.height = `${Math.min(room.clientHeight, Math.floor(size.height * scale))}px`;
      Object.assign(sheet.style, { width: `${size.width * scale}px`, height: `${tall * scale}px` });
      Object.assign(held.style, { width: `${Math.min(scroller.clientWidth, size.width * scale)}px`, height: `${scroller.clientHeight}px` });
      draw();
    },
    onTap: (x, y) => {
      const { scale } = zoom.view();
      const near = spots.map((s) => ({ s, d: Math.hypot(s.x - x, s.y - y) * scale })).filter(({ d }) => d < 32);
      selected = map === "scroll" ? null : (near.sort((a, b) => a.d - b.d)[0]?.s.target ?? null);
      draw();
    },
  });

  /**
   * The frame keeps the size it was recorded with, and scrolls inside: parts that stay in place are where the visitor saw
   * them. At the very end of a page, and when zoomed in, the frame itself is moved for the rest.
   */
  function draw() {
    const { scale } = zoom.view();
    top = scroller.scrollTop / scale;
    const inside = Math.max(0, Math.min(top, tall - size.height));
    player.iframe.contentWindow?.scrollTo({ top: inside, behavior: "instant" });
    const moved = { x: -scroller.scrollLeft, y: -(top - inside) * scale };
    Object.assign(root.style, { width: `${size.width}px`, height: `${size.height}px`, transform: `translate(${moved.x}px, ${moved.y}px) scale(${scale})` });
    const [width, height] = [Math.round(held.clientWidth), Math.round(held.clientHeight)];
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const shown = map === "scroll" ? [] : spots;
    drawSpots(canvas, shown, { x: scroller.scrollLeft / scale, y: top }, width / scale, height / scale, scale, selected);
    const share = map === "scroll" ? reached(depth, who) : [];
    bands.replaceChildren(
      ...share.map((s, i) => {
        const changes = pct(s) !== pct(share[i - 1] ?? -1);
        const band = el("div", { class: changes ? "band new" : "band" }, changes ? el("span", { text: `${pct(s)} saw this` }) : null);
        Object.assign(band.style, { top: `${((tall / 10) * i - top) * scale}px`, height: `${(tall / 10) * scale}px`, background: `rgba(${heatColor(s).join(",")},${0.05 + 0.35 * s})` });
        return band;
      }),
    );
    const one = spots.find((s) => s.target === selected);
    const all = who === "buyers" ? (views.buyers ?? 0) : views.all;
    tip.textContent = one ? `${num(one.n, false)} · ${one.label}` : map === "scroll" ? `${num(all, false)} page views` : spots.length ? `${num(all, false)} page views. Tap a spot to see its clicks.` : elsewhere ? "These clicks aren't on the picture: the page changed since, or they were in a menu." : MAPS.find((m) => m.value === map)!.none;
  }

  function listRows() {
    const labels = new Map(spots.map((s) => [s.target, s.label]));
    const rows = byElement(places.filter((p) => p.kind === map && labels.has(p.target)), who).filter((r) => r.n > 0).slice(0, ROWS);
    listButton.hidden = map === "scroll" || !rows.length;
    listButton.textContent = `Most ${MAPS.find((m) => m.value === map)!.text.toLowerCase()}`;
    if (listButton.hidden) open(false);
    // Places are found anew while the page moves. Rows that are the same stay: a finger may be on one.
    const now = JSON.stringify(rows.map((r) => [r, labels.get(r.target)]));
    if (now === listed) return;
    listed = now;
    list.replaceChildren(
      ...rows.map(({ target, n }) => {
        const row = button("", () => {
          const spot = spots.find((s) => s.target === target);
          if (!spot) return;
          selected = target;
          const { scale } = zoom.view();
          scroller.scrollTo({ left: spot.x * scale - scroller.clientWidth / 2, top: spot.y * scale - scroller.clientHeight / 2, behavior: "instant" });
          draw();
        }, { class: "moment" });
        row.append(el("span", { class: "at", text: num(n, false) }), el("span", { class: "what", text: labels.get(target)! }));
        return el("li", {}, row);
      }),
    );
  }

  /** Styles, fonts and pictures come in after the page: places move until they're there. */
  function find() {
    const page = doc();
    const body = page && bodyOf(page);
    if (!page || !body) return;
    try {
      const before = tall;
      tall = Math.min(50_000, Math.max(size.height, rootOf(page)?.scrollHeight ?? 0, body.scrollHeight));
      ({ spots, elsewhere } = map === "scroll" ? { spots: [], elsewhere: 0 } : spotsOf(page, places, map, who));
      listRows();
      if (tall !== before) zoom.refit();
      else draw();
    } catch {
      main.replaceChildren(message("The picture of this page couldn't be shown"));
    }
  }
  player.pause(1);
  let soon: ReturnType<typeof setTimeout> | undefined;
  const again = () => {
    clearTimeout(soon);
    soon = setTimeout(find, 100);
  };
  // "load" doesn't bubble. The player opens the frame's document anew when it starts, so it's asked again a little later.
  const listen = () => doc()?.addEventListener("load", again, true);
  listen();
  find();
  for (const ms of [100, 500, 1500, 4000]) {
    setTimeout(() => {
      listen();
      find();
    }, ms);
  }
  scroller.addEventListener(
    "scroll",
    () => {
      draw();
      // Parts that stay in place while the page scrolls have moved on it.
      again();
    },
    { passive: true },
  );
}
