import { Replayer } from "@rrweb/replay";
import type { PlayEvent } from "../dashboard/lib/recording";

/** The recorded page, in a frame that runs no scripts and takes no keyboard and no touch. `events` went through lib/recording.ts. */
export function recordedPage(events: PlayEvent[], root: HTMLElement): Replayer {
  const quiet = () => {};
  const replayer = new Replayer(events.map((e) => ({ ...e, timestamp: e.timestamp + 1 })) as never, {
    root,
    UNSAFE_replayCanvas: false,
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
  return replayer;
}
