/**
 * What must still be true after the server was restarted, after its index was rebuilt, and
 * after its data was restored from a backup: who may read and write what, that two spaces
 * with the same names stay apart, and that every entry still says which revision of which
 * source it was written from.
 *
 * The same checks run four times, against the same knowledge base in four states.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { canonicalJson } from '@llmwiki/contracts';

import { backupDataDir, restoreDataDir } from '../../packages/server/src/backup/service.ts';
import { initDataDir, reindexDataDir, startServer, type RunningServer } from '../../packages/server/src/server.ts';
import { call, makeTempDir, type CallResult, type TempDir } from '../../packages/server/test/support.ts';

interface Tokens {
  writer: string;
  reader: string;
  outsider: string;
  /** Revoked before any of the states under test. */
  revoked: string;
}

describe('end to end: access and provenance survive restart, reindex and restore', () => {
  let temp: TempDir;
  let restoredDir: TempDir;
  let server: RunningServer;
  let tokens: Tokens;
  let manual: string;
  let privateSpace: string;
  let policy: string;
  let withdrawn: string;
  let entry: string;
  let hiddenEntry: string;
  let privateEntry: string;

  const api = (method: string, path: string, token?: string, body?: unknown): Promise<CallResult> =>
    call({ port: server.port }, method, `/api/v1${path}`, { ...(token === undefined ? {} : { token }), ...(body === undefined ? {} : { body }) });
  const admin = (method: string, path: string, body?: unknown): Promise<CallResult> =>
    call({ socketPath: server.adminSocketPath }, method, path, body === undefined ? {} : { body });
  const put = async (token: string, space: string, path: string, body: string, expected = { rev: 0, stateSeq: 0 }): Promise<CallResult> => {
    const reply = await api('PUT', `/spaces/${space}/raw/by-path`, token, { path, body, expectedRev: expected.rev, expectedStateSeq: expected.stateSeq });
    assert.ok(reply.status === 200 || reply.status === 201, reply.text);
    return reply;
  };
  const compile = async (token: string, space: string, rawId: string, title: string, body: string): Promise<string> => {
    const ctx = await api('POST', `/spaces/${space}/compile/context`, token, { rawIds: [rawId] });
    const payload = {
      manifest: ctx.body.manifest,
      inputs: [{ rawId, status: 'done' }],
      operations: [{ type: 'concept', title, summary: `${title}的规定`, body, addSources: [rawId] }],
    };
    const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
    const applied = await api('POST', `/spaces/${space}/compile/apply`, token, { requestId, ...payload });
    assert.equal(applied.status, 200, applied.text);
    return applied.body.objects[0].wikiId as string;
  };

  /** Everything that has to hold, whatever happened to the server since it was set up. */
  const verify = async (current: Tokens): Promise<void> => {
    // ---- who may do what ----
    assert.equal((await api('GET', `/spaces/${manual}/raw`, current.reader)).status, 200);
    assert.equal((await api('PUT', `/spaces/${manual}/raw/by-path`, current.reader, { path: 'x.md', body: '# X\n', expectedRev: 0, expectedStateSeq: 0 })).status, 403);
    assert.equal((await api('GET', `/spaces/${privateSpace}/raw`, current.reader)).status, 403);
    assert.equal((await api('GET', `/spaces/${privateSpace}/wiki/${privateEntry}`, current.writer)).status, 403);
    assert.equal((await api('GET', `/spaces/${manual}/raw`, current.outsider)).status, 403);
    assert.equal((await api('GET', `/spaces/${manual}/raw`, current.revoked)).status, 401);
    assert.equal((await api('GET', `/spaces/${manual}/raw`, 'not-a-token')).status, 401);
    assert.equal((await api('GET', `/spaces/${manual}/raw`)).status, 401);

    // ---- two spaces with the same path and the same slug stay apart ----
    const inManual = await api('POST', `/spaces/${manual}/query`, current.reader, { query: '差旅住宿标准' });
    assert.deepEqual(inManual.body.wikis.map((hit: { wikiId: string }) => hit.wikiId), [entry]);
    assert.match(inManual.body.wikis[0].excerpt.text, /450/);
    const inPrivate = await api('POST', `/spaces/${privateSpace}/query`, current.outsider, { query: '差旅住宿标准' });
    assert.deepEqual(inPrivate.body.wikis.map((hit: { wikiId: string }) => hit.wikiId), [privateEntry]);
    assert.match(inPrivate.body.wikis[0].excerpt.text, /9999/);
    // Asking for every space returns what the token may read, and nothing of the rest.
    const everywhere = await api('POST', '/query', current.reader, { query: '差旅住宿标准', spaces: 'all' });
    assert.deepEqual([...new Set(everywhere.body.wikis.map((hit: { spaceId: string }) => hit.spaceId))], [manual]);
    assert.equal(JSON.stringify(everywhere.body).includes('9999'), false);

    // ---- every entry says which revision of which source it was written from ----
    assert.deepEqual(inManual.body.wikis[0].sources, [{ rawId: policy, path: 'policy/travel.md', citedRev: 1, currentRev: 2, updated: true }]);
    const status = await api('GET', `/spaces/${manual}/status`, current.writer);
    // The maintenance view names hidden entries, so a reader does not get it.
    assert.equal((await api('GET', `/spaces/${manual}/status`, current.reader)).status, 403);
    assert.deepEqual(status.body.counts, { pendingRaws: 1, staleWikis: 1, hiddenWikis: 1 });
    // The source that changed after it was compiled is found with its new text; the entry still shows the old.
    const changed = await api('POST', `/spaces/${manual}/query`, current.reader, { query: '住宿上限 480' });
    assert.equal(changed.body.raws[0].rawId, policy);
    assert.equal(changed.body.raws[0].rev, 2);

    // ---- what was withdrawn stays withdrawn ----
    const gone = await api('POST', `/spaces/${manual}/query`, current.reader, { query: '试行补贴' });
    assert.deepEqual([gone.body.wikis, gone.body.raws], [[], []]);
    assert.equal((await api('GET', `/spaces/${manual}/wiki/${hiddenEntry}`, current.reader)).status, 404);
    assert.equal((await api('GET', `/spaces/${manual}/raw/${withdrawn}`, current.reader)).status, 404);
  };

  before(async () => {
    temp = makeTempDir();
    restoredDir = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    server = await startServer({ dataDir: temp.dataDir, port: 0 });

    manual = (await admin('POST', '/admin/spaces', { name: 'manual' })).body.id;
    privateSpace = (await admin('POST', '/admin/spaces', { name: 'private' })).body.id;
    const agent = async (name: string, space: string, role: string): Promise<string> =>
      (await admin('POST', '/admin/agents', { name, grant: { space, role } })).body.token.token;
    tokens = {
      writer: await agent('writer-a', 'manual', 'write'),
      reader: await agent('reader-b', 'manual', 'read'),
      outsider: await agent('writer-c', 'private', 'write'),
      revoked: await agent('former-d', 'manual', 'write'),
    };
    assert.equal((await admin('POST', '/admin/agents/former-d/tokens/revoke', { all: true })).status, 200);

    // The same path and the same title in both spaces, with different contents.
    const first = await put(tokens.writer, manual, 'policy/travel.md', '# 差旅住宿标准\n\n一类城市住宿上限每晚 450 元。\n');
    policy = first.body.rawId;
    entry = await compile(tokens.writer, manual, policy, '差旅住宿标准', '## 规定\n\n一类城市住宿上限每晚 450 元，超出部分由出差人自行承担。\n');
    const other = await put(tokens.outsider, privateSpace, 'policy/travel.md', '# 差旅住宿标准\n\n高管住宿上限每晚 9999 元。\n');
    privateEntry = await compile(tokens.outsider, privateSpace, other.body.rawId, '差旅住宿标准', '## 规定\n\n高管住宿上限每晚 9999 元，须经董事会秘书处事先批准。\n');

    // The source changes after it was compiled: the entry is stale, and says so.
    await put(tokens.writer, manual, 'policy/travel.md', '# 差旅住宿标准\n\n一类城市住宿上限 480 元，自下月起执行。\n', { rev: first.body.rev, stateSeq: first.body.stateSeq });

    // A source is withdrawn after it was compiled: its entry is hidden.
    const trial = await put(tokens.writer, manual, 'policy/trial.md', '# 试行补贴\n\n试行补贴每月 120 元，试行三个月。\n');
    withdrawn = trial.body.rawId;
    hiddenEntry = await compile(tokens.writer, manual, withdrawn, '试行补贴', '## 规定\n\n试行补贴每月 120 元，试行三个月，期满后由人事部评估是否保留。\n');
    assert.equal((await admin('POST', '/admin/spaces/manual/raw/archive', { rawId: withdrawn })).status, 200);
  });

  after(async () => {
    await server.close();
    temp.remove();
    restoredDir.remove();
  });

  it('holds on the server as it was set up', async () => {
    await verify(tokens);
  });

  it('holds after a restart', async () => {
    await server.close();
    server = await startServer({ dataDir: temp.dataDir, port: 0 });
    await verify(tokens);
  });

  it('holds after the index was rebuilt', async () => {
    await server.close();
    const report = await reindexDataDir({ dataDir: temp.dataDir });
    // Two sources that can be searched in each space; the withdrawn one and its entry are not indexed.
    assert.deepEqual([report.raws, report.wikis, report.hiddenWikis], [2, 2, 1]);
    server = await startServer({ dataDir: temp.dataDir, port: 0 });
    await verify(tokens);
  });

  it('holds after a restore, for tokens issued since: none of the old ones works', async () => {
    const backup = await backupDataDir({ dataDir: temp.dataDir });
    await server.close();
    const report = await restoreDataDir({ from: backup.path, dataDir: restoredDir.dataDir, previousDir: temp.dataDir });
    assert.equal(report.revokedTokens, 3);
    server = await startServer({ dataDir: restoredDir.dataDir, port: 0 });

    for (const token of Object.values(tokens)) assert.equal((await api('GET', `/spaces/${manual}/raw`, token)).status, 401);
    const issue = async (name: string): Promise<string> => (await admin('POST', `/admin/agents/${name}/tokens`)).body.token;
    await verify({
      writer: await issue('writer-a'),
      reader: await issue('reader-b'),
      outsider: await issue('writer-c'),
      revoked: tokens.revoked,
    });
  });
});
