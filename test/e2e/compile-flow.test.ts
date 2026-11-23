/**
 * The whole product path with the real server and the real CLI: two agents with different
 * rights, working only through `llmwiki` commands and the files those commands exchange.
 * The "model" here is a few lines that write a draft directory, which is all a model does.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { makeSandbox, run, type Run, type Sandbox } from '../../packages/cli/test/support.ts';
import { startTestServer, type TestServer } from '../../packages/server/test/support.ts';

const TRAVEL = `# 差旅报销规定

出差返回后三十天内提交报销申请，逾期不予受理。

## 住宿标准

| 城市级别 | 每晚上限 |
| --- | --- |
| 一线城市 | 600 元 |
| 其他城市 | 400 元 |
`;
const EXTRA = '# 差旅补充规定\n\n海外出差须提前十个工作日报总经理审批。\n';

interface Entry {
  meta: Record<string, unknown>;
  body: string;
}

describe('end to end: import, compile, query, maintain', () => {
  let server: TestServer;
  let writer: Sandbox;
  let reader: Sandbox;
  let url: string;
  let travelId: string;
  let wikiId: string;
  let round = 0;

  const cli = async (who: Sandbox, ...argv: string[]): Promise<Run & { json: any }> => {
    const result = await run(who, [...argv, '--json']);
    let json: unknown;
    try {
      json = JSON.parse(result.stdout || result.stderr);
    } catch {
      json = undefined;
    }
    return { ...result, json };
  };
  /** One compile round's working directory: a context the CLI wrote and a draft the "model" writes. */
  const workDir = (): { ctx: string; draft: string } => {
    round += 1;
    const base = writer.path('work', `round-${round}`);
    return { ctx: join(base, 'ctx'), draft: join(base, 'draft') };
  };
  const writeDraft = (dir: string, entries: Entry[], inputs: Record<string, unknown>): void => {
    entries.forEach((entry, index) => {
      const entryDir = join(dir, `${String(index + 1).padStart(2, '0')}-entry`);
      mkdirSync(entryDir, { recursive: true });
      writeFileSync(join(entryDir, 'meta.json'), JSON.stringify(entry.meta));
      writeFileSync(join(entryDir, 'body.md'), entry.body);
    });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'inputs.json'), JSON.stringify(inputs));
  };
  const login = async (who: Sandbox, token: string): Promise<void> => {
    const tokenFile = who.write('token.txt', `${token}\n`);
    const result = await run(who, ['login', '--url', url, '--token-file', tokenFile]);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token), 'the token is never echoed');
  };

  before(async () => {
    server = await startTestServer();
    url = `http://127.0.0.1:${server.server.port}`;
    await server.createSpace('manual');
    writer = makeSandbox();
    reader = makeSandbox();
    await login(writer, (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token);
    await login(reader, (await server.createAgent('claude-b', { space: 'manual', role: 'read' })).token.token);
  });

  after(async () => {
    writer.remove();
    reader.remove();
    await server.stop();
  });

  it('imports a directory and skips what has not changed', async () => {
    writer.write('docs/policy/travel.md', TRAVEL);
    writer.write('docs/policy/travel-extra.md', EXTRA);
    const first = await cli(writer, 'raw', 'import', writer.path('docs'));
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(first.json.summary, { total: 2, created: 2, updated: 0, skipped: 0, unchanged: 0, failed: 0 });
    travelId = first.json.files.find((file: { path: string }) => file.path === 'policy/travel.md').rawId;

    const again = await cli(writer, 'raw', 'import', writer.path('docs'));
    assert.equal(again.json.summary.unchanged, 2);
    assert.equal((await cli(writer, 'status')).json.counts.pendingRaws, 2);
  });

  it('compiles two sources into one entry through a context directory and a draft directory', async () => {
    const { ctx, draft } = workDir();
    const context = await cli(writer, 'compile', 'context', '--raw-path', 'policy/travel.md', '--raw-path', 'policy/travel-extra.md', '--out', ctx);
    assert.equal(context.code, 0, context.stderr);

    // What the model gets to read: an index, the rules, and one file per source.
    const index = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
    assert.equal(index.rulesVersion, 'default-v1');
    assert.match(readFileSync(join(ctx, 'rules.md'), 'utf8'), /草稿目录格式/);
    assert.deepEqual(readdirSync(join(ctx, 'raw')).sort(), index.raws.map((raw: { rawId: string }) => `${raw.rawId}.md`).sort());
    assert.equal(readFileSync(join(ctx, 'raw', `${travelId}.md`), 'utf8'), TRAVEL);

    // What the model writes: content only. No version, no request id, no manifest.
    const rawIds: string[] = index.raws.map((raw: { rawId: string }) => raw.rawId);
    writeDraft(
      draft,
      [
        {
          meta: { type: 'manual', title: '差旅报销', summary: '出差报销的时限、住宿标准和海外审批', aliases: ['出差报销'], addSources: rawIds },
          body: `## 步骤\n\n出差返回后三十天内提交报销申请，逾期不予受理。海外出差须提前十个工作日报总经理审批。\n\n## 住宿标准\n\n| 城市级别 | 每晚上限 |\n| --- | --- |\n| 一线城市 | 600 元 |\n| 其他城市 | 400 元 |\n\n${'报销时须附行程单、住宿发票与交通票据原件，票据抬头须为公司全称。'.repeat(12)}\n`,
        },
      ],
      Object.fromEntries(rawIds.map((rawId) => [rawId, { status: 'done' }])),
    );
    const draftText = readdirSync(draft, { recursive: true })
      .filter((name) => typeof name === 'string' && existsSync(join(draft, name)) && !name.endsWith('entry'))
      .map((name) => readFileSync(join(draft, name as string), 'utf8'))
      .join('\n');
    assert.doesNotMatch(draftText, /"(rev|stateSeq|requestId|manifest)"/);

    const applied = await cli(writer, 'compile', 'apply', '--context', ctx, '--draft', draft);
    assert.equal(applied.code, 0, applied.stderr);
    assert.equal(applied.json.objects[0].outcome, 'created');
    assert.equal(applied.json.objects[0].sources.length, 2);
    wikiId = applied.json.objects[0].wikiId;

    // A retry after a lost response: the same receipt, and still one revision.
    const retried = await cli(writer, 'compile', 'apply', '--context', ctx, '--draft', draft);
    assert.deepEqual(retried.json, applied.json);
    assert.deepEqual(applied.json.readBack.map((entry: { status: string }) => entry.status), ['verified']);
    // The stored receipt is the same thing, without the read-back that only a submission does.
    const { readBack: _readBack, ...receipt } = applied.json;
    assert.deepEqual((await cli(writer, 'compile', 'receipt', applied.json.requestId, '--context', ctx)).json, receipt);
    assert.equal((await cli(writer, 'wiki', 'get', wikiId)).json.rev, 1);
    assert.equal((await cli(writer, 'status')).json.counts.pendingRaws, 0);
  });

  it('lets a read-only agent find the entry, follow it to the source, and nothing more', async () => {
    const found = await cli(reader, 'query', '帮我查一下出差报销');
    assert.equal(found.code, 0, found.stderr);
    assert.equal(found.json.wikis[0].wikiId, wikiId);
    assert.deepEqual(
      found.json.wikis[0].sources.map((source: { path: string; citedRev: number; updated: boolean }) => [source.path, source.citedRev, source.updated]),
      [['policy/travel-extra.md', 1, false], ['policy/travel.md', 1, false]],
    );
    const source = await cli(reader, 'raw', 'get', '--path', 'policy/travel.md');
    assert.equal(source.json.body, TRAVEL);

    const denied = await cli(reader, 'compile', 'context', '--raw-id', travelId, '--out', reader.path('ctx'));
    assert.equal(denied.code, 1);
    assert.equal(denied.json.code, 'forbidden');
    assert.equal((await cli(reader, 'status')).json.code, 'forbidden');
    reader.write('mine/note.md', '# 私人笔记\n\n只读的 Agent 不能导入。\n');
    const imported = await cli(reader, 'raw', 'import', reader.path('mine'));
    assert.equal(imported.code, 1);
    assert.equal(imported.json.summary.failed, 1);
  });

  it('shows a changed source in the maintenance view and updates the entry from it', async () => {
    writer.write('docs/policy/travel.md', `${TRAVEL}\n## 餐补\n\n餐补每人每天一百元。\n`);
    const reimport = await cli(writer, 'raw', 'import', writer.path('docs'));
    assert.deepEqual([reimport.json.summary.updated, reimport.json.summary.unchanged], [1, 1]);

    const status = await cli(writer, 'status');
    assert.equal(status.json.counts.staleWikis, 1);
    assert.equal(status.json.staleWikis.items[0].wikiId, wikiId);
    assert.equal((await cli(reader, 'query', '出差报销')).json.wikis[0].sources.find((s: { path: string }) => s.path === 'policy/travel.md').updated, true);

    // The entry is named; its sources come along without being listed.
    const { ctx, draft } = workDir();
    assert.equal((await cli(writer, 'compile', 'context', '--wiki-id', wikiId, '--out', ctx)).code, 0);
    const index = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
    assert.equal(index.raws.length, 2);
    const candidate = readFileSync(join(ctx, index.candidates[0].file), 'utf8');
    const oldBody = candidate.slice(candidate.indexOf('## 步骤'));

    // A careless rewrite that drops most of the entry is refused; nothing is written.
    const inputs = Object.fromEntries(index.raws.map((raw: { rawId: string }) => [raw.rawId, { status: 'done' }]));
    const meta = { wikiId, type: 'manual', title: '差旅报销', summary: '出差报销的时限、住宿标准、餐补和海外审批', addSources: [travelId] };
    writeDraft(draft, [{ meta, body: '## 步骤\n\n三十天内提交报销；餐补每人每天一百元。\n' }], inputs);
    const refused = await cli(writer, 'compile', 'apply', '--context', ctx, '--draft', draft);
    assert.equal(refused.code, 1);
    assert.equal(refused.json.code, 'markdown_shrink_rejected');
    assert.equal((await cli(writer, 'wiki', 'get', wikiId)).json.rev, 1);

    // Merging into the existing text is accepted.
    writeDraft(draft, [{ meta, body: `${oldBody.trimEnd()}\n\n## 餐补\n\n餐补每人每天一百元。\n` }], inputs);
    const updated = await cli(writer, 'compile', 'apply', '--context', ctx, '--draft', draft);
    assert.equal(updated.code, 0, updated.stderr);
    assert.equal(updated.json.objects[0].outcome, 'updated');

    const wiki = await cli(reader, 'wiki', 'get', '差旅报销');
    assert.equal(wiki.json.rev, 2);
    // The alias given in the first round is still there although the update did not repeat it.
    assert.deepEqual(wiki.json.aliases, ['出差报销']);
    assert.deepEqual(
      wiki.json.sources.map((source: { path: string; citedRev: number; updated: boolean }) => [source.path, source.citedRev, source.updated]),
      [['policy/travel-extra.md', 1, false], ['policy/travel.md', 2, false]],
    );
    assert.deepEqual((await cli(writer, 'status')).json.counts, { pendingRaws: 0, staleWikis: 0, hiddenWikis: 0 });
  });

  it('refuses a submission prepared from a context that has gone stale', async () => {
    const { ctx, draft } = workDir();
    await cli(writer, 'compile', 'context', '--wiki-id', wikiId, '--out', ctx);
    writer.write('docs/policy/travel-extra.md', `${EXTRA}\n港澳台出差参照海外执行。\n`);
    await cli(writer, 'raw', 'import', writer.path('docs'));

    const index = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
    const candidate = readFileSync(join(ctx, index.candidates[0].file), 'utf8');
    writeDraft(
      draft,
      [{ meta: { wikiId, type: 'manual', title: '差旅报销', summary: '出差报销的时限和标准' }, body: `${candidate.slice(candidate.indexOf('## 步骤')).trimEnd()}\n\n补充一句。\n` }],
      Object.fromEntries(index.raws.map((raw: { rawId: string }) => [raw.rawId, { status: 'done' }])),
    );
    const stale = await cli(writer, 'compile', 'apply', '--context', ctx, '--draft', draft);
    assert.equal(stale.code, 1);
    assert.equal(stale.json.code, 'version_conflict');
    assert.equal(stale.json.retryable, false);
    assert.equal((await cli(writer, 'wiki', 'get', wikiId)).json.rev, 2);
  });

  it('hides the entry when a source is withdrawn and rebuilds it from what remains', async () => {
    const archived = await server.admin('POST', '/admin/spaces/manual/raw/archive', { path: 'policy/travel-extra.md' });
    assert.deepEqual(archived.body.hiddenWikis.map((wiki: { wikiId: string }) => wiki.wikiId), [wikiId]);
    assert.deepEqual((await cli(reader, 'query', '出差报销')).json.wikis, []);
    assert.equal((await cli(reader, 'wiki', 'get', wikiId)).json.code, 'not_found');

    const status = await cli(writer, 'status', '--kind', 'hidden_wikis');
    assert.equal(status.json.hiddenWikis.items[0].wikiId, wikiId);

    const { ctx, draft } = workDir();
    const context = await cli(writer, 'compile', 'context', '--rebuild-wiki', wikiId, '--out', ctx);
    assert.equal(context.code, 0, context.stderr);
    // Nothing in the rebuild context repeats the withdrawn source or the old entry text.
    const everything = readdirSync(ctx, { recursive: true })
      .map((name) => join(ctx, name as string))
      .filter((path) => existsSync(path) && !readdirSyncSafe(path))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    assert.doesNotMatch(everything, /总经理审批|港澳台/);
    const index = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
    assert.deepEqual(index.candidates, []);
    assert.equal(index.rebuild.wikiId, wikiId);

    writeDraft(
      draft,
      [
        {
          meta: { wikiId, type: 'manual', title: '差旅报销', summary: '出差报销的时限、住宿标准和餐补' },
          body: '## 步骤\n\n出差返回后三十天内提交报销申请，逾期不予受理。\n\n## 标准\n\n一线城市住宿每晚上限 600 元，其他城市 400 元；餐补每人每天一百元。\n',
        },
      ],
      Object.fromEntries(index.raws.map((raw: { rawId: string }) => [raw.rawId, { status: 'done' }])),
    );
    const rebuilt = await cli(writer, 'compile', 'apply', '--context', ctx, '--draft', draft);
    assert.equal(rebuilt.code, 0, rebuilt.stderr);
    assert.equal(rebuilt.json.objects[0].outcome, 'rebuilt');

    const wiki = await cli(reader, 'wiki', 'get', wikiId);
    assert.deepEqual(wiki.json.sources.map((source: { path: string }) => source.path), ['policy/travel.md']);
    assert.doesNotMatch(wiki.stdout, /总经理审批/);
    assert.equal((await cli(reader, 'query', '出差住宿上限')).json.wikis[0].wikiId, wikiId);
    assert.deepEqual(server.errors, []);
  });
});

function readdirSyncSafe(path: string): boolean {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}
