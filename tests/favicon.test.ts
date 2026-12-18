import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import { testRuntime } from "./helpers";

const BASE = "http://openrev.test";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("referrer favicons", () => {
  let app: ReturnType<typeof createApp>;
  let fetched: string[] = [];

  /** Stands in for icons.duckduckgo.com. */
  const upstream = (respond: () => Response | Promise<Response>) =>
    vi.stubGlobal("fetch", async (url: string | URL) => {
      fetched.push(String(url));
      return respond();
    });

  beforeAll(async () => {
    const rt = await testRuntime();
    app = createApp(() => rt);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetched = [];
  });

  it("serves a real icon with the locked-down headers", async () => {
    upstream(() => new Response(PNG, { headers: { "Content-Type": "image/png" } }));
    const res = await app.request(`${BASE}/api/favicon/Stripe.com`);
    expect(fetched).toEqual(["https://icons.duckduckgo.com/ip3/stripe.com.ico"]);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cache-control")).toBe("public, max-age=604800, immutable");
  });

  it("never serves the upstream's type when it isn't a raster image", async () => {
    upstream(() => new Response("<script>alert(1)</script>", { headers: { "Content-Type": "text/html" } }));
    const res = await app.request(`${BASE}/api/favicon/example.org`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/x-icon");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  // A 204 is not a failed request in the browser's network tab, and its empty body still fires the <img>'s error
  // event, so the dashboard falls back to its globe icon (components/ui.tsx, Favicon).
  it("answers a domain without an icon with an empty 204, cached for a day", async () => {
    upstream(() => new Response(null, { status: 404 }));
    const res = await app.request(`${BASE}/api/favicon/lumen.example`);
    expect(fetched).toEqual(["https://icons.duckduckgo.com/ip3/lumen.example.ico"]);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  it("answers a name that can't be a domain with a 204, without asking the icon service", async () => {
    upstream(() => new Response(PNG, { headers: { "Content-Type": "image/png" } }));
    for (const name of ["a", "[::1]", "exa_mple.com"]) {
      const res = await app.request(`${BASE}/api/favicon/${encodeURIComponent(name)}`);
      expect(res.status).toBe(204);
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    }
    expect(fetched).toEqual([]);
  });

  // A temporary failure isn't a missing icon: caching it for a day would hide the icon long after the service recovers,
  // and not caching it at all would ask a rate-limited service again for every referrer on every dashboard load.
  it("answers a 204 cached for 5 minutes when the icon service fails for now", async () => {
    for (const status of [500, 503, 429, 408]) {
      upstream(() => new Response(null, { status }));
      const res = await app.request(`${BASE}/api/favicon/example.net`);
      expect(res.status, `upstream ${status}`).toBe(204);
      expect(res.headers.get("cache-control"), `upstream ${status}`).toBe("public, max-age=300");
    }
    for (const status of [404, 410]) {
      upstream(() => new Response(null, { status }));
      const res = await app.request(`${BASE}/api/favicon/example.net`);
      expect(res.headers.get("cache-control"), `upstream ${status}`).toBe("public, max-age=86400");
    }
  });

  it("answers a 204 cached for 5 minutes when the icon service can't be reached", async () => {
    upstream(() => Promise.reject(new TypeError("fetch failed")));
    const res = await app.request(`${BASE}/api/favicon/example.net`);
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
  });

  it("cancels the icon service's body when there's no icon", async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel: () => void (cancelled = true) });
    upstream(() => new Response(body, { status: 404 }));
    const res = await app.request(`${BASE}/api/favicon/example.net`);
    expect(res.status).toBe(204);
    expect(cancelled).toBe(true);
  });
});
