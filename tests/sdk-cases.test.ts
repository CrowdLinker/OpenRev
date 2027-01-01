import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cases from "../packages/sdk-cases/cases.json";
import forms from "../packages/sdk-cases/forms.json";
import tests from "../packages/sdk-cases/tests.json";
import { createClient } from "../packages/react-native/core.js";
import { answerOf, optionsOf } from "../packages/react-native/forms.js";
import { murmur3, pickVersion, placeOf } from "../packages/react-native/tests.js";
import * as server from "../src/shared/tests";

// Runs packages/sdk-cases/cases.json, tests.json for A/B tests and flags, and forms.json, against the React Native SDK. The Swift and Kotlin SDKs run the same files.

type Step = [string, ...unknown[]];
interface Case {
  name: string;
  skip?: Record<string, string>;
  steps: Step[];
  expect?: (string | [string, Record<string, unknown>])[];
  expectCounts?: Record<string, number>;
  /** How often the app may ask for the tests. */
  asked?: number;
  /** The version in the event is the one for this id of it. */
  versionOf?: "session";
}
type Payload = Record<string, unknown> & { id: string; type: string; href: string; visitorId: string; sessionId: string; name?: string };

const APP = "app://com.example.app";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function run(c: Case): Promise<{ events: Payload[]; asked: string[] }> {
  const storage = new Map<string, string>();
  const received = new Map<string, Payload>();
  let network = "ok";
  let poison = "";
  let poisonStatus = 500;
  const asked: string[] = [];
  let live: { visits: boolean; tests: unknown[] } = { visits: false, tests: [] };
  const drafts = new Map<string, unknown>();
  let liveForms: unknown[] = [];
  const answer = (status: number, body: string) => new Response(body, { status });
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (!init?.method) {
      asked.push(url);
      if (network === "offline") throw new Error("offline");
      if (network === "html") return answer(200, "<html>Sign in</html>");
      if (url === "https://openrev.test/api/forms?website=site1234&app=1") return answer(200, JSON.stringify({ forms: liveForms }));
      const secret = /^https:\/\/openrev\.test\/api\/tests\/site1234(?:\?preview=(\w+))?$/.exec(url)![1];
      const draft = drafts.get(secret);
      return answer(200, JSON.stringify({ v: 1, domain: "example.com", ...live, tests: [...live.tests, ...(draft ? [draft] : [])] }));
    }
    const event = JSON.parse(String(init?.body)) as Payload;
    expect(url).toBe(`https://openrev.test/api/${["shown", "answer"].includes(event.type) ? "forms" : "events"}`);
    if (network === "offline") throw new Error("offline");
    if (network === "html") return answer(200, "<html>Sign in</html>");
    if (poison && (event.name ?? event.type) === poison) return answer(poisonStatus, "<html>Error</html>");
    if (/^\d+$/.test(network)) return answer(Number(network), '{"ok":false}');
    const key = event.type === "shown" ? String(received.size) : event.id; // OpenRev doesn't know those again
    if (!received.has(key)) received.set(key, event);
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
    else if (step === "tests") live = { visits: b === "visits", tests: a.map((t: any) => (t?.endsIn ? { ...t, until: Date.now() + t.endsIn } : t)) };
    else if (step === "forms") liveForms = a;
    else if (step === "showForm") {
      const shown = await app().showForm(a);
      expect(shown.reason ?? "shown", `showForm ${a}`).toBe(b);
      if (shown.form) expect(shown.form).toEqual(liveForms.find((f: any) => f.id === a));
    } else if (step === "dropForm") await app().showForm(a, () => false);
    else if (step === "answer" && times === "fast") expect((await Promise.all([app().sendAnswers(a, b), vi.advanceTimersByTimeAsync(1000)]))[0], `answer ${a}`).toBe(true);
    else if (step === "answer") expect(await app().sendAnswers(a, b, { completed: times !== "halfway" }), `answer ${a}`).toBe(times !== "refused");
    else if (step === "draft") drafts.set(a, b);
    else if (step === "testsReady") await Promise.all([app().testsReady(), vi.advanceTimersByTimeAsync(1000)]);
    else if (step === "on") expect(app().on(a), `on ${a}`).toBe(b);
    else if (step === "version") expect(app().version(a), `version ${a}`).toBe(b);
    else if (step === "seen") app().seen(a);
    else if (step === "background") (app().background(), await vi.advanceTimersByTimeAsync(0));
    else if (step === "foreground") (app().foreground(), await vi.advanceTimersByTimeAsync(0));
    else throw new Error(`Unknown step ${step}`);
  }
  return { events: [...received.values()], asked };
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

  for (const c of [...cases, ...tests.cases, ...forms.cases] as unknown as Case[]) {
    const reason = c.skip?.["react-native"];
    it.skipIf(!!reason)(reason ? `${c.name} (${reason})` : c.name, async () => {
      const { events, asked } = await run(c);
      if (c.asked !== undefined) expect(asked).toHaveLength(c.asked);
      if (c.versionOf) expect(events.at(-1)!.tests).toEqual({ "pricing-headline": placeOf("pricing-headline", events.at(-1)!.sessionId) < 5000 ? "original" : "new" });
      for (const e of events) expect(e.id).toMatch(UUID);
      if (c.expectCounts) {
        const counts: Record<string, number> = {};
        for (const e of events) counts[e.name ?? e.type] = (counts[e.name ?? e.type] ?? 0) + 1;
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

  it("offers the options of a question, and makes an answer of what was picked", () => {
    const question = (fields: object) => ({ id: "q1", type: "one", title: "", hint: "", optional: false, options: [], other: false, shuffle: false, low: "", high: "", ...fields }) as Parameters<typeof optionsOf>[0];
    for (const c of forms.answers) expect(answerOf(question(c.question), c.picked, c.text), JSON.stringify(c)).toEqual(c.answer);
    for (const c of forms.options) expect(optionsOf(question(c.question), "Other"), JSON.stringify(c)).toEqual(c.options);
    const letters = [..."abcdef"].map((id) => ({ id, label: id }));
    const mixed = optionsOf(question({ options: letters, shuffle: true, other: true }), "Other", ((n = 0) => () => [0.9, 0.1, 0.5, 0.3, 0.8, 0.2][n++])());
    expect(mixed.map((o: any) => o.id).join("")).toBe("bfdceaother");
  });

  it("calculates versions as the server does", () => {
    for (const { key, unit, hash, place } of tests.places) {
      for (const code of [{ murmur3, placeOf }, server]) {
        expect(code.murmur3(`${key}:${unit}`)).toBe(hash);
        expect(code.placeOf(key, unit)).toBe(place);
      }
    }
    for (let i = 0; i < 500; i++) {
      const unit = `visitor-${i * 7919}`;
      const test: server.LiveTest = { key: `test-${i % 7}`, kind: i % 2 ? "test" : "flag", versions: [["on", (i * 37) % 10_001], ["off", 10_000 - ((i * 37) % 10_001)]], otherwise: "off", ...(i % 5 ? {} : { until: 100 }) };
      for (const who of [unit, null]) expect(pickVersion(test, who, 100)).toEqual(server.pickVersion(test, who, 100));
    }
  });
});
