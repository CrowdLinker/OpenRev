import { clock, LABELS, toMoments, type Moment } from "../dashboard/lib/moments";
import { idleTimes, loadParts, toPlayable, type Playable } from "../dashboard/lib/recording";
import type { Row } from "../dashboard/lib/types";
import { button, el, icon, message } from "./dom";
import { recordedPage } from "./page";
import { zoomable } from "./stage";

/** What GET /api/v1/recordings/{id} answers. */
export interface RecordingData {
  recording: { started_at: number; parts: number };
  events: Row[];
  payments: Row[];
}

const PLAY = "M8 5v14l11-7z";
const PAUSE = "M6 5h4v14H6zM14 5h4v14h-4z";
const BACK = "M12 5V1L6 6l6 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z";
const SPEEDS = [1, 2, 4, 8];
/** Unzipped. A phone has less room than a computer: of a very long visit it plays the beginning. */
const MOST = 50_000_000;

/** Shows a recording in `main`, and returns what stops it. */
export async function showRecording(main: HTMLElement, { recording, events, payments }: RecordingData, currency: string, file: (name: string) => Promise<Uint8Array | null>, left: () => boolean) {
  const count = Math.max(0, Math.floor(Number(recording.parts)) || 0);
  let loaded = 0;
  const wait = message("Loading…");
  wait.setAttribute("role", "status");
  main.replaceChildren(wait);
  const { parts, failed, cut } = await loadParts(count, (n) => file(String(n)), () => (wait.firstChild!.textContent = `Loading… ${++loaded} of ${count}`), MOST);
  const playable = toPlayable(parts);
  if (playable.events.length < 2) {
    main.replaceChildren(failed ? message("The recording couldn't be loaded", "Go back and open it again.") : message("Nothing to play", "This recording has no picture of a page in it. The visitor probably left right away."));
    return () => {};
  }
  const moments = toMoments(playable, Number(recording.started_at), events, payments, currency);
  const notes = [failed ? `${failed} of ${count} parts didn't arrive, so some moments are missing.` : "", cut ? "This recording is too long to play whole on a phone. You see the first part of it." : ""];
  return stage(main, playable, moments, notes.filter(Boolean), !left() && !document.hidden);
}

function stage(main: HTMLElement, playable: Playable, moments: Moment[], notes: string[], play: boolean) {
  const { duration } = playable;
  const idle = idleTimes(playable.events, duration, moments.map((m) => m.at));
  const root = el("div", { class: "page" });
  const sheet = el("div", { class: "sheet" }, root);
  const scroller = el("div", { class: "stage" }, sheet);
  const bar = el("div", { class: "bar" });
  const done = el("div", { class: "done" });
  const range = el("input", { class: "range", label: "Position" });
  Object.assign(range, { type: "range", min: "0", max: String(duration), step: "100", value: "0" });
  const time = el("span", { class: "time" });
  const toggle = button("", () => seek(now >= duration ? 0 : now, !playing), { class: "play" });
  const back = button("", () => seek(now - 10_000, playing), { class: "round", label: "Back 10 seconds" });
  back.append(icon(BACK));
  const list = el("ol", { class: "list" });
  const listButton = button(`What happened (${moments.length})`, () => open(!!list.hidden), { class: "wide" });
  const open = (yes: boolean) => {
    list.hidden = !yes;
    listButton.setAttribute("aria-expanded", String(yes));
  };
  const skipBox = el("input");
  skipBox.type = "checkbox";
  skipBox.checked = true;
  let speed = 1;
  // One button that goes through them, so that everything fits beside each other on a small phone.
  const speedButton = button("1×", () => {
    speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    speedButton.textContent = `${speed}×`;
    speedButton.setAttribute("aria-label", `Speed: ${speed} times`);
    player.setConfig({ speed });
  }, { class: "round", label: "Speed: 1 times" });
  main.replaceChildren(
    ...notes.map((text) => el("p", { class: "note", text })),
    scroller,
    el("div", { class: "controls" }, el("div", { class: "line" }, bar, range), el("div", { class: "row" }, back, toggle, time, speedButton), el("div", { class: "row" }, el("label", { class: "skip" }, skipBox, el("span", { text: "Skip quiet moments" })), listButton)),
    list,
  );
  open(false);

  const left = (at: number) => `${duration ? (Math.min(at, duration) / duration) * 100 : 0}%`;
  bar.append(done);
  for (const [from, to] of idle) {
    const quiet = el("div", { class: "quiet" });
    Object.assign(quiet.style, { left: left(from), width: left(to - from) });
    bar.append(quiet);
  }
  const rows = moments.map((m) => {
    const dot = el("div", { class: "dot", "data-kind": m.kind });
    dot.style.left = left(m.at);
    bar.append(dot);
    // A moment in the list is where the visitor did something: start a second before it.
    const row = button("", () => seek(m.at - 1000, playing), { class: "moment" });
    row.append(el("span", { class: "at", text: clock(m.at) }), el("span", { class: "sign", "data-kind": m.kind }), el("span", { class: m.kind === "page" ? "path" : "what", text: m.kind === "page" ? m.text : `${LABELS[m.kind]}${m.text ? ` ${m.text}` : ""}` }));
    list.append(el("li", {}, row));
    return row;
  });

  let now = 0;
  let playing = false;
  let size = { width: 390, height: 700 };
  const player = recordedPage(playable.events, root);
  const zoom = zoomable(scroller, sheet, {
    fit: () => Math.max(0.01, Math.min(scroller.clientWidth / size.width, scroller.clientHeight / size.height)),
    onView: ({ scale }) => {
      Object.assign(sheet.style, { width: `${size.width * scale}px`, height: `${size.height * scale}px` });
      Object.assign(root.style, { width: `${size.width}px`, height: `${size.height}px`, transform: `scale(${scale})` });
    },
    onTap: () => seek(now >= duration ? 0 : now, !playing),
  });
  player.on("resize", (d) => {
    size = d as typeof size;
    zoom.refit();
  });

  const draw = () => {
    done.style.width = left(now);
    range.value = String(now);
    range.setAttribute("aria-valuetext", `${clock(now)} of ${clock(duration)}`);
    time.textContent = `${clock(now)} / ${clock(duration)}`;
    rows.forEach((row, i) => row.classList.toggle("later", moments[i].at > now));
  };
  const drawButton = () => {
    toggle.setAttribute("aria-label", playing ? "Pause" : "Play");
    toggle.replaceChildren(icon(playing ? PAUSE : PLAY));
  };
  function seek(to: number, play: boolean) {
    now = Math.max(0, Math.min(to, duration));
    playing = play && now < duration;
    if (playing) player.play(now);
    else player.pause(now);
    draw();
    drawButton();
  }
  player.on("finish", () => {
    now = duration;
    playing = false;
    draw();
    drawButton();
  });
  range.addEventListener("input", () => seek(Number(range.value), playing));
  setInterval(() => {
    if (!playing) return;
    const at = player.getCurrentTime();
    const pause = skipBox.checked && idle.find(([from, to]) => at >= from && at < to - 300);
    if (pause) return seek(pause[1], true);
    now = Math.min(at, duration);
    draw();
  }, 100);
  seek(0, play);
  return () => playing && seek(now, false);
}
