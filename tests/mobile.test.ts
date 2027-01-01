import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import sdkPackage from "../packages/react-native/package.json";
import cases from "../packages/sdk-cases/cases.json";
import { createClient, VERSION } from "../packages/react-native/core.js";
import { createForms } from "../packages/react-native/forms.js";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { ingestEvent } from "../src/server/services/ingest";
import { invalidateSite } from "../src/server/services/sites";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const OKHTTP = "okhttp/4.12.0";

describe("React Native SDK package", () => {
  const options = (sent: string[], host = "https://openrev.test") => ({
    host,
    websiteId: "site1234",
    appId: "com.lumen.app",
    storage: { getItem: () => null, setItem: () => {} },
    fetch: (async (url: string, init?: RequestInit) => {
      sent.push(url, String(init?.body));
      return new Response("{}");
    }) as typeof fetch,
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports the version in its package.json", () => {
    expect(VERSION).toBe(sdkPackage.version);
  });

  it("sends a form's answers as they were given", async () => {
    const sent: Record<string, unknown>[] = [];
    const now = () => 0;
    const form = { id: "heard", version: 1, questions: [{ id: "q1", type: "many" }], when: { on: "app" } };
    const forms = createForms({ ask: async () => [form], visit: () => "s1", send: (e) => void sent.push(e), ready: Promise.resolve(), load: async () => null, save: async () => {}, now });
    await forms.show("heard");
    const answers = [{ q: "q1", choices: ["a"] }];
    expect(await forms.answer("heard", answers)).toBe(true);
    answers[0].choices.push("b");
    answers.pop();
    expect(sent[1].answers).toEqual([{ q: "q1", choices: ["a"] }]);
  });

  it("asks again for refused answers, and not after one that was taken", async () => {
    const form = (version: number) => ({ id: "heard", version, questions: [{ id: "q1", type: "one" }], when: { on: "app" } });
    const sent: Record<string, unknown>[] = [];
    let version = 1;
    const forms = createForms({ ask: async () => [form(version)], visit: () => "s1", send: (e) => void sent.push(e), ready: Promise.resolve(), load: () => null, save: () => {}, now: Date.now });
    const answers = [{ q: "q1", choices: ["a"] }];
    await forms.show("heard");
    const early = forms.answer("heard", answers, false);
    version = 2;
    await forms.show("heard");
    expect(await early).toBe(true);
    // The answers belong to the form they were given to.
    expect(sent.at(-1)).toMatchObject({ type: "answer", version: 1 });
    expect(await forms.answer("heard", answers)).toBe(true);
    forms.refused("heard", false); // the first one: they answered more since
    expect(await forms.show("heard")).toEqual({ reason: "answered" });
    forms.refused("heard", true);
    expect(await forms.show("heard")).toHaveProperty("form");
  });

  it("makes ids only from a secure random source", async () => {
    // React Native with react-native-get-random-values: getRandomValues, no randomUUID.
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: (a: Uint8Array<ArrayBuffer>) => real.getRandomValues(a) });
    const client = createClient(options([]));
    expect(await client.visitorId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    // Without one, it says what to install instead of making guessable ids.
    vi.stubGlobal("crypto", undefined);
    expect(() => createClient(options([]))).toThrow(/react-native-get-random-values/);
  });

  it("sends one event at a time, so events queued while offline go out once and in order", async () => {
    const sent: string[] = [];
    let online = false;
    const client = createClient({
      ...options([]),
      fetch: (async (_url: string, init?: RequestInit) => {
        if (!online) throw new Error("offline");
        sent.push(JSON.parse(String(init?.body)).name);
        await new Promise((r) => setTimeout(r, 5));
        return new Response("{}");
      }) as typeof fetch,
    });
    await client.track("a");
    await client.track("b");
    online = true;
    await Promise.all([client.track("c"), client.track("d")]);
    expect(sent).toEqual(["a", "b", "c", "d"]);
  });

  it("tries again after a second when the first events come before the network", async () => {
    vi.useFakeTimers();
    try {
      let online = false;
      let tries = 0;
      const sent: string[] = [];
      const client = createClient({
        ...options([]),
        fetch: (async (_url: string, init?: RequestInit) => {
          tries++;
          if (!online) throw new Error("offline");
          sent.push(JSON.parse(String(init?.body)).name);
          return new Response("{}");
        }) as typeof fetch,
      });
      await Promise.all([client.track("a"), client.track("b"), client.track("c")]);
      online = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual(["a", "b", "c"]);

      // Offline for longer: the waits get longer, and events in between don't postpone the next try.
      online = false;
      await client.track("d"); // the next try is in 1 s, then after 20 s
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(15_000);
      await client.track("e");
      online = true;
      tries = 0;
      await vi.advanceTimersByTimeAsync(4_900);
      expect(tries).toBe(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(sent).toEqual(["a", "b", "c", "d", "e"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a request without an answer after 30 seconds, and sends the event again", async () => {
    vi.useFakeTimers();
    try {
      const sent: { id: string; name: string }[] = [];
      let hang = true;
      const client = createClient({
        ...options([]),
        fetch: ((_url: string, init?: RequestInit) => {
          sent.push(JSON.parse(String(init?.body)));
          return hang ? new Promise(() => {}) : Promise.resolve(new Response("{}"));
        }) as typeof fetch,
      });
      const first = client.track("a");
      await vi.advanceTimersByTimeAsync(29_000);
      const second = client.track("b");
      hang = false;
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([first, second]);
      expect(sent.map((e) => e.name)).toEqual(["a", "a", "b"]);
      expect(sent[0].id).toBe(sent[1].id);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throws or rejects for what an app passes, or when the storage fails", async () => {
    const sent: string[] = [];
    const broken = () => Promise.reject(new Error("no storage"));
    const client = createClient({ ...options(sent), storage: { getItem: broken, setItem: broken } });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await client.track("circular", circular as never);
    await client.identify(null as never);
    await client.payment(null as never);
    await client.handleURL(undefined as never);
    await client.setInstallReferrer(null as never);
    await client.screen(undefined as never);
    await client.track("fine");
    expect(sent.filter((x) => x.startsWith("{")).map((x) => JSON.parse(x)).map((e) => e.name ?? e.type)).toEqual(["payment", "pageview", "fine"]);
  });

  it("sends nothing more after opting out while a request is on its way", async () => {
    const names: string[] = [];
    const store = new Map<string, string>();
    let fail!: (err: Error) => void;
    const client = createClient({
      ...options([]),
      storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      fetch: ((_url: string, init?: RequestInit) => {
        names.push(JSON.parse(String(init?.body)).name);
        return new Promise((_, reject) => (fail = reject));
      }) as typeof fetch,
    });
    const calls = [client.track("a"), client.track("b")];
    await vi.waitFor(() => expect(names).toEqual(["a"]));
    await client.optOut(true);
    fail(new Error("offline"));
    await Promise.all(calls);
    expect(names).toEqual(["a"]);
    expect(store.get("openrev:queue")).toBe("[]");
  });

  it("reads an install referrer that isn't percent-encoded", async () => {
    const sent: string[] = [];
    const client = createClient(options(sent));
    await client.setInstallReferrer("utm_source=google-play&utm_campaign=100%");
    await client.screen("Home");
    expect(JSON.parse(sent[1]).href).toBe("app://com.lumen.app/Home?utm_source=google-play&utm_campaign=100%25");
  });

  describe("installs", () => {
    type Sent = { type: string; name?: string; href: string; visitorId: string; websiteId: string; install?: Record<string, unknown> };
    type Read = NonNullable<Parameters<typeof createClient>[0]["readInstall"]>;
    beforeEach(() => void vi.useFakeTimers({ now: 1_750_000_000_000 }));
    afterEach(() => void vi.useRealTimers());

    /** A phone: what it stores survives `launch`, and `sent` is what OpenRev got. */
    const phone = (os: "android" | "ios") => {
      const store = new Map<string, string>();
      const sent: Sent[] = [];
      let online = true;
      const launch = (readInstall?: Read, extra: object = {}) =>
        createClient({
          ...options([]),
          storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
          platform: { os },
          readInstall,
          fetch: (async (_url: string, init?: RequestInit) => {
            if (!online) throw new Error("offline");
            sent.push(JSON.parse(String(init?.body)));
            return new Response('{"ok":true}');
          }) as typeof fetch,
          ...extra,
        });
      const installs = () => sent.filter((e) => e.type === "install");
      return { store, sent, launch, installs, network: (on: boolean) => (online = on) };
    };
    const pass = (ms = 100) => vi.advanceTimersByTimeAsync(ms);
    const PLAY = { installedAt: 1_749_999_990_000, updatedAt: 1_749_999_990_000 };

    it("reports an install once, with what the store says", async () => {
      const p = phone("android");
      const read = vi.fn(async () => ({ ...PLAY, referrer: "utm_source=newsletter&_or_vid=visitor-web-0001", clickedAt: 1_749_999_000_000, askAgain: false }));
      const client = p.launch(read);
      void client.screen("Home");
      await pass();
      expect(p.installs()).toHaveLength(1);
      expect(p.installs()[0]).toMatchObject({ visitorId: "visitor-web-0001", install: { ...PLAY, referrer: "utm_source=newsletter&_or_vid=visitor-web-0001", clickedAt: 1_749_999_000_000 } });
      expect(p.installs()[0].install).not.toHaveProperty("askAgain");
      // The screen waited for the referrer too, and the campaign is on it.
      expect(p.sent.find((e) => e.type === "pageview")).toMatchObject({ visitorId: "visitor-web-0001", href: "app://com.lumen.app/Home?utm_source=newsletter" });
      p.launch(read);
      await pass();
      expect(p.installs()).toHaveLength(1);
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("leaves the campaign for the next event when the install goes first", async () => {
      const p = phone("android");
      const client = p.launch(async () => ({ ...PLAY, referrer: "utm_source=newsletter" }));
      await pass();
      expect(p.sent.map((e) => e.type)).toEqual(["install"]);
      await client.screen("Home");
      expect(p.sent[1].href).toBe("app://com.lumen.app/Home?utm_source=newsletter");
    });

    it("doesn't report an update that brings the SDK, nor an app that had an older version of it", async () => {
      const update = phone("ios");
      const nothing = vi.fn(async () => null);
      for (let i = 0; i < 2; i++) {
        await update.launch(nothing).screen("Home");
        await pass();
      }
      expect(update.sent.map((e) => e.type)).toEqual(["pageview", "pageview"]);
      expect(nothing).toHaveBeenCalledTimes(1);

      const old = phone("android");
      await old.launch().screen("Home");
      const read = vi.fn(async () => PLAY);
      await old.launch(read).screen("Home");
      await pass();
      expect(old.installs()).toHaveLength(0);
      expect(read).not.toHaveBeenCalled();
    });

    it("works without the native part, as in Expo Go", async () => {
      const p = phone("ios");
      await p.launch().screen("Home");
      await pass();
      expect(p.sent.map((e) => e.type)).toEqual(["pageview"]);
      expect(p.store.has("openrev:install")).toBe(false);
    });

    it("waits five seconds for Google Play, and not at all for Apple", async () => {
      const android = phone("android");
      let answer!: (facts: object) => void;
      const slow = () => new Promise<never>((resolve) => (answer = resolve as never));
      void android.launch(slow).screen("Home");
      await pass(4900);
      expect(android.sent).toEqual([]);
      await pass(200);
      expect(android.sent.map((e) => e.type)).toEqual(["pageview"]);
      // However long it takes, the install waits for the answer.
      await pass(60_000);
      answer({ ...PLAY, referrer: "_or_vid=visitor-web-0001" });
      await pass();
      expect(android.installs()).toMatchObject([{ visitorId: "visitor-web-0001", install: { referrer: "_or_vid=visitor-web-0001" } }]);

      const ios = phone("ios");
      void ios.launch(slow).screen("Home");
      await pass(0);
      expect(ios.sent.map((e) => e.type)).toEqual(["pageview"]);
    });

    it("asks a busy store again at the next launch, and says so with the same id", async () => {
      const p = phone("android");
      p.launch(async () => ({ ...PLAY, askAgain: true }));
      await pass();
      p.launch(async () => ({ ...PLAY, referrer: "utm_source=newsletter", askAgain: false }));
      await pass();
      const [first, second] = p.installs();
      expect(p.installs()).toHaveLength(2);
      expect(first.install).not.toHaveProperty("referrer");
      expect(second.install).toMatchObject({ id: first.install!.id, referrer: "utm_source=newsletter" });
    });

    it("asks again at the next launch when asking fails, or the app is closed before the answer", async () => {
      const p = phone("ios");
      const read = vi.fn<Read>().mockRejectedValueOnce(new Error("no answer")).mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({ reinstall: true });
      for (const reports of [0, 0, 1]) {
        p.launch(read);
        await pass();
        expect(p.installs()).toHaveLength(reports);
      }
      expect(p.installs()[0].install).toMatchObject({ reinstall: true });
      expect(read.mock.calls).toEqual([[true], [true], [true]]);
    });

    it("says who the visitor is when a link does, and sends Apple's token once without keeping it", async () => {
      const p = phone("ios");
      const client = p.launch(async () => ({ appleToken: "token-from-apple" }));
      await pass();
      await client.handleURL("lumen://open?_or_vid=visitor-web-0001");
      await pass();
      const [first, second] = p.installs();
      expect(first.install!.appleToken).toBe("token-from-apple");
      expect(second).toMatchObject({ visitorId: "visitor-web-0001", install: { id: first.install!.id } });
      expect(second.install).not.toHaveProperty("appleToken");
      expect(p.store.get("openrev:install")).not.toContain("token-from-apple");
    });

    describe("Google Play's referrer", () => {
      const REFERRER = "gclid=click-id-1&utm_source=google";
      const read = async () => ({ ...PLAY, referrer: REFERRER, clickedAt: 1_749_999_000_000 });
      const kept = (p: ReturnType<typeof phone>) => [...p.store.values()].some((v) => v.includes("click-id-1"));
      const answers = (p: ReturnType<typeof phone>, status: number, body: string) => ({
        fetch: (async (_url: string, init?: RequestInit) => (p.sent.push(JSON.parse(String(init?.body))), new Response(body, { status }))) as typeof fetch,
      });

      it("isn't kept once OpenRev has it, and the install is still there for a link that names the visitor", async () => {
        const p = phone("android");
        const client = p.launch(read);
        await client.screen("Home");
        await pass();
        expect(p.installs()[0].install).toMatchObject({ referrer: REFERRER });
        expect(kept(p)).toBe(false);
        expect(p.store.get("openrev:install")).not.toContain("clickedAt");
        await client.handleURL("lumen://open?_or_vid=visitor-web-0001");
        await pass();
        expect(p.installs()).toHaveLength(2);
        expect(p.installs()[1].install).toEqual({ ...PLAY, id: p.installs()[0].install!.id });
      });

      it.each([
        ["without a network", null, ""],
        ["when the server is busy", 503, "{}"],
        ["behind a sign-in page", 200, "<html>"],
        ["when OpenRev refuses the report", 202, '{"ok":false,"reason":"unknown_site"}'],
        ["when a firewall blocks it", 403, '{"error":"blocked"}'],
      ])("stays %s, also after another launch", async (_when, status, body) => {
        const p = phone("android");
        if (status === null) p.network(false);
        for (let i = 0; i < 2; i++) {
          p.launch(read, status === null ? {} : answers(p, status, body));
          await pass();
          expect(JSON.parse(p.store.get("openrev:install")!).facts.referrer).toBe(REFERRER);
        }
      });

      it("goes at the next launch from a phone where an older version left it", async () => {
        const p = phone("android");
        await p.launch(read).screen("Home");
        await pass();
        const saved = JSON.parse(p.store.get("openrev:install")!);
        const { unanswered: _, ...old } = { ...saved, facts: { ...saved.facts, referrer: REFERRER } };
        const leave = (value: object) => p.store.set("openrev:install", JSON.stringify(value));
        // Still to be sent when the app was updated.
        leave({ ...old, due: false });
        p.store.set("openrev:queue", JSON.stringify([{ id: "event-000001", type: "install", websiteId: p.sent[0].websiteId, install: { ...old.facts, id: old.id } }]));
        p.network(false);
        p.launch(read);
        await pass();
        expect(kept(p)).toBe(true);
        p.network(true);
        await p.launch(read).screen("Home");
        await pass();
        expect(kept(p)).toBe(false);
        // Sent by the older version.
        leave({ ...old, due: false });
        const before = p.installs().length;
        p.launch(read);
        await pass();
        expect(kept(p)).toBe(false);
        expect(p.installs()).toHaveLength(before);
      });

      it("isn't lost to a report from before it was known, and isn't kept when the store says it a second time", async () => {
        const p = phone("android");
        let answer!: () => void;
        const slow = { fetch: (async (_url: string, init?: RequestInit) => (p.sent.push(JSON.parse(String(init?.body))), await new Promise<void>((r) => (answer = r)), new Response('{"ok":true}'))) as typeof fetch };
        const client = p.launch(async () => ({ ...PLAY, askAgain: true }), slow);
        await pass();
        void client.setInstallReferrer(REFERRER);
        await pass();
        answer();
        await pass();
        expect(p.installs().map((e) => e.install!.referrer)).toEqual([undefined, REFERRER]);
        expect(kept(p)).toBe(true);
        answer();
        await pass();
        p.launch(read);
        await pass();
        expect(p.store.get("openrev:install")).not.toContain("click-id-1");
      });
    });

    it("takes the referrer from the app when the store gave none", async () => {
      const p = phone("android");
      const client = p.launch(async () => PLAY);
      await pass();
      await client.setInstallReferrer("utm_source=newsletter");
      await pass();
      expect(p.installs().at(-1)!.install).toMatchObject({ referrer: "utm_source=newsletter" });
    });

    it("reports nothing after opting out, also right after the start, and the install once they opt in", async () => {
      const p = phone("ios");
      const read = vi.fn(async () => ({}));
      const client = p.launch(read);
      void client.optOut(true);
      await pass(60_000);
      expect(p.sent).toEqual([]);
      expect(read).not.toHaveBeenCalled();
      p.launch(read);
      await pass();
      expect(p.sent).toEqual([]);
      await p.launch(read).optOut(false);
      await pass();
      expect(p.installs()).toHaveLength(1);

      // It was waiting for the network when they opted out.
      const offline = phone("ios");
      offline.network(false);
      const other = offline.launch(read);
      await pass();
      await other.optOut(true);
      offline.network(true);
      await other.optOut(false);
      await pass(120_000);
      expect(offline.installs()).toHaveLength(1);
    });

    it("drops what was left for another website", async () => {
      const p = phone("ios");
      // Closed before it could send anything.
      void p.launch(undefined, { fetch: () => new Promise(() => {}) }).track("old");
      await pass();
      expect(p.store.get("openrev:queue")).toContain("old");
      await p.launch(undefined, { websiteId: "site5678" }).track("new");
      await pass(120_000);
      expect(p.sent.map((e) => [e.websiteId, e.name])).toEqual([["site5678", "new"]]);
    });
  });

  it("trims the host's trailing slashes, quickly even for a long run of them", async () => {
    const sent: string[] = [];
    await createClient(options(sent, "https://openrev.test///")).screen("Home");
    expect(sent[0]).toBe("https://openrev.test/api/events");

    const started = performance.now();
    createClient(options([], `https://openrev.test${"/".repeat(100_000)}x`));
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("mobile apps (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";

  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "User-Agent": CHROME };
    if (cookie) headers.Cookie = cookie;
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    if (body) headers["Content-Type"] = "application/json";
    const res = await app.request("http://openrev.test" + path, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
    const sc = res.headers.get("set-cookie");
    if (sc?.startsWith("openrev_auth=")) cookie = sc.split(";")[0];
    return { status: res.status, json: await res.json() };
  };

  /** An SDK client whose requests reach the app in this process, with the user agent React Native's HTTP client sends. */
  const sdk = (opts: { storage?: Map<string, string>; now?: () => number; initialURL?: string; platform?: object } = {}) => {
    const store = opts.storage ?? new Map<string, string>();
    return createClient({
      host: "https://openrev.test",
      websiteId: siteId,
      appId: "com.Lumen.app",
      appVersion: "2.3.1",
      storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      platform: opts.platform ?? { os: "ios", osVersion: "17.4", device: "phone", screenWidth: 393, language: "en-CA" },
      initialURL: opts.initialURL ?? null,
      now: opts.now,
      fetch: ((input: string, init?: RequestInit) =>
        app.request(input, { ...init, headers: { ...(init?.headers as Record<string, string>), "User-Agent": OKHTTP } })) as typeof fetch,
    });
  };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    siteId = (await call("/api/sites", { body: { domain: "lumen.app", timezone: "UTC", currency: "USD" } })).json.site.id;
  });

  it("accepts app events only from the listed app ids", async () => {
    const event = { type: "pageview", websiteId: siteId, href: "app://com.lumen.app/Home", visitorId: "visitor-app-0001", sessionId: "session-app-0001" };
    expect(await ingestEvent(rt, event, { ip: "1.2.3.4", userAgent: OKHTTP, geo: null })).toEqual({ ok: false, reason: "app_not_allowed" });
    expect((await call(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { appIds: ["not an id"] } } })).status).toBe(400);
    const saved = await call(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { appIds: ["com.Lumen.app", "com.lumen.app", "app.lumen.android"] } } });
    expect(saved.json.site.settings.appIds).toEqual(["com.lumen.app", "app.lumen.android"]);
    invalidateSite(siteId);
    // A browser can't pass for the app, and an okhttp user agent still isn't a website visitor.
    expect((await ingestEvent(rt, { ...event, href: "https://lumen.app/" }, { ip: "1.2.3.4", userAgent: OKHTTP, geo: null })).ok).toBe(false);
    expect((await ingestEvent(rt, event, { ip: "1.2.3.4", userAgent: OKHTTP, geo: null })).ok).toBe(true);
  });

  it("answers an app's events the same when page speed is on: the files it names are for browsers", async () => {
    const { json } = await call(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { speed: true } } });
    expect(json.site.settings.speed).toBe(true);
    const event = { type: "pageview", websiteId: siteId, visitorId: "visitor-speed-01", sessionId: "session-speed-01" };
    const send = async (href: string) => (await call("/api/events", { body: { ...event, href } })).json;
    expect(await send("app://com.lumen.app/Home")).toEqual({ ok: true });
    expect(await send("https://lumen.app/")).toEqual({ ok: true, load: ["speed"] });
    await call(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { speed: false } } });
  });

  it("records screens, goals and the device from the SDK", async () => {
    const client = sdk();
    await client.screen("Home");
    await client.screen("Settings/Billing");
    await client.track("trial_started", { plan: "pro" });
    await client.identify({ user_id: "usr_1", email: "ada@example.com", name: "Ada" });
    const vid = await client.visitorId();
    const s = await rt.db.first<Record<string, unknown>>("SELECT * FROM sessions WHERE visitor_id = ?", [vid]);
    expect(s).toMatchObject({
      hostname: "com.lumen.app",
      entry_page: "/Home",
      exit_page: "/Settings/Billing",
      pageviews: 2,
      goals: 1,
      browser: "App",
      browser_version: "2.3.1",
      os: "iOS",
      os_version: "17",
      device: "mobile",
      language: "en-CA",
      channel: "Direct",
    });
    const v = await rt.db.first<{ email: string }>("SELECT email FROM visitors WHERE id = ?", [vid]);
    expect(v?.email).toBe("ada@example.com");

    const tablet = sdk({ platform: { os: "android", osVersion: "14", device: "tablet", screenWidth: 800 } });
    await tablet.screen("Home");
    const t = await rt.db.first<Record<string, unknown>>("SELECT os, os_version, device FROM sessions WHERE visitor_id = ?", [await tablet.visitorId()]);
    expect(t).toEqual({ os: "Android", os_version: "14", device: "tablet" });
  });

  it("shows an app the versions that the server calculates, and counts who saw them", async () => {
    const make = async (body: object) => {
      const { json } = await call(`/api/sites/${siteId}/tests`, { body });
      expect((await call(`/api/sites/${siteId}/tests/${json.test.id}/start`, { body: {} })).status).toBe(200);
      return json.test.id as string;
    };
    const id = await make({ name: "Paywall", goal: "subscribed", pages: ["/Paywall"] });
    await make({ kind: "flag", name: "New books", share: 10_000 });
    invalidateSite(siteId);
    const shown = { original: 0, new: 0 };
    for (let i = 0; i < 12; i++) {
      const client = sdk();
      await client.testsReady();
      expect(client.on("new-books")).toBe(true);
      const version = client.version("paywall") as keyof typeof shown;
      shown[version]++;
      client.seen("paywall");
      await client.screen("Paywall");
      client.seen("new-books"); // a flag counts nobody
    }
    const { json } = await call(`/api/sites/${siteId}/tests/${id}`);
    expect(json.report.versions.map((v: { name: string; visitors: number }) => [v.name, v.visitors])).toEqual(Object.entries(shown));
    expect(json.report.problem).toBeNull();
    expect(json.test.wrong).toBe(0);
  });

  it("shows a Mac app as macOS on a desktop", async () => {
    const event = { type: "pageview", websiteId: siteId, href: "app://com.lumen.app/Library", visitorId: "visitor-mac-0001", sessionId: "session-mac-0001" };
    const meta = { ip: "1.2.3.4", userAgent: "openrev-swift/0.1.0", geo: null };
    await ingestEvent(rt, { ...event, app: { version: "2.0", os: "macos", osVersion: "15.2", device: "desktop" } }, meta);
    const s = await rt.db.first<Record<string, unknown>>("SELECT os, os_version, device, browser, browser_version FROM sessions WHERE id = ?", ["session-mac-0001"]);
    expect(s).toEqual({ os: "macOS", os_version: "15", device: "desktop", browser: "App", browser_version: "2.0" });
  });

  it("counts an app event once when the app sends it again", async () => {
    const meta = { ip: "1.2.3.4", userAgent: OKHTTP, geo: null };
    const event = { websiteId: siteId, href: "app://com.lumen.app/Home", visitorId: "visitor-twice-01", sessionId: "session-twice-01" };
    const goal = { ...event, id: "event-twice-goal-01", type: "goal", name: "upgraded" };
    await ingestEvent(rt, { ...event, id: "event-twice-view-01", type: "pageview" }, meta);
    await ingestEvent(rt, goal, meta);
    expect((await ingestEvent(rt, goal, meta)).ok).toBe(true);
    // Also when it comes back later, in another session.
    expect((await ingestEvent(rt, { ...goal, sessionId: "session-twice-02" }, meta)).ok).toBe(true);
    const totals = await rt.db.first<Record<string, number>>(
      "SELECT COUNT(*) AS sessions, SUM(pageviews) AS pageviews, SUM(goals) AS goals FROM sessions WHERE visitor_id = ?",
      ["visitor-twice-01"],
    );
    expect(totals).toEqual({ sessions: 1, pageviews: 1, goals: 1 });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM events WHERE visitor_id = ?", ["visitor-twice-01"])).toEqual({ n: 2 });

    // Two copies at the same time: one is recorded, and the other may fail, but never counts.
    const copy = { ...event, id: "event-twice-race-01", type: "goal", name: "raced" };
    await Promise.allSettled([ingestEvent(rt, copy, meta), ingestEvent(rt, copy, meta)]);
    expect((await ingestEvent(rt, copy, meta)).ok).toBe(true);
    expect(await rt.db.first("SELECT goals FROM sessions WHERE id = ?", ["session-twice-01"])).toEqual({ goals: 2 });
  });

  it("keeps the visitor across launches and starts a new session after 30 minutes", async () => {
    const storage = new Map<string, string>();
    let t = Date.now();
    const first = sdk({ storage, now: () => t });
    await first.screen("Home");
    const vid = await first.visitorId();
    const sid = await first.sessionId();
    t += 10 * 60_000;
    const relaunch = sdk({ storage, now: () => t });
    await relaunch.screen("Feed");
    expect(await relaunch.visitorId()).toBe(vid);
    expect(await relaunch.sessionId()).toBe(sid);
    t += 31 * 60_000;
    await relaunch.screen("Feed");
    expect(await relaunch.sessionId()).not.toBe(sid);
  });

  it("continues a website visitor's journey in the app: web-to-app funnels and revenue", async () => {
    // On the website: a visit from a newsletter, then the download page.
    const web = { websiteId: siteId, visitorId: "visitor-web-0001", sessionId: "session-web-0001", referrer: "https://news.ycombinator.com/" };
    const meta = { ip: "5.6.7.8", userAgent: CHROME, geo: null };
    await ingestEvent(rt, { type: "pageview", ...web, href: "https://lumen.app/" }, meta);
    await ingestEvent(rt, { type: "pageview", ...web, href: "https://lumen.app/download" }, meta);

    // The app opens from a link carrying the visitor id and a campaign.
    const client = sdk({ initialURL: "lumen://welcome?_or_vid=visitor-web-0001&_or_sid=session-web-0001&utm_source=website&utm_campaign=download-page" });
    await client.screen("Onboarding");
    await client.track("subscribed");
    expect(await client.visitorId()).toBe("visitor-web-0001");
    const appSession = await rt.db.first<Record<string, unknown>>("SELECT * FROM sessions WHERE visitor_id = ? AND hostname = 'com.lumen.app'", ["visitor-web-0001"]);
    expect(appSession).toMatchObject({ entry_page: "/Onboarding", is_new: 0, utm_source: "website", utm_campaign: "download-page" });

    // A funnel from the website's download page to the app's onboarding and subscription.
    const funnel = (
      await call(`/api/sites/${siteId}/funnels`, {
        body: {
          name: "Web to app",
          steps: [
            { type: "page", value: "/download" },
            { type: "page", value: "/Onboarding" },
            { type: "goal", value: "subscribed" },
          ],
        },
      })
    ).json.funnel;
    const results = (await call(`/api/sites/${siteId}/stats/funnels/${funnel.id}?period=today`)).json;
    expect(results.results.map((s: { visitors: number }) => s.visitors)).toEqual([1, 1, 1]);

    // A link can't move an established install to another visitor.
    const installed = Date.now();
    const storage = new Map<string, string>();
    const own = await sdk({ storage, now: () => installed }).visitorId();
    const later = sdk({ storage, now: () => installed + 2 * 86_400_000 });
    await later.handleURL("https://lumen.app/open?_or_vid=visitor-web-0002");
    expect(await later.visitorId()).toBe(own);
  });

  it("records a screen's whole name, and the campaign, when it has the signs of an address", async () => {
    const client = sdk();
    await client.handleURL("https://lumen.app/open?utm_source=email");
    await client.screen("What's new?");
    await client.screen("C# at 50% off");
    const visitor = await client.visitorId();
    const rows = await rt.db.all<{ path: string }>("SELECT path FROM events WHERE visitor_id = ? ORDER BY ts, path DESC", [visitor]);
    expect(rows.map((r) => r.path).sort()).toEqual(["/C# at 50% off", "/What's new?"]);
    expect(await rt.db.first("SELECT utm_source FROM sessions WHERE visitor_id = ?", [visitor])).toEqual({ utm_source: "email" });
  });

  it("reads the Play Store install referrer once", async () => {
    const client = sdk();
    await client.setInstallReferrer("utm_source%3Dgoogle-play%26utm_medium%3Dbanner%26_or_vid%3Dvisitor-web-0003");
    await client.screen("Home");
    expect(await client.visitorId()).toBe("visitor-web-0003");
    const s = await rt.db.first<Record<string, unknown>>("SELECT utm_source, utm_medium FROM sessions WHERE visitor_id = ?", ["visitor-web-0003"]);
    expect(s).toEqual({ utm_source: "google-play", utm_medium: "banner" });
  });

  it("stops sending after opting out", async () => {
    const client = sdk();
    await client.optOut(true);
    await client.screen("Secret");
    expect(await rt.db.first("SELECT 1 AS found FROM events WHERE path = '/Secret'")).toBeFalsy();
  });

  it("hands the server exactly the link parameters it reads", async () => {
    // What the shared cases say the SDKs pass on.
    const passed = new Set(cases.flatMap((c) => (c.expect ?? []) as unknown[]).flatMap((e) => [...new URLSearchParams(String(Array.isArray(e) ? e[0] : e).split("?")[1] ?? "").keys()]));
    const read = new Set<string>();
    const { get, has } = URLSearchParams.prototype;
    const spies = [
      vi.spyOn(URLSearchParams.prototype, "get").mockImplementation(function (this: URLSearchParams, name) {
        read.add(name);
        return get.call(this, name);
      }),
      vi.spyOn(URLSearchParams.prototype, "has").mockImplementation(function (this: URLSearchParams, name) {
        read.add(name);
        return has.call(this, name);
      }),
    ];
    try {
      const result = await ingestEvent(
        rt,
        { type: "pageview", websiteId: siteId, href: "app://com.lumen.app/Home?ad_id=1", visitorId: "visitor-params-01", sessionId: "session-params-1", app: { os: "ios" } },
        { ip: "203.0.113.9", userAgent: OKHTTP } as never,
      );
      expect(result).toMatchObject({ ok: true });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect([...read].sort()).toEqual([...passed].sort());
  });
});
