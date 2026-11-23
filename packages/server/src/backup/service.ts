/**
 * Copies of the database, and getting a server back from one.
 *
 * A backup is a moment in the past. Restoring it brings back everything that was true then,
 * including what the administrator has taken away since: tokens that were revoked, access
 * that was withdrawn, documents that were purged. So a restore
 *
 *   - never writes into a directory that holds anything: the directory in use stays as it
 *     is, to go back to;
 *   - revokes every token it finds, without exception. A token cannot be told from one that
 *     was revoked after the backup, and neither can the access it carries;
 *   - when it can read the directory the backup came from, takes away again what was taken
 *     away there: purged documents, and grants that were removed or lowered. Without that
 *     directory it says so, and names what has to be reviewed by hand.
 */
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { recordAudit } from '../audit.ts';
import { systemClock, type Clock } from '../clock.ts';
import { dataLayout, type DataLayout } from '../config.ts';
import { openDatabase, type Db } from '../db/driver.ts';
import { MigrationError, applyMigrations, loadMigrations, planMigrations, schemaVersion, type Migration } from '../db/migrate.ts';
import { OperatorError } from '../operator-error.ts';
import { purgeRaw, purgeWikiRevisions } from '../purge/service.ts';
import { findIndexProblems } from '../retrieval/index-writer.ts';
import { rebuildIndex } from '../retrieval/reindex.ts';
import { assertRuntimeSupported } from '../runtime-probe.ts';
import { TOKENIZER_VERSION } from '../text/tokenize.ts';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `2026-01-01T00:00:00.000Z` → `20260101T000000Z`, which is safe in a file name. */
function fileStamp(at: string): string {
  return at.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** A read-only look at a database in write-ahead mode leaves two empty files beside it. */
function removeSideFiles(dbPath: string): void {
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
}

/** Throws unless the file is a sound SQLite database whose references all resolve. */
function assertSound(db: Db, what: string): void {
  const integrity = db.all<{ integrity_check: string }>('PRAGMA integrity_check');
  if (integrity.length !== 1 || integrity[0]!.integrity_check !== 'ok') {
    throw new OperatorError('invalid_backup', `${what} is damaged: ${integrity.slice(0, 3).map((row) => row.integrity_check).join('; ')}`);
  }
  const dangling = db.get<{ table: string }>('PRAGMA foreign_key_check');
  if (dangling) throw new OperatorError('invalid_backup', `${what} is inconsistent: table "${dangling.table}" refers to rows that do not exist`);
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

export interface BackupOptions {
  dataDir: string;
  /** Where to write the copy. Default: `backups/backup-<time>.db` in the data directory. */
  out?: string;
  clock?: Clock;
}

export interface BackupReport {
  /** Absolute path of the copy. */
  path: string;
  bytes: number;
  schemaVersion: number;
  takenAt: string;
}

/**
 * Writes a consistent copy of the database, whether or not a server is running on it. The
 * copy is checked before it is reported: a backup nobody can restore is worse than none.
 */
export async function backupDataDir(options: BackupOptions): Promise<BackupReport> {
  const clock = options.clock ?? systemClock;
  const layout = dataLayout(options.dataDir);
  assertRuntimeSupported();
  if (!existsSync(layout.dbPath)) {
    throw new OperatorError('invalid_data_dir', `${layout.dataDir} has no database. There is nothing to back up.`);
  }
  const takenAt = clock();
  const path = options.out === undefined ? join(layout.backupsDir, `backup-${fileStamp(takenAt)}.db`) : resolve(options.out);
  if (existsSync(path)) throw new OperatorError('output_file', `${path} exists already. A backup never replaces a file.`);
  if (!existsSync(dirname(path))) throw new OperatorError('output_file', `The directory ${dirname(path)} does not exist.`);

  // Its own connection: readers do not wait for the server, and the server does not wait for them.
  const source = openDatabase({ path: layout.dbPath, readOnly: true });
  try {
    await source.backupTo(path);
  } catch (error) {
    rmSync(path, { force: true });
    throw new OperatorError('output_file', `Cannot write the backup to ${path}: ${describe(error)}`, { cause: error });
  } finally {
    source.close();
  }
  chmodSync(path, 0o600);

  let version: number;
  try {
    const copy = openDatabase({ path, readOnly: true });
    try {
      assertSound(copy, `The copy just written to ${path}`);
      version = schemaVersion(copy);
    } finally {
      copy.close();
    }
  } catch (error) {
    removeSideFiles(path);
    rmSync(path, { force: true });
    throw error;
  }
  removeSideFiles(path);
  return { path, bytes: statSync(path).size, schemaVersion: version, takenAt };
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

export interface RestoreOptions {
  /** The backup file. */
  from: string;
  /** The directory to create. It must not exist, or be empty. */
  dataDir: string;
  /** The data directory the backup was taken from, as it is now, when it can still be read. */
  previousDir?: string;
  clock?: Clock;
  /** Replaces the migrations shipped with this build. For tests. */
  migrations?: readonly Migration[];
}

export interface GrantChange {
  agent: string;
  space: string;
  from: 'read' | 'write';
  to: 'read' | 'none';
}

export interface RestoreReport {
  dataDir: string;
  schemaVersion: number;
  /** Schema versions applied to bring an older backup up to this build. */
  migrated: number[];
  /** Tokens that were valid in the backup. All of them are revoked now. */
  revokedTokens: number;
  /** What was taken away again because the previous directory says so; null without one. */
  replayed: {
    purgedSources: number;
    purgedRevisions: number;
    grants: GrantChange[];
    /** Withdrawn there, active again here: ids for the administrator to look at. */
    archivedSources: string[];
    archivedEntries: string[];
  } | null;
  /** Every space of the restored copy. Without `replayed`, each has to be reviewed by hand. */
  spaces: Array<{ id: string; name: string; sources: number; entries: number }>;
  /** Access as it stands in the restored copy. Nobody holds a token for it yet. */
  grants: Array<{ agent: string; space: string; role: 'read' | 'write' }>;
  reindexed: boolean;
}

interface PreviousState {
  purgedRaws: string[];
  purgedRevisions: Map<string, number[]>;
  grants: Map<string, 'read' | 'write'>;
  archivedRaws: string[];
  archivedWikis: string[];
}

const grantKey = (agentId: string, spaceId: string): string => `${agentId}\u0000${spaceId}`;

/** When the first migration ran: set once per installation, and copied into every backup of it. */
function lineage(db: Db): string | undefined {
  return db.get<{ at: string }>('SELECT applied_at AS at FROM schema_migrations WHERE version = 1')?.at;
}

/** What the directory the backup came from has taken away, read without touching it. */
function readPrevious(previous: DataLayout, restored: Db): PreviousState {
  if (!existsSync(previous.dbPath)) {
    throw new OperatorError('invalid_data_dir', `${previous.dataDir} has no database, so it cannot say what was removed after the backup.`);
  }
  let db: Db;
  try {
    db = openDatabase({ path: previous.dbPath, readOnly: true });
  } catch (error) {
    throw new OperatorError('invalid_data_dir', `Cannot read the database in ${previous.dataDir}: ${describe(error)}`, { cause: error });
  }
  try {
    if (lineage(db) === undefined || lineage(db) !== lineage(restored)) {
      throw new OperatorError('invalid_data_dir', `${previous.dataDir} is not the installation this backup was taken from.`);
    }
    const purgedRevisions = new Map<string, number[]>();
    for (const row of db.all<{ id: string; rev: number }>('SELECT wiki_id AS id, rev FROM wiki_versions WHERE purged_at IS NOT NULL ORDER BY wiki_id, rev')) {
      purgedRevisions.set(row.id, [...(purgedRevisions.get(row.id) ?? []), row.rev]);
    }
    return {
      purgedRaws: db.all<{ id: string }>(`SELECT id FROM raw WHERE status = 'purged' ORDER BY id`).map((row) => row.id),
      purgedRevisions,
      grants: new Map(
        db
          .all<{ agent: string; space: string; role: 'read' | 'write' }>('SELECT agent_id AS agent, space_id AS space, role FROM space_grants')
          .map((row) => [grantKey(row.agent, row.space), row.role]),
      ),
      archivedRaws: db.all<{ id: string }>(`SELECT id FROM raw WHERE status = 'archived' ORDER BY id`).map((row) => row.id),
      archivedWikis: db.all<{ id: string }>(`SELECT id FROM wiki WHERE status = 'archived' ORDER BY id`).map((row) => row.id),
    };
  } finally {
    db.close();
  }
}

function replay(db: Db, clock: Clock, previous: PreviousState): NonNullable<RestoreReport['replayed']> {
  const deps = { db, clock };

  let purgedSources = 0;
  for (const rawId of previous.purgedRaws) {
    const here = db.get<{ space: string; status: string }>('SELECT space_id AS space, status FROM raw WHERE id = ?', [rawId]);
    if (here === undefined || here.status === 'purged') continue;
    purgeRaw(deps, here.space, rawId);
    purgedSources += 1;
  }

  let purgedRevisions = 0;
  for (const [wikiId, revs] of previous.purgedRevisions) {
    const space = db.get<{ space: string }>('SELECT space_id AS space FROM wiki WHERE id = ?', [wikiId])?.space;
    if (space === undefined) continue;
    // Only what the backup holds and still has the text of: later revisions were never restored.
    const present = db
      .all<{ rev: number }>('SELECT rev FROM wiki_versions WHERE wiki_id = ? AND purged_at IS NULL ORDER BY rev', [wikiId])
      .map((row) => row.rev)
      .filter((rev) => revs.includes(rev));
    if (present.length === 0) continue;
    purgeWikiRevisions(deps, space, wikiId, present);
    purgedRevisions += present.length;
  }

  // Access is only ever reduced here. What was granted after the backup is for the
  // administrator to grant again, knowingly.
  const grants: GrantChange[] = [];
  db.write(() => {
    const rows = db.all<{ agentId: string; spaceId: string; role: 'read' | 'write'; agent: string; space: string }>(
      `SELECT g.agent_id AS agentId, g.space_id AS spaceId, g.role AS role, a.name AS agent, s.name AS space
         FROM space_grants g JOIN agents a ON a.id = g.agent_id JOIN spaces s ON s.id = g.space_id
        ORDER BY a.name, s.name`,
    );
    for (const row of rows) {
      const now = previous.grants.get(grantKey(row.agentId, row.spaceId));
      if (now === row.role || now === 'write') continue;
      // Gone there, or lowered from write to read.
      const to = now === undefined ? 'none' : 'read';
      if (to === 'none') {
        db.run('DELETE FROM space_grants WHERE agent_id = ? AND space_id = ?', [row.agentId, row.spaceId]);
      } else {
        db.run('UPDATE space_grants SET role = ?, updated_at = ? WHERE agent_id = ? AND space_id = ?', [to, clock(), row.agentId, row.spaceId]);
      }
      recordAudit(db, clock, {
        actor: { kind: 'system' },
        action: to === 'none' ? 'grant.remove' : 'grant.set',
        spaceId: row.spaceId,
        targetKind: 'grant',
        targetId: row.agentId,
        detail: { agentName: row.agent, spaceName: row.space, role: to === 'none' ? null : to, previousRole: row.role, cause: 'restore' },
      });
      grants.push({ agent: row.agent, space: row.space, from: row.role, to });
    }
  });

  const activeHere = (table: 'raw' | 'wiki', ids: readonly string[]): string[] =>
    ids.filter((id) => db.get<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?`, [id])?.status === 'active');
  return {
    purgedSources,
    purgedRevisions,
    grants,
    archivedSources: activeHere('raw', previous.archivedRaws),
    archivedEntries: activeHere('wiki', previous.archivedWikis),
  };
}

/**
 * Builds a new data directory from a backup. See the top of this file for what it will not
 * bring back. The directory the backup came from is only ever read.
 */
export async function restoreDataDir(options: RestoreOptions): Promise<RestoreReport> {
  const clock = options.clock ?? systemClock;
  const from = resolve(options.from);
  const layout = dataLayout(options.dataDir);
  const previous = options.previousDir === undefined ? undefined : dataLayout(options.previousDir);
  assertRuntimeSupported();

  let source;
  try {
    source = lstatSync(from);
  } catch (error) {
    throw new OperatorError('invalid_backup', `Cannot read the backup ${from}: ${describe(error)}`, { cause: error });
  }
  if (!source.isFile()) throw new OperatorError('invalid_backup', `${from} is not a backup file.`);
  if (previous !== undefined && previous.dataDir === layout.dataDir) {
    throw new OperatorError('invalid_data_dir', 'A backup is restored into a new directory, never over the one it came from.');
  }
  try {
    if (readdirSync(layout.dataDir).length > 0) {
      throw new OperatorError('invalid_data_dir', `${layout.dataDir} is not empty. A backup is restored into a new or empty directory, so that nothing is overwritten.`);
    }
  } catch (error) {
    if (error instanceof OperatorError) throw error;
    if ((error as { code?: unknown }).code !== 'ENOENT') {
      throw new OperatorError('invalid_data_dir', `Cannot use ${layout.dataDir}: ${describe(error)}`, { cause: error });
    }
  }

  const existed = existsSync(layout.dataDir);
  /** Takes away what this call put there, so that the same command can be run again. */
  const undo = (): void => {
    rmSync(layout.dbPath, { force: true });
    removeSideFiles(layout.dbPath);
    for (const dir of existed ? [layout.backupsDir] : [layout.backupsDir, layout.dataDir]) {
      try {
        rmdirSync(dir);
      } catch {
        // Not empty, or already gone: either way it is not ours to remove.
      }
    }
  };
  try {
    for (const dir of [layout.dataDir, layout.backupsDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
    copyFileSync(from, layout.dbPath, constants.COPYFILE_EXCL);
    chmodSync(layout.dbPath, 0o600);
  } catch (error) {
    undo();
    throw new OperatorError('invalid_data_dir', `Cannot create ${layout.dataDir}: ${describe(error)}`, { cause: error });
  }

  let db: Db | undefined;
  try {
    try {
      db = openDatabase({ path: layout.dbPath });
      assertSound(db, `The backup ${from}`);
    } catch (error) {
      if (error instanceof OperatorError) throw error;
      // Not a database at all, or one too damaged to read its own structure.
      throw new OperatorError('invalid_backup', `${from} is not a usable backup: ${describe(error)}`, { cause: error });
    }
    const restored = db;

    let plan;
    try {
      plan = planMigrations(restored, options.migrations ?? loadMigrations());
    } catch (error) {
      if (error instanceof MigrationError) throw new OperatorError('invalid_backup', `The backup cannot be used with this server: ${error.message}`, { cause: error });
      throw error;
    }
    if (plan.fresh) throw new OperatorError('invalid_backup', `${from} is not a backup of an LLMWiki database.`);
    // Read before anything is changed: the previous directory is checked against the backup as it came.
    const previousState = previous === undefined ? undefined : readPrevious(previous, restored);
    const migrated = applyMigrations(restored, plan.pending, clock);

    const revokedTokens = restored.write(() => {
      const at = clock();
      const count = restored.run('UPDATE credentials SET revoked_at = ? WHERE revoked_at IS NULL', [at]).changes;
      // The same reasoning for the web interface: a session or an administrator password
      // that was given up after the backup must not come back with it.
      restored.run('DELETE FROM web_sessions');
      restored.run(`DELETE FROM meta WHERE key = 'web_admin_password'`);
      recordAudit(restored, clock, {
        actor: { kind: 'system' },
        action: 'data.restore',
        detail: { revokedTokens: count, previousDirectory: previousState !== undefined },
      });
      return count;
    });

    const replayed = previousState === undefined ? null : replay(restored, clock, previousState);

    const tokenizer = restored.get<{ value: string }>(`SELECT value FROM meta WHERE key = 'tokenizer_version'`)?.value;
    const reindexed = tokenizer !== TOKENIZER_VERSION || findIndexProblems(restored).length > 0;
    if (reindexed) {
      rebuildIndex(restored);
      const problems = findIndexProblems(restored);
      if (problems.length > 0) throw new Error(`The rebuilt index does not match the data: ${JSON.stringify(problems.slice(0, 5))}`);
    }

    const report: RestoreReport = {
      dataDir: layout.dataDir,
      schemaVersion: schemaVersion(restored),
      migrated,
      revokedTokens,
      replayed,
      spaces: restored.all<{ id: string; name: string; sources: number; entries: number }>(
        `SELECT s.id AS id, s.name AS name,
                (SELECT COUNT(*) FROM raw r WHERE r.space_id = s.id AND r.status = 'active') AS sources,
                (SELECT COUNT(*) FROM wiki w WHERE w.space_id = s.id AND w.status = 'active') AS entries
           FROM spaces s ORDER BY s.name`,
      ).map((row) => ({ ...row })),
      grants: restored.all<{ agent: string; space: string; role: 'read' | 'write' }>(
        `SELECT a.name AS agent, s.name AS space, g.role AS role
           FROM space_grants g JOIN agents a ON a.id = g.agent_id JOIN spaces s ON s.id = g.space_id
          ORDER BY a.name, s.name`,
      ).map((row) => ({ ...row })),
      reindexed,
    };
    restored.checkpoint();
    return report;
  } catch (error) {
    db?.close();
    db = undefined;
    undo();
    throw error;
  } finally {
    db?.close();
  }
}
