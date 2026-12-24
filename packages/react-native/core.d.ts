import type { OpenRevClient, OpenRevOptions } from "./index.js";
export const VERSION: string;
export interface InstallFacts {
  installedAt?: number;
  updatedAt?: number;
  referrer?: string;
  clickedAt?: number;
  reinstall?: boolean;
  appleToken?: string;
  /** The store had no time. */
  askAgain?: boolean;
}
export function createClient(
  options: OpenRevOptions & {
    storage: NonNullable<OpenRevOptions["storage"]>;
    platform?: { os?: string; osVersion?: string; device?: "phone" | "tablet"; screenWidth?: number; language?: string };
    readInstall?: (first: boolean) => Promise<InstallFacts | null>;
    initialURL?: Promise<string | null> | string | null;
    fetch?: typeof fetch;
    now?: () => number;
  },
): OpenRevClient;
