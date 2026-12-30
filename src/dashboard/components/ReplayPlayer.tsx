import { Replayer } from "@rrweb/replay";
import "@rrweb/replay/dist/style.css";
import { AlertTriangle, DollarSign, ExternalLink, Eye, MousePointerClick, Pause, Play, Target } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { url } from "../lib/base";
import { noticeClosedLink, shareHeaders } from "../lib/share-key";
import { money } from "../lib/format";
import { clockDifference, idleTimes, MAX_BYTES, placeOf, readPart, toPlayable, type Mark, type Part, type Playable } from "../lib/recording";
import type { Row } from "../lib/types";
import { Button, cx, Empty, Loading, Toggle } from "./ui";

/** Loaded only on a recording's page: the player library is bigger than most reports. */

const SPEEDS = [1, 2, 4, 8];
/** The server doesn't keep more of one recording. */
const MAX_PARTS = 400;

interface Moment {
  at: number;
  kind: Mark["kind"] | "page" | "goal" | "sale" | "left";
  text: string;
}

const ICONS = { page: Eye, goal: Target, error: AlertTriangle, rage: MousePointerClick, dead: MousePointerClick, sale: DollarSign, left: ExternalLink };
const COLORS: Record<Moment["kind"], string> = {
  page: "bg-zinc-400",
  goal: "bg-brand-500",
  error: "bg-red-500",
  rage: "bg-amber-500",
  dead: "bg-amber-300",
  sale: "bg-money-500",
  left: "bg-zinc-400",
};
const LABELS: Record<Moment["kind"], string> = { page: "Page", goal: "Goal", error: "Error", rage: "Rage clicks", dead: "Click without effect", sale: "Sale", left: "Left to" };

export const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

async function loadParts(base: string, count: number, signal: AbortSignal, onPart: () => void) {
  const parts: (Part | null)[] = [];
  let next = 1;
  let failed = 0;
  let bytes = 0;
  let cut = false;
  const work = async () => {
    while (next <= Math.min(count, MAX_PARTS)) {
      const n = next++;
      const res = await fetch(url(`${base}/parts/${n}`), { headers: shareHeaders(`${base}/`), credentials: "same-origin", signal });
      if (!res.ok) noticeClosedLink(base, res.status, await res.json().catch(() => null));
      parts[n] = res.ok ? await readPart(new Uint8Array(await res.arrayBuffer())) : null;
      if (!parts[n]) failed++;
      bytes += parts[n]?.bytes ?? 0;
      onPart();
      // More than a browser can play well: the beginning is all there is.
      if (bytes > MAX_BYTES) {
        cut = next <= count;
        return;
      }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return { parts: parts.filter((p): p is Part => !!p), failed, cut };
}

export default function ReplayPlayer({ base, parts, events, payments, currency, startedAt }: { base: string; parts: number; startedAt: number; events: Row[]; payments: Row[]; currency: string }) {
  const [playable, setPlayable] = useState<Playable | null>(null);
  const [missing, setMissing] = useState(0);
  const [cut, setCut] = useState(false);
  const [loaded, setLoaded] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    const stop = new AbortController();
    setPlayable(null);
    setLoaded(0);
    setError("");
    loadParts(base, parts, stop.signal, () => setLoaded((n) => n + 1))
      .then(({ parts: got, failed, cut }) => {
        if (stop.signal.aborted) return;
        setMissing(failed);
        setCut(cut);
        setPlayable(toPlayable(got));
      })
      .catch((err) => !stop.signal.aborted && setError((err as Error).message));
    return () => stop.abort();
  }, [base, parts]);

  const moments = useMemo(() => (playable?.clips.length ? toMoments(playable, startedAt, events, payments, currency) : []), [playable, startedAt, events, payments, currency]);
  if (error) return <Empty title="The recording couldn't be loaded">{error}</Empty>;
  if (!playable) {
    return (
      <div className="py-24 text-center text-sm text-zinc-500">
        <Loading />
        Loading part {Math.min(loaded + 1, parts)} of {parts}
      </div>
    );
  }
  if (playable.events.length < 2 && missing > 0) {
    return (
      <Empty title="The recording couldn't be loaded">
        {missing} of {parts} parts didn't arrive. Reload the page to try again.
      </Empty>
    );
  }
  if (playable.events.length < 2) return <Empty title="Nothing to play">This recording has no picture of a page in it. The visitor probably left right away.</Empty>;
  return (
    <>
      {missing > 0 && (
        <p className="mb-3 text-sm text-amber-700 dark:text-amber-400">
          {missing} of {parts} parts didn't arrive, so some moments are missing.
        </p>
      )}
      {cut && <p className="mb-3 text-sm text-amber-700 dark:text-amber-400">This recording is too big to play whole. You see the first part of it.</p>}
      <Stage playable={playable} moments={moments} />
    </>
  );
}

/** What happened, from the recording and from OpenRev's own data, which also knows sales. */
function toMoments(playable: Playable, startedAt: number, events: Row[], payments: Row[], currency: string): Moment[] {
  // A visitor's clock can be wrong by hours. Pages that both noted tell by how much, else when the recording began.
  const counted = events.filter((e) => e.type === "pageview").map((e) => ({ ts: Number(e.ts), path: String(e.path) }));
  const skew = clockDifference(playable.pages, counted) ?? startedAt - playable.clips[0].from;
  const place = (ts: unknown) => placeOf(Number(ts) - (Math.abs(skew) > 10_000 ? skew : 0), playable.clips, playable.duration);
  const KINDS = { pageview: "page", goal: "goal", outbound: "left" } as const;
  return [
    ...playable.marks,
    ...events
      .filter((e) => String(e.type) in KINDS)
      .map((e) => ({ at: place(e.ts), kind: KINDS[e.type as keyof typeof KINDS], text: String((e.type === "pageview" ? e.path : e.name) ?? "") })),
    ...payments.map((p) => ({ at: place(p.ts), kind: "sale" as const, text: `${money(Math.abs(Number(p.revenue)), currency)}${p.type === "refund" ? " refunded" : ""}` })),
  ].sort((a, b) => a.at - b.at);
}

function Stage({ playable, moments }: { playable: Playable; moments: Moment[] }) {
  const box = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const player = useRef<Replayer | null>(null);
  const [size, setSize] = useState({ width: 1280, height: 800 });
  const [scale, setScale] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [skip, setSkip] = useState(true);
  const { duration } = playable;
  const idle = useMemo(() => idleTimes(playable.events, duration, moments.map((m) => m.at)), [playable, duration, moments]);

  useEffect(() => {
    // Pictures in the recording come from the website. Its server needn't learn where this dashboard is.
    const referrer = document.createElement("meta");
    referrer.name = "referrer";
    referrer.content = "no-referrer";
    document.head.append(referrer);
    const quiet = () => {};
    const replayer = new Replayer(playable.events.map((e) => ({ ...e, timestamp: e.timestamp + 1 })) as never, {
      root: root.current!,
      // Scripts never run: rrweb's frame has a sandbox without them, and canvases stay empty.
      UNSAFE_replayCanvas: false,
      // Playing mustn't take the keyboard away from the dashboard.
      triggerFocus: false,
      mouseTail: false,
      showWarning: false,
      logger: { log: quiet, warn: quiet },
    });
    const frame = replayer.iframe;
    frame.title = "The recorded page";
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    frame.inert = true;
    replayer.on("resize", (d) => setSize(d as { width: number; height: number }));
    replayer.on("finish", () => {
      setPlaying(false);
      setTime(duration);
    });
    player.current = replayer;
    replayer.pause(0);
    return () => {
      player.current = null;
      replayer.destroy();
      referrer.remove();
    };
  }, [playable, duration]);

  useEffect(() => {
    const el = box.current!;
    const fit = () => setScale(Math.min(1, el.clientWidth / size.width, (window.innerHeight * 0.68) / size.height));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    window.addEventListener("resize", fit);
    return () => {
      watch.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [size]);

  const seek = useCallback(
    (to: number, play: boolean) => {
      const at = Math.max(0, Math.min(to, duration));
      setTime(at);
      if (play && at < duration) player.current?.play(at);
      else player.current?.pause(at);
      setPlaying(play && at < duration);
    },
    [duration],
  );

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      const now = player.current?.getCurrentTime() ?? 0;
      const pause = skip && idle.find(([from, to]) => now >= from && now < to - 300);
      if (pause) seek(pause[1], true);
      else setTime(Math.min(now, duration));
    }, 100);
    return () => clearInterval(timer);
  }, [playing, skip, idle, duration, seek]);

  const toggle = () => seek(time >= duration ? 0 : time, !playing);
  const left = (at: number) => `${duration ? (Math.min(at, duration) / duration) * 100 : 0}%`;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_280px]">
      <div className="min-w-0">
        <div ref={box} className="flex justify-center overflow-hidden rounded-xl bg-zinc-100 dark:bg-zinc-950">
          <div style={{ width: size.width * scale, height: size.height * scale }} className="overflow-hidden bg-white">
            <div ref={root} style={{ width: size.width, height: size.height, transform: `scale(${scale})`, transformOrigin: "0 0" }} />
          </div>
        </div>
        <div className="mt-3">
          <div className="relative h-8 rounded-lg has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand-500">
            <div className="absolute inset-x-0 top-3 h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
              <div className="absolute inset-y-0 left-0 bg-brand-500" style={{ width: left(time) }} />
              {idle.map(([from, to]) => (
                <div key={from} className="absolute inset-y-0 bg-zinc-400/40" style={{ left: left(from), width: left(to - from) }} />
              ))}
            </div>
            {moments.map((m, i) => (
              <span
                key={i}
                title={`${LABELS[m.kind]} ${m.text}`}
                className={cx("absolute -translate-x-1/2 rounded-full ring-2 ring-white dark:ring-zinc-900", COLORS[m.kind], m.kind === "sale" ? "top-1.5 h-5 w-5" : "top-2.5 h-3 w-1.5")}
                style={{ left: left(m.at) }}
              >
                {m.kind === "sale" && <DollarSign className="h-5 w-5 p-1 text-white" />}
              </span>
            ))}
            <input
              type="range"
              aria-label="Position"
              aria-valuetext={`${clock(time)} of ${clock(duration)}`}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              min={0}
              max={duration}
              step={1000}
              value={time}
              onChange={(e) => seek(Number(e.target.value), playing)}
            />
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <Button onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
              {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </Button>
            <span className="text-sm text-zinc-500 tabular">
              {clock(time)} / {clock(duration)}
            </span>
            <div className="flex gap-1" role="group" aria-label="Speed">
              {SPEEDS.map((s) => (
                <button
                  key={s}
                  aria-pressed={speed === s}
                  className={cx("rounded-md px-2 py-1 text-xs font-medium", speed === s ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900" : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800")}
                  onClick={() => {
                    setSpeed(s);
                    player.current?.setConfig({ speed: s });
                  }}
                >
                  {s}×
                </button>
              ))}
            </div>
            <Toggle checked={skip} onChange={setSkip} label="Skip quiet moments" />
          </div>
        </div>
      </div>
      <ol className="scrollbar-thin max-h-[40vh] space-y-0.5 overflow-y-auto lg:max-h-[75vh]">
        {moments.map((m, i) => {
          const Icon = ICONS[m.kind];
          return (
            <li key={i}>
              <button
                className={cx("flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800", m.at <= time ? "" : "text-zinc-400", m.kind === "sale" && "font-semibold text-money-700 dark:text-money-400")}
                onClick={() => seek(Math.max(0, m.at - 1000), playing)}
              >
                <span className="w-10 shrink-0 text-xs leading-5 text-zinc-400 tabular">{clock(m.at)}</span>
                <Icon className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="min-w-0 break-words">
                  {m.kind === "page" ? <span className="font-mono text-xs">{m.text}</span> : `${LABELS[m.kind]}${m.text ? ` ${m.text}` : ""}`}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
