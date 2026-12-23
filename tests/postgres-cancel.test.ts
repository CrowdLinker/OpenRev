import { createServer, type Socket } from "node:net";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { postgresDatabase, PoolTracker, StatementTimeoutError, withStatementTimeout, type CancellableQuery } from "../src/server/db/postgres";
import { unlimitedReads } from "../src/server/db/types";
import { TEST_DATABASE_URL } from "./helpers";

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
const CANCEL_ERROR = message("E", Buffer.from("S"), text("ERROR"), Buffer.from("C"), text("57014"), Buffer.from("M"), text("canceling statement due to user request"), Buffer.from([0]));
const CANCEL_REQUEST = 80877102;

/**
 * Answers simple queries in order with one row, except `pg_sleep` ones, which wait for a cancel request (queries sent
 * after one wait behind it, as on a real server). A query with parameters can only be a `pg_sleep` one: the driver
 * waits for its description before it sends anything else on that connection. `startup(n)` can delay the reply to the
 * nth connection; `failCancels` stops accepting connections once a query is waiting, so a cancel can't get through.
 */
async function fakePostgres(opts: { startup?: (n: number) => Promise<void> | undefined; failCancels?: boolean } = {}) {
  const queries: string[] = [];
  const cancels: number[] = [];
  const waiting = new Map<number, () => void>();
  const sockets = new Set<Socket>();
  let nextPid = 1;
  let connections = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const pid = nextPid++;
    let buf = Buffer.alloc(0);
    let started = false;
    const behind: string[] = [];
    let stuck = false;
    const release = () => {
      stuck = false;
      for (const q of behind.splice(0)) answer(q);
    };
    const block = (onCancel: () => void) => {
      stuck = true;
      waiting.set(pid, onCancel);
      if (opts.failCancels) server.close();
    };
    const answer = (query: string) => {
      if (stuck) return void behind.push(query);
      if (!query.includes("pg_sleep")) return void socket.write(ONE_ROW);
      block(() => {
        socket.write(Buffer.concat([CANCEL_ERROR, READY]));
        release();
      });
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
          void Promise.resolve(opts.startup?.(++connections)).then(() =>
            socket.write(Buffer.concat([message("R", int32(0)), message("K", int32(pid, 7)), READY])),
          );
          continue;
        }
        if (buf.length < 5 || buf.length < buf.readInt32BE(1) + 1) return;
        const type = String.fromCharCode(buf[0]);
        const body = buf.subarray(5, buf.readInt32BE(1) + 1);
        buf = buf.subarray(body.length + 5);
        if (type === "X") socket.end();
        if (type === "Q") {
          const query = body.subarray(0, -1).toString();
          queries.push(query);
          answer(query);
        } else if (type === "P") {
          // Parse: the statement's name, then its text. After the error, the driver sends Sync.
          const query = body.toString().split("\0")[1];
          queries.push(query);
          if (!query.includes("pg_sleep")) throw new Error("only pg_sleep takes parameters here");
          block(() => socket.write(CANCEL_ERROR));
        } else if (type === "S") {
          socket.write(READY);
          release();
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `postgres://openrev@127.0.0.1:${port}/openrev`,
    queries,
    cancels,
    /** Drops every connection, as a restarting server would. */
    drop: () => {
      for (const s of sockets) s.destroy();
    },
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

/** One connection, like the production pool otherwise (closed connections counted). */
async function connect(server: Awaited<ReturnType<typeof fakePostgres>>, tracker = new PoolTracker()) {
  // The driver takes the settings it isn't given from PG* environment variables. Some would make it ask the stand-in
  // server what it can't answer (PGTARGETSESSIONATTRS), or change how it sends queries: none of them apply here.
  const env = Object.entries(process.env).filter(([name]) => name.startsWith("PG"));
  for (const [name] of env) delete process.env[name];
  let sql: ReturnType<typeof postgres>;
  try {
    sql = postgres(server.url, { max: 1, fetch_types: false, ssl: false, connect_timeout: 10, onnotice: () => {}, onclose: tracker.onclose });
  } finally {
    for (const [name, value] of env) process.env[name] = value;
  }
  cleanup.push(() => server.close(), () => sql.end({ timeout: 0 }));
  return sql;
}

/** With a parameter, so the driver waits for its description and queues later queries instead of pipelining them. */
const busyRead = (sql: ReturnType<typeof postgres>) => sql.unsafe("SELECT pg_sleep($1)", [10]);

describe("PostgreSQL read timeout with the driver", () => {
  it("has the query fields the timeout relies on", async () => {
    const sql = postgres("postgres://openrev@127.0.0.1:1/openrev", { max: 1 });
    cleanup.push(() => sql.end({ timeout: 0 }));
    // Built but not run: queries only go out once awaited.
    const query = sql.unsafe("SELECT 1") as unknown as CancellableQuery<unknown>;
    expect(query.state).toBeNull();
    expect(typeof query.canceller).toBe("function");
    expect(typeof query.handler).toBe("function");
  });

  it("talks to the stand-in server whatever PG* environment variables are set", async () => {
    const before = process.env.PGTARGETSESSIONATTRS;
    process.env.PGTARGETSESSIONATTRS = "read-write";
    try {
      const sql = await connect(await fakePostgres());
      expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    } finally {
      if (before === undefined) delete process.env.PGTARGETSESSIONATTRS;
      else process.env.PGTARGETSESSIONATTRS = before;
    }
  });

  it("cancels a read that runs too long, and the connection serves the next one", async () => {
    const server = await fakePostgres();
    const sql = await connect(server);
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    await expect(withStatementTimeout(sql.unsafe("SELECT pg_sleep(10)") as never, 0.1)).rejects.toThrow(/ran longer than 0.1s and was cancelled/);
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    expect(server.cancels).toHaveLength(1);
  });

  it("takes a read that timed out behind a busy connection off the pool's queue", async () => {
    const server = await fakePostgres();
    const tracker = new PoolTracker();
    const sql = await connect(server, tracker);
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    const busy = withStatementTimeout(busyRead(sql) as never, 0.4, tracker);
    await vi.waitFor(() => expect(server.queries).toHaveLength(2));
    const queued = withStatementTimeout(sql.unsafe("SELECT 2 AS queued") as never, 0.1, tracker);
    const error = (await queued.catch((err: unknown) => err)) as StatementTimeoutError;
    expect(error).toBeInstanceOf(StatementTimeoutError);
    expect(error.ran).toBe(false);
    expect(error.message).toMatch(/waited longer than 0.1s for a free connection/);
    await expect(busy).rejects.toThrow(/ran longer than 0.4s/);
    // The connection serves the next read, and the one that timed out in the queue was never sent.
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    expect(server.queries.filter((q) => q.includes("queued"))).toEqual([]);
    expect(server.queries).toHaveLength(3);
  });

  it("cancels a queued read that a reconnecting connection took on as soon as it's sent, and takes the ones behind it off the queue", async () => {
    let start!: () => void;
    const restarted = new Promise<void>((resolve) => (start = resolve));
    // The second connection (after the first is dropped) waits to start.
    const server = await fakePostgres({ startup: (n) => (n === 2 ? restarted : undefined) });
    const tracker = new PoolTracker();
    const sql = await connect(server, tracker);
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    const busy = busyRead(sql).catch((err: unknown) => err);
    await vi.waitFor(() => expect(server.queries).toHaveLength(2));
    const moved = withStatementTimeout(sql.unsafe("SELECT pg_sleep(10) AS moved") as never, 0.2, tracker);
    const behind = withStatementTimeout(sql.unsafe("SELECT 2 AS queued") as never, 0.2, tracker);
    // The connection drops: the pool reconnects it with the head of its queue as its first query.
    server.drop();
    await busy;
    for (const read of [moved, behind]) await expect(read).rejects.toThrow(/waited longer than 0.2s for a free connection/);
    start();
    // The first is sent once the connection is up, and cancelled; the one behind it was taken off the queue.
    expect((await sql.unsafe("SELECT 1"))[0]).toEqual({ n: 1 });
    expect(server.queries.slice(2)).toEqual(["SELECT pg_sleep(10) AS moved", "SELECT 1"]);
    expect(server.cancels).toHaveLength(1);
  });

  it("handles a cancel request that can't reach the server, and logs it", async () => {
    const server = await fakePostgres({ failCancels: true });
    const sql = await connect(server);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    cleanup.push(async () => process.off("unhandledRejection", unhandled));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanup.push(async () => warn.mockRestore());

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
    // The read keeps its connection: the operator is told, and how to end such reads on the server.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/^\[openrev\] Couldn't cancel a database read .*statement_timeout on the database role/);
  });

  it("cancels a read that timed out while its connection was starting once it's sent, and takes the one queued behind it off the queue", async () => {
    let start!: () => void;
    const started = new Promise<void>((resolve) => (start = resolve));
    const server = await fakePostgres({ startup: () => started });
    const tracker = new PoolTracker();
    const sql = await connect(server, tracker);
    // The pool's only connection is still starting when the limit passes: the first read waits to be sent on it, the
    // second waits in the pool's queue.
    const first = withStatementTimeout(sql.unsafe("SELECT pg_sleep(10)") as never, 0.1, tracker);
    const second = withStatementTimeout(sql.unsafe("SELECT 2 AS queued") as never, 0.1, tracker);
    for (const read of [first, second]) await expect(read).rejects.toThrow(/waited longer than 0.1s for a free connection/);
    expect(server.queries).toEqual([]);
    start();
    // Once the connection is up, the first read is sent and cancelled, the queued one is never sent, and the connection
    // isn't left stuck.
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

  it("cancels a read that timed out before it was sent as soon as it is", async () => {
    vi.useFakeTimers();
    try {
      const canceller = vi.fn(async () => {});
      const query = Object.assign(new Promise<string[]>(() => {}), { state: null as unknown, canceller, cancel: vi.fn() });
      const result = withStatementTimeout(query, 1).catch((err) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await result).ran).toBe(false);
      expect(canceller).not.toHaveBeenCalled();
      query.state = { pid: 1, secret: 2 }; // what the driver does as it sends it
      await Promise.resolve();
      expect(canceller).toHaveBeenCalledTimes(1);
      expect(query.state).toEqual({ pid: 1, secret: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't cancel a read sent behind another query, and gives it the limit again once it runs", async () => {
    vi.useFakeTimers();
    try {
      const pipelined = () => {
        const canceller = vi.fn(async () => {});
        let finish!: (rows: string[]) => void;
        const promise = new Promise<string[]>((resolve) => (finish = resolve));
        // Sent on a busy connection: `state` is set, but it isn't the query the connection runs yet.
        const query = Object.assign(promise, { state: { pid: 1, secret: 2 } as unknown, active: false, canceller, cancel: vi.fn() });
        return { query, canceller, finish, result: withStatementTimeout(query, 1).catch((err) => err) };
      };
      const slow = pipelined();
      const quick = pipelined();
      await vi.advanceTimersByTimeAsync(1_000);
      for (const read of [slow, quick]) {
        expect(await read.result).toBeInstanceOf(StatementTimeoutError);
        expect((await read.result).ran).toBe(false);
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(slow.canceller).not.toHaveBeenCalled();
      // The query before them is done: each one runs now.
      slow.query.active = true;
      quick.query.active = true;
      quick.finish(["quick"]);
      await vi.advanceTimersByTimeAsync(999);
      expect(slow.canceller).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(slow.canceller).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(quick.canceller).not.toHaveBeenCalled();
      expect(slow.query.cancel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks right before a late cancel that the read is still what its connection runs", async () => {
    vi.useFakeTimers();
    try {
      const canceller = vi.fn(async () => {});
      const query = Object.assign(new Promise<string[]>(() => {}), { state: { pid: 1, secret: 2 } as unknown, active: false, canceller, cancel: vi.fn() });
      const result = withStatementTimeout(query, 1).catch((err) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await result).toBeInstanceOf(StatementTimeoutError);
      // It runs, then its connection moves on before its new limit is up: a cancel would reach the next query.
      query.active = true;
      await vi.advanceTimersByTimeAsync(500);
      query.active = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(canceller).not.toHaveBeenCalled();
      expect(query.cancel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(!TEST_DATABASE_URL)("PostgreSQL read timeout on a real server, with reads sent behind a busy one", () => {
  /** Lets the reads issued so far go out first. */
  const sendFirst = () => new Promise((resolve) => setTimeout(resolve, 50));

  /** One connection, open, with reads limited to `seconds`. */
  async function onePool(seconds: number) {
    const db = await postgresDatabase(TEST_DATABASE_URL!, { max: 1, statementTimeout: seconds });
    cleanup.push(async () => db.close?.());
    // Opening the connection can take longer than the limit on a slow machine: the tests start once it's open.
    expect(await unlimitedReads(db).first("SELECT 1 AS n")).toEqual({ n: 1 });
    return db;
  }

  it("keeps each read's response for that read when one of them times out", async () => {
    const db = await onePool(0.3);
    // A holds the one connection longer than B's limit; B, then C, are sent behind it without waiting for it.
    const a = unlimitedReads(db).all("SELECT pg_sleep(1), 'a' AS v");
    await sendFirst();
    const b = db.all<{ v: string }>("SELECT 'b' AS v");
    await sendFirst();
    const c = unlimitedReads(db).all<{ v: string }>("SELECT 'c' AS v");
    await expect(b).rejects.toBeInstanceOf(StatementTimeoutError);
    expect((await c)[0].v).toBe("c");
    expect((await a)[0]).toMatchObject({ v: "a" });
    expect((await db.first<{ v: string }>("SELECT 'd' AS v"))!.v).toBe("d");
  });

  it("cancels a slow read sent behind another one its limit after it starts running", async () => {
    const db = await onePool(0.5);
    // PostgreSQL 16 and 17 signal a connection twice for one cancel request. On a busy machine, the second signal can
    // arrive once C runs, and cancel it too. That's the server's doing: such a run is repeated.
    let own: { v: string }[] | undefined;
    for (let run = 1; !own && run <= 3; run++) {
      const started = Date.now();
      const a = unlimitedReads(db).all("SELECT pg_sleep(1), 'a' AS v");
      await sendFirst();
      const b = db.all("SELECT pg_sleep(10), 'b' AS v");
      await sendFirst();
      const c = unlimitedReads(db)
        .all<{ v: string }>("SELECT 'c' AS v")
        .catch((err: { code?: string }) => {
          if (err.code === "57014") return undefined;
          throw err;
        });
      await expect(b).rejects.toBeInstanceOf(StatementTimeoutError);
      // B is refused about 0.55s in, before A ends. The bound leaves room for a machine whose timers run late; that C
      // only answers after B's own 0.5s behind A is checked below.
      expect(Date.now() - started).toBeLessThan(1_400);
      // A ends after 1s; B then runs for its own 0.5s, and is cancelled: C, behind it, gets its own row.
      own = await c;
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(1_400);
      expect(elapsed).toBeLessThan(5_000);
      expect((await a)[0]).toMatchObject({ v: "a" });
      expect((await db.first<{ v: string }>("SELECT 'd' AS v"))!.v).toBe("d");
    }
    expect(own?.[0].v).toBe("c");
  }, 20_000);
});
