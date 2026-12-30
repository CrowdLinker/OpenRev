import { Spinner } from "./ui";

/** The screens most people have. A picture is as large as its visitor's screen, made to fit (HeatPicture.tsx). */
const SCREENS = { desktop: [1440, 900], mobile: [390, 844], tablet: [820, 1180] } as const;

/**
 * Keeps about the room a page's picture will take, so that what's below it hardly moves when it's there. Its real size is
 * only known once it's loaded: one from a wider screen is a little lower than this.
 */
export function PictureWait({ device }: { device: keyof typeof SCREENS }) {
  const [w, h] = SCREENS[device];
  return (
    <div className="mx-auto flex w-full items-center justify-center" style={{ maxWidth: w, aspectRatio: `${w} / ${h}`, maxHeight: `calc(max(320px, 72vh) * ${(h / Math.min(h, w * 1.6)).toFixed(3)})` }}>
      <Spinner />
    </div>
  );
}
