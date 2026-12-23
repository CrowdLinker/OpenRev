import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cases from "../packages/sdk-cases/cases.json";
import { createClient } from "../packages/react-native/core.js";

// Runs packages/sdk-cases/cases.json against the React Native SDK. The Swift and Kotlin SDKs run the same file.

type Step = [string, ...unknown[]];
interface Case {
  name: string;
  skip?: Record<string, string>;
  steps: Step[];
  expect?: (string | [string, Record<string, unknown>])[];
  expectCounts?: Record<string, number>;
}
type Payload = Record<string, unknown> & { id: string; type: string; href: string; visitorId: string; sessionId: string; name?: string };

const APP = "app://com.example.app";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function run(c: Case): Promise<Payload[]> {
  const storage = new Map<string, string>();
  const received = new Map<string, Payload>();
  let network = "ok";
  let poison = "";
  let poisonStatus = 500;
  const answer = (status: number, body: string) => new Response(body, { status });
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const event = JSON.parse(String(init?.body)) as Payload;
    if (network === "offline") throw new Error("offline");
    if (network === "html") return answer(200, "<html>Sign in</html>");
    if (poison && event.name === poison) return answer(poisonStatus, "<html>Error</html>");
    if (/^\d+$/.test(network)) return answer(Number(network), '{"ok":false}');
    if (!received.has(event.id)) received.set(event.id, event);
    if (network === "lost") throw new Error("connection lost");
    return answer(202, '{"ok":true}');
  }) as typeof fetch;
  const start = (initialURL: string | null) =>
    createClient({
      host: "https://openrev.test/",
      websiteId: "site1234",
      appId: "com.example.app",
      appVersion: "2.3.1",
      platform: { os: "ios", osVersion: "17.4", device: "phone", language: "en-CA" },
      storage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) },
      initialURL,
      fetch: fetchFn,
    });

  let client: ReturnType<typeof createClient> | null = null;
  const app = () => (client ??= start(null));
  for (const [step, a, b, times] of c.steps as [string, any, any, any][]) {
    if (step === "network") network = a;
    else if (step === "poison") ((poison = a), (poisonStatus = b ?? 500));
    else if (step === "launchURL") client = start(a);
    else if (step === "restart") client = null;
    else if (step === "wait") (app(), await vi.advanceTimersByTimeAsync(a));
    else if (step === "screen") await app().screen(a);
    else if (step === "track") for (let i = 0; i < (times ?? 1); i++) await app().track(a, b ?? undefined);
    else if (step === "identify") await app().identify(a);
    else if (step === "payment") await app().payment(a);
    else if (step === "optOut") await app().optOut(a);
    else if (step === "link") await app().handleURL(a);
    else if (step === "installReferrer") await app().setInstallReferrer(a);
    else if (step === "background") (app().background(), await vi.advanceTimersByTimeAsync(0));
    else if (step === "foreground") (app().foreground(), await vi.advanceTimersByTimeAsync(0));
    else throw new Error(`Unknown step ${step}`);
  }
  return [...received.values()];
}

/** React Native's own class before 0.80 (Libraries/Blob/URLSearchParams.js): no parsing, and the rest throws or is missing. */
class OldReactNativeSearchParams {
  private pairs: [string, string][] = [];
  constructor(params?: unknown) {
    if (typeof params === "object" && params) for (const [k, v] of Object.entries(params)) this.pairs.push([k, String(v)]);
  }
  get() {
    throw new Error("URLSearchParams.get is not implemented");
  }
  toString() {
    return this.pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  }
}

describe("shared SDK cases (React Native)", () => {
  // What Node has and React Native doesn't: the SDK must not need it.
  beforeEach(() => {
    vi.stubGlobal("URLSearchParams", OldReactNativeSearchParams);
    vi.stubGlobal("URL", undefined);
    vi.useFakeTimers({ now: 1_750_000_000_000 });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  for (const c of cases as unknown as Case[]) {
    const reason = c.skip?.["react-native"];
    it.skipIf(!!reason)(reason ? `${c.name} (${reason})` : c.name, async () => {
      const events = await run(c);
      for (const e of events) expect(e.id).toMatch(UUID);
      if (c.expectCounts) {
        const counts: Record<string, number> = {};
        for (const e of events) counts[e.name!] = (counts[e.name!] ?? 0) + 1;
        expect(counts).toEqual(c.expectCounts);
        return;
      }
      const visitors: string[] = [];
      const sessions: string[] = [];
      const label = (id: string, seen: string[], prefix: string) => {
        if (!UUID.test(id)) return id;
        if (!seen.includes(id)) seen.push(id);
        return `${prefix}${seen.indexOf(id) + 1}`;
      };
      const lines = events.map((e) => `${label(e.visitorId, visitors, "v")} ${label(e.sessionId, sessions, "s")} ${e.type} ${e.href.replace(APP, "")}`);
      expect(lines).toEqual(c.expect!.map((x) => (typeof x === "string" ? x : x[0])));
      c.expect!.forEach((x, i) => {
        if (typeof x !== "string") expect(events[i]).toMatchObject(x[1]);
      });
    });
  }
});
