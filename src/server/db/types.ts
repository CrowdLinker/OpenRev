export type SqlValue = string | number | bigint | boolean | null | undefined;

export interface Statement {
  sql: string;
  params?: SqlValue[];
}

/**
 * Minimal database abstraction shared by every runtime.
 *
 * SQL is written once using `?` placeholders and a portable subset of SQL that
 * works on SQLite (Cloudflare D1, node:sqlite, libSQL) and PostgreSQL.
 */
export interface Database {
  readonly dialect: "sqlite" | "postgres";
  all<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T | null>;
  run(sql: string, params?: SqlValue[]): Promise<{ changes: number }>;
  /** Runs statements atomically (in a transaction where the driver supports it). Returns each statement's changed rows. */
  batch(statements: Statement[]): Promise<{ changes: number }[]>;
  /** Executes one or more statements without parameters (used for migrations). */
  exec(sql: string): Promise<void>;
  /**
   * Runs `fn` in one transaction on one connection, committing when it resolves and rolling back when it throws.
   * PostgreSQL only (migrations take a lock in it); callers fall back to running without it where it's absent.
   */
  transaction?<T>(fn: (tx: Database) => Promise<T>): Promise<T>;
  /**
   * The same database with no time limit on reads (PostgreSQL's DATABASE_STATEMENT_TIMEOUT). Absent where reads have
   * no limit. Use `unlimitedReads(db)`.
   */
  readonly withoutReadLimit?: Database;
  /** D1: a request or scheduled run may only send so many queries (50 on the Free plan), and a batch counts as one. */
  readonly limitedQueries?: boolean;
  /** D1: several statements that only read, as one query. Returns each one's rows. */
  reads?(statements: Statement[]): Promise<Record<string, unknown>[][]>;
  /** D1: how long the queries sent so far kept the database busy, in milliseconds. Waiting for their turn doesn't count. */
  busyMs?(): number;
  /** How many bytes the data takes. Room left by deleted rows doesn't count: new rows go there first. PostgreSQL gives an estimate. */
  size?(): Promise<number>;
  close?(): Promise<void>;
}

/**
 * For reads that can legitimately run longer than DATABASE_STATEMENT_TIMEOUT on a big website: exports, recomputes and
 * backfills that read every row of a website. Requests that show data keep the limit.
 */
export function unlimitedReads(db: Database): Database {
  return db.withoutReadLimit ?? db;
}

/**
 * The database refused a query because it's overloaded right now (D1 does this when a database uses too much CPU
 * within 10 seconds). The API answers 503 with Retry-After, so clients try again shortly instead of failing.
 */
export class DatabaseBusyError extends Error {
  constructor(
    cause?: unknown,
    /** Seconds a client should wait before trying again. */
    readonly retryAfter = 5,
  ) {
    super(`The database is busy: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "DatabaseBusyError";
  }
}

export function normalizeParams(params: SqlValue[] = []): (string | number | bigint | null)[] {
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === "boolean") return p ? 1 : 0;
    // PostgreSQL refuses a NUL character in text (the request then failed as a 500), so no database stores one.
    if (typeof p === "string" && p.includes("\0")) return p.replaceAll("\0", "");
    return p;
  });
}

/** Splits a SQL script into individual statements (no support for semicolons inside strings). */
export function splitSql(script: string): string[] {
  return script
    .replace(/--.*$/gm, "")
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim().replace(/;$/, ""))
    .filter((s) => s.length > 0);
}
