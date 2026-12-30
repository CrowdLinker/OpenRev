import type { FailedAnswer, FailedPayment, Settled } from "../services/failed-payments";
import type { NormalizedGoal, NormalizedPayment, PaymentLink, PaymentRef } from "../services/payments";
import type { Product, Sold } from "./products";

export interface ProviderField {
  key: string;
  label: string;
  type: "text" | "password" | "textarea" | "select";
  required?: boolean;
  placeholder?: string;
  /** Short help text shown under the field (plain text, may contain `code`). */
  help?: string;
  options?: { value: string; label: string }[];
  /** Secret values are encrypted at rest and never sent back to the browser. */
  secret?: boolean;
  /**
   * Cleans a submitted value (already trimmed) before it is saved and returns what to store; empty clears the setting.
   * Throws an Error whose message tells the user what to fix when the value is invalid.
   */
  normalize?(value: string): string;
}

export interface WebhookRequest {
  /** Raw request body exactly as received (needed for signature verification). */
  rawBody: string;
  headers: Headers;
  url: URL;
  method: string;
}

export type ProviderConfig = Record<string, string | undefined>;

/** A permission that a key needs, named as on the provider's own screen. */
export interface KeyPermission {
  /** Name and access, e.g. "Webhook Endpoints: Write". */
  label: string;
  /** What the provider's search finds it by, if it has one. */
  code?: string;
  /** What OpenRev needs it for. */
  why: string;
  /** Connecting fails without it. The others can be left out, and `why` then doesn't work. */
  required?: boolean;
}

/** A webhook as the provider lists it. */
export interface RemoteWebhook {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  /** The text OpenRev gave it when it made it (`create`), or null for any other webhook. */
  marker: string | null;
}

/**
 * Connecting with one key: OpenRev makes the webhook at the provider itself (services/one-key.ts). Every function throws
 * a KeyError (providers/one-key.ts), whose message never holds what the provider answered.
 */
export interface OneKey {
  /** The config field that holds the key. */
  field: string;
  /** Other config fields that follow from the key, e.g. the environment. Nobody can change them apart from it. */
  sets?: string[];
  label: string;
  placeholder: string;
  /** What the provider calls its test mode, if not that. */
  testName?: string;
  /** The provider takes each address only once, so ours has to differ from one that someone added by hand. */
  uniqueUrls?: boolean;
  /** Other fields worth filling in along with the key, because they decide what's counted. */
  options?: string[];
  /** Where to make a key, and what to do there. */
  keyPage: string;
  steps: string[];
  permissions: KeyPermission[];
  /** Where the provider lists its webhooks. */
  webhooksPage: string;
  /** Looks at the key itself: whether it's for test mode, and the settings to use it with. Refuses keys of the wrong kind. */
  read(key: string): Promise<{ test: boolean; config: ProviderConfig }>;
  /** Every webhook of the account. Also shows whether the key works. */
  list(config: ProviderConfig): Promise<RemoteWebhook[]>;
  create(config: ProviderConfig, webhook: { url: string; events: string[]; marker: string }): Promise<{ id: string; secret: string }>;
  update(config: ProviderConfig, id: string, change: { url?: string; events?: string[]; enabled?: true }): Promise<void>;
  /** Also fine when it's gone already. */
  remove(config: ProviderConfig, id: string): Promise<void>;
  /** The labels of the optional permissions that the key lacks. */
  missing(config: ProviderConfig): Promise<string[]>;
}

export interface ProviderResult {
  payments: NormalizedPayment[];
  /** Reserved goals such as `free_trial`, `trial_started`, `subscription_ended`. */
  goals?: NormalizedGoal[];
  /** Payments that belong to a subscription, when the provider says so apart from the payment. */
  links?: PaymentLink[];
  /** Other ids of payments, when refunds name a payment by one that the payment itself doesn't carry. */
  refs?: PaymentRef[];
  /** A payment that failed. Never revenue: it's kept apart (services/failed-payments.ts). */
  failed?: FailedPayment;
  /** What became of a payment that may have failed before. */
  settled?: Settled;
  /** What was sold, for "Products to count". Without it, the event counts whatever that setting says. */
  sold?: Sold;
  /** Set when the event was valid but not relevant (the answer to the webhook says it). */
  ignored?: string;
  /** The provider says this event is from its test mode. Left out when it doesn't say: a real sale is never taken for a test. */
  test?: boolean;
  /** When the provider made the event (ms). Only needed by providers with `oneKey`. */
  sentAt?: number | null;
  /** The request was accepted without a signature (e.g. WooCommerce's setup ping), so it says nothing about the integration's health. */
  unsigned?: boolean;
}

export interface ImportPage {
  payments: NormalizedPayment[];
  links?: PaymentLink[];
  /**
   * What was sold, by transaction id, for "Products to count". Only read when that's set. A refund that isn't in here
   * goes by whether its sale is stored.
   */
  sold?: Map<string, Sold>;
  /** The name of the account that was read, when the provider tells it. */
  account?: string | null;
  nextCursor: string | null;
}

/** A paid sale as the provider lists it. */
export interface ListedSale {
  /** The provider's own id first, then the others a stored payment may have. */
  ids: string[];
  /** In minor units, less what was refunded or disputed so far. */
  amount: number;
  currency: string;
  /** When it was paid (ms). */
  at: number;
  /** All that tells who paid: the provider's id and the email. One person can have several of each. */
  customer: (string | null | undefined)[];
  test: boolean;
}

export interface RecentSales {
  /** The setting that holds the key. */
  field: string;
  /** It follows "Products to count". */
  byProduct?: boolean;
  /** Reads one page, newest first or only what's new enough. Throws a KeyError, which never holds the provider's own words. */
  read(config: ProviderConfig, since: number, cursor: string | null): Promise<{ sales: ListedSale[]; nextCursor: string | null }>;
}

export interface PaymentProvider {
  /** Stable identifier, also used in webhook URLs and the `payments.provider` column. */
  id: string;
  name: string;
  website: string;
  /** Built from the provider's documentation and not yet used with a real account. The dashboard says so. */
  beta?: boolean;
  /** One-paragraph explanation shown in the dashboard. */
  description: string;
  /** Configuration fields rendered in the dashboard. */
  fields: ProviderField[];
  /** Webhook events the user must subscribe to in the provider dashboard. */
  events: string[];
  /** Which of `events` are only about failed payments: a webhook that was made by hand before may lack them. */
  failedEvents?: string[];
  /** It says whether a bill that failed is tried again. Without that, nobody can be told that it failed for good. */
  saysLastTry?: boolean;
  /** Metadata key(s) the developer should attach at checkout (shown in setup instructions). */
  metadataHint?: string;
  /** Its events say whether they're from its test mode. For the others, the owner says so of the whole connection. */
  marksTests?: boolean;
  /** False when webhooks prove themselves with a secret address (`?token=`) instead of a signature. Signed when absent, so a provider that uses urlTokenMatches needs it. */
  signsWebhooks?(config: ProviderConfig): boolean;
  /**
   * The website's owner runs the system behind this provider, such as their own shop or server. What comes from it, by
   * webhook or import, is then only what the owner says. Also for a provider whose API address the owner types in.
   */
  ownerRun?: boolean;
  /** Optional: OpenRev can make the webhook itself, with a key. */
  oneKey?: OneKey;
  /** Returns true when the request is authentic. */
  verify(req: WebhookRequest, config: ProviderConfig): Promise<boolean>;
  /** Converts a webhook payload into normalized payments / goals. */
  parse(req: WebhookRequest, config: ProviderConfig): Promise<ProviderResult>;
  /** Optional: import historical payments with API credentials (paginated). */
  importHistory?(config: ProviderConfig, cursor: string | null): Promise<ImportPage>;
  /** Optional: what customers paid since a time and the seller kept, for public numbers. */
  recentSales?: RecentSales;
  /** Optional: the account's products, to pick "Products to count" from by name. Throws a KeyError. */
  listProducts?(config: ProviderConfig): Promise<{ products: (Product & { archived?: boolean })[]; more: boolean }>;
  /** Optional: refuses "Products to count" with settings it can't work with, such as without a key when events don't say what was sold. */
  checkProducts?(config: ProviderConfig): Promise<void>;
  /** Optional: asks what the event of a failed payment leaves out. Throws when there's no answer. */
  askFailed?(config: ProviderConfig, paymentId: string): Promise<FailedAnswer>;
  /** Optional: the last checkout opened since a time (ms), paid or not, with the API key in field `apiKey`. For trying the checkout. */
  lastCheckout?(config: ProviderConfig, since: number): Promise<NormalizedPayment | null>;
}
