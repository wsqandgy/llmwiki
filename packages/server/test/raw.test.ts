import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { RAW_MAX_BYTES } from '@llmwiki/contracts';

import { isApiError } from '../src/errors.ts';
import {
  archiveRaw,
  getRawById,
  getRawByPath,
  importRaw,
  listRaw,
  prepareImport,
  restoreRaw,
  type Actor,
  type ServiceDeps,
} from '../src/raw/service.ts';
import { findIndexProblems } from '../src/retrieval/index-writer.ts';
import { createTestDb, insertAgent, insertSpace, insertWiki, type TestDb } from './helpers.ts';

const WRITER: Actor = { agentId: 'a_writer', agentName: 'codex-a', ownerNote: 'team docs' };
const OTHER: Actor = { agentId: 'a_other', agentName: 'claude-b', ownerNote: '' };
const NEW = { rev: 0, stateSeq: 0 };

describe('source import', () => {
  let t: TestDb;
  let deps: ServiceDeps;

  beforeEach(() => {
    t = createTestDb();
    deps = { db: t.db, clock: t.clock };
    insertAgent(t.db, WRITER.agentId, WRITER.agentName);
    insertAgent(t.db, OTHER.agentId, OTHER.agentName);
    insertSpace(t.db, 's_manual', 'manual');
    insertSpace(t.db, 's_private', 'private');
  });

  afterEach(() => t.close());

  const put = (path: string, body: string, expected = NEW, actor = WRITER, spaceId = 's_manual') =>
    importRaw(deps, spaceId, actor, prepareImport(path, body), expected);
  const count = (sql: string, params: string[] = []): number => t.db.get<{ n: number }>(sql, params)!.n;
  const versions = (): number => count('SELECT COUNT(*) AS n FROM raw_versions');
  const assertIndexConsistent = (): void => assert.deepEqual(findIndexProblems(t.db), []);

  it('creates the first version and makes it searchable at once', () => {
    const result = put('travel/rules.md', '# Travel rules\n\nKeep every receipt.\n');
    assert.equal(result.outcome, 'created');
    assert.equal(result.rev, 1);
    assert.equal(result.stateSeq, 1);
    assert.equal(result.title, 'Travel rules');
    assert.match(result.rawId, /^r_[0-9a-z]{16}$/);

    const stored = getRawByPath(t.db, 's_manual', 'travel/rules.md');
    assert.equal(stored.body, '# Travel rules\n\nKeep every receipt.\n');
    assert.equal(stored.compiled, false);
    assert.equal(count('SELECT COUNT(*) AS n FROM raw_search WHERE raw_id = ?', [result.rawId]), 1);
    assertIndexConsistent();
  });

  it('skips a re-import of identical content, even with a different line-ending style', () => {
    const first = put('a.md', '# A\n\ntext\n');
    const again = put('a.md', '﻿# A\r\n\r\ntext\r\n');
    assert.equal(again.outcome, 'skipped');
    assert.equal(again.rawId, first.rawId);
    assert.equal(again.rev, 1);
    assert.equal(again.stateSeq, 1);
    assert.equal(versions(), 1);
  });

  it('adds a revision when the content changed and the expected version matches', () => {
    const first = put('a.md', '# A\n\nold\n');
    const second = put('a.md', '# A\n\nnew\n', { rev: first.rev, stateSeq: first.stateSeq });
    assert.equal(second.outcome, 'updated');
    assert.equal(second.rev, 2);
    assert.equal(second.stateSeq, 2);
    assert.equal(versions(), 2);
    assert.equal(getRawByPath(t.db, 's_manual', 'a.md').body, '# A\n\nnew\n');
    // The previous revision is kept, not overwritten.
    assert.equal(count(`SELECT COUNT(*) AS n FROM raw_versions WHERE rev = 1 AND body LIKE '%old%'`), 1);
    assertIndexConsistent();
  });

  it('rejects changed content written on top of a version the client has not seen', () => {
    put('a.md', 'first\n');
    assert.throws(
      () => put('a.md', 'second\n', NEW),
      (error: unknown) => isApiError(error, 'version_conflict') && error.details?.['currentRev'] === 1,
    );
    assert.equal(versions(), 1);
    assert.equal(getRawByPath(t.db, 's_manual', 'a.md').body, 'first\n');
  });

  it('does not let a retry overwrite a version somebody else wrote in between', () => {
    // The first request is stored but its response is lost.
    const lost = put('a.md', 'from A\n', NEW, WRITER);
    // Meanwhile another agent updates the same path.
    put('a.md', 'from B\n', { rev: lost.rev, stateSeq: lost.stateSeq }, OTHER);
    // A retries with the versions it fixed at the start of the import.
    assert.throws(() => put('a.md', 'from A\n', NEW, WRITER), (error: unknown) => isApiError(error, 'version_conflict'));
    assert.equal(getRawByPath(t.db, 's_manual', 'a.md').body, 'from B\n');
    assert.equal(versions(), 2);
  });

  it('answers a retry of a stored request with "skipped"', () => {
    const first = put('a.md', 'same\n');
    const retry = put('a.md', 'same\n', NEW);
    assert.equal(retry.outcome, 'skipped');
    assert.equal(retry.rev, first.rev);
    assert.equal(versions(), 1);
  });

  it('rejects an update to a path that does not exist', () => {
    assert.throws(() => put('gone.md', 'text\n', { rev: 3, stateSeq: 4 }), (error: unknown) => isApiError(error, 'version_conflict'));
    assert.equal(versions(), 0);
  });

  it('treats differently written forms of one path as the same source', () => {
    const first = put('guide\\travel.md', 'one\n');
    const second = put('./guide//travel.md', 'two\n', { rev: 1, stateSeq: 1 });
    assert.equal(second.rawId, first.rawId);
    assert.equal(second.path, 'guide/travel.md');
  });

  it('keeps the same path in two spaces independent', () => {
    const manual = put('a.md', 'manual text\n', NEW, WRITER, 's_manual');
    const hidden = put('a.md', 'private text\n', NEW, WRITER, 's_private');
    assert.notEqual(manual.rawId, hidden.rawId);
    assert.equal(getRawByPath(t.db, 's_manual', 'a.md').body, 'manual text\n');
    assert.equal(getRawByPath(t.db, 's_private', 'a.md').body, 'private text\n');
    assert.throws(() => getRawById(t.db, 's_manual', hidden.rawId), (error: unknown) => isApiError(error, 'not_found'));
  });

  it('rejects empty, binary and oversized sources before touching the database', () => {
    assert.throws(() => prepareImport('a.md', '  \n\n'), (error: unknown) => isApiError(error, 'invalid_request'));
    assert.throws(() => prepareImport('a.md', 'a\u0000b'), (error: unknown) => isApiError(error, 'invalid_request'));
    assert.throws(() => prepareImport('a.md', 42), (error: unknown) => isApiError(error, 'invalid_request'));
    assert.throws(
      () => prepareImport('big.md', 'x'.repeat(RAW_MAX_BYTES + 1)),
      (error: unknown) => isApiError(error, 'payload_too_large') && error.details?.['path'] === 'big.md',
    );
    assert.doesNotThrow(() => prepareImport('max.md', 'x'.repeat(RAW_MAX_BYTES)));
  });

  it('runs the guard inside the transaction and writes nothing when it fails', () => {
    assert.throws(
      () =>
        importRaw(deps, 's_manual', WRITER, prepareImport('a.md', 'text\n'), NEW, () => {
          assert.equal(t.db.inTransaction, true);
          throw new Error('grant was removed');
        }),
      /grant was removed/,
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM raw'), 0);
  });

  it('leaves no version, index row, usage or audit record when the transaction rolls back', () => {
    put('kept.md', 'kept\n');
    const usedBefore = count(`SELECT used_bytes AS n FROM spaces WHERE id = 's_manual'`);
    assert.throws(() =>
      t.db.write(() => {
        put('lost.md', 'lost\n');
        put('kept.md', 'kept, edited\n', { rev: 1, stateSeq: 1 });
        throw new Error('later step of the same transaction fails');
      }),
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM raw'), 1);
    assert.equal(versions(), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM raw_search'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM raw_fts'), 1);
    assert.equal(count(`SELECT used_bytes AS n FROM spaces WHERE id = 's_manual'`), usedBefore);
    assert.equal(count(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'raw.import'`), 1);
    assert.equal(getRawByPath(t.db, 's_manual', 'kept.md').rev, 1);
    assertIndexConsistent();
  });

  it('counts logical bytes against the space and the importing agent', () => {
    put('a.md', '12345\n');
    put('b.md', '差旅\n', NEW, OTHER);
    assert.equal(count(`SELECT used_bytes AS n FROM spaces WHERE id = 's_manual'`), 6 + 7);
    assert.equal(count(`SELECT used_bytes AS n FROM agents WHERE id = 'a_writer'`), 6);
    assert.equal(count(`SELECT used_bytes AS n FROM agents WHERE id = 'a_other'`), 7);
    // A skipped import stores nothing and is not charged.
    put('a.md', '12345\n');
    assert.equal(count(`SELECT used_bytes AS n FROM agents WHERE id = 'a_writer'`), 6);
  });

  it('rolls back the whole import when a quota would be exceeded', () => {
    t.db.run(`UPDATE spaces SET quota_bytes = 10 WHERE id = 's_manual'`);
    put('a.md', '12345\n');
    assert.throws(
      () => put('b.md', '1234567\n'),
      (error: unknown) => isApiError(error, 'quota_exceeded') && error.details?.['scope'] === 'space',
    );
    assert.equal(versions(), 1);
    assert.equal(count(`SELECT used_bytes AS n FROM spaces WHERE id = 's_manual'`), 6);

    t.db.run(`UPDATE agents SET quota_bytes = 8 WHERE id = 'a_other'`);
    assert.throws(
      () => put('c.md', '1234567890\n', NEW, OTHER, 's_private'),
      (error: unknown) => isApiError(error, 'quota_exceeded') && error.details?.['scope'] === 'agent',
    );
    assertIndexConsistent();
  });

  it('records who imported what, without the path or the content', () => {
    const result = put('secret-project/plan.md', 'the plan\n');
    const event = t.db.get<Record<string, unknown>>(`SELECT * FROM audit_events WHERE action = 'raw.import'`)!;
    assert.equal(event['actor_kind'], 'agent');
    assert.equal(event['actor_id'], WRITER.agentId);
    assert.equal(event['actor_name'], WRITER.agentName);
    assert.equal(event['actor_owner_note'], WRITER.ownerNote);
    assert.equal(event['target_id'], result.rawId);
    assert.equal(event['target_rev'], 1);
    assert.doesNotMatch(JSON.stringify(event), /secret-project|the plan/);
  });

  it('lists active sources by path, a page at a time', () => {
    for (const name of ['c', 'a', 'e', 'b', 'd']) put(`${name}.md`, `${name}\n`);
    const first = listRaw(t.db, 's_manual', { limit: 2 });
    assert.deepEqual(first.items.map((item) => item.path), ['a.md', 'b.md']);
    assert.ok(first.nextCursor);
    const second = listRaw(t.db, 's_manual', { limit: 2, cursor: first.nextCursor });
    assert.deepEqual(second.items.map((item) => item.path), ['c.md', 'd.md']);
    const third = listRaw(t.db, 's_manual', { limit: 2, cursor: second.nextCursor! });
    assert.deepEqual(third.items.map((item) => item.path), ['e.md']);
    assert.equal(third.nextCursor, null);
    assert.equal(listRaw(t.db, 's_private').items.length, 0);
    assert.throws(() => listRaw(t.db, 's_manual', { cursor: '***' }), (error: unknown) => isApiError(error, 'invalid_request'));
  });

  describe('archive and restore', () => {
    it('takes an archived source out of reading, listing, search and updating', () => {
      const raw = put('a.md', 'text\n');
      const archived = archiveRaw(deps, 's_manual', raw.rawId);
      assert.equal(archived.stateSeq, 2);
      assert.deepEqual(archived.hiddenWikis, []);

      assert.throws(() => getRawByPath(t.db, 's_manual', 'a.md'), (error: unknown) => isApiError(error, 'not_found'));
      assert.throws(() => getRawById(t.db, 's_manual', raw.rawId), (error: unknown) => isApiError(error, 'not_found'));
      assert.equal(listRaw(t.db, 's_manual').items.length, 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM raw_search'), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM raw_fts'), 0);
      // Neither changed nor identical content can be written to an archived path.
      assert.throws(() => put('a.md', 'new\n', { rev: 1, stateSeq: 2 }), (error: unknown) => isApiError(error, 'conflict'));
      assert.throws(() => put('a.md', 'text\n'), (error: unknown) => isApiError(error, 'conflict'));
      assertIndexConsistent();
    });

    it('is idempotent and bumps the state sequence once per real change', () => {
      const raw = put('a.md', 'text\n');
      assert.equal(archiveRaw(deps, 's_manual', raw.rawId).stateSeq, 2);
      assert.equal(archiveRaw(deps, 's_manual', raw.rawId).stateSeq, 2);
      assert.equal(restoreRaw(deps, 's_manual', raw.rawId).stateSeq, 3);
      assert.equal(restoreRaw(deps, 's_manual', raw.rawId).stateSeq, 3);

      const restored = getRawByPath(t.db, 's_manual', 'a.md');
      // The content revision is unchanged, but a context fetched before the archive is stale.
      assert.equal(restored.rev, 1);
      assert.equal(restored.stateSeq, 3);
      assert.equal(count('SELECT COUNT(*) AS n FROM raw_search'), 1);
      assertIndexConsistent();
    });

    it('hides the active entries that cite the source and reports them', () => {
      const cited = put('cited.md', 'cited\n');
      const other = put('other.md', 'other\n');
      const cite = (wikiId: string, rawId: string): void => {
        t.db.run('INSERT INTO wiki_sources (space_id, wiki_id, wiki_rev, raw_id, raw_rev) VALUES (?, ?, 1, ?, 1)', [
          's_manual',
          wikiId,
          rawId,
        ]);
      };
      insertWiki(t.db, 's_manual', 'w_both', 'both', WRITER.agentId);
      insertWiki(t.db, 's_manual', 'w_other', 'only-other', WRITER.agentId);
      insertWiki(t.db, 's_manual', 'w_archived', 'archived-by-admin', WRITER.agentId);
      cite('w_both', cited.rawId);
      cite('w_both', other.rawId);
      cite('w_other', other.rawId);
      cite('w_archived', cited.rawId);
      t.db.run(`UPDATE wiki SET status = 'archived' WHERE id = 'w_archived'`);

      const result = archiveRaw(deps, 's_manual', cited.rawId);
      assert.deepEqual(result.hiddenWikis, [{ wikiId: 'w_both', slug: 'both', stateSeq: 2 }]);

      const status = (id: string) =>
        t.db.get<{ status: string; hidden_reason: string | null }>('SELECT status, hidden_reason FROM wiki WHERE id = ?', [id])!;
      assert.deepEqual({ ...status('w_both') }, { status: 'hidden', hidden_reason: 'source_archived' });
      assert.equal(status('w_other').status, 'active');
      assert.equal(status('w_archived').status, 'archived');

      // Restoring the source does not bring the entry back by itself.
      restoreRaw(deps, 's_manual', cited.rawId);
      assert.equal(status('w_both').status, 'hidden');
    });

    it('does not reveal sources of another space to the archive command', () => {
      const raw = put('a.md', 'text\n', NEW, WRITER, 's_private');
      assert.throws(() => archiveRaw(deps, 's_manual', raw.rawId), (error: unknown) => isApiError(error, 'not_found'));
      assert.equal(getRawById(t.db, 's_private', raw.rawId).rev, 1);
    });
  });

  describe('older revisions', () => {
    it('are readable only while the current revision of an active entry cites them', () => {
      const first = put('a.md', 'version one\n');
      put('a.md', 'version two\n', { rev: 1, stateSeq: 1 });

      assert.equal(getRawById(t.db, 's_manual', first.rawId).body, 'version two\n');
      assert.throws(() => getRawById(t.db, 's_manual', first.rawId, 1), (error: unknown) => isApiError(error, 'not_found'));
      assert.throws(() => getRawById(t.db, 's_manual', first.rawId, 9), (error: unknown) => isApiError(error, 'not_found'));

      insertWiki(t.db, 's_manual', 'w_1', 'entry', WRITER.agentId);
      t.db.run(
        `INSERT INTO wiki_sources (space_id, wiki_id, wiki_rev, raw_id, raw_rev) VALUES ('s_manual', 'w_1', 1, ?, 1)`,
        [first.rawId],
      );
      const cited = getRawById(t.db, 's_manual', first.rawId, 1);
      assert.equal(cited.body, 'version one\n');
      assert.equal(cited.bodyRev, 1);
      assert.equal(cited.rev, 2);

      t.db.run(`UPDATE wiki SET status = 'archived' WHERE id = 'w_1'`);
      assert.throws(() => getRawById(t.db, 's_manual', first.rawId, 1), (error: unknown) => isApiError(error, 'not_found'));
    });
  });
});
