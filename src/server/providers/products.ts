import type { ProviderConfig, ProviderField } from "./types";

/**
 * "Products to count" (`productIds`): one account at a provider often sells for several websites, and each of them counts
 * its own products only. Empty counts everything.
 *
 * A provider says what was sold (`Sold`), here or in an import. What follows from it is the same for every provider, and
 * is decided in services/products.ts.
 */

/** Most products one connection can count: every product of an app, with room for old versions of them. */
export const MAX_PRODUCTS = 50;

/** How many pages of 100 products are read to pick from. */
export const PRODUCT_PAGES = 5;

/**
 * Payments per page of an import with a list, where the provider may have to be asked about each of them: a Worker on
 * Cloudflare's Free plan may make 50 outside requests per run.
 */
export const IMPORT_PAGE = 40;

export interface Product {
  id: string;
  name?: string | null;
}

/** What an event or a listed payment is for. */
export interface Sold {
  /** What the reason calls it: "order", "payment", "subscription". */
  what: string;
  /**
   * The products, or none when the sale has no product. A function when the event doesn't say: it asks the provider, and
   * throws when that fails, so that the provider sends the event again.
   */
  products: Product[] | (() => Promise<Product[]>);
  /** There are more products than these. None of them being listed then says nothing. */
  more?: boolean;
  /** Set when these are all the products of this subscription from then on (ms). */
  subscription?: { id: string; at: number };
}

const split = (value: string) => value.split(/[\s,]+/).filter(Boolean);
/** No provider has ids that differ only in this, and people paste them in capitals. */
const same = (id: string) => id.toLowerCase();

/** The products a website counts, or null when it counts all of them. */
export function productFilter(config: ProviderConfig): Set<string> | null {
  const ids = split(config.productIds ?? "").map(same);
  return ids.length ? new Set(ids) : null;
}

export const isListed = (list: ReadonlySet<string>, products: Product[]) => products.some((p) => list.has(same(p.id)));

/** The setting with one more product, or as it was when it's there already. */
export function withProduct(productIds: string | undefined, id: string): string {
  const ids = split(productIds ?? "");
  return (ids.some((x) => same(x) === same(id)) ? ids : [...ids, id]).join("\n");
}

/** Why a sale isn't counted. It goes into the answer to the webhook, which the provider shows in its list of deliveries. */
function whyNot(what: string, products: Product[]): string {
  if (!products.length) return `${what} has no product, and Products to count is set`;
  return `${what} for product ${[...new Set(products.map((p) => p.id))].join(", ")}, which isn't in Products to count`;
}

/**
 * What the list says about these products: yes, no with the reason, or "unknown" when it can't tell. That's a sale
 * without a product, or with `more` than are given: services/products.ts then looks for other signs. Without a list
 * everything counts.
 */
export function countsHere(config: ProviderConfig, { what, products, more }: { what: string; products: Product[]; more?: boolean }): { counts: true } | { counts: false | "unknown"; reason: string } {
  const list = productFilter(config);
  if (!list || isListed(list, products)) return { counts: true };
  return { counts: products.length && !more ? false : "unknown", reason: whyNot(what, products) };
}

/** Products from ids as they come in payloads, without what's missing. */
export const productsOf = (...ids: unknown[]): Product[] => ids.filter((id): id is string => typeof id === "string" && !!id).map((id) => ({ id }));

/** Cleans the setting before it's saved: ids, one per line or comma-separated, kept one per line. */
export function normalizeProducts(value: string, provider: string, example: string, valid: RegExp): string {
  const ids: string[] = [];
  const known = new Set<string>();
  for (const id of split(value)) {
    if (known.has(same(id))) continue;
    known.add(same(id));
    ids.push(id);
  }
  const bad = ids.find((id) => !valid.test(id));
  if (bad) throw new Error(notAProduct(bad, provider, example));
  if (ids.length > MAX_PRODUCTS) throw new Error(`At most ${MAX_PRODUCTS} products (${ids.length} given).`);
  return ids.join("\n");
}

export const notAProduct = (id: string, provider: string, example: string) => `"${id.slice(0, 40)}" is not a ${provider} product id. Ids look like ${example}.`;

/** The field itself. `where` says how to copy an id at the provider. */
export function productField(provider: string, example: string, normalize: (value: string) => string, where: string): ProviderField {
  return {
    key: "productIds",
    label: "Products to count",
    type: "textarea",
    placeholder: example,
    normalize,
    help:
      `For an account that sells for several websites: the products of this one, up to ${MAX_PRODUCTS}. Sales, renewals and refunds of other products are left out. ` +
      `Leave empty to count every product. A sale of several products counts in full once one of them is listed, so if two websites list one each, both count the whole amount. ${where}`,
  };
}
