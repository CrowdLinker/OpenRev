import { DatabaseBusyError, normalizeParams, splitSql, type Database, type SqlValue, type Statement } from "./types";

/** The subset of the Cloudflare D1 binding API that OpenRev uses. */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  all<T = unknown>(): Promise<{ results: T[]; meta?: { size_after?: number; duration?: number } }>;
  run(): Promise<{ meta: { changes?: number; duration?: number } }>;
}

export interface D1DatabaseBinding {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

export interface D1Options {
  /**
   * Waits before each retry of a statement D1 refused as overloaded, in milliseconds: one entry per retry, each
   * stretched by up to 100% at random so that requests refused together don't come back together.
   */
  retryDelays?: number[];
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const DEFAULT_RETRY_DELAYS = [300, 1000];
/** A read that was refused only after this long is a big one, or waited behind some. Sending it again would keep D1 busy. */
const SLOW = 1000;

/**
 * D1 refuses queries while a database is overloaded: too many queued, queued for too long, or too much CPU and memory
 * used within 10 seconds (https://developers.cloudflare.com/d1/observability/debug-d1/#error-list).
 */
export function isD1Overloaded(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("D1 DB is overloaded");
}

const WRITE = /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER)\b/i;

/** A statement that only reads, so running it again after D1 refused it can't change anything twice. */
function readOnly(sql: string): boolean {
  return /^\s*(SELECT|WITH)\b/i.test(sql) && !WRITE.test(sql);
}

/** `CREATE ... IF NOT EXISTS`: repeating it is harmless (the migration check that runs first in every isolate). */
function idempotentDdl(sql: string): boolean {
  return /^\s*CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b/i.test(sql);
}

export function d1Database(d1: D1DatabaseBinding, opts: D1Options = {}): Database {
  const delays = opts.retryDelays ?? DEFAULT_RETRY_DELAYS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = opts.random ?? Math.random;
  let busy = 0;

  /**
   * Runs a D1 call. When D1 refuses it as overloaded, a statement that is safe to repeat is tried again after a short,
   * jittered wait; once the retries run out (or for writes, at once) the error becomes a DatabaseBusyError, which the
   * API answers with 503 and Retry-After instead of 500.
   */
  async function call<T>(retry: boolean, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      try {
        const res = await fn();
        for (const { meta } of [res].flat() as { meta?: { duration?: number } }[]) busy += meta?.duration ?? 0;
        return res;
      } catch (err) {
        if (!isD1Overloaded(err)) throw err;
        if (!retry || attempt >= delays.length || Date.now() - started > SLOW) throw new DatabaseBusyError(err);
        await sleep(Math.round(delays[attempt] * (1 + random())));
      }
    }
  }

  const prep = (sql: string, params?: SqlValue[]) => d1.prepare(sql).bind(...normalizeParams(params));
  return {
    dialect: "sqlite",
    limitedQueries: true,
    async all<T>(sql: string, params?: SqlValue[]) {
      const res = await call(readOnly(sql), () => prep(sql, params).all<T>());
      return res.results ?? [];
    },
    async first<T>(sql: string, params?: SqlValue[]) {
      // D1's own first() reads all rows too, but doesn't say how long it took.
      return (await call(readOnly(sql), () => prep(sql, params).all<T>())).results?.[0] ?? null;
    },
    async run(sql: string, params?: SqlValue[]) {
      const res = await call(false, () => prep(sql, params).run());
      return { changes: res.meta?.changes ?? 0 };
    },
    async batch(statements: Statement[]) {
      if (statements.length === 0) return [];
      const results = (await call(false, () => d1.batch(statements.map((s) => prep(s.sql, s.params))))) as { meta?: { changes?: number } }[];
      return results.map((r) => ({ changes: r.meta?.changes ?? 0 }));
    },
    async reads(statements: Statement[]) {
      const results = await call(statements.every((s) => readOnly(s.sql)), () => d1.batch(statements.map((s) => prep(s.sql, s.params))));
      return (results as { results?: Record<string, unknown>[] }[]).map((r) => r.results ?? []);
    },
    busyMs: () => busy,
    async size() {
      // D1 refuses SQLite's own size PRAGMAs, but says the database's size after every query.
      return (await call(true, () => d1.prepare("SELECT 1").all())).meta?.size_after ?? 0;
    },
    async exec(sql: string) {
      const statements = splitSql(sql);
      if (statements.length === 0) return;
      await call(statements.every(idempotentDdl), () => d1.batch(statements.map((s) => d1.prepare(s))));
    },
  };
}
