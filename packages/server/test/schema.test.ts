import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isDbError } from '../src/db/driver.ts';
import { createTestDb, insertAgent, insertRaw, insertSpace, insertWiki, type TestDb } from './helpers.ts';

const AT = '2026-01-01T00:00:00.000Z';

describe('schema constraints', () => {
  let t: TestDb;

  beforeEach(() => {
    t = createTestDb();
    insertAgent(t.db, 'a_1', 'writer');
    insertSpace(t.db, 's_manual', 'manual');
    insertSpace(t.db, 's_private', 'private');
  });

  afterEach(() => t.close());

  const count = (sql: string, params: string[] = []): number => t.db.get<{ n: number }>(sql, params)!.n;

  it('lets the same path and the same slug exist independently in two spaces', () => {
    insertRaw(t.db, 's_manual', 'r_1', 'travel/rules.md', 'a_1');
    insertRaw(t.db, 's_private', 'r_2', 'travel/rules.md', 'a_1');
    insertWiki(t.db, 's_manual', 'w_1', 'travel-rules', 'a_1');
    insertWiki(t.db, 's_private', 'w_2', 'travel-rules', 'a_1');

    assert.equal(count('SELECT COUNT(*) AS n FROM raw WHERE path = ?', ['travel/rules.md']), 2);
    assert.equal(count('SELECT COUNT(*) AS n FROM wiki WHERE slug = ?', ['travel-rules']), 2);
  });

  it('rejects a duplicate path or slug inside one space', () => {
    insertRaw(t.db, 's_manual', 'r_1', 'travel/rules.md', 'a_1');
    insertWiki(t.db, 's_manual', 'w_1', 'travel-rules', 'a_1');

    assert.throws(
      () => insertRaw(t.db, 's_manual', 'r_2', 'travel/rules.md', 'a_1'),
      (error: unknown) => isDbError(error, 'unique'),
    );
    assert.throws(
      () => insertWiki(t.db, 's_manual', 'w_2', 'travel-rules', 'a_1'),
      (error: unknown) => isDbError(error, 'unique'),
    );
    // The failed attempts must not leave version rows behind.
    assert.equal(count('SELECT COUNT(*) AS n FROM raw_versions'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM wiki_versions'), 1);
  });

  it('rejects a wiki source that points at a source in another space', () => {
    insertRaw(t.db, 's_private', 'r_private', 'secret.md', 'a_1');
    insertWiki(t.db, 's_manual', 'w_1', 'travel-rules', 'a_1');

    // Claiming the source lives in the wiki's space: no such source version there.
    assert.throws(
      () =>
        t.db.run('INSERT INTO wiki_sources (space_id, wiki_id, wiki_rev, raw_id, raw_rev) VALUES (?, ?, 1, ?, 1)', [
          's_manual',
          'w_1',
          'r_private',
        ]),
      (error: unknown) => isDbError(error, 'foreign_key'),
    );
    // Claiming the wiki lives in the source's space: no such wiki revision there.
    assert.throws(
      () =>
        t.db.run('INSERT INTO wiki_sources (space_id, wiki_id, wiki_rev, raw_id, raw_rev) VALUES (?, ?, 1, ?, 1)', [
          's_private',
          'w_1',
          'r_private',
        ]),
      (error: unknown) => isDbError(error, 'foreign_key'),
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM wiki_sources'), 0);
  });

  it('accepts a source in the same space and cites exactly one version of it per revision', () => {
    insertRaw(t.db, 's_manual', 'r_1', 'travel/rules.md', 'a_1');
    insertWiki(t.db, 's_manual', 'w_1', 'travel-rules', 'a_1');
    const cite = (): unknown =>
      t.db.run('INSERT INTO wiki_sources (space_id, wiki_id, wiki_rev, raw_id, raw_rev) VALUES (?, ?, 1, ?, 1)', [
        's_manual',
        'w_1',
        'r_1',
      ]);
    cite();
    assert.throws(cite, (error: unknown) => isDbError(error, 'unique'));
  });

  it('rejects a link to an entry in another space, and a link to itself', () => {
    insertWiki(t.db, 's_manual', 'w_1', 'travel-rules', 'a_1');
    insertWiki(t.db, 's_private', 'w_2', 'invoice-rules', 'a_1');
    const link = (to: string) => () =>
      t.db.run(
        `INSERT INTO wiki_links (space_id, wiki_id, wiki_rev, to_wiki_id, link_type) VALUES ('s_manual', 'w_1', 1, ?, 'mention')`,
        [to],
      );
    assert.throws(link('w_2'), (error: unknown) => isDbError(error, 'foreign_key'));
    assert.throws(link('w_1'), (error: unknown) => isDbError(error, 'check'));
  });

  it('rejects a head row whose current revision does not exist', () => {
    assert.throws(
      () =>
        t.db.write(() =>
          t.db.run(
            `INSERT INTO raw (space_id, id, path, current_rev, state_seq, created_at, updated_at)
             VALUES ('s_manual', 'r_1', 'a.md', 1, 1, ?, ?)`,
            [AT, AT],
          ),
        ),
      (error: unknown) => isDbError(error, 'foreign_key'),
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM raw'), 0);
  });

  it('reserves the space name "all"', () => {
    assert.throws(
      () => insertSpace(t.db, 's_all', 'all'),
      (error: unknown) => isDbError(error, 'check'),
    );
  });

  it('requires a reason exactly when an entry is hidden', () => {
    insertWiki(t.db, 's_manual', 'w_1', 'travel-rules', 'a_1');
    assert.throws(
      () => t.db.run(`UPDATE wiki SET status = 'hidden' WHERE id = 'w_1'`),
      (error: unknown) => isDbError(error, 'check'),
    );
    t.db.run(`UPDATE wiki SET status = 'hidden', hidden_reason = 'source_archived' WHERE id = 'w_1'`);
    assert.throws(
      () => t.db.run(`UPDATE wiki SET status = 'active' WHERE id = 'w_1'`),
      (error: unknown) => isDbError(error, 'check'),
    );
  });

  it('only accepts read or write as a grant role, once per agent and space', () => {
    const grant = (role: string) => () =>
      t.db.run(
        `INSERT INTO space_grants (agent_id, space_id, role, created_at, updated_at) VALUES ('a_1', 's_manual', ?, ?, ?)`,
        [role, AT, AT],
      );
    assert.throws(grant('admin'), (error: unknown) => isDbError(error, 'check'));
    grant('read')();
    assert.throws(grant('write'), (error: unknown) => isDbError(error, 'unique'));
  });
});
