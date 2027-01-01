/**
 * The page that plays recordings and shows heatmaps in OpenRev's phone apps. Each app brings it along as one file
 * (scripts/build-player.mjs) and shows it in a web view.
 *
 * It asks no server for anything, and never sees the app's key: it tells the app which file it needs, and the app hands it
 * over. Its policy lets nothing out but what a recorded page shows: pictures, styles and fonts. What both say to each other
 * is in docs/api/player.md.
 */
import { keepFrom } from "../dashboard/lib/recording";
import { message } from "./dom";
import { showHeatmap, type HeatmapData } from "./heatmap";
import { showRecording, type RecordingData } from "./recording";

interface Bridge {
  postMessage: (text: string) => void;
}
interface Opening {
  kind: "recording" | "heatmap";
  data: RecordingData | HeatmapData;
  currency?: string;
  theme?: string;
  address: string;
}

const w = window as unknown as { webkit?: { messageHandlers?: { openrev?: Bridge } }; openrevApp?: Bridge; openrevPlayer?: object };
const app = w.webkit?.messageHandlers?.openrev ?? w.openrevApp;
const tell = (what: object) => app?.postMessage(JSON.stringify(what));

const main = document.querySelector("main")!;
const waiting = new Map<string, (data: Uint8Array | null) => void>();
const file = (name: string) =>
  new Promise<Uint8Array | null>((done) => {
    waiting.set(name, done);
    tell({ type: "file", name });
  });
const theme = (name: unknown) => void (document.documentElement.dataset.theme = name === "dark" ? "dark" : "light");
/** The app was left while a recording still loaded: it mustn't start then. */
let left = false;
let pause = (): unknown => (left = true);
let opened = false;

async function open(what: Opening) {
  // Files have only a name, so those of another recording could be mixed up. The app loads the page again for that.
  if (opened) return;
  opened = true;
  theme(what.theme);
  try {
    keepFrom(what.address);
    if (what.kind === "recording") pause = await showRecording(main, what.data as RecordingData, what.currency || "USD", file, () => left);
    else pause = await showHeatmap(main, what.data as HeatmapData, file);
  } catch {
    main.replaceChildren(message("This couldn't be shown", "Update the app and your OpenRev, and try again."));
  }
}

w.openrevPlayer = {
  open: (what: Opening) => void open(what),
  file: (name: unknown, base64: unknown) => {
    const done = waiting.get(String(name));
    waiting.delete(String(name));
    let data: Uint8Array | null = null;
    try {
      if (typeof base64 === "string") data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    } catch {
      /* not base64: as if it hadn't come */
    }
    done?.(data);
  },
  pause: () => void pause(),
  theme,
};
// The app waits for this, and says that the phone's web view needs an update when it doesn't come (Chrome 90, Safari 16.4).
if (typeof DecompressionStream === "function" && "replaceChildren" in Element.prototype && CSS.supports("overflow", "clip")) tell({ type: "ready", version: 1 });
else main.textContent = "This needs a newer version of the phone's web view.";
