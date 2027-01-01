// Makes the App Store's three videos from what the workflow "iOS videos" filmed: it cuts out the waiting, shows where a
// finger was, and adds the text. Nothing in them is drawn but that.
//
//   node apps/ios/scripts/store-previews.mjs <folder with the film> <iphone|ipad> <where to write> [<only this video>]
//
// Needs ffmpeg, Playwright's Chromium and the font Inter. Writes an mp4 and a sheet with a picture of each second per video.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import plans from "./store-previews.plan.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const [from, device, to, only] = process.argv.slice(2);
// https://developer.apple.com/help/app-store-connect/reference/app-information/app-preview-specifications
const size = { iphone: { width: 886, height: 1920 }, ipad: { width: 1600, height: 1200 } }[device];
if (!from || !size || !to) throw new Error("Usage: store-previews.mjs <folder with the film> <iphone|ipad> <where to write> [<only this video>]");
const phone = device === "iphone";
const rate = 30;
const dissolve = 0.3;
const parts = join(to, "parts");
mkdirSync(parts, { recursive: true });

const ffmpeg = (...args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 2 ** 30 });
const browser = await chromium.launch();
const tab = await browser.newPage();

/** How much of the picture changed from each frame to the next. */
function changes(film) {
  const [width, height] = [96, 96];
  const bytes = ffmpeg("-i", film, "-vf", `fps=${rate}:start_time=0,scale=${width}:${height},format=gray`, "-f", "rawvideo", "-");
  const count = bytes.length / (width * height);
  const changed = new Float32Array(count);
  for (let frame = 1; frame < count; frame++) {
    let sum = 0;
    const now = frame * width * height;
    for (let i = 0; i < width * height; i++) sum += Math.abs(bytes[now + i] - bytes[now + i - width * height]);
    changed[frame] = sum / (width * height);
  }
  return changed;
}

/** When the screen turned light in the film: it turned dark five seconds earlier, which can be before the first frame. */
function light(changed) {
  const turns = [];
  for (let frame = 1; frame < Math.min(changed.length, 40 * rate); frame++) {
    if (changed[frame] > 1.5 && !(frame / rate - turns.at(-1) < 2)) turns.push(frame / rate);
  }
  if (!turns.length) throw new Error("The film doesn't show when the screen turned light");
  return turns[1] - turns[0] < 8 ? turns[1] : turns[0];
}

async function caption(file, { text, small }) {
  await tab.setViewportSize(size);
  await tab.setContent(`<!doctype html><meta charset="utf-8"><style>
    * { margin: 0; box-sizing: border-box }
    body { width: ${size.width}px; height: ${size.height}px; display: flex; align-items: flex-end; justify-content: center; padding: ${phone ? "0 28px 36px" : "0 0 44px 190px"};
      font-family: "Inter Display", Inter, sans-serif; text-align: center }
    div { ${phone ? "width: 100%; min-height: 268px; padding: 34px 20px 38px; border-radius: 64px" : "padding: 30px 60px 34px; border-radius: 52px"};
      display: flex; flex-direction: column; justify-content: center; background: #1b1338; color: #fff; box-shadow: 0 16px 50px rgba(27,19,56,.35) }
    h1 { font-size: ${phone ? 86 : 72}px; line-height: 1.08; letter-spacing: -.025em; font-weight: 700 }
    p { margin-top: 14px; font-size: ${phone ? 38 : 32}px; line-height: 1.2; font-weight: 500; color: #cfc7f2 }
  </style><div><h1>${phone ? text : text.replace("<br>", " ")}</h1>${small ? `<p>${small}</p>` : ""}</div>`);
  await tab.evaluate(() => document.fonts.ready);
  if (!(await tab.evaluate(() => document.fonts.check('700 80px "Inter Display"')))) throw new Error("The font Inter is missing");
  await tab.screenshot({ path: file, omitBackground: true });
}

/** A finger's dot: it comes, presses, and fades in a ring. */
const dot = { frames: 24, pressed: 9, side: phone ? 200 : 180 };
async function dots() {
  await tab.setViewportSize({ width: dot.side, height: dot.side });
  for (let frame = 0; frame < dot.frames; frame++) {
    const comes = Math.min(1, frame / 5);
    const presses = Math.max(0, 1 - Math.abs(frame - dot.pressed) / 3);
    const goes = Math.max(0, (frame - dot.pressed - 2) / (dot.frames - dot.pressed - 2));
    const r = (phone ? 40 : 34) * (1.35 - 0.35 * comes - 0.14 * presses);
    const ring = r + goes * (phone ? 50 : 46);
    await tab.setContent(`<body style="margin:0"><svg width="${dot.side}" height="${dot.side}" style="display:block"><g transform="translate(${dot.side / 2} ${dot.side / 2})">
      <circle r="${ring}" fill="none" stroke="#5b46e8" stroke-width="6" opacity="${goes ? 0.7 * (1 - goes) : 0}"/>
      <circle r="${r}" fill="#5b46e8" fill-opacity=".6" stroke="#fff" stroke-width="5" opacity="${comes * (1 - goes)}"/></g></svg>`);
    await tab.screenshot({ path: join(parts, `dot-${String(frame).padStart(2, "0")}.png`), omitBackground: true });
  }
  await tab.setContent(
    `<body style="margin:0"><svg width="${dot.side}" height="${dot.side}" style="display:block"><circle cx="${dot.side / 2}" cy="${dot.side / 2}" r="${phone ? 38 : 32}" fill="#5b46e8" fill-opacity=".6" stroke="#fff" stroke-width="5"/></svg>`,
  );
  await tab.screenshot({ path: join(parts, "finger.png"), omitBackground: true });
}

async function make(name, plan) {
  const film = join(from, `${name}.mp4`);
  const changed = changes(film);
  const began = Number(readFileSync(join(from, `${name}.light`), "utf8")) - light(changed);
  const marks = Object.fromEntries(JSON.parse(readFileSync(join(from, `${name}.json`), "utf8")).map((mark) => [mark.name, { ...mark, at: mark.at - began }]));
  // The test says when it asked for a tap. The screen answers a little later, and that's when the finger was there.
  for (const mark of Object.values(marks)) {
    if (mark.x === undefined) continue;
    let frame = Math.round((mark.at + 0.1) * rate);
    while (frame < changed.length && changed[frame] < 0.25) frame++;
    mark.asked = mark.at;
    if (frame / rate - mark.at > 6) throw new Error(`${name}: nothing happened after "${mark.name}"`);
    mark.at = frame / rate;
  }
  /** "sale+1.5" is a second and a half after the sale was tapped. */
  const when = (text) => {
    const [, mark, sign, seconds] = /^(.*?)(?:([+-])([\d.]+))?$/.exec(text);
    if (!marks[mark]) throw new Error(`${name}: there is no "${mark}"`);
    return marks[mark].at + (seconds ? Number(`${sign}${seconds}`) : 0);
  };

  let length = 0;
  const cuts = plan.cuts.map(([start, end, speed = 1], index) => {
    const cut = { start: Math.round(when(start) * rate) / rate, end: Math.round(when(end) * rate) / rate, speed };
    cut.length = (cut.end - cut.start) / speed;
    if (!(cut.length > dissolve * 2)) throw new Error(`${name}: ${start} to ${end} is ${cut.length.toFixed(1)} seconds`);
    cut.shown = index ? length - dissolve : 0;
    length = cut.shown + cut.length;
    return cut;
  });
  /** Where a moment of the film is in the video. */
  const shown = (time) => {
    const cut = cuts.find((c) => time >= c.start - 0.001 && time <= c.end + 0.001);
    return cut && cut.shown + (time - cut.start) / cut.speed;
  };
  if (length < 15 || length > 30) throw new Error(`${name} is ${length.toFixed(1)} seconds: Apple takes 15 to 30`);

  const inputs = ["-i", film];
  const filters = [];
  const turned = phone ? "" : "transpose=2,";
  filters.push(`[0:v]fps=${rate}:start_time=0,split=${cuts.length}${cuts.map((_, i) => `[f${i}]`).join("")}`);
  for (const [i, cut] of cuts.entries()) {
    filters.push(
      `[f${i}]trim=start=${cut.start}:end=${cut.end},setpts=(PTS-STARTPTS)/${cut.speed},fps=${rate},${turned}scale=${size.width}:${size.height}:force_original_aspect_ratio=increase:flags=lanczos:out_color_matrix=bt709:out_range=tv,crop=${size.width}:${size.height},setsar=1,format=yuv420p,settb=1/${rate}[c${i}]`,
    );
  }
  let last = "c0";
  for (const [i, cut] of cuts.entries()) {
    if (!i) continue;
    filters.push(`[${last}][c${i}]xfade=transition=fade:duration=${dissolve}:offset=${cut.shown.toFixed(4)}[x${i}]`);
    last = `x${i}`;
  }
  let input = 1;
  const over = (label, x, y, start, end) => {
    filters.push(
      `[${last}][${label}]overlay=x='${x}':y='${y}':eval=frame:eof_action=pass:enable='between(t,${start.toFixed(3)},${end.toFixed(3)})'[o${input}]`,
    );
    last = `o${input++}`;
  };
  const points = (x, y) => [x * size.width - dot.side / 2, y * size.height - dot.side / 2];
  for (const mark of Object.values(marks)) {
    if (mark.x === undefined || plan.hidden?.includes(mark.name)) continue;
    const at = shown(mark.at - 0.01);
    if (at === undefined) continue;
    const [x, y] = points(mark.x, mark.y);
    if (mark.toX === undefined) {
      const start = Math.max(0, at - dot.pressed / rate);
      inputs.push("-framerate", String(rate), "-i", join(parts, "dot-%02d.png"));
      filters.push(`[${input}:v]setpts=PTS-STARTPTS+${start.toFixed(4)}/TB[d${input}]`);
      over(`d${input}`, x, y, start, start + dot.frames / rate);
    } else {
      const [toX, toY] = points(mark.toX, mark.toY);
      const moves = at + (plan.rests?.[mark.name] ?? 0);
      const end = moves + mark.moves;
      inputs.push("-loop", "1", "-framerate", String(rate), "-t", String(end + 1 - at + 0.3), "-i", join(parts, "finger.png"));
      filters.push(
        `[${input}:v]format=rgba,fade=t=in:d=0.2:alpha=1,fade=t=out:st=${(end - at + 0.9).toFixed(3)}:d=0.25:alpha=1,setpts=PTS-STARTPTS+${(at - 0.2).toFixed(4)}/TB[d${input}]`,
      );
      const share = `min(1,max(0,(t-${moves.toFixed(3)})/${mark.moves.toFixed(3)}))`;
      over(`d${input}`, `${x}+${toX - x}*${share}`, `${y}+${toY - y}*${share}`, at - 0.2, end + 1);
    }
  }
  for (const [i, said] of plan.captions.entries()) {
    const start = said.from === undefined ? 0 : shown(when(said.from));
    const end = said.to === undefined ? length : shown(when(said.to));
    if (start === undefined || end === undefined) throw new Error(`${name}: "${said.text}" begins or ends where nothing is shown`);
    if (end - start < 2) throw new Error(`${name}: "${said.text}" can be read for only ${(end - start).toFixed(1)} seconds`);
    const file = join(parts, `${name}-${i}.png`);
    await caption(file, said);
    inputs.push("-loop", "1", "-framerate", String(rate), "-t", (end - start).toFixed(3), "-i", file);
    // The first one is there from the start: the store may show the first picture before it plays.
    const comes = start ? "fade=t=in:d=0.25:alpha=1," : "";
    const goes = said.to === undefined ? "" : `fade=t=out:st=${(end - start - 0.25).toFixed(3)}:d=0.25:alpha=1,`;
    filters.push(`[${input}:v]format=rgba,${comes}${goes}setpts=PTS-STARTPTS+${start.toFixed(4)}/TB[d${input}]`);
    over(`d${input}`, 0, 0, start, end);
  }

  const number = Object.keys(plans[device]).indexOf(name) + 1;
  const file = join(to, `${device}-${number}-${name}.mp4`);
  inputs.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
  ffmpeg(
    ...inputs,
    "-filter_complex",
    filters.join(";"),
    "-map",
    `[${last}]`,
    "-map",
    `${input}:a`,
    "-t",
    length.toFixed(3),
    "-r",
    String(rate),
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-profile:v",
    "high",
    "-level:v",
    "4.0",
    "-pix_fmt",
    "yuv420p",
    "-b:v",
    "11M",
    "-maxrate",
    "12M",
    "-bufsize",
    "12M",
    "-g",
    "60",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    file,
  );

  const columns = phone ? 10 : 5;
  const width = phone ? 200 : 380;
  ffmpeg(
    "-i",
    file,
    "-vf",
    `fps=1:round=down,scale=${width}:-2,tile=${columns}x${Math.ceil(length / columns)}:padding=8:color=0x888888`,
    "-frames:v",
    "1",
    file.replace(".mp4", ".png"),
  );
  const probe = spawnSync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,profile,level,width,height,pix_fmt,field_order,r_frame_rate,bit_rate,sample_rate,channels:format=duration,size",
    "-of",
    "json",
    file,
  ]);
  const { streams, format } = JSON.parse(probe.stdout);
  console.log(`${file}: ${Number(format.duration).toFixed(1)} s, ${(format.size / 1e6).toFixed(1)} MB`);
  for (const stream of streams) console.log(`  ${JSON.stringify(stream)}`);
}

await dots();
for (const [name, plan] of Object.entries(plans[device])) if (!only || only === name) await make(name, plan);
await browser.close();
rmSync(parts, { recursive: true });
