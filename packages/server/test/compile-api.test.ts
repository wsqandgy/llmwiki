import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { canonicalJson, type CompileContextResponse, type CompileOperation } from '@llmwiki/contracts';

import { main } from '../src/cli/main.ts';
import { startTestServer, type TestServer } from './support.ts';

/** The compile and wiki endpoints through a real server, with real tokens and grants. */
describe('public API: compile and wiki entries', () => {
  let server: TestServer;
  let manual: string;
  let writer: string;
  let second: string;
  let reader: string;
  let travel: string;
  let wikiId: string;
  let scratch: string;

  const space = (): string => `/api/v1/spaces/${manual}`;
  const post = (token: string, path: string, body: unknown) => server.api('POST', `${space()}${path}`, { token, body });
  const get = (token: string, path: string) => server.api('GET', `${space()}${path}`, { token });
  const apply = (token: string, ctx: CompileContextResponse, operations: CompileOperation[]) => {
    const payload = {
      manifest: ctx.manifest,
      inputs: ctx.manifest.raws.map((raw) => ({ rawId: raw.rawId, status: 'done' })),
      operations,
    };
    const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
    return post(token, '/compile/apply', { requestId, ...payload });
  };
  const adminCli = async (...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    let stdout = '';
    let stderr = '';
    const code = await main(argv, {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
      env: { LLMWIKI_DATA_DIR: server.dataDir },
    });
    return { code, stdout, stderr };
  };

  before(async () => {
    server = await startTestServer();
    scratch = mkdtempSync(join(tmpdir(), 'lw-rules-'));
    manual = await server.createSpace('manual');
    writer = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    second = (await server.createAgent('claude-b', { space: 'manual', role: 'write' })).token.token;
    reader = (await server.createAgent('reader-c', { space: 'manual', role: 'read' })).token.token;
    const imported = await server.api('PUT', `${space()}/raw/by-path`, {
      token: writer,
      body: { path: 'policy/travel.md', body: '# 差旅报销\n\n出差返回后三十天内提交报销。\n', expectedRev: 0, expectedStateSeq: 0 },
    });
    travel = imported.body.rawId;
  });

  after(async () => {
    await server.stop();
    rmSync(scratch, { recursive: true, force: true });
  });

  it('compiles a source into an entry that a reader can then find and open', async () => {
    const ctx = await post(writer, '/compile/context', { rawIds: [travel] });
    assert.equal(ctx.status, 200);
    assert.equal(ctx.body.rules.version, 'default-v1');

    const applied = await apply(writer, ctx.body, [
      {
        type: 'manual',
        title: '差旅报销',
        summary: '出差报销要交哪些材料、怎样提交',
        aliases: ['出差报销'],
        body: '## 步骤\n\n出差返回后三十天内提交行程单和票据，由主管审批。\n',
        addSources: [travel],
      },
    ]);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.objects[0].outcome, 'created');
    wikiId = applied.body.objects[0].wikiId;

    // The same request again: the stored receipt, not a second entry.
    const retried = await apply(writer, ctx.body, [
      {
        type: 'manual',
        title: '差旅报销',
        summary: '出差报销要交哪些材料、怎样提交',
        aliases: ['出差报销'],
        body: '## 步骤\n\n出差返回后三十天内提交行程单和票据，由主管审批。\n',
        addSources: [travel],
      },
    ]);
    assert.deepEqual(retried.body, applied.body);

    const found = await post(reader, '/query', { query: '出差报销' });
    assert.equal(found.body.wikis[0].wikiId, wikiId);
    assert.deepEqual(found.body.wikis[0].sources, [
      { rawId: travel, path: 'policy/travel.md', citedRev: 1, currentRev: 1, updated: false },
    ]);

    const opened = await get(reader, `/wiki/${wikiId}`);
    assert.equal(opened.status, 200);
    assert.equal(opened.body.author.name, 'codex-a');
    assert.equal((await get(reader, `/wiki/by-slug?slug=${encodeURIComponent('差旅报销')}`)).body.wikiId, wikiId);
    assert.deepEqual((await get(reader, '/wiki')).body.items.map((item: { slug: string }) => item.slug), ['差旅报销']);
  });

  it('takes the author from the token and ignores identity claims in the body', async () => {
    const ctx = await post(writer, '/compile/context', { rawIds: [travel] });
    const forged = await post(writer, '/compile/apply', {
      requestId: 'a'.repeat(64),
      manifest: ctx.body.manifest,
      inputs: [{ rawId: travel, status: 'done' }],
      operations: [],
      author: 'somebody-else',
    });
    assert.equal(forged.status, 400);
    assert.equal(forged.body.code, 'invalid_request');
  });

  it('keeps compile, receipts and the rebuild path away from read-only agents', async () => {
    assert.equal((await post(reader, '/compile/context', { rawIds: [travel] })).status, 403);
    assert.equal((await post(reader, '/compile/apply', {})).status, 403);
    assert.equal((await get(reader, `/compile/receipts/${'a'.repeat(64)}`)).status, 403);
  });

  it('shows a receipt to the agent that made the request and to nobody else', async () => {
    const ctx = await post(second, '/compile/context', { rawIds: [travel], wikiIds: [wikiId] });
    const applied = await apply(second, ctx.body, [
      {
        wikiId,
        type: 'manual',
        title: '差旅报销',
        summary: '出差报销要交哪些材料、怎样提交',
        body: '## 步骤\n\n出差返回后三十天内提交行程单和票据，由主管审批；逾期不予受理。\n',
        addSources: [travel],
      },
    ]);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.objects[0].outcome, 'updated');
    const requestId = applied.body.requestId;
    assert.deepEqual((await get(second, `/compile/receipts/${requestId}`)).body, applied.body);
    assert.equal((await get(writer, `/compile/receipts/${requestId}`)).status, 404);
    // The revision records who wrote it.
    assert.equal((await get(reader, `/wiki/${wikiId}`)).body.author.name, 'claude-b');
  });

  it('reports conflicts with their own codes and statuses', async () => {
    const stale = await post(writer, '/compile/context', { rawIds: [travel], wikiIds: [wikiId] });
    const fresh = await post(second, '/compile/context', { rawIds: [travel], wikiIds: [wikiId] });
    const update = (note: string): CompileOperation[] => [
      {
        wikiId,
        type: 'manual',
        title: '差旅报销',
        summary: '出差报销要交哪些材料、怎样提交',
        body: `## 步骤\n\n${note}：出差返回后三十天内提交行程单和票据，由主管审批；逾期不予受理。\n`,
        addSources: [travel],
      },
    ];
    assert.equal((await apply(second, fresh.body, update('第二位作者'))).status, 200);
    const lost = await apply(writer, stale.body, update('第一位作者'));
    assert.equal(lost.status, 409);
    assert.equal(lost.body.code, 'version_conflict');
    assert.equal(lost.body.retryable, false);
    assert.equal(lost.body.details.stale[0].id, wikiId);

    const ctx = await post(writer, '/compile/context', { rawIds: [travel] });
    const duplicate = await apply(writer, ctx.body, [
      { type: 'manual', title: '出差报销', summary: '同一个主题', body: '## 步骤\n\n与已有条目讲的是同一件事，只是换了个名字。\n', addSources: [travel] },
    ]);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, 'possible_duplicate');
    assert.equal(duplicate.body.details.candidates[0].wikiId, wikiId);

    const tooShort = await apply(writer, ctx.body, [
      { type: 'manual', title: '审批权限', summary: '谁能批', body: '见原文。', addSources: [travel] },
    ]);
    assert.equal(tooShort.status, 422);
    assert.equal(tooShort.body.code, 'content_rejected');
  });

  it('lets the administrator replace the rules, which invalidates contexts fetched before', async () => {
    const ctx = await post(writer, '/compile/context', { rawIds: [travel] });

    const rulesFile = join(scratch, 'rules.md');
    const configFile = join(scratch, 'config.json');
    writeFileSync(rulesFile, '# Team rules\n\nOne topic per entry.\n');
    writeFileSync(configFile, JSON.stringify({ draft: { maxOperations: 3 } }));
    const set = await adminCli('admin', 'rules', 'set', '--rules-version', 'team-v2', '--file', rulesFile, '--config', configFile);
    assert.equal(set.code, 0);
    assert.match(set.stdout, /team-v2/);

    const rejected = await apply(writer, ctx.body, [
      { type: 'manual', title: '审批权限', summary: '谁能批', body: '## 步骤\n\n部门负责人审批五千元以内的差旅费用。\n', addSources: [travel] },
    ]);
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, 'rules_changed');

    const next = await post(writer, '/compile/context', { rawIds: [travel] });
    assert.equal(next.body.rules.version, 'team-v2');
    assert.equal(next.body.rules.config.draft.maxOperations, 3);

    const shown = join(scratch, 'shown.md');
    assert.equal((await adminCli('admin', 'rules', 'show', '--out', shown)).code, 0);
    assert.equal(readFileSync(shown, 'utf8'), '# Team rules\n\nOne topic per entry.\n');
    // --json changes how the result is reported, not whether the file is written.
    const shownAgain = join(scratch, 'shown-json.md');
    const reported = await adminCli('admin', 'rules', 'show', '--out', shownAgain, '--json');
    assert.equal(reported.code, 0);
    assert.deepEqual([JSON.parse(reported.stdout).version, JSON.parse(reported.stdout).writtenTo], ['team-v2', shownAgain]);
    assert.equal(readFileSync(shownAgain, 'utf8'), '# Team rules\n\nOne topic per entry.\n');
    // An existing file is never overwritten, and with --json the refusal is JSON too.
    const refused = await adminCli('admin', 'rules', 'show', '--out', shownAgain, '--json');
    assert.equal(refused.code, 1);
    assert.deepEqual(Object.keys(JSON.parse(refused.stderr)), ['code', 'message', 'retryable']);
    assert.equal(JSON.parse(refused.stderr).code, 'output_file');
    const misused = await adminCli('admin', 'rules', 'set', '--file', rulesFile, '--json');
    assert.equal(misused.code, 2);
    assert.deepEqual([JSON.parse(misused.stderr).code, misused.stderr.includes('Usage:')], ['usage', false]);
    const missing = await adminCli('admin', 'rules', 'set', '--rules-version', 'team-v9', '--file', join(scratch, 'no-such.md'), '--json');
    assert.deepEqual([missing.code, JSON.parse(missing.stderr).code], [1, 'input_file']);
    const rejectedByServer = await adminCli('admin', 'wiki', 'restore', '--space', 'manual', '--slug', 'no-such-entry', '--json');
    assert.deepEqual([rejectedByServer.code, JSON.parse(rejectedByServer.stderr).code], [1, 'not_found']);

    // An unknown setting is a mistake, not something to ignore.
    const bad = await server.admin('PUT', '/admin/rules', { version: 'team-v3', text: 'x', config: { draft: { maxOperationz: 9 } } });
    assert.equal(bad.status, 400);
    assert.equal((await server.admin('PUT', '/admin/rules', { version: 'default-v9', text: 'x' })).status, 400);

    assert.equal((await adminCli('admin', 'rules', 'reset')).code, 0);
    assert.equal((await server.admin('GET', '/admin/rules')).body.version, 'default-v1');
    // A version name is never reused for different rules, even after going back to the defaults.
    const reused = await server.admin('PUT', '/admin/rules', { version: 'team-v2', text: '# Different rules\n' });
    assert.equal(reused.status, 409);
    assert.equal((await adminCli('admin', 'rules', 'set', '--file', rulesFile)).code, 2);

    // The built-in rules come in two languages under one version, so switching does not
    // invalidate a context fetched in the other language.
    const chinese = await post(writer, '/compile/context', { rawIds: [travel] });
    assert.match(chinese.body.rules.text, /条目类型/);
    assert.equal((await adminCli('admin', 'rules', 'reset', '--lang', 'en')).code, 0);
    const english = await post(writer, '/compile/context', { rawIds: [travel] });
    assert.equal(english.body.rules.version, 'default-v1');
    assert.match(english.body.rules.text, /^# LLMWiki compile rules/);
    assert.doesNotMatch(english.body.rules.text, /条目类型/);
    assert.equal((await server.admin('GET', '/admin/rules')).body.language, 'en');
    const acrossLanguages = await apply(writer, chinese.body, [
      { type: 'manual', title: '审批权限', summary: '谁能批', body: '## 步骤\n\n部门负责人审批五千元以内的差旅费用。\n', addSources: [travel] },
    ]);
    assert.equal(acrossLanguages.status, 200);
    assert.equal((await adminCli('admin', 'rules', 'reset', '--lang', 'fr')).code, 2);
    assert.equal((await adminCli('admin', 'rules', 'reset', '--lang', 'zh')).code, 0);
  });

  it('archives and restores an entry through the admin CLI', async () => {
    const archived = await adminCli('admin', 'wiki', 'archive', '--space', 'manual', '--slug', '差旅报销', '--json');
    assert.equal(archived.code, 0);
    assert.equal(JSON.parse(archived.stdout).status, 'archived');
    assert.equal((await get(reader, `/wiki/${wikiId}`)).status, 404);
    const afterArchive = await post(reader, '/query', { query: '差旅报销' });
    assert.ok(!afterArchive.body.wikis.some((hit: { wikiId: string }) => hit.wikiId === wikiId));

    const restored = await adminCli('admin', 'wiki', 'restore', '--space', 'manual', '--id', wikiId);
    assert.equal(restored.code, 0);
    assert.equal((await get(reader, `/wiki/${wikiId}`)).status, 200);
    assert.equal((await adminCli('admin', 'wiki', 'archive', '--space', 'manual')).code, 2);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/wiki/restore', { slug: 'no-such-entry' })).status, 404);
  });

  it('purges a source and what was written from it through the admin CLI, only when told twice', async () => {
    const imported = await server.api('PUT', `${space()}/raw/by-path`, {
      token: writer,
      body: { path: 'ops/leak.md', body: '# 值班口令\n\n口令是 hunter2-example。\n', expectedRev: 0, expectedStateSeq: 0 },
    });
    const leak = imported.body.rawId;
    const applied = await apply(writer, (await post(writer, '/compile/context', { rawIds: [leak] })).body, [
      { type: 'manual', title: '值班口令', summary: '口令是什么', body: '## 口令\n\n值班口令是 hunter2-example，每季度更换。\n', addSources: [leak] },
    ]);
    assert.equal(applied.status, 200);
    const entry = applied.body.objects[0].wikiId;

    // Nothing happens without --yes: a purge cannot be undone.
    assert.equal((await adminCli('admin', 'raw', 'purge', '--space', 'manual', '--path', 'ops/leak.md')).code, 2);
    assert.equal((await get(reader, `/raw/${leak}`)).status, 200);

    const purged = await adminCli('admin', 'raw', 'purge', '--space', 'manual', '--path', 'ops/leak.md', '--yes');
    assert.equal(purged.code, 0);
    assert.match(purged.stdout, /1 version erased/);
    assert.match(purged.stdout, /Hidden 1 wiki entry/);
    assert.match(purged.stdout, /still hold their text/);
    assert.match(purged.stdout, /backups made earlier/);
    assert.equal((await get(reader, `/raw/${leak}`)).status, 404);
    assert.equal((await get(reader, `/wiki/${entry}`)).status, 404);
    const hidden = await get(writer, '/status?kind=hidden_wikis');
    assert.deepEqual(
      hidden.body.hiddenWikis.items.map((wiki: { wikiId: string; reason: string }) => [wiki.wikiId, wiki.reason]),
      [[entry, 'source_purged']],
    );
    const found = (await post(reader, '/query', { query: 'hunter2-example' })).body;
    assert.deepEqual([found.wikis, found.raws], [[], []]);

    const revisions = ['admin', 'wiki', 'purge-revisions', '--space', 'manual', '--id', entry];
    assert.equal((await adminCli(...revisions, '--revs', '1')).code, 2);
    assert.equal((await adminCli(...revisions, '--yes')).code, 2);
    assert.equal((await adminCli(...revisions, '--revs', '1', '--all', '--yes')).code, 2);
    const erased = await adminCli(...revisions, '--all', '--yes', '--json');
    assert.equal(erased.code, 0);
    assert.deepEqual(JSON.parse(erased.stdout), { wikiId: entry, slug: `purged-${entry}`, status: 'archived', stateSeq: 3, revs: [1], retired: true });
    assert.match((await adminCli(...revisions, '--all', '--yes')).stdout, /nothing left to erase/);

    // The receipt of the submission no longer repeats the slug or names the source.
    const receipt = await get(writer, `/compile/receipts/${applied.body.requestId}`);
    assert.deepEqual(receipt.body.objects.map((object: { slug: string; sources: unknown[] }) => [object.slug, object.sources]), [
      [`purged-${entry}`, [{ rawId: leak, rev: 1 }]],
    ]);

    // In one go: the source and every revision written from it.
    const second = await server.api('PUT', `${space()}/raw/by-path`, {
      token: writer,
      body: { path: 'ops/leak-2.md', body: '# 备用口令\n\n备用口令是 correct-horse-example。\n', expectedRev: 0, expectedStateSeq: 0 },
    });
    const backup = await apply(writer, (await post(writer, '/compile/context', { rawIds: [second.body.rawId] })).body, [
      { type: 'manual', title: '备用口令', summary: '备用口令是什么', body: '## 口令\n\n备用口令是 correct-horse-example，仅在主口令失效时使用。\n', addSources: [second.body.rawId] },
    ]);
    const together = await adminCli('admin', 'raw', 'purge', '--space', 'manual', '--id', second.body.rawId, '--with-entries', '--yes', '--json');
    assert.equal(together.code, 0);
    const outcome = JSON.parse(together.stdout);
    assert.deepEqual([outcome.versions, outcome.citingWikis, outcome.purgedWikis.map((wiki: { wikiId: string }) => wiki.wikiId)], [
      1,
      [],
      [backup.body.objects[0].wikiId],
    ]);

    assert.equal((await server.admin('POST', '/admin/spaces/manual/raw/purge', { rawId: leak, withEntries: 'yes' })).status, 400);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/raw/purge', { path: 'ops/leak.md' })).status, 404);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/wiki/purge-revisions', { wikiId: entry, revs: [] })).status, 400);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/wiki/purge-revisions', { wikiId: entry, revs: [1], all: true })).status, 400);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/wiki/purge-revisions', { wikiId: entry })).status, 400);
    assert.equal((await server.admin('POST', '/admin/spaces/manual/wiki/restore', { wikiId: entry })).status, 409);
  });

  it('keeps entry text out of the access log and reports no unexpected errors', () => {
    const log = server.logs.join('\n');
    assert.doesNotMatch(log, /行程单/);
    assert.doesNotMatch(log, /差旅报销/);
    assert.match(log, /"route":"\/api\/v1\/spaces\/:spaceId\/compile\/apply"/);
    assert.deepEqual(server.errors, []);
  });
});
