/** Why a payment failed, in groups that tell the owner something. A provider's own codes are more than anyone wants to read. */
export const FAILED_REASONS = {
  insufficient_funds: "Not enough money on the card or account",
  expired: "The card has expired",
  declined: "The bank refused it without saying why",
  authentication: "The buyer didn't confirm it with their bank",
  wrong_details: "The card details were wrong",
  card_unusable: "The card or account is blocked or no longer valid",
  suspected_fraud: "It was blocked as possible fraud",
  not_supported: "The card doesn't work for this kind of purchase or currency",
  canceled: "The buyer refused or canceled it",
  no_method: "There's no card or account to charge",
  processing: "Something went wrong at the bank or the payment provider",
} as const;
export type FailedReason = keyof typeof FAILED_REASONS;

export const failedReason = (reason: string | null): string => FAILED_REASONS[reason as FailedReason] ?? "Not known";
