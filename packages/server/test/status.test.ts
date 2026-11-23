import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isApiError } from '../src/errors.ts';
import { getStatus } from '../src/maintenance/status.ts';
import { archiveRaw, importRaw, prepareImport, type Actor, type ServiceDeps } from '../src/raw/service.ts';
import { QueryStatsRecorder } from '../src/retrieval/stats.ts';
import { createTestDb, insertAgent, insertSpace, seedWiki, type TestDb } from './helpers.ts';

const WRITER: Actor = { agentId: 'a_writer', agentName: 'codex-a', ownerNote: '' };

describe('maintenance view', () => {
  let t: TestDb;
  let deps: ServiceDeps;

  const put = (path: string, body: string, expected = { rev: 0, stateSeq: 0 }, spaceId = 's_manual') =>
    importRaw(deps, spaceId, WRITER, prepareImport(path, body), expected);
  const markCompiled = (rawId: string): void => {
    t.db.run('UPDATE raw SET processed_rev = current_rev WHERE id = ?', [rawId]);
  };

  beforeEach(() => {
    t = createTestDb();
    deps = { db: t.db, clock: t.clock };
    insertAgent(t.db, WRITER.agentId, WRITER.agentName);
    insertSpace(t.db, 's_manual', 'manual');
    insertSpace(t.db, 's_private', 'private');
  });

  afterEach(() => t.close());

  it('lists a source until its current revision has been compiled', () => {
    const raw = put('a.md', 'one\n');
    put('other-space.md', 'elsewhere\n', { rev: 0, stateSeq: 0 }, 's_private');

    let status = getStatus(t.db, 's_manual');
    assert.deepEqual(status.counts, { pendingRaws: 1, staleWikis: 0, hiddenWikis: 0 });
    assert.deepEqual(
      status.pendingRaws!.items.map((item) => [item.rawId, item.path, item.rev, item.processedRev, item.entries]),
      [[raw.rawId, 'a.md', 1, 0, 0]],
    );

    markCompiled(raw.rawId);
    assert.equal(getStatus(t.db, 's_manual').counts.pendingRaws, 0);

    // A new revision puts it back on the list.
    put('a.md', 'two\n', { rev: 1, stateSeq: 1 });
    status = getStatus(t.db, 's_manual');
    assert.deepEqual(
      status.pendingRaws!.items.map((item) => [item.rev, item.processedRev]),
      [[2, 1]],
    );
  });

  it('lists entries whose cited source has a newer revision', () => {
    const changed = put('changed.md', 'one\n');
    const stable = put('stable.md', 'same\n');
    seedWiki(t.db, { spaceId: 's_manual', id: 'w_both', slug: 'both', agentId: WRITER.agentId, sources: [[changed.rawId, 1], [stable.rawId, 1]] });
    seedWiki(t.db, { spaceId: 's_manual', id: 'w_stable', slug: 'stable-only', agentId: WRITER.agentId, sources: [[stable.rawId, 1]] });
    assert.equal(getStatus(t.db, 's_manual').counts.staleWikis, 0);

    put('changed.md', 'two\n', { rev: 1, stateSeq: 1 });
    const status = getStatus(t.db, 's_manual');
    assert.equal(status.counts.staleWikis, 1);
    assert.deepEqual(status.staleWikis!.items, [
      {
        wikiId: 'w_both',
        slug: 'both',
        title: 'both',
        rev: 1,
        updatedSources: [{ rawId: changed.rawId, path: 'changed.md', citedRev: 1, currentRev: 2 }],
      },
    ]);
  });

  it('lists hidden entries with their remaining and withdrawn sources, without the withdrawn path', () => {
    const gone = put('withdrawn/secret-name.md', 'gone\n');
    const kept = put('kept.md', 'kept\n');
    seedWiki(t.db, { spaceId: 's_manual', id: 'w_1', slug: 'entry', type: 'manual', agentId: WRITER.agentId, sources: [[gone.rawId, 1], [kept.rawId, 1]] });
    archiveRaw(deps, 's_manual', gone.rawId);

    const status = getStatus(t.db, 's_manual');
    assert.equal(status.counts.hiddenWikis, 1);
    assert.deepEqual(status.hiddenWikis!.items, [
      {
        wikiId: 'w_1',
        slug: 'entry',
        type: 'manual',
        reason: 'source_archived',
        validSources: [{ rawId: kept.rawId, path: 'kept.md' }],
        withdrawnSources: [{ rawId: gone.rawId, status: 'archived' }],
      },
    ]);
    assert.doesNotMatch(JSON.stringify(status), /secret-name/);
    // A hidden entry is not also reported as stale, and an archived source is not pending.
    assert.equal(status.counts.staleWikis, 0);
    assert.deepEqual(status.pendingRaws!.items.map((item) => item.path), ['kept.md']);
  });

  it('pages one list at a time', () => {
    for (let index = 0; index < 5; index += 1) put(`doc-${index}.md`, `text ${index}\n`);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
      const status = getStatus(t.db, 's_manual', { kind: 'pending_raws', limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      assert.equal(status.staleWikis, undefined);
      assert.equal(status.counts.pendingRaws, 5);
      seen.push(...status.pendingRaws!.items.map((item) => item.path));
      if (status.pendingRaws!.nextCursor === null) break;
      cursor = status.pendingRaws!.nextCursor;
    }
    assert.deepEqual([...seen].sort(), ['doc-0.md', 'doc-1.md', 'doc-2.md', 'doc-3.md', 'doc-4.md']);
    assert.equal(new Set(seen).size, 5);
  });

  it('rejects an unknown kind and a cursor without a kind', () => {
    assert.throws(() => getStatus(t.db, 's_manual', { kind: 'everything' }), (error: unknown) => isApiError(error, 'invalid_request'));
    assert.throws(() => getStatus(t.db, 's_manual', { cursor: 'r_x' }), (error: unknown) => isApiError(error, 'invalid_request'));
  });
});

describe('query statistics', () => {
  let t: TestDb;

  beforeEach(() => {
    t = createTestDb();
  });

  afterEach(() => t.close());

  it('aggregates per space, agent and day, counting misses per space', () => {
    const stats = new QueryStatsRecorder(t.db, () => '2026-03-05T10:00:00.000Z', { flushIntervalMs: 0 });
    stats.record('a_1', ['s_manual'], new Set(['s_manual']), 12.4);
    stats.record('a_1', ['s_manual'], new Set(), 40);
    stats.record('a_1', ['s_manual', 's_private'], new Set(['s_private']), 8);
    stats.record('a_2', ['s_manual'], new Set(['s_manual']), 3);

    // Nothing is written until a flush.
    assert.equal(t.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM query_stats')!.n, 0);

    assert.deepEqual(stats.read('s_manual'), [
      { spaceId: 's_manual', agentId: 'a_1', day: '2026-03-05', queries: 3, misses: 2, totalMs: 60, maxMs: 40 },
      { spaceId: 's_manual', agentId: 'a_2', day: '2026-03-05', queries: 1, misses: 0, totalMs: 3, maxMs: 3 },
    ]);
    assert.deepEqual(stats.read('s_private'), [
      { spaceId: 's_private', agentId: 'a_1', day: '2026-03-05', queries: 1, misses: 0, totalMs: 8, maxMs: 8 },
    ]);

    // A later flush adds to the stored row instead of replacing it.
    stats.record('a_2', ['s_manual'], new Set(), 100);
    stats.close();
    const row = t.db.get<{ queries: number; misses: number; max_ms: number }>(
      `SELECT queries, misses, max_ms FROM query_stats WHERE agent_id = 'a_2'`,
    )!;
    assert.deepEqual({ ...row }, { queries: 2, misses: 1, max_ms: 100 });
  });
});
