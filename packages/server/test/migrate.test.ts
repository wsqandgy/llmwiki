import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  MigrationError,
  applyMigrations,
  defineMigration,
  loadMigrations,
  migrate,
  planMigrations,
  schemaVersion,
} from '../src/db/migrate.ts';
import { createTestDb, type TestDb } from './helpers.ts';

const hasCode = (code: string) => (error: unknown) => error instanceof MigrationError && error.code === code;

describe('migrations', () => {
  let t: TestDb;

  beforeEach(() => {
    t = createTestDb({ migrated: false });
  });

  afterEach(() => t.close());

  const tableExists = (name: string): boolean =>
    t.db.get('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?', ['table', name]) !== undefined;

  it('ships contiguous migration files starting at 001', () => {
    const shipped = loadMigrations();
    assert.ok(shipped.length >= 1);
    assert.deepEqual(
      shipped.map((migration) => migration.version),
      shipped.map((_, index) => index + 1),
    );
  });

  it('applies everything to a fresh database and is a no-op the second time', () => {
    const shipped = loadMigrations();
    const first = migrate(t.db, shipped, t.clock);
    assert.equal(first.fresh, true);
    assert.deepEqual(first.ran, shipped.map((migration) => migration.version));
    assert.equal(schemaVersion(t.db), shipped.length);
    assert.ok(tableExists('wiki_sources'));

    const second = migrate(t.db, shipped, t.clock);
    assert.equal(second.fresh, false);
    assert.deepEqual(second.ran, []);
  });

  it('applies only what is pending when new migrations appear', () => {
    const one = defineMigration(1, 'one', 'CREATE TABLE one (id TEXT PRIMARY KEY) STRICT;');
    const two = defineMigration(2, 'two', 'CREATE TABLE two (id TEXT PRIMARY KEY) STRICT;');
    migrate(t.db, [one], t.clock);

    const plan = planMigrations(t.db, [one, two]);
    assert.equal(plan.fresh, false);
    assert.deepEqual(plan.pending.map((migration) => migration.version), [2]);
    assert.deepEqual(applyMigrations(t.db, plan.pending, t.clock), [2]);
    assert.ok(tableExists('two'));
  });

  it('refuses a database whose applied migration differs from the shipped file', () => {
    migrate(t.db, [defineMigration(1, 'one', 'CREATE TABLE one (id TEXT PRIMARY KEY) STRICT;')], t.clock);
    const edited = defineMigration(1, 'one', 'CREATE TABLE one (id TEXT PRIMARY KEY, extra TEXT) STRICT;');
    assert.throws(() => planMigrations(t.db, [edited]), hasCode('checksum_mismatch'));
  });

  it('refuses a database written by a newer server', () => {
    const one = defineMigration(1, 'one', 'CREATE TABLE one (id TEXT PRIMARY KEY) STRICT;');
    const two = defineMigration(2, 'two', 'CREATE TABLE two (id TEXT PRIMARY KEY) STRICT;');
    migrate(t.db, [one, two], t.clock);
    assert.throws(() => planMigrations(t.db, [one]), hasCode('database_newer_than_server'));
  });

  it('leaves no trace of a migration that fails part-way', () => {
    const broken = defineMigration(
      1,
      'broken',
      'CREATE TABLE created_first (id TEXT PRIMARY KEY) STRICT;\nCREATE TABLE oops (id NOT_A_TYPE) STRICT;',
    );
    assert.throws(() => migrate(t.db, [broken], t.clock));
    assert.equal(tableExists('created_first'), false);
    assert.equal(schemaVersion(t.db), 0);
  });

  it('treats line-ending differences as the same migration', () => {
    const unix = defineMigration(1, 'one', 'CREATE TABLE one (\n  id TEXT PRIMARY KEY\n) STRICT;\n');
    const windows = defineMigration(1, 'one', 'CREATE TABLE one (\r\n  id TEXT PRIMARY KEY\r\n) STRICT;\r\n');
    assert.equal(unix.checksum, windows.checksum);
  });

  it('rejects migrations that manage transactions themselves, but allows trigger bodies', () => {
    assert.throws(() => defineMigration(1, 'bad', 'BEGIN;\nCREATE TABLE x (id TEXT);\nCOMMIT;'), hasCode('invalid_migration_file'));
    assert.throws(() => defineMigration(1, 'bad', 'PRAGMA foreign_keys = OFF;'), hasCode('invalid_migration_file'));
    assert.throws(() => defineMigration(1, 'bad', 'CREATE TABLE x (id TEXT);\nVACUUM;'), hasCode('invalid_migration_file'));
    assert.doesNotThrow(() =>
      defineMigration(
        1,
        'ok',
        '-- COMMIT in a comment is fine\nCREATE TABLE x (id TEXT);\nCREATE TRIGGER t AFTER INSERT ON x\nBEGIN\n  SELECT 1;\nEND;',
      ),
    );
  });
});
