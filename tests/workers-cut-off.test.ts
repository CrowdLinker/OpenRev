import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureMigrated, migrations } from "../src/server/db/migrations";
import type { Database } from "../src/server/db/types";

const root = resolve(__dirname, "..");

/** Answers after `wait` ms that every migration is applied, and counts how often it's asked. */
const WORKER = `
import { ensureMigrated, migrations } from ${JSON.stringify(join(root, "src/server/db/migrations"))};
const key = {};
let reads = 0;
export default { async fetch(request) {
  const wait = Number(request.headers.get("x-wait") ?? 1);
  const all = async () => { reads++; await new Promise((r) => setTimeout(r, wait)); return migrations.map((m) => ({ id: m.id })); };
  try {
    await ensureMigrated({ dialect: "sqlite", limitedQueries: true, all }, key);
    return new Response("ok " + reads);
  } catch (err) {
    return new Response(String(err), { status: 500 });
  }
} };`;

const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

// On the engine Cloudflare runs, as only that one ends a request's work when its visitor leaves.
describe("a visitor who leaves during the check of the database, on Workers", () => {
  let dir: string;
  let port: number;
  let server: ChildProcess;
  const ask = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) });
    return `${res.status} ${await res.text()}`;
  };
  /** Starts a request whose database takes long, and resolves once it's cut off, `ms` later. */
  const leave = (ms: number) =>
    new Promise<void>((done, fail) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write("GET / HTTP/1.1\r\nHost: test\r\nX-Wait: 60000\r\n\r\n");
        setTimeout(() => (socket.resetAndDestroy(), done()), ms);
      });
      socket.on("error", fail);
    });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "openrev-workerd-"));
    port = await freePort();
    await build({ stdin: { contents: WORKER, resolveDir: root }, bundle: true, format: "esm", platform: "neutral", external: ["node:*", "cloudflare:*"], outfile: join(dir, "worker.js"), logLevel: "error" });
    const date = /"compatibility_date":\s*"([\d-]+)"/.exec(readFileSync(join(root, "wrangler.jsonc"), "utf8"))![1];
    writeFileSync(
      join(dir, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = .main)],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")]
);
const main :Workerd.Worker = (modules = [(name = "main.js", esModule = embed "worker.js")], compatibilityDate = "${date}", compatibilityFlags = ["nodejs_compat"]);
`,
    );
    server = spawn(join(root, "node_modules/.bin/workerd"), ["serve", join(dir, "config.capnp")], { stdio: "ignore" });
    for (let i = 0; ; i++) {
      const up = await new Promise<boolean>((ok) => {
        const s = connect(port, "127.0.0.1", () => (s.destroy(), ok(true))).on("error", () => ok(false));
      });
      if (up) break;
      if (i > 100) throw new Error("workerd didn't start");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 30_000);
  afterAll(() => {
    server?.kill("SIGKILL");
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("doesn't fail the visitors who wait for it, nor those who come later", async () => {
    const left = leave(500);
    await new Promise((r) => setTimeout(r, 200));
    const waiting = [ask(), ask(), ask()];
    await left;
    // One new check for the three of them.
    expect(await Promise.all(waiting)).toEqual(Array(3).fill("200 ok 2"));
    expect(await ask()).toBe("200 ok 2");
  }, 20_000);
});

describe("the check of the database before each request", () => {
  it("is shared while it runs, tells everyone when it fails, and runs again for the next", async () => {
    const key = {};
    const reads = { down: 0, up: 0 };
    const down = { dialect: "sqlite", limitedQueries: true, all: async () => (reads.down++, Promise.reject(new Error("down"))), exec: async () => Promise.reject(new Error("down")) } as unknown as Database;
    const up = { dialect: "sqlite", limitedQueries: true, all: async () => (reads.up++, migrations.map((m) => ({ id: m.id }))) } as unknown as Database;
    const failed = await Promise.allSettled([ensureMigrated(down, key), ensureMigrated(down, key), ensureMigrated(down, key)]);
    expect(failed.map((r) => r.status === "rejected" && r.reason.message)).toEqual(["down", "down", "down"]);
    expect(reads.down).toBe(1);
    await Promise.all([ensureMigrated(up, key), ensureMigrated(up, key)]);
    await ensureMigrated(up, key);
    expect(reads.up).toBe(1);
  });
});
