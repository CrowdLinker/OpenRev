/**
 * The parameters ad platforms add to an ad's address. All but `gad_campaignid` point to one click of one person, so only
 * whether one is there counts: its value is never stored.
 */
export const CLICK_ID_PARAMS = ["gclid", "gbraid", "wbraid", "gad_campaignid", "msclkid", "fbclid", "ttclid", "li_fat_id", "twclid", "sccid", "epik", "rdt_cid", "oppref"];

const IN_HASH = new RegExp(`([#?&])(?:${CLICK_ID_PARAMS.join("|")})(?:=[^&]*)?(?=&|$)`, "gi");

/** The hash of an address (`#/pricing?oppref=x`) without click ids. Websites that route in the hash have it in their paths. */
export const hashWithoutClickIds = (hash: string): string => {
  const rest = hash.replace(IN_HASH, "$1");
  return rest === hash ? hash : rest.replace(/&{2,}/g, "&").replace(/([#?])&/g, "$1").replace(/[#?&]+$/, "");
};

/** Whether the website has its pages in the hash: #/account. */
export const hasRoute = (hash: string) => /^#!?\//.test(hash);
