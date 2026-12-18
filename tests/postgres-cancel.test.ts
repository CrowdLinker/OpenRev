import { createServer, type Socket } from "node:net";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StatementTimeoutError, withStatementTimeout, type CancellableQuery } from "../src/server/db/postgres";

// The read timeout against the real PostgreSQL driver, talking to a tiny stand-in server (enough of the wire protocol
// for simple queries and cancel requests), so the driver's cancel paths run without a database.

const int32 = (...values: number[]) => {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => b.writeInt32BE(v, i * 4));
  return b;
};
const int16 = (v: number) => Buffer.from([v >> 8, v & 0xff]);
const text = (s: string) => Buffer.from(s + "\0");
const message = (type: string, ...body: Buffer[]) => {
  const payload = Buffer.concat(body);
  return Buffer.concat([Buffer.from(type), int32(payload.length + 4), payload]);
};
const READY = message("Z", Buffer.from("I"));
/** One row, one int4 column `n` = 1. */
const ONE_ROW = Buffer.concat([
  message("T", int16(1), text("n"), int32(0), int16(0), int32(23), int16(4), int32(-1), int16(0)),
  message("D", int16(1), int32(1), Buffer.from("1")),
  message("C", text("SELECT 1")),
  READY,
]);
const CANCELLED = Buffer.concat([
  message("E", Buffer.from("S"), text("ERROR"), Buffer.from("C"), text("57014"), Buffer.from("M"), text("canceling statement due to user request"), Buffer.from([0])),
  READY,
]);
const CANCEL_REQUEST = 80877102;

/**
 * Answers queries in order with one row, except `pg_sleep` ones, which wait for a cancel request (queries sent after one
 * wait behind it, as on a real server). `startup` delays the reply to a new connection; `failCancels` stops accepting
 * connections once a query is waiting, so a cancel can't get through.
 */
async function fakePostgres(opts: { startup?: Promise<void>; failCancels?: boolean } = {}) {
  const queries: string[] = [];
  const cancels: number[] = [];
  const waiting = new Map<number, () => void>();
  const sockets = new Set<Socket>();
  let nextPid = 1;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const pid = nextPid++;
    let buf = Buffer.alloc(0);
    let started = false;
    const behind: string[] = [];
    let stuck = false;
    const answer = (query: string) => {
      if (stuck) return void behind.push(query);
      if (!query.includes("pg_sleep")) return void socket.write(ONE_ROW);
      stuck = true;
      waiting.set(pid, () => {
        socket.write(CANCELLED);
        stuck = false;
        for (const q of behind.splice(0)) answer(q);
      });
      if (opts.failCancels) server.close();
    };
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (!started) {
          if (buf.length < 8 || buf.length < buf.readInt32BE(0)) return;
          const first = buf.subarray(0, buf.readInt32BE(0));
          buf = buf.subarray(first.length);
          started = true;
          if (first.readInt32BE(4) === CANCEL_REQUEST) {
            const target = first.readInt32BE(8);
            cancels.push(target);
            const unblock = waiting.get(target);
            waiting.delete(target);
            unblock?.();
            socket.end();
            return;
          }
          void (opts.startup ?? Promise.resolve()).then(() => socket.write(Buffer.concat([message("R", int32(0)), message("K", int32(pid, 7)), READY])));
          continue;
        }
        if (buf.length < 5 || buf.length < buf.readInt32BE(1) + 1) return;
        const type = String.fromCharCode(buf[0]);
        const body = buf.subarray(5, buf.readInt32BE(1) + 1);
        buf = buf.subarray(body.length + 5);
        if (type === "X") socket.end();
        if (type !== "Q") continue;
        const query = body.subarray(0, -1).toString();
        queries.push(query);
        answer(query);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `postgres://openrev@127.0.0.1:${port}/openrev`,
    queries,
    cancels,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!().catch(() => {});
});

async function connect(server: Awaited<ReturnType<typeof fakePostgres>>) {
  const sql = postgres(server.url, { max: 1, fetch_types: false, ssl: false, connect_timeout: 10, onnotice: () => {} });
  cleanup.push(() => server.close(), () => sql.end({ timeout: 0 }));
  return sql;
}

describe("PostgreSQL read timeout with the driver", () => {
  it("has the query fields the timeout relies on", async () => {
    const sql = postgres("postgres://openrev@127.0.0.1:1/openrev", { max: 1 });
    cleanup.push(() => sql.end({ timeout: 0 }));
    // Built but not run: queries only go out once awaited.
    const query = sql.unsafe("SELECT 1") as unknown as CancellableQuery<unknown>;
    expect(query.state).toBeNull();
    expect(typeof query.canceller).toBe("function");
  });

  it("cancels a read that runs too long, and the connection serves the next one", async () => {
    const server = await fakePostgres();
    const sql = await connect(server);
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    await expect(withStatementTimeout(sql.unsafe("SELECT pg_sleep(10)") as never, 0.1)).rejects.toBeInstanceOf(StatementTimeoutError);
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    expect(server.cancels).toHaveLength(1);
  });

  it("handles a cancel request that can't reach the server", async () => {
    const server = await fakePostgres({ failCancels: true });
    const sql = await connect(server);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    cleanup.push(async () => process.off("unhandledRejection", unhandled));

    const query = sql.unsafe("SELECT pg_sleep(10)") as unknown as CancellableQuery<unknown>;
    const issue = query.canceller!;
    let attempts = 0;
    query.canceller = (q) => (attempts++, issue(q));
    await expect(withStatementTimeout(query, 0.1)).rejects.toBeInstanceOf(StatementTimeoutError);
    expect(attempts).toBe(1);
    // The refused connection fails the cancel request shortly after; nothing is left unhandled.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.cancels).toEqual([]);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("waits for a read that timed out while its connection was starting to be sent, then cancels it", async () => {
    let start!: () => void;
    const server = await fakePostgres({ startup: new Promise<void>((resolve) => (start = resolve)) });
    const sql = await connect(server);
    // The pool's only connection is still starting when the limit passes.
    await expect(withStatementTimeout(sql.unsafe("SELECT pg_sleep(10)") as never, 0.1)).rejects.toBeInstanceOf(StatementTimeoutError);
    expect(server.queries).toEqual([]);
    start();
    // Once the connection is up, the read is sent and cancelled, and the connection isn't left stuck.
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    expect(server.queries).toEqual(["SELECT pg_sleep(10)", "SELECT 1"]);
    expect(server.cancels).toHaveLength(1);
  });

  it("doesn't cancel a read that finishes before it's sent", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (rows: string[]) => void;
      const promise = new Promise<string[]>((resolve) => (finish = resolve));
      const canceller = vi.fn(async () => {});
      const query = Object.assign(promise, { state: null as unknown, canceller, cancel: vi.fn() });
      const result = withStatementTimeout(query, 1).catch((err) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await result).toBeInstanceOf(StatementTimeoutError);
      await vi.advanceTimersByTimeAsync(500);
      expect(canceller).not.toHaveBeenCalled();
      finish([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(canceller).not.toHaveBeenCalled();
      expect(query.cancel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
