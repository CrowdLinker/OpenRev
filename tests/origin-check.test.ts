import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import { testRuntime } from "./helpers";

// The dashboard's API refuses writes whose Origin isn't the instance's own, so another website can't use a signed-in
// browser. Behind a reverse proxy the instance's own address is what the proxy forwards, or PUBLIC_URL.

/** `host` is what the proxy forwards as the Host header (the request URL's host, as the server sees it). */
async function signup({ host, ...headers }: { host: string; origin: string; "x-forwarded-host"?: string }, publicUrl?: string) {
  const rt = await testRuntime();
  rt.config.publicUrl = publicUrl;
  const app = createApp(() => rt);
  return app.request(`http://${host}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ email: "olive@example.com", name: "Olive", password: "correct-horse-9" }),
  });
}

describe("cross-origin check on dashboard writes", () => {
  it("accepts the origin the proxy forwards as the host", async () => {
    expect((await signup({ host: "analytics.example.com", origin: "https://analytics.example.com" })).status).toBe(200);
    expect((await signup({ host: "127.0.0.1:3000", "x-forwarded-host": "analytics.example.com:8443", origin: "https://analytics.example.com:8443" })).status).toBe(200);
  });

  it("accepts PUBLIC_URL's origin when the proxy forwards the host without its port", async () => {
    // nginx's `proxy_set_header Host $host;` drops the port, so on https://example.com:8443 the two never match.
    const headers = { host: "analytics.example.com", origin: "https://analytics.example.com:8443" };
    expect((await signup(headers)).status).toBe(403);
    expect((await signup(headers, "https://analytics.example.com:8443")).status).toBe(200);
    expect((await signup(headers, "https://analytics.example.com:8443/analytics")).status).toBe(200);
  });

  it("still refuses other origins, whatever PUBLIC_URL is", async () => {
    for (const origin of ["https://evil.example", "http://analytics.example.com:8443", "https://analytics.example.com:9000", "https://analytics.example.com.evil.example:8443", "null"]) {
      const res = await signup({ host: "analytics.example.com", origin }, "https://analytics.example.com:8443");
      expect(res.status, origin).toBe(403);
      expect(await res.json()).toEqual({ error: "Cross-origin request blocked" });
    }
    expect((await signup({ host: "analytics.example.com", origin: "https://evil.example" }, "not a url")).status).toBe(403);
  });
});
