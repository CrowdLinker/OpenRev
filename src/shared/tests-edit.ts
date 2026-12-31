/** What the editor on the page (tracker/tests-edit.ts) and the server say to each other: POST /api/tests/<website>/edit. */
import type { Changes } from "./test-changes";

export interface EditRequest {
  /** From the link: it's valid for an hour, and only for this draft. */
  key: string;
  /** Saves them. Null takes all of them away. */
  changes?: Changes | null;
  /** Both windows found every one of these changes, and they stayed. Another tab may have saved others since: those aren't checked. */
  checked?: Changes;
}

export interface EditAnswer {
  name: string;
  /** `key:new:secret`, for a preview link. */
  preview: string;
  changes: Changes | null;
  checked: boolean;
}

/** Adds the editor's or a preview's part to an address. Single-page websites can have their page after the # too. */
export const withLink = (url: URL, link: string): string => {
  const next = new URL(url);
  next.hash = next.hash ? `${next.hash.slice(1)}&${link}` : link;
  return next.href;
};

/** What a preview window says to the editor, over a channel of this name that only pages of the same website share. */
export const CHANNEL = "openrev-tests";
export interface Checked {
  preview: string;
  size: Size;
  /** Null when it's good. */
  problem: string | null;
  /** Good to know, but no reason not to start. */
  note?: string;
}
export type Size = "phone" | "laptop";
export const SIZES: Record<Size, { width: number; height: number }> = { phone: { width: 390, height: 780 }, laptop: { width: 1280, height: 800 } };
