/**
 * The only module that knows which SQLite binding is in use.
 *
 * Everything above this file talks to the `Db` interface, so replacing `node:sqlite`
 * (for example with better-sqlite3) means rewriting this one file.
 */
import { DatabaseSync, backup, type StatementSync } from 'node:sqlite';

export type SqlValue = null | number | bigint | string | Uint8Array;
/** Positional (`?`) parameters as an array, or named (`:name`) parameters as an object. */
export type SqlParams = readonly SqlValue[] | Readonly<Record<string, SqlValue>>;
export type Row = Record<string, SqlValue>;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export type DbErrorKind =
  | 'busy'
  | 'unique'
  | 'foreign_key'
  | 'check'
  | 'not_null'
  | 'constraint'
  | 'misuse'
  | 'other';

/** Storage failure with a binding-independent classification. */
export class DbError extends Error {
  readonly kind: DbErrorKind;

  constructor(kind: DbErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DbError';
    this.kind = kind;
  }
}

export function isDbError(error: unknown, kind?: DbErrorKind): error is DbError {
  return error instanceof DbError && (kind === undefined || error.kind === kind);
}

export interface Db {
  /** Runs one or more statements without parameters. Used for DDL and pragmas. */
  exec(sql: string): void;
  run(sql: string, params?: SqlParams): RunResult;
  get<T extends object = Row>(sql: string, params?: SqlParams): T | undefined;
  all<T extends object = Row>(sql: string, params?: SqlParams): T[];
  /**
   * Runs `fn` inside `BEGIN IMMEDIATE … COMMIT` and rolls back if it throws.
   *
   * `fn` must be synchronous. The connection is shared by every request, so yielding to
   * the event loop inside a transaction would let another request's statements join it.
   * A promise returned from `fn` is treated as a bug: the transaction is rolled back.
   * Nested calls join the outer transaction.
   */
  write<T>(fn: () => T): T;
  /** Runs `fn` inside a read transaction so that every read sees the same snapshot. */
  read<T>(fn: () => T): T;
  readonly inTransaction: boolean;
  /** Moves the write-ahead log into the main file and truncates it. */
  checkpoint(): void;
  /** Consistent online copy of the whole database. */
  backupTo(destinationPath: string): Promise<void>;
  close(): void;
}

export interface OpenOptions {
  /** File path, or `:memory:` for a private in-memory database. */
  path: string;
  /** How long a statement waits for a lock held by another connection. */
  busyTimeoutMs?: number;
  readOnly?: boolean;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const STATEMENT_CACHE_LIMIT = 256;

// SQLite extended result codes: https://sqlite.org/rescode.html
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISUSE = 21;
const CONSTRAINT_KINDS: Readonly<Record<number, DbErrorKind>> = {
  275: 'check',
  787: 'foreign_key',
  1299: 'not_null',
  1555: 'unique', // primary key
  2067: 'unique',
  2579: 'unique', // rowid
};

function classify(error: unknown): DbError {
  if (error instanceof DbError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode !== 'number') return new DbError('other', message, { cause: error });
  const primary = errcode & 0xff;
  if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) return new DbError('busy', message, { cause: error });
  if (primary === SQLITE_CONSTRAINT) {
    return new DbError(CONSTRAINT_KINDS[errcode] ?? 'constraint', message, { cause: error });
  }
  if (primary === SQLITE_MISUSE) return new DbError('misuse', message, { cause: error });
  return new DbError('other', message, { cause: error });
}

function isThenable(value: unknown): boolean {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

class NodeSqliteDb implements Db {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #depth = 0;
  #writing = false;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get inTransaction(): boolean {
    return this.#depth > 0;
  }

  exec(sql: string): void {
    try {
      this.#db.exec(sql);
    } catch (error) {
      throw classify(error);
    }
  }

  run(sql: string, params?: SqlParams): RunResult {
    try {
      // SQLite can leave a 64-bit internal FTS rowid in the connection after an index write.
      // Node 26 checks that metadata even for the following DELETE or UPDATE.
      const result = this.#bind(sql, params, (statement, args) => {
        statement.setReadBigInts(true);
        try {
          return statement.run(...args);
        } finally {
          statement.setReadBigInts(false);
        }
      });
      const id = result.lastInsertRowid;
      return { changes: Number(result.changes), lastInsertRowid: Number.isSafeInteger(Number(id)) ? Number(id) : id };
    } catch (error) {
      throw classify(error);
    }
  }

  get<T extends object = Row>(sql: string, params?: SqlParams): T | undefined {
    try {
      return this.#bind(sql, params, (statement, args) => statement.get(...args)) as T | undefined;
    } catch (error) {
      throw classify(error);
    }
  }

  all<T extends object = Row>(sql: string, params?: SqlParams): T[] {
    try {
      return this.#bind(sql, params, (statement, args) => statement.all(...args)) as T[];
    } catch (error) {
      throw classify(error);
    }
  }

  write<T>(fn: () => T): T {
    return this.#transaction(true, fn);
  }

  read<T>(fn: () => T): T {
    return this.#transaction(false, fn);
  }

  checkpoint(): void {
    this.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  async backupTo(destinationPath: string): Promise<void> {
    try {
      await backup(this.#db, destinationPath);
    } catch (error) {
      throw classify(error);
    }
  }

  close(): void {
    this.#statements.clear();
    this.#db.close();
  }

  #transaction<T>(writing: boolean, fn: () => T): T {
    if (this.#depth > 0) {
      if (writing && !this.#writing) {
        // The outer transaction did not take the write lock up front, so its reads may be stale.
        throw new DbError('misuse', 'A write transaction cannot be started inside a read transaction');
      }
      this.#depth += 1;
      try {
        return this.#guardSync(fn());
      } finally {
        this.#depth -= 1;
      }
    }

    this.exec(writing ? 'BEGIN IMMEDIATE' : 'BEGIN DEFERRED');
    this.#depth = 1;
    this.#writing = writing;
    let result: T;
    try {
      result = this.#guardSync(fn());
      // A deferred foreign key can fail here; SQLite then leaves the transaction open.
      this.exec('COMMIT');
    } catch (error) {
      this.#rollback();
      throw error;
    } finally {
      this.#depth = 0;
      this.#writing = false;
    }
    return result;
  }

  #guardSync<T>(value: T): T {
    if (isThenable(value)) {
      throw new DbError('misuse', 'A transaction callback returned a promise; transactions must be synchronous');
    }
    return value;
  }

  #rollback(): void {
    try {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
    } catch {
      // The original error is the one worth reporting.
    }
  }

  #bind<R>(sql: string, params: SqlParams | undefined, call: (statement: StatementSync, args: never[]) => R): R {
    const statement = this.#prepare(sql);
    if (params === undefined) return call(statement, []);
    // node:sqlite takes named parameters as one leading object and positional ones as rest arguments.
    const args = Array.isArray(params) ? params : [params];
    return call(statement, args as never[]);
  }

  #prepare(sql: string): StatementSync {
    const cached = this.#statements.get(sql);
    if (cached) return cached;
    const statement = this.#db.prepare(sql);
    if (this.#statements.size >= STATEMENT_CACHE_LIMIT) {
      const oldest = this.#statements.keys().next();
      if (!oldest.done) this.#statements.delete(oldest.value);
    }
    this.#statements.set(sql, statement);
    return statement;
  }
}

/**
 * Opens a database with the settings the rest of the server relies on:
 * write-ahead logging, enforced foreign keys, and overwrite-on-delete so that purged
 * content does not linger in free pages.
 */
export function openDatabase(options: OpenOptions): Db {
  const readOnly = options.readOnly ?? false;
  let handle: DatabaseSync;
  try {
    handle = new DatabaseSync(options.path, {
      readOnly,
      enableForeignKeyConstraints: true,
      timeout: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
    });
  } catch (error) {
    throw classify(error);
  }

  const db = new NodeSqliteDb(handle);
  try {
    if (!readOnly) {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = FULL');
    }
    db.exec('PRAGMA secure_delete = ON');
    db.exec('PRAGMA trusted_schema = OFF');
    verifySettings(db, options.path, readOnly);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function verifySettings(db: Db, path: string, readOnly: boolean): void {
  const pragma = (name: string): SqlValue | undefined => {
    const row = db.get<Row>(`PRAGMA ${name}`);
    return row ? Object.values(row)[0] : undefined;
  };

  if (pragma('foreign_keys') !== 1) throw new DbError('other', 'SQLite foreign key enforcement is not available');
  if (pragma('secure_delete') !== 1) throw new DbError('other', 'SQLite secure_delete could not be enabled');
  const journalMode = pragma('journal_mode');
  const inMemory = path === ':memory:' || path === '';
  if (!readOnly && !inMemory && journalMode !== 'wal') {
    throw new DbError('other', `SQLite write-ahead logging could not be enabled (journal_mode is ${String(journalMode)})`);
  }
}
