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

/** A read ran longer than the statement timeout and was cancelled. */
export class StatementTimeoutError extends Error {
  constructor(seconds: number) {
    super(`A database query ran longer than ${seconds}s and was cancelled (DATABASE_STATEMENT_TIMEOUT)`);
    this.name = "StatementTimeoutError";
  }
}

/**
 * What the timeout needs of a postgres.js query. `state` is null until the query is sent on a connection. `canceller`
 * is the driver's cancel function: it returns the cancellation's promise, which `cancel()` drops (postgres.js 3.4.9),
 * so a failed cancellation would be an unhandled rejection, which stops a Node process.
 */
export type CancellableQuery<T> = PromiseLike<T> & {
  cancel(): unknown;
  state?: unknown;
  canceller?: ((query: never) => unknown) | null;
};

/** How often a timed-out read that hasn't been sent yet is checked, to cancel it once it is. */
const UNSENT_CHECK_MS = 50;

/** Cancels `query` once, handling a failure of the cancellation itself. */
function cancelQuery(query: CancellableQuery<unknown>) {
  try {
    const canceller = query.canceller;
    if (typeof canceller === "function") {
      // As Query.cancel() does, so it's cancelled at most once, but keeping the promise.
      query.canceller = null;
      Promise.resolve(canceller(query as never)).catch(() => {});
    } else {
      Promise.resolve(query.cancel()).catch(() => {});
    }
  } catch {
    /* the query's own rejection is handled where it's awaited */
  }
}

/**
 * Waits for `query`, or rejects with StatementTimeoutError after `seconds` and cancels it on the server, which frees
 * its connection for other requests.
 *
 * A read that hasn't been sent yet (waiting for a free connection, or for the one it opened to finish starting) is
 * cancelled once it's sent, not before: in postgres.js 3.4.9, cancelling the first query of a connection that's still
 * starting leaves that connection stuck, unable to serve the reads queued behind it. Until then it only holds its
 * place in the queue, and once sent it's cancelled right away.
 */
export async function withStatementTimeout<T>(query: CancellableQuery<T>, seconds: number): Promise<T> {
  if (!(seconds > 0)) return await query;
  // Node fires timers longer than 2^31 - 1 ms at once.
  const ms = Math.min(seconds * 1000, 2_147_483_647);
  let settled = false;
  const done = () => {
    settled = true;
  };
  query.then(done, done);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejected first, so the race settles with this error and not the query's own (57014) from the cancellation.
      reject(new StatementTimeoutError(seconds));
      const cancelOnceSent = () => {
        if (settled) return;
        if (query.state === null) {
          const check = setTimeout(cancelOnceSent, UNSENT_CHECK_MS);
          (check as { unref?: () => void }).unref?.();
          return;
        }
        cancelQuery(query as CancellableQuery<unknown>);
      };
      cancelOnceSent();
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
 * deletions can take long, and a write cancelled halfway would only have to be redone.
 */
export async function postgresDatabase(
  url: string,
  opts: { schema?: string; max?: number; idleTimeout?: number; statementTimeout?: number } = {},
): Promise<Database> {
  const { default: postgres } = await import("postgres");
  const toNumber = (x: string) => (x === null ? null : Number(x));
  const sql = postgres(url, {
    max: opts.max ?? Number(process.env.DATABASE_POOL_SIZE || 10),
    ...(opts.idleTimeout ? { idle_timeout: opts.idleTimeout } : {}),
    onnotice: () => {},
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
  const read = (text: string, params?: SqlValue[]) => withStatementTimeout(run(sql, text, params), opts.statementTimeout ?? 0);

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

  return {
    dialect: "postgres",
    async all<T>(text: string, params?: SqlValue[]) {
      return (await read(text, params)) as unknown as T[];
    },
    async first<T>(text: string, params?: SqlValue[]) {
      const rows = (await read(text, params)) as unknown as T[];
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
    async transaction<T>(fn: (tx: Database) => Promise<T>) {
      return (await sql.begin((tx) => fn(inTransaction(tx as never)))) as T;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}
