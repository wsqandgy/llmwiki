import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DbError, isDbError, openDatabase } from '../src/db/driver.ts';
import { createTestDb, type TestDb } from './helpers.ts';

describe('database driver', () => {
  let t: TestDb;

  beforeEach(() => {
    t = createTestDb({ migrated: false });
    t.db.exec(`
      CREATE TABLE parent (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE child (
        id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES parent (id),
        amount INTEGER CHECK (amount > 0)
      ) STRICT;
      CREATE TABLE late (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED
      ) STRICT;
    `);
  });

  afterEach(() => t.close());

  const pragma = (name: string): unknown => Object.values(t.db.get(`PRAGMA ${name}`) ?? {})[0];
  const count = (table: string): number => t.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;

  it('opens with write-ahead logging, foreign keys and secure delete', () => {
    assert.equal(pragma('journal_mode'), 'wal');
    assert.equal(pragma('foreign_keys'), 1);
    assert.equal(pragma('secure_delete'), 1);
    assert.equal(pragma('synchronous'), 2);
  });

  it('preserves 64-bit rowids in write metadata and keeps normal reads numeric', () => {
    const id = 9007199254740993n;
    assert.equal(t.db.run('INSERT INTO parent (rowid, id) VALUES (?, ?)', [id, 'large']).lastInsertRowid, id);
    assert.equal(t.db.run('DELETE FROM parent WHERE rowid = ?', [id]).changes, 1);
    assert.equal(count('parent'), 0);
  });

  it('accepts positional and named parameters', () => {
    t.db.run('INSERT INTO parent (id) VALUES (?)', ['a']);
    t.db.run('INSERT INTO parent (id) VALUES (:id)', { id: 'b' });
    assert.deepEqual(
      t.db.all<{ id: string }>('SELECT id FROM parent ORDER BY id').map((row) => row.id),
      ['a', 'b'],
    );
    assert.equal(t.db.get('SELECT id FROM parent WHERE id = ?', ['missing']), undefined);
  });

  it('commits a write transaction and reports its result', () => {
    const result = t.db.write(() => {
      t.db.run('INSERT INTO parent (id) VALUES (?)', ['a']);
      assert.equal(t.db.inTransaction, true);
      return 'done';
    });
    assert.equal(result, 'done');
    assert.equal(t.db.inTransaction, false);
    assert.equal(count('parent'), 1);
  });

  it('rolls back everything when the callback throws', () => {
    assert.throws(
      () =>
        t.db.write(() => {
          t.db.run('INSERT INTO parent (id) VALUES (?)', ['a']);
          throw new Error('stop');
        }),
      /stop/,
    );
    assert.equal(count('parent'), 0);
    assert.equal(t.db.inTransaction, false);
  });

  it('refuses asynchronous transaction callbacks and rolls back', () => {
    assert.throws(
      () =>
        t.db.write(async () => {
          t.db.run('INSERT INTO parent (id) VALUES (?)', ['a']);
        }),
      (error: unknown) => isDbError(error, 'misuse'),
    );
    assert.equal(count('parent'), 0);
    assert.equal(t.db.inTransaction, false);
  });

  it('joins nested write transactions into the outer one', () => {
    assert.throws(() =>
      t.db.write(() => {
        t.db.write(() => t.db.run('INSERT INTO parent (id) VALUES (?)', ['inner']));
        throw new Error('outer fails after inner returned');
      }),
    );
    assert.equal(count('parent'), 0);
  });

  it('refuses to start a write inside a read transaction', () => {
    assert.throws(
      () => t.db.read(() => t.db.write(() => undefined)),
      (error: unknown) => isDbError(error, 'misuse'),
    );
    assert.equal(t.db.inTransaction, false);
  });

  it('classifies constraint failures', () => {
    t.db.run('INSERT INTO parent (id) VALUES (?)', ['a']);
    const kindOf = (fn: () => unknown): string => {
      try {
        fn();
      } catch (error) {
        assert.ok(error instanceof DbError);
        return error.kind;
      }
      return 'no error';
    };
    assert.equal(kindOf(() => t.db.run('INSERT INTO parent (id) VALUES (?)', ['a'])), 'unique');
    assert.equal(kindOf(() => t.db.run('INSERT INTO child VALUES (?, ?, ?)', ['c', 'nope', 1])), 'foreign_key');
    assert.equal(kindOf(() => t.db.run('INSERT INTO child VALUES (?, ?, ?)', ['c', 'a', 0])), 'check');
    assert.equal(kindOf(() => t.db.run('INSERT INTO child VALUES (?, ?, ?)', ['c', null, 1])), 'not_null');
    assert.equal(kindOf(() => t.db.exec('SELEC 1')), 'other');
  });

  it('rolls back when a deferred foreign key fails at commit and stays usable', () => {
    assert.throws(
      () => t.db.write(() => t.db.run('INSERT INTO late VALUES (?, ?)', ['l', 'nope'])),
      (error: unknown) => isDbError(error, 'foreign_key'),
    );
    assert.equal(t.db.inTransaction, false);
    assert.equal(count('late'), 0);
    t.db.write(() => {
      t.db.run('INSERT INTO late VALUES (?, ?)', ['l', 'p']);
      t.db.run('INSERT INTO parent (id) VALUES (?)', ['p']);
    });
    assert.equal(count('late'), 1);
  });

  it('reports a lock held by another connection as busy', () => {
    const other = openDatabase({ path: t.path, busyTimeoutMs: 50 });
    try {
      t.db.write(() => {
        t.db.run('INSERT INTO parent (id) VALUES (?)', ['a']);
        assert.throws(
          () => other.write(() => undefined),
          (error: unknown) => isDbError(error, 'busy'),
        );
      });
    } finally {
      other.close();
    }
  });

  it('makes a consistent online backup', async () => {
    t.db.run('INSERT INTO parent (id) VALUES (?)', ['a']);
    const copyPath = join(t.dir, 'copy.db');
    await t.db.backupTo(copyPath);
    assert.ok(existsSync(copyPath));
    const copy = openDatabase({ path: copyPath, readOnly: true });
    try {
      assert.equal(copy.get<{ n: number }>('SELECT COUNT(*) AS n FROM parent')!.n, 1);
    } finally {
      copy.close();
    }
  });
});
