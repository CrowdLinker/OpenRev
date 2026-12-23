import { useEffect, useState, type ReactNode } from "react";
import { useLocation, useSearch } from "wouter";
import { api, useApi } from "../lib/api";
import { useAuth } from "../lib/context";
import { Button } from "./ui";

/** What a website connects Google for: importing GA4 history, Search Console, or Google Ads. */
export type GooglePurpose = "ga4" | "search-console" | "google-ads";

export interface GoogleConnections {
  available: boolean;
  connections: Record<GooglePurpose, { connected_by: string | null; created_at: number } | null>;
}

export interface GoogleProperty {
  id: string;
  name: string;
  account: string;
}

/** The messages for the codes the sign-in comes back with (`google_error`). The address never carries the text. */
const ERRORS: Record<string, string> = {
  state: "That Google sign-in expired or was already used. Start again with Connect with Google.",
  expired: "The Google sign-in took longer than 10 minutes. Try again.",
  forbidden: "Only the website's admins and owners can connect Google.",
  denied: "Google access wasn't granted. Connect again when you're ready.",
  scope: "Google didn't give OpenRev read access. Connect again and tick the box on Google's page.",
  exchange: "Google didn't complete the sign-in. Try again.",
  client: "Google sign-in is set up wrong on this instance: its OAuth client was rejected. Its operator should check the Google settings.",
  not_configured: "Connect with Google isn't set up on this instance.",
};

/** Whether this instance offers "Connect with Google" (it has an OAuth client). */
export function useGoogleOAuth(): boolean {
  return !!useAuth().instance?.googleOAuth;
}

/**
 * What the Google sign-in came back with, for `purpose` (`?google=<purpose>`; null for the sign-ins that couldn't tell
 * which website they were for). Read once, then removed from the address.
 */
export function useGoogleReturn(purpose: GooglePurpose | null): { connected: boolean; error: string | null } | null {
  const search = useSearch();
  const [location, navigate] = useLocation();
  const [result, setResult] = useState<{ connected: boolean; error: string | null } | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(search);
    const code = q.get("google_error");
    if ((q.get("google") ?? null) !== purpose || (!purpose && !code)) return;
    setResult({ connected: !code, error: code ? (ERRORS[code] ?? ERRORS.exchange) : null });
    q.delete("google");
    q.delete("google_error");
    const rest = q.toString();
    navigate(rest ? `${location}?${rest}` : location, { replace: true });
  }, [search, purpose, location, navigate]);
  return result;
}

/** Google's consent page, or the instance's OAuth proxy: a web address, and http only for a proxy on this machine. */
export function isSignInAddress(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname));
  } catch {
    return false;
  }
}

/** Opens Google's consent page for the website and purpose. Google sends the browser back to this settings page. */
export function ConnectGoogleButton({
  siteId,
  purpose,
  onError,
  variant = "primary",
  disabled,
  children = "Connect with Google",
}: {
  siteId: string;
  purpose: GooglePurpose;
  onError: (err: unknown) => void;
  variant?: "primary" | "secondary" | "ghost";
  disabled?: boolean;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant={variant}
      loading={busy}
      disabled={disabled}
      onClick={async () => {
        setBusy(true);
        onError(null);
        try {
          const { url } = await api<{ url: string }>(`/api/sites/${siteId}/google/${purpose}/authorize`, { body: {} });
          if (!isSignInAddress(url)) throw new Error("Unexpected sign-in address");
          window.location.assign(url);
        } catch (err) {
          onError(err);
          setBusy(false);
        }
      }}
    >
      {children}
    </Button>
  );
}

/** The service account form, kept for instances and users who prefer a key: folded away under the Google button. */
export function ServiceAccountOption({ children }: { children: ReactNode }) {
  return (
    <details className="group rounded-lg border border-zinc-200 px-4 py-3 dark:border-zinc-800">
      <summary className="cursor-pointer text-sm font-medium text-zinc-600 select-none dark:text-zinc-400">Use a service account key instead</summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}

/** What the website's Google connection can read for `purpose`, with the suggested one (`match`). */
export function useGoogleProperties(siteId: string, purpose: GooglePurpose, enabled: boolean) {
  return useApi<{ properties: GoogleProperty[]; match: string | null }>(enabled ? `/api/sites/${siteId}/google/${purpose}/properties` : null);
}

/** Revokes the website's Google connection for `purpose` and deletes it. */
/** Deletes the website's connection; `revoke: false` doesn't revoke it at Google (which can affect other websites). */
export async function disconnectGoogle(siteId: string, purpose: GooglePurpose, { revoke = true }: { revoke?: boolean } = {}) {
  await api(`/api/sites/${siteId}/google/${purpose}${revoke ? "" : "?revoke=false"}`, { method: "DELETE" });
}
