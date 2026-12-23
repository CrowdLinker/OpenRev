import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

// The real lookup refuses this computer (tests/net.test.ts, tests/page-check.test.ts); here it stands in for a public server.
vi.mock("../src/runtime/public-post", () => ({ publicLookup: (_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)) }));
const { getPublic } = await import("../src/runtime/public-get");

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});
async function listen(handler: RequestListener) {
  server = createServer(handler);
  await new Promise<void>((r) => server!.listen(0, r));
  return new URL(`http://shop.test:${(server.address() as AddressInfo).port}/`);
}

it("doesn't follow redirects, and gives the headers in lowercase", async () => {
  const paths: string[] = [];
  const url = await listen((q, r) => (paths.push(`${q.url} ${q.headers["accept-encoding"]} ${q.headers["user-agent"]}`), r.writeHead(302, { Location: "/next", "X-Robots-Tag": ["a", "b"] }).end("moved")));
  expect(await getPublic(url, { "User-Agent": "me" }, { timeoutMs: 2000, maxBytes: 100 })).toMatchObject({ status: 302, headers: { location: "/next", "x-robots-tag": "a, b" }, body: "moved", truncated: false, certificateEnds: null });
  expect(paths).toEqual(["/ identity me"]);
});

it("reads no more than it may of an answer that never ends", async () => {
  const url = await listen((_q, r) => {
    r.writeHead(200);
    const write = () => {
      while (!r.destroyed && r.write("x".repeat(10_000)));
      if (!r.destroyed) r.once("drain", write);
    };
    write();
  });
  const res = await getPublic(url, {}, { timeoutMs: 5000, maxBytes: 50_000 });
  expect(res).toMatchObject({ status: 200, truncated: true });
  expect(res.body).toHaveLength(50_000);
});

it("gives up on a server that drips", async () => {
  const url = await listen((_q, r) => {
    r.writeHead(200);
    const t = setInterval(() => r.write("x"), 50);
    r.on("close", () => clearInterval(t));
  });
  const start = Date.now();
  await expect(getPublic(url, {}, { timeoutMs: 400, maxBytes: 50_000 })).rejects.toThrow();
  expect(Date.now() - start).toBeLessThan(2000);
});
