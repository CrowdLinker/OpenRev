import { afterAll } from "vitest";

/**
 * Tests talk to nobody outside this computer. A test that needs an answer from another website brings a fake one
 * (`vi.stubGlobal("fetch", …)`), and this is what's there without one: it refuses, and the file fails with the address.
 * A refusal alone isn't enough, because much of what OpenRev sends, such as emails, may fail without anyone noticing.
 */
const real = globalThis.fetch;
// Global, so that offline.test.ts can look at it.
const asked = ((globalThis as { askedOutside?: Set<string> }).askedOutside ??= new Set<string>());

/**
 * Asked for in passing by many tests that are about something else, so these always answer that they have nothing:
 * OpenRev then uses its own table of exchange rates, which is the same every day, and a letter instead of a website's picture.
 */
const NOTHING: Record<string, number> = { "api.frankfurter.dev": 503, "open.er-api.com": 503, "icons.duckduckgo.com": 404 };

const isLocal = (host: string) => host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\./.test(host);

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
  if (!/^https?:$/.test(url.protocol) || isLocal(url.hostname)) return real(input, init);
  if (url.hostname in NOTHING) return new Response(null, { status: NOTHING[url.hostname] });
  asked.add(url.origin);
  throw new TypeError(`Tests may not call ${url.origin}. Give this one a fake fetch (tests/offline.ts)`);
};

afterAll(() => {
  const all = [...asked];
  asked.clear();
  if (all.length) throw new Error(`This file called ${all.join(", ")}. Give it a fake fetch, and wait for what's sent on the side before it's taken away (tests/offline.ts)`);
});
