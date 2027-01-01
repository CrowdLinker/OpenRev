/**
 * What a phone may do beyond reading reports. Each has a box next to the QR code in the dashboard, off until someone ticks it.
 * The code carries the choice, and the token made with it keeps it (api_keys.rights). No other key ever has one, and every
 * call checks the person's role as well.
 */
export const PHONE_RIGHTS = {
  tests: {
    label: "May stop and start tests, and turn flags on or off",
    help: "On websites where you're an owner or admin. The app itself can stop a test, but not start one. Starting is for pages that your server adds to the app: what you answer there counts too. Without this, the phone can only look.",
  },
  recordings: {
    label: "May watch recordings and see heatmaps",
    help: "On websites where you may do that in the dashboard. Whoever has the phone in their hand sees how your visitors use your pages, and what was on them: a name in a page's text too, unless you hide it.",
  },
} as const satisfies Record<string, { label: string; help: string }>;

export type PhoneRight = keyof typeof PHONE_RIGHTS;

/** Only the rights there are, each once. Anything else isn't a yes. */
export const cleanRights = (given: unknown): PhoneRight[] => (Array.isArray(given) ? (Object.keys(PHONE_RIGHTS) as PhoneRight[]).filter((right) => given.includes(right)) : []);

/** As stored: names with a space between them, or null. */
export const storedRights = (rights: PhoneRight[]): string | null => rights.join(" ") || null;
export const readRights = (stored: unknown): PhoneRight[] => cleanRights(typeof stored === "string" ? stored.split(" ") : null);

/** Why a key may not do something that needs a right. */
export const rightMissing = (right: PhoneRight): string => `This key can't do that. To allow it on a phone, connect it again in OpenRev under Account → Phone app, and tick “${PHONE_RIGHTS[right].label}”.`;
