import { normalizeParams, type Database, type SqlValue, type Statement } from "./types";

/** Converts `?` placeholders to Postgres-style `$1, $2, ...`. */
export function toPostgresPlaceholders(sql: string): string {
  let i = 0;
  let out = "";
  let inString = false;
  for (const ch of sql) {
    if (ch === "'") inString = !inString;
    if (ch === "?" && !inString) {
      out += "$" + ++i;
    } else {
      out += ch;
    }
  }
  return out;
}

/** What a row takes in PostgreSQL with its indexes, measured on a website with 300,000 events. Other tables stay small. */
export const ROW_BYTES = { events: 600, sessions: 700, visitors: 300, payments: 1000, rollup_stats: 300, rollup_hours: 200, rollup_days: 300 } as const;

/**
 * About how many bytes the data takes. PostgreSQL keeps the room of deleted rows for new ones, so its files don't get
 * smaller, and it can't say cheaply how much of them is in use. Its own count of the rows can: that's kept up to date
 * as rows come and go. It starts again at 0 after a crash, until the next vacuum: the size is then too low for a while.
 */
export async function postgresSize(db: Pick<Database, "all">): Promise<number> {
  const rows = await db.all<{ name: string; n: number }>(
    `SELECT relname AS name, n_live_tup AS n FROM pg_stat_user_tables
     WHERE schemaname = current_schema() AND relname IN (${Object.keys(ROW_BYTES).map((t) => `'${t}'`).join(", ")})`,
  );
  return rows.reduce((sum, r) => sum + Number(r.n) * ROW_BYTES[r.name as keyof typeof ROW_BYTES], 0);
}

/** Seconds a read may run before it's cancelled, when DATABASE_STATEMENT_TIMEOUT isn't set. */
export const DEFAULT_STATEMENT_TIMEOUT = 30;

/** DATABASE_STATEMENT_TIMEOUT in seconds: unset or invalid gives the default, 0 turns the limit off. */
export function statementTimeoutFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.DATABASE_STATEMENT_TIMEOUT?.trim();
  if (!raw) return DEFAULT_STATEMENT_TIMEOUT;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    console.warn(`[openrev] DATABASE_STATEMENT_TIMEOUT must be a number of seconds (0 for no limit); using ${DEFAULT_STATEMENT_TIMEOUT}`);
    return DEFAULT_STATEMENT_TIMEOUT;
  }
  return seconds;
}

/**
 * A read reached the statement timeout. `ran` is false when it hadn't started yet: it was waiting for a connection,
 * because every connection was busy or the database was slow to accept a new one. The read itself wasn't slow then.
 */
export class StatementTimeoutError extends Error {
  readonly ran: boolean;
  constructor(seconds: number, ran = true) {
    super(
      ran
        ? `A database query ran longer than ${seconds}s and was cancelled (DATABASE_STATEMENT_TIMEOUT)`
        : `A database query waited longer than ${seconds}s for a free connection (DATABASE_STATEMENT_TIMEOUT): every connection was busy, or the database was slow to accept a new one`,
    );
    this.name = "StatementTimeoutError";
    this.ran = ran;
  }
}

/**
 * What the timeout needs of a postgres.js query (3.4.9). `state` is null until the query is sent on a connection: the
 * driver sets it as it sends. `active` is true while it's the query its connection runs: a query sent behind another
 * one on a busy connection isn't active until that one is done. `canceller` is the pool's cancel function: it returns
 * the cancellation's promise, which `cancel()` drops, so a failed cancellation would be an unhandled rejection, which
 * stops a Node process. `handler` is the pool function that places the query when it's first awaited: it returns the
 * connection when it gives it one to open, nothing otherwise; a query it didn't send then (no `state`) went into the
 * pool's queue.
 */
export type CancellableQuery<T> = PromiseLike<T> & {
  cancel(): unknown;
  state?: unknown;
  active?: boolean;
  canceller?: ((query: never) => unknown) | null;
  handler?: (query: never) => unknown;
};

/**
 * Knows which timed-out reads are still in a pool's queue, so they can be taken off it. A read is in the queue when the
 * pool's handler gave it no connection and didn't send it. It leaves the queue when it's sent (the driver sets `state`),
 * when it's cancelled, or when a connection closes (postgres.js's `onclose` option): the pool then hands the head of its
 * queue to that connection, to send first once reconnected. As the queue is first in, first out, the head can only be
 * the oldest tracked read still waiting, or a query not tracked here (writes, transactions) queued before it.
 */
export class PoolTracker {
  /** Reads known to be in the queue, oldest first, with whether each has settled. */
  private readonly queued = new Map<CancellableQuery<unknown>, () => boolean>();

  /** Tracks `query` if the pool puts it in its queue. Call before it's first awaited. */
  watch(query: CancellableQuery<unknown>, settled: () => boolean) {
    const place = query.handler;
    if (typeof place !== "function") return;
    query.handler = (q: never) => {
      const connection = place(q);
      if (connection === undefined && query.state === null) this.queued.set(query, settled);
      return connection;
    };
  }

  /** Whether `query` is known to be in the queue, which the driver's cancel takes it off. Stops tracking it. */
  take(query: CancellableQuery<unknown>): boolean {
    const queued = this.queued.has(query) && query.state === null;
    this.queued.delete(query);
    return queued;
  }

  readonly onclose = () => {
    // The oldest read still waiting may be the head the pool now hands over: it's no longer known to be queued.
    for (const [query, settled] of this.queued) {
      this.queued.delete(query);
      if (query.state === null && !settled()) return;
    }
  };
}

/**
 * Cancels `query` once, handling a failure of the cancellation itself. A cancel request goes on a new connection to the
 * server. When that fails (a proxy that doesn't pass cancel requests on, a network error), the read runs until it
 * ends and keeps its connection meanwhile. The driver can't close one pooled connection, so that's logged: a
 * statement_timeout on the database role ends such a read on the server.
 */
function cancelQuery(query: CancellableQuery<unknown>) {
  const failed = (err: unknown) =>
    console.warn(
      `[openrev] Couldn't cancel a database read that ran past DATABASE_STATEMENT_TIMEOUT (${err instanceof Error ? err.message : String(err)}). It keeps its connection until it ends. To end such reads on the database server, set statement_timeout on the database role.`,
    );
  try {
    const canceller = query.canceller;
    if (typeof canceller === "function") {
      // As Query.cancel() does, so it's cancelled at most once, but keeping the promise.
      query.canceller = null;
      Promise.resolve(canceller(query as never)).catch(failed);
    } else {
      Promise.resolve(query.cancel()).catch(failed);
    }
  } catch {
    /* the query's own rejection is handled where it's awaited */
  }
}

/**
 * Whether `query` is the statement its connection runs now, so a cancel request reaches it. Objects that aren't driver
 * queries count as running. PostgreSQL cancels whatever a connection runs when the request arrives, not a given
 * statement, so this is checked right before every cancel. The request still takes a round trip to arrive. If the read
 * ends within that time and its connection has started its next query, that query is cancelled instead: it fails with
 * error 57014. libpq and the driver's own cancel have the same window. It only opens for a read that ends within
 * milliseconds of its limit, and, on a busy server, for a query sent right behind the cancelled one: PostgreSQL 16 and
 * 17 signal the connection twice for one request, and the second signal can arrive when that query runs already.
 */
function running(query: CancellableQuery<unknown>): boolean {
  return query.state !== null && query.active !== false;
}

/** Calls `fn` once the driver sets `query[key]` to a value that passes `ready`. */
function whenSet(query: CancellableQuery<unknown>, key: "state" | "active", ready: (value: unknown) => boolean, fn: () => void) {
  let current: unknown = query[key];
  try {
    Object.defineProperty(query, key, {
      configurable: true,
      enumerable: true,
      get: () => current,
      set: (value: unknown) => {
        current = value;
        if (!ready(value)) return;
        Object.defineProperty(query, key, { value, writable: true, configurable: true, enumerable: true });
        fn();
      },
    });
  } catch {
    /* not a driver query: nothing to watch */
  }
}

/**
 * Waits for `query`, or rejects with StatementTimeoutError after `seconds`. The read is then cancelled, which frees
 * its connection, or its place in the queue, for other requests:
 * - A read that's running is cancelled on the server.
 * - A read still in the pool's queue is taken off it (when `pool` tracks that pool's queue).
 * - A read sent behind another one on a busy connection isn't cancelled while it waits. In postgres.js 3.4.9, that
 *   would give its response to the read after it. Once it runs, it gets `seconds` of its own, and is cancelled if it's
 *   still running then. Waiting a little longer is safer than cancelling the query that runs after it.
 * - The first read of a connection that's still starting isn't cancelled before it's sent. In postgres.js 3.4.9, that
 *   leaves the connection stuck, unable to serve the reads queued behind it. The same goes for a read that may have
 *   become one (it was at the head of the queue when a connection closed). It's cancelled once it runs.
 * The caller gets the error on time in every case, and the result of a read that timed out is never used.
 */
export async function withStatementTimeout<T>(query: CancellableQuery<T>, seconds: number, pool?: PoolTracker): Promise<T> {
  if (!(seconds > 0)) return await query;
  // Node fires timers longer than 2^31 - 1 ms at once.
  const ms = Math.min(seconds * 1000, 2_147_483_647);
  const q = query as CancellableQuery<unknown>;
  let settled = false;
  let late: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    settled = true;
    clearTimeout(late);
    pool?.take(q);
  };
  pool?.watch(q, () => settled);
  query.then(done, done);
  // Cancels the read if it's running. If it waits behind another query on its connection, it gets `ms` once it runs.
  const cancelOnceRunning = () => {
    if (settled) return;
    if (running(q)) return cancelQuery(q);
    whenSet(q, "active", (value) => value === true, () => {
      if (settled) return;
      late = setTimeout(() => {
        if (!settled && running(q)) cancelQuery(q);
      }, ms);
      // Only cleanup is left: the caller already has its error.
      (late as { unref?: () => void }).unref?.();
    });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejected first, so the race settles with this error and not the query's own (57014) from the cancellation.
      reject(new StatementTimeoutError(seconds, running(q)));
      if (settled) return;
      if (query.state !== null) return cancelOnceRunning();
      if (pool?.take(q)) return cancelQuery(q);
      // The driver sets `state`, then `active` if nothing runs before it: look once it's done.
      whenSet(q, "state", (value) => value !== null, () => queueMicrotask(cancelOnceRunning));
    }, ms);
  });
  try {
    return await Promise.race([query, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `max`: connections in the pool. `idleTimeout`: seconds before an unused connection closes (default: never).
 * `statementTimeout`: seconds a read (`all`, `first`) may run before it's cancelled (default: no limit), so a slow
 * query can't hold a pooled connection indefinitely. Writes, batches and migrations aren't limited: imports and website
 * deletions can take long, and a write cancelled halfway would only have to be redone. Reads that can legitimately run
 * long on a big website (exports, recomputes, backfills) go through `withoutReadLimit` (see `unlimitedReads`).
 */
export async function postgresDatabase(
  url: string,
  opts: { schema?: string; max?: number; idleTimeout?: number; statementTimeout?: number } = {},
): Promise<Database> {
  const { default: postgres } = await import("postgres");
  const tracker = new PoolTracker();
  const toNumber = (x: string) => (x === null ? null : Number(x));
  const sql = postgres(url, {
    max: opts.max ?? Number(process.env.DATABASE_POOL_SIZE || 10),
    ...(opts.idleTimeout ? { idle_timeout: opts.idleTimeout } : {}),
    onnotice: () => {},
    onclose: tracker.onclose,
    ...(opts.schema ? { connection: { search_path: opts.schema } } : {}),
    // No `ssl` option: postgres.js reads `?sslmode=` from the URL itself (require, verify-ca, verify-full...).
    types: {
      // Return BIGINT / NUMERIC values as JS numbers (analytics counts fit easily).
      bigint: { to: 20, from: [20], serialize: (x: unknown) => String(x), parse: toNumber },
      numeric: { to: 1700, from: [1700], serialize: (x: unknown) => String(x), parse: toNumber },
    } as never,
  });

  const run = (q: { unsafe: typeof sql.unsafe }, text: string, params?: SqlValue[]) =>
    q.unsafe(toPostgresPlaceholders(text), normalizeParams(params) as never[]);

  /** The statements of one transaction, on its connection. Reads aren't limited here: migrations run this way. */
  const inTransaction = (tx: typeof sql): Database => ({
    dialect: "postgres",
    async all<T>(text: string, params?: SqlValue[]) {
      return (await run(tx, text, params)) as unknown as T[];
    },
    async first<T>(text: string, params?: SqlValue[]) {
      return ((await run(tx, text, params)) as unknown as T[])[0] ?? null;
    },
    async run(text: string, params?: SqlValue[]) {
      return { changes: (await run(tx, text, params)).count ?? 0 };
    },
    async batch(statements: Statement[]) {
      const changes: { changes: number }[] = [];
      for (const s of statements) changes.push({ changes: (await run(tx, s.sql, s.params)).count ?? 0 });
      return changes;
    },
    async exec(text: string) {
      await tx.unsafe(text);
    },
  });

  /** The pool, with reads cancelled after `limit` seconds (0: no limit). */
  const pool = (limit: number): Database => ({
    dialect: "postgres",
    async all<T>(text: string, params?: SqlValue[]) {
      return (await withStatementTimeout(run(sql, text, params), limit, tracker)) as unknown as T[];
    },
    async first<T>(text: string, params?: SqlValue[]) {
      const rows = (await withStatementTimeout(run(sql, text, params), limit, tracker)) as unknown as T[];
      return rows[0] ?? null;
    },
    async run(text: string, params?: SqlValue[]) {
      const res = await run(sql, text, params);
      return { changes: res.count ?? 0 };
    },
    async batch(statements: Statement[]) {
      if (statements.length === 0) return [];
      const changes: { changes: number }[] = [];
      await sql.begin(async (tx) => {
        for (const s of statements) changes.push({ changes: (await run(tx as never, s.sql, s.params)).count ?? 0 });
      });
      return changes;
    },
    async exec(text: string) {
      await sql.unsafe(text);
    },
    size() {
      return postgresSize(this);
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>) {
      return (await sql.begin((tx) => fn(inTransaction(tx as never)))) as T;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  });

  const unlimited = pool(0);
  const limit = opts.statementTimeout ?? 0;
  return limit > 0 ? { ...pool(limit), withoutReadLimit: unlimited } : unlimited;
}
