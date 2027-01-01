import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

/** What tests/offline.ts wrote down. Emptied here, or this file would fail as well. */
const asked = () => {
  const all = (globalThis as unknown as { askedOutside: Set<string> }).askedOutside;
  const list = [...all];
  all.clear();
  return list;
};

describe("a test", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("can't call another website, and it's noticed when the error is swallowed", async () => {
    await expect(fetch("https://api.example.com/emails", { method: "POST" })).rejects.toThrow("Tests may not call https://api.example.com");
    await fetch(new Request("http://other.example/")).catch(() => {});
    await fetch(new URL("https://localhost.example.com/")).catch(() => {});
    expect(asked()).toEqual(["https://api.example.com", "http://other.example", "https://localhost.example.com"]);
  });

  it("can call a server of its own", async () => {
    const server = createServer((_req, res) => res.end("here")).listen(0, "127.0.0.1");
    await new Promise((go) => server.once("listening", go));
    expect(await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)).text()).toBe("here");
    await new Promise((go) => server.close(go));
    expect(asked()).toEqual([]);
  });

  it("is stopped again once its fake is gone", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ id: "x" }));
    expect((await fetch("https://api.example.com/")).ok).toBe(true);
    vi.unstubAllGlobals();
    await expect(fetch("https://api.example.com/")).rejects.toThrow("Tests may not call");
    expect(asked()).toEqual(["https://api.example.com"]);
  });

  it("gets no exchange rates and no pictures, without failing for it", async () => {
    const answers = await Promise.all(["https://api.frankfurter.dev/v1/latest", "https://open.er-api.com/v6/latest/USD", "https://icons.duckduckgo.com/ip3/a.com.ico"].map((url) => fetch(url)));
    expect(answers.map((r) => r.status)).toEqual([503, 503, 404]);
    expect(asked()).toEqual([]);
  });
});
