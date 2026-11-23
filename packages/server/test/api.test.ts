import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { RAW_MAX_BYTES } from '@llmwiki/contracts';

import { main } from '../src/cli/main.ts';
import { startTestServer, type TestServer } from './support.ts';

const TRAVEL = `# 差旅报销规定

员工出差需在返回后 30 天内提交报销申请，逾期不予受理。

## 住宿标准

| 城市级别 | 每晚上限 |
| --- | --- |
| 一线城市 | 600 元 |
| 其他城市 | 400 元 |
`;

/**
 * The public API end to end, through a real server: one agent writes, another only reads,
 * and a second space stays invisible to both unless granted.
 */
describe('public API: sources, search and maintenance', () => {
  let server: TestServer;
  let manual: string;
  let hidden: string;
  let writer: string;
  let reader: string;
  let outsider: string;
  let readerCredential: string;
  let travelId: string;

  const space = (id: string): string => `/api/v1/spaces/${id}`;
  const put = (token: string, spaceId: string, path: string, body: string, expected = { rev: 0, stateSeq: 0 }) =>
    server.api('PUT', `${space(spaceId)}/raw/by-path`, {
      token,
      body: { path, body, expectedRev: expected.rev, expectedStateSeq: expected.stateSeq },
    });
  const query = (token: string, spaceId: string, text: string) =>
    server.api('POST', `${space(spaceId)}/query`, { token, body: { query: text } });

  before(async () => {
    server = await startTestServer();
    manual = await server.createSpace('manual');
    hidden = await server.createSpace('private');
    writer = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    const readerAgent = await server.createAgent('claude-b', { space: 'manual', role: 'read' });
    reader = readerAgent.token.token;
    readerCredential = readerAgent.token.credentialId;
    outsider = (await server.createAgent('other-c', { space: 'private', role: 'write' })).token.token;
  });

  after(async () => {
    await server.stop();
  });

  it('lets the writer import a source and reports created, skipped and updated', async () => {
    const created = await put(writer, manual, 'policy/travel.md', TRAVEL);
    assert.equal(created.status, 200);
    assert.equal(created.body.outcome, 'created');
    assert.equal(created.body.rev, 1);
    assert.equal(created.body.title, '差旅报销规定');
    travelId = created.body.rawId;

    const again = await put(writer, manual, 'policy/travel.md', TRAVEL);
    assert.equal(again.body.outcome, 'skipped');

    const stale = await put(writer, manual, 'policy/travel.md', `${TRAVEL}\n补充：发票抬头须为公司全称。\n`);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal(stale.body.retryable, false);

    const updated = await put(writer, manual, 'policy/travel.md', `${TRAVEL}\n补充：发票抬头须为公司全称。\n`, {
      rev: 1,
      stateSeq: 1,
    });
    assert.equal(updated.body.outcome, 'updated');
    assert.equal(updated.body.rev, 2);
  });

  it('lets the reader search and read, but not write', async () => {
    const found = await query(reader, manual, '帮我查一下住宿标准');
    assert.equal(found.status, 200);
    assert.equal(found.body.normalizedQuery, '住宿标准');
    assert.deepEqual(found.body.wikis, []);
    assert.equal(found.body.raws.length, 1);
    assert.equal(found.body.raws[0].path, 'policy/travel.md');
    assert.equal(found.body.raws[0].rev, 2);
    assert.match(found.body.raws[0].excerpt.text, /城市级别/);

    const byPath = await server.api('GET', `${space(manual)}/raw/by-path?path=${encodeURIComponent('policy/travel.md')}`, {
      token: reader,
    });
    assert.equal(byPath.status, 200);
    assert.match(byPath.body.body, /发票抬头/);

    const byId = await server.api('GET', `${space(manual)}/raw/${travelId}`, { token: reader });
    assert.equal(byId.body.rev, 2);
    // Revision 1 is history that no entry cites: not readable.
    assert.equal((await server.api('GET', `${space(manual)}/raw/${travelId}?rev=1`, { token: reader })).status, 404);

    const listed = await server.api('GET', `${space(manual)}/raw`, { token: reader });
    assert.deepEqual(listed.body.items.map((item: { path: string }) => item.path), ['policy/travel.md']);

    const denied = await put(reader, manual, 'policy/other.md', 'text\n');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'forbidden');
    assert.equal((await server.api('GET', `${space(manual)}/raw`, { token: reader })).body.items.length, 1);
  });

  it('keeps a space the caller has no grant for completely closed', async () => {
    await put(outsider, hidden, 'policy/travel.md', '# 差旅报销规定\n\n私有空间的住宿上限为每晚 9999 元。\n');

    for (const token of [writer, reader]) {
      assert.equal((await query(token, hidden, '住宿')).status, 403);
      assert.equal((await server.api('GET', `${space(hidden)}/raw`, { token })).status, 403);
      assert.equal((await put(token, hidden, 'x.md', 'text\n')).status, 403);
    }
    // A space that does not exist looks exactly like one without a grant.
    const missing = await query(reader, 's_0000000000000000', '住宿');
    const closed = await query(reader, hidden, '住宿');
    assert.equal(missing.status, 403);
    assert.equal(missing.text, closed.text);

    // The same path exists in both spaces; each caller sees only its own.
    const mine = await query(outsider, hidden, '住宿上限');
    assert.match(mine.body.raws[0].excerpt.text, /9999/);
    const theirs = await query(reader, manual, '住宿上限');
    assert.doesNotMatch(theirs.text, /9999/);
  });

  it('searches several spaces at once, limited to what the caller may read', async () => {
    const all = await server.api('POST', '/api/v1/query', { token: reader, body: { query: '住宿', spaces: 'all' } });
    assert.equal(all.status, 200);
    assert.ok(all.body.raws.length >= 1);
    assert.ok(all.body.raws.every((raw: { spaceId: string }) => raw.spaceId === manual));
    assert.equal(all.body.skippedSpaces, undefined);

    const asked = await server.api('POST', '/api/v1/query', {
      token: reader,
      body: { query: '住宿', spaces: [manual, hidden] },
    });
    assert.ok(asked.body.raws.every((raw: { spaceId: string }) => raw.spaceId === manual));
    assert.deepEqual(asked.body.skippedSpaces, [hidden]);
    assert.doesNotMatch(asked.text, /9999/);

    const bad = await server.api('POST', '/api/v1/query', { token: reader, body: { query: '住宿', spaces: [] } });
    assert.equal(bad.status, 400);
  });

  it('shows the maintenance view to writers only', async () => {
    const status = await server.api('GET', `${space(manual)}/status`, { token: writer });
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.counts, { pendingRaws: 1, staleWikis: 0, hiddenWikis: 0 });
    assert.equal(status.body.pendingRaws.items[0].path, 'policy/travel.md');

    assert.equal((await server.api('GET', `${space(manual)}/status`, { token: reader })).status, 403);
    assert.equal((await server.api('GET', `${space(manual)}/status?kind=nonsense`, { token: writer })).status, 400);
  });

  it('rejects malformed and oversized requests with the documented codes', async () => {
    const unknownField = await server.api('PUT', `${space(manual)}/raw/by-path`, {
      token: writer,
      body: { path: 'a.md', body: 'x\n', expectedRev: 0, expectedStateSeq: 0, author: 'someone else' },
    });
    assert.equal(unknownField.status, 400);
    assert.equal(unknownField.body.code, 'invalid_request');

    const escaping = await put(writer, manual, '../outside.md', 'x\n');
    assert.equal(escaping.status, 400);

    const notJson = await server.api('POST', `${space(manual)}/query`, { token: writer, rawBody: '{not json' });
    assert.equal(notJson.status, 400);

    const tooBig = await put(writer, manual, 'big.md', 'x'.repeat(RAW_MAX_BYTES + 1));
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.code, 'payload_too_large');

    const emptyQuery = await query(writer, manual, '   ');
    assert.equal(emptyQuery.status, 400);

    // Nothing of the above was stored.
    const listed = await server.api('GET', `${space(manual)}/raw`, { token: writer });
    assert.deepEqual(listed.body.items.map((item: { path: string }) => item.path), ['policy/travel.md']);
  });

  it('archives and restores a source through the admin socket', async () => {
    const archived = await server.admin('POST', '/admin/spaces/manual/raw/archive', { path: 'policy/travel.md' });
    assert.equal(archived.status, 200);
    assert.equal(archived.body.rawId, travelId);
    assert.deepEqual(archived.body.hiddenWikis, []);

    assert.deepEqual((await query(reader, manual, '住宿标准')).body.raws, []);
    assert.equal((await server.api('GET', `${space(manual)}/raw/${travelId}`, { token: reader })).status, 404);
    const blocked = await put(writer, manual, 'policy/travel.md', 'replacement\n', { rev: 2, stateSeq: 3 });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'conflict');

    const restored = await server.admin('POST', '/admin/spaces/manual/raw/restore', { rawId: travelId });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.stateSeq, 4);
    assert.equal((await query(reader, manual, '住宿标准')).body.raws.length, 1);

    // Archive and restore are admin-only: there is no such route on the public port.
    const viaTcp = await server.api('POST', '/admin/spaces/manual/raw/archive', { token: writer, body: { rawId: travelId } });
    assert.equal(viaTcp.status, 404);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/raw/archive', {})).status, 400);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/raw/archive', { path: 'nope.md' })).status, 404);
  });

  it('reports storage and query statistics per space, through the admin CLI as well', async () => {
    const stats = await server.admin('GET', '/admin/spaces/manual/stats');
    assert.equal(stats.status, 200);
    assert.deepEqual(stats.body.storage.raws, { active: 1, archived: 0, purged: 0 });
    assert.equal(stats.body.storage.rawVersions, 2);
    assert.ok(stats.body.storage.contentBytes > 0);
    const readerRow = stats.body.queries.find((row: { agentName: string }) => row.agentName === 'claude-b');
    assert.ok(readerRow.queries >= 4);
    assert.ok(readerRow.misses >= 1, 'the query made while the source was archived found nothing');

    let stdout = '';
    const io = {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: () => undefined },
      env: { LLMWIKI_DATA_DIR: server.dataDir },
    };
    assert.equal(await main(['admin', 'stats', '--space', 'manual'], io), 0);
    assert.match(stdout, /Sources:\s+1 active/);
    assert.match(stdout, /claude-b/);

    stdout = '';
    assert.equal(await main(['admin', 'raw', 'archive', '--space', 'manual', '--id', travelId, '--json'], io), 0);
    assert.equal(JSON.parse(stdout).status, 'archived');
    stdout = '';
    assert.equal(await main(['admin', 'raw', 'restore', '--space', 'manual', '--path', 'policy/travel.md'], io), 0);
    assert.match(stdout, /Restored source/);
    assert.equal(await main(['admin', 'raw', 'archive', '--space', 'manual'], io), 2);
  });

  it('keeps queries, document paths and tokens out of the access log', async () => {
    const marker = '独一无二的查询词';
    await query(reader, manual, marker);
    const log = server.logs.join('\n');
    assert.doesNotMatch(log, new RegExp(marker));
    assert.doesNotMatch(log, /policy\/travel/);
    assert.doesNotMatch(log, /policy%2Ftravel/);
    for (const token of [writer, reader, outsider]) assert.ok(!log.includes(token));
    assert.match(log, /"route":"\/api\/v1\/spaces\/:spaceId\/query"/);
    assert.deepEqual(server.errors, []);
  });

  it('answers 401 on the very next request after the token is revoked', async () => {
    assert.equal((await query(reader, manual, '住宿')).status, 200);
    const revoked = await server.admin('POST', '/admin/agents/claude-b/tokens/revoke', { credentialId: readerCredential });
    assert.equal(revoked.body.revoked, 1);

    for (const attempt of [
      await query(reader, manual, '住宿'),
      await server.api('GET', `${space(manual)}/raw/${travelId}`, { token: reader }),
      await server.api('GET', '/api/v1/spaces', { token: reader }),
      await server.api('POST', '/api/v1/query', { token: reader, body: { query: '住宿', spaces: 'all' } }),
    ]) {
      assert.equal(attempt.status, 401);
      assert.equal(attempt.body.code, 'unauthenticated');
    }
    // The writer is unaffected.
    assert.equal((await query(writer, manual, '住宿')).status, 200);
  });
});
