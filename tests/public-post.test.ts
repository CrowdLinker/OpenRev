import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

// A local server stands in for a public one: plain http, and a lookup that finds this computer.
vi.mock("node:https", async () => ({ request: (await import("node:http")).request }));
vi.mock("node:dns", () => ({ lookup: (_h: string, _o: object, cb: (e: null, a: object[]) => void) => cb(null, [{ address: "127.0.0.1", family: 4 }]) }));
vi.mock("../src/server/lib/net", async (original) => ({ ...(await original<object>()), isPublicIp: () => true }));
const { getPublic, postPublic } = await import("../src/runtime/public-post");

let server: Server | undefined;
afterEach(() => void server?.close());

/** A server that answers every request with these bytes, and then leaves the connection open or closes it. */
async function listen(answer: string, close = false) {
  server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => (close ? socket.end(answer) : socket.write(answer)));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return new URL(`http://hooks.test:${(server.address() as AddressInfo).port}/`);
}

describe.each([
  ["postPublic", (url: URL) => postPublic(url, "{}", {}, 500)],
  ["getPublic", (url: URL) => getPublic(url, {}, 1000, 500)],
])("%s", (_name, send) => {
  it("gives the answer", async () => {
    expect(await send(await listen("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi"))).toEqual({ status: 200, body: "hi" });
  });
  it.each([false, true])("rejects when the server switches protocols (closes: %s)", async (close) => {
    await expect(send(await listen("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n", close))).rejects.toThrow();
  });
  it("rejects when no answer comes in time, or only its start", async () => {
    await expect(send(await listen(""))).rejects.toThrow();
    server!.close();
    await expect(send(await listen("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nhi"))).rejects.toThrow();
  });
});
