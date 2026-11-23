import { openDatabase } from './db/driver.ts';
import { OperatorError } from './operator-error.ts';

export const MIN_NODE_VERSION: readonly [number, number] = [22, 18];

export interface ProbeCheck {
  name: 'node_version' | 'sqlite_fts5' | 'sqlite_rollback';
  ok: boolean;
  /** What was found, or why the check failed. */
  detail: string;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkNodeVersion(version: string): ProbeCheck {
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10));
  const [minMajor, minMinor] = MIN_NODE_VERSION;
  const ok = major > minMajor || (major === minMajor && minor >= minMinor);
  return {
    name: 'node_version',
    ok,
    detail: ok ? `Node ${version}` : `Node ${version} is too old; ${minMajor}.${minMinor} or newer is required`,
  };
}

function checkFts5(): ProbeCheck {
  const name = 'sqlite_fts5';
  try {
    const db = openDatabase({ path: ':memory:' });
    try {
      // Same shape as the search index: a contentless table that still supports deletes.
      db.exec(`CREATE VIRTUAL TABLE probe_fts USING fts5(
        body, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 0'
      )`);
      db.run('INSERT INTO probe_fts (rowid, body) VALUES (?, ?), (?, ?)', [1, 'alpha beta', 2, 'beta gamma gamma']);
      const hits = db.all<{ rowid: number; score: number }>(
        'SELECT rowid, bm25(probe_fts) AS score FROM probe_fts WHERE probe_fts MATCH ? ORDER BY score',
        ['gamma'],
      );
      const hit = hits[0];
      if (hits.length !== 1 || !hit || hit.rowid !== 2 || typeof hit.score !== 'number' || !Number.isFinite(hit.score)) {
        return { name, ok: false, detail: 'SQLite FTS5 returned an unexpected result for MATCH with bm25()' };
      }
      return { name, ok: true, detail: 'FTS5 with bm25() is available' };
    } finally {
      db.close();
    }
  } catch (error) {
    return { name, ok: false, detail: `SQLite full-text search (FTS5) is not usable: ${describe(error)}` };
  }
}

function checkRollback(): ProbeCheck {
  const name = 'sqlite_rollback';
  try {
    const db = openDatabase({ path: ':memory:' });
    try {
      db.exec('CREATE TABLE probe_tx (n INTEGER NOT NULL) STRICT');
      const marker = new Error('probe');
      try {
        db.write(() => {
          db.run('INSERT INTO probe_tx (n) VALUES (1)');
          throw marker;
        });
      } catch (error) {
        if (error !== marker) throw error;
      }
      const row = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM probe_tx');
      if (row?.n !== 0) return { name, ok: false, detail: 'A failed SQLite transaction was not rolled back' };
      return { name, ok: true, detail: 'Failed transactions roll back' };
    } finally {
      db.close();
    }
  } catch (error) {
    return { name, ok: false, detail: `SQLite transactions are not usable: ${describe(error)}` };
  }
}

/** Checks that this Node build can run the server at all. Touches nothing on disk. */
export function probeRuntime(nodeVersion: string = process.versions.node): ProbeCheck[] {
  return [checkNodeVersion(nodeVersion), checkFts5(), checkRollback()];
}

export function assertRuntimeSupported(nodeVersion?: string): void {
  const failed = probeRuntime(nodeVersion).filter((check) => !check.ok);
  if (failed.length === 0) return;
  throw new OperatorError(
    'unsupported_runtime',
    `This runtime cannot run LLMWiki: ${failed.map((check) => check.detail).join('; ')}`,
  );
}
