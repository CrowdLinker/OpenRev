/** Calls to a provider's webhook API, for connecting with one key (services/one-key.ts). */

/**
 * key: refused. ip: only taken from certain addresses. expired: it was valid once. permission: it can't do this. limit: no room for another webhook.
 * refused: the provider says no for another reason. down: no answer, or an error of its own, so it may have done it.
 */
export type KeyProblem = "key" | "ip" | "expired" | "permission" | "limit" | "refused" | "slow" | "down";

/** Says what went wrong without the provider's own words, which may hold parts of the key. */
export class KeyError extends Error {
  constructor(
    readonly problem: KeyProblem,
    message: string,
    /** The label of the permission that's missing. */
    readonly permission?: string,
  ) {
    super(message);
    this.name = "KeyError";
  }
}

const TIMEOUT_MS = 8000;

export interface Call {
  provider: string;
  key: string;
  method?: "GET" | "POST" | "PATCH" | "DELETE" | "PUT";
  headers?: Record<string, string>;
  body?: string;
  /** The label of the permission this needs. */
  permission: string;
  /** Tells apart what the status alone doesn't. Gets the provider's answer, which must not get into a message. */
  problem?(status: number, body: string): KeyProblem | undefined;
}

/** What to tell the owner, by problem. */
function message(provider: string, problem: KeyProblem, permission: string): string {
  switch (problem) {
    case "key":
      return `${provider} doesn't accept this key. Copy the whole key, and check that it wasn't deleted and hasn't expired.`;
    case "ip":
      return `${provider} only takes this key from certain IP addresses, and OpenRev's isn't one of them. Change the key's list of addresses in ${provider}, or make a key without one.`;
    case "expired":
      return `This key has expired. Make a new one in ${provider}.`;
    case "permission":
      return `The key lacks a permission: ${permission}. Edit the key in ${provider} to add it, then try again.`;
    case "limit":
      return `This ${provider} account has no room for another webhook. Delete one that you no longer need in ${provider}, then try again.`;
    case "slow":
      return `${provider} gets too many requests right now. Wait a minute, then try again.`;
    case "refused":
      return `${provider} refused this. Check your account there, or connect by hand.`;
    case "down":
      return `${provider} didn't answer. Try again in a moment.`;
  }
}

export const keyError = (provider: string, problem: KeyProblem, permission = "") => new KeyError(problem, message(provider, problem, permission), problem === "permission" ? permission : undefined);

/** Sends one request and returns the JSON answer, or null for a 404. Never follows a redirect: it would take the key along. */
export async function call<T = Record<string, unknown>>(url: string, c: Call): Promise<T | null> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(url, {
      method: c.method ?? "GET",
      headers: { Authorization: `Bearer ${c.key}`, Accept: "application/json", ...c.headers },
      body: c.body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    text = await res.text();
  } catch {
    throw keyError(c.provider, "down");
  }
  if (status === 404) return null;
  if (status >= 200 && status < 300) {
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw keyError(c.provider, "down");
    }
  }
  const known = c.problem?.(status, text);
  throw keyError(c.provider, known ?? (status === 401 ? "key" : status === 403 ? "permission" : status === 429 ? "slow" : status >= 500 || status === 408 ? "down" : "refused"), c.permission);
}
