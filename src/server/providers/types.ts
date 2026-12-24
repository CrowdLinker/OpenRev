import type { NormalizedGoal, NormalizedPayment, PaymentLink, PaymentRef } from "../services/payments";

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

export interface ProviderResult {
  payments: NormalizedPayment[];
  /** Reserved goals such as `free_trial`, `trial_started`, `subscription_ended`. */
  goals?: NormalizedGoal[];
  /** Payments that belong to a subscription, when the provider says so apart from the payment. */
  links?: PaymentLink[];
  /** Other ids of payments, when refunds name a payment by one that the payment itself doesn't carry. */
  refs?: PaymentRef[];
  /** Set when the event was valid but not relevant (the answer to the webhook says it). */
  ignored?: string;
  /** The provider says this event is from its test mode. Left out when it doesn't say: a real sale is never taken for a test. */
  test?: boolean;
  /** The request was accepted without a signature (e.g. WooCommerce's setup ping), so it says nothing about the integration's health. */
  unsigned?: boolean;
}

export interface ImportPage {
  payments: NormalizedPayment[];
  links?: PaymentLink[];
  /** The name of the account that was read, when the provider tells it. */
  account?: string | null;
  nextCursor: string | null;
}

export interface PaymentProvider {
  /** Stable identifier, also used in webhook URLs and the `payments.provider` column. */
  id: string;
  name: string;
  website: string;
  /** One-paragraph explanation shown in the dashboard. */
  description: string;
  /** Configuration fields rendered in the dashboard. */
  fields: ProviderField[];
  /** Webhook events the user must subscribe to in the provider dashboard. */
  events: string[];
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
  /** Returns true when the request is authentic. */
  verify(req: WebhookRequest, config: ProviderConfig): Promise<boolean>;
  /** Converts a webhook payload into normalized payments / goals. */
  parse(req: WebhookRequest, config: ProviderConfig): Promise<ProviderResult>;
  /** Optional: import historical payments with API credentials (paginated). */
  importHistory?(config: ProviderConfig, cursor: string | null): Promise<ImportPage>;
  /** Optional: the last checkout opened since a time (ms), paid or not, with the API key in field `apiKey`. For trying the checkout. */
  lastCheckout?(config: ProviderConfig, since: number): Promise<NormalizedPayment | null>;
}
