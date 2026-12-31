import { isAd } from "../../shared/ads";

/** "· ad" after the source of a paid visit, for places without the channel. Its name shows on hover. */
export function AdMark({ channel }: { channel: unknown }) {
  if (!isAd(channel)) return null;
  return (
    <span className="whitespace-nowrap text-zinc-500" title={String(channel)}>
      {" "}
      · ad<span className="sr-only"> ({String(channel)})</span>
    </span>
  );
}
