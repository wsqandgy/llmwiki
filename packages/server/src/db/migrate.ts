import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Db } from './driver.ts';

/** `packages/server/migrations`, resolved from this file so it works from any working directory. */
export const DEFAULT_MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'migrations');

const FILE_PATTERN = /^(\d{3})_([a-z0-9_]+)\.sql$/;
/**
 * Migrations run inside a transaction owned by the runner, so they must not manage their own
 * or use statements that cannot run inside one. A trigger body's `BEGIN … END` is not matched:
 * only `BEGIN` used as a statement of its own is.
 */
const FORBIDDEN_STATEMENT =
  /^\s*(BEGIN(?=\s*(?:TRANSACTION|DEFERRED|IMMEDIATE|EXCLUSIVE)?\s*;)|COMMIT\b|ROLLBACK\b|VACUUM\b|ATTACH\b|DETACH\b|PRAGMA\s+foreign_keys\b)/im;

export interface Migration {
  version: number;
  name: string;
  sql: string;
  /** SHA-256 of the file with line endings normalised to LF. */
  checksum: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
}

export interface MigrationPlan {
  /** True when the database has never been migrated. */
  fresh: boolean;
  applied: AppliedMigration[];
  pending: Migration[];
}

export type MigrationErrorCode =
  | 'invalid_migration_file'
  | 'checksum_mismatch'
  | 'database_newer_than_server'
  | 'foreign_key_violation';

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;

  constructor(code: MigrationErrorCode, message: string) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/** Builds a migration from source text. Exposed so tests can define migrations inline. */
export function defineMigration(version: number, name: string, source: string): Migration {
  const sql = source.replace(/\r\n?/g, '\n');
  const stripped = sql.replace(/--[^\n]*/g, '');
  const forbidden = FORBIDDEN_STATEMENT.exec(stripped);
  if (forbidden) {
    throw new MigrationError(
      'invalid_migration_file',
      `Migration ${version} (${name}) contains "${forbidden[1]!.toUpperCase()}", which cannot be used here: the runner owns the transaction`,
    );
  }
  return { version, name, sql, checksum: checksumOf(sql) };
}

/** Reads `NNN_name.sql` files. Versions must start at 1 and have no gaps. */
export function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const match = FILE_PATTERN.exec(file);
    if (!match) {
      throw new MigrationError('invalid_migration_file', `Migration file name must look like 001_name.sql: ${file}`);
    }
    migrations.push(defineMigration(Number(match[1]), match[2]!, readFileSync(join(dir, file), 'utf8')));
  }
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new MigrationError(
        'invalid_migration_file',
        `Migration versions must be contiguous from 001; found ${migration.version} at position ${index + 1}`,
      );
    }
  });
  return migrations;
}

function ensureBookkeeping(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);
}

function readApplied(db: Db): AppliedMigration[] {
  return db.all<AppliedMigration>(
    'SELECT version, name, checksum, applied_at AS appliedAt FROM schema_migrations ORDER BY version',
  );
}

/**
 * Compares the database with the migrations this build ships.
 *
 * Refuses to continue when an applied migration differs from its file, or when the database
 * was written by a newer server: migrations only go forward, and guessing would corrupt data.
 */
export function planMigrations(db: Db, migrations: readonly Migration[]): MigrationPlan {
  ensureBookkeeping(db);
  const applied = readApplied(db);
  const known = new Map(migrations.map((migration) => [migration.version, migration]));

  for (const row of applied) {
    const migration = known.get(row.version);
    if (!migration) {
      throw new MigrationError(
        'database_newer_than_server',
        `The database is at schema version ${row.version}, which this server does not know. Upgrade the server instead of downgrading the data.`,
      );
    }
    if (migration.checksum !== row.checksum) {
      throw new MigrationError(
        'checksum_mismatch',
        `Migration ${row.version} (${row.name}) was applied with different contents than the file shipped with this server.`,
      );
    }
  }

  const appliedVersions = new Set(applied.map((row) => row.version));
  return {
    fresh: applied.length === 0,
    applied,
    pending: migrations.filter((migration) => !appliedVersions.has(migration.version)),
  };
}

/**
 * Applies pending migrations in order, each in its own transaction together with its
 * bookkeeping row, so a failed migration leaves no trace. Returns the versions applied.
 *
 * Callers upgrading an existing database should take a backup between `planMigrations`
 * and this call.
 */
export function applyMigrations(db: Db, pending: readonly Migration[], now: () => string): number[] {
  const done: number[] = [];
  for (const migration of pending) {
    db.write(() => {
      db.exec(migration.sql);
      db.run('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)', [
        migration.version,
        migration.name,
        migration.checksum,
        now(),
      ]);
      const violation = db.get<{ table: string }>('PRAGMA foreign_key_check');
      if (violation) {
        throw new MigrationError(
          'foreign_key_violation',
          `Migration ${migration.version} (${migration.name}) leaves rows in "${violation.table}" that reference missing rows`,
        );
      }
    });
    done.push(migration.version);
  }
  return done;
}

/** Plans and applies in one step. For first-time initialisation and tests. */
export function migrate(db: Db, migrations: readonly Migration[], now: () => string): MigrationPlan & { ran: number[] } {
  const plan = planMigrations(db, migrations);
  const ran = applyMigrations(db, plan.pending, now);
  return { ...plan, ran };
}

export function schemaVersion(db: Db): number {
  ensureBookkeeping(db);
  const row = db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM schema_migrations');
  return row?.version ?? 0;
}
