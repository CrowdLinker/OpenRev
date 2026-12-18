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
 * Waits for `query`, or cancels it after `seconds` and rejects with StatementTimeoutError. Cancelling a query that's
 * still waiting for a connection takes it off the queue; one that's running is cancelled on the server, which frees
 * its connection for other requests.
 */
export async function withStatementTimeout<T>(query: PromiseLike<T> & { cancel(): unknown }, seconds: number): Promise<T> {
  if (!(seconds > 0)) return await query;
  // Node fires timers longer than 2^31 - 1 ms at once.
  const ms = Math.min(seconds * 1000, 2_147_483_647);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejected first, so the race settles with this error and not the query's own (57014), which cancelling a query
      // that's still queued gives right away.
      reject(new StatementTimeoutError(seconds));
      try {
        Promise.resolve(query.cancel()).catch(() => {});
      } catch {
        /* the query's rejection is handled by the race */
      }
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
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}
