/** What visits can be broken down by, with the column of `sessions` that holds it. */
export const SESSION_DIMENSIONS = {
  channel: "channel",
  source: "source",
  referrer: "referrer_domain",
  utm_source: "utm_source",
  utm_medium: "utm_medium",
  utm_campaign: "utm_campaign",
  utm_term: "utm_term",
  utm_content: "utm_content",
  ref: "ref",
  entry_page: "entry_page",
  exit_page: "exit_page",
  hostname: "hostname",
  country: "country",
  region: "region",
  city: "city",
  device: "device",
  browser: "browser",
  os: "os",
} as const;

export type SessionDimension = keyof typeof SESSION_DIMENSIONS;
