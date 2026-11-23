/**
 * A long source from import to entry, with the real server and the real CLI: laid out in
 * chunks, read with a note per chunk, compiled only once every note is written, read back
 * after the write, and fetched again without losing the notes.
 *
 * The thresholds are lowered through the admin API, so a page of text counts as long.
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { makeSandbox, run, type Run, type Sandbox } from '../../packages/cli/test/support.ts';
import { startTestServer, type TestServer } from '../../packages/server/test/support.ts';

const RULES_VERSION = 'long-source-e2e-v1';

const SECTIONS: ReadonlyArray<readonly [string, string]> = [
  [
    '开店准备',
    '店长每天 08:30 前到店，开门前检查 12 个货架的陈列和价签，缺货的排面要在 09:00 营业前补齐。备用金固定为 500 元，由店长和当班收银员两人当面清点后放入收银机。清点结果记在交接本上，双方签字，差额超过 10 元要当场报告区域经理。',
  ],
  [
    '收银规则',
    '单笔金额超过 2000 元的交易需要店长到场复核后才能收款。每天闭店后做日结，实收与系统金额的差额超过 50 元时，收银员要在日结单上写明原因。收银小票的存根联按日期装订，在门店保存 90 天，到期后交回财务部统一销毁。',
  ],
  [
    '退换货',
    '顾客在购买后 15 天内凭小票可以退货，超过 15 天但在 30 天内的只能换货。折扣低于 70% 的特价商品只换不退，食品类商品拆封后不退不换。退款在 48 小时内按原支付方式返回，现金退款超过 300 元时需要店长签字。',
  ],
  [
    '库存盘点',
    '每月 25 日闭店后做一次全盘，平时每周抽盘，抽盘比例不低于 20%。盘点差异率超过 1.5% 的品类要在三天内复盘，并把原因写进盘点报告。盘点表由店长签字后扫描上传，纸质件在门店保存 36 个月。',
  ],
  [
    '闭店流程',
    '每天 22:00 停止收银，广播提醒顾客后 22:15 关闭入口。收银机内的现金超过 3000 元时，当日必须存入银行，存款回单贴在日结单背面。离店前由两人一起检查电源、冷柜和门窗，并在闭店检查表上签字。',
  ],
];

function handbook(sections: ReadonlyArray<readonly [string, string]> = SECTIONS): string {
  return `# 门店运营手册\n\n${sections.map(([title, text]) => `## ${title}\n\n${text}\n`).join('\n')}`;
}

interface Chunk {
  index: number;
  file: string;
  note: string;
  sha256: string;
  noteStatus: string;
}

describe('end to end: a long source is read in chunks, with notes', () => {
  let server: TestServer;
  let writer: Sandbox;
  let rawId: string;
  let wikiId: string;
  let ctx: string;
  let draft: string;
  let chunks: Chunk[];

  const cli = async (...argv: string[]): Promise<Run & { json: any }> => {
    const result = await run(writer, [...argv, '--json']);
    let json: unknown;
    try {
      json = JSON.parse(result.stdout || result.stderr);
    } catch {
      json = undefined;
    }
    return { ...result, json };
  };
  /** Fetches the context of the handbook into `ctx` and returns how the index lays the handbook out. */
  const fetchContext = async (...more: string[]): Promise<{ mode: string; chunks: Chunk[] }> => {
    const result = await cli('compile', 'context', '--raw-path', 'ops/handbook.md', '--out', ctx, ...more);
    assert.equal(result.code, 0, result.stderr);
    const raw = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8')).raws[0];
    return { mode: raw.mode, chunks: raw.chunks ?? [] };
  };
  /** A chunk as the model reads it: without the lines the CLI put in front. */
  const chunkText = (chunk: Chunk): string => {
    const file = readFileSync(join(ctx, chunk.file), 'utf8');
    return file.slice(file.indexOf('\n\n') + 2);
  };
  /** The "model" reading a chunk: it keeps the headings and every line with a figure in it. */
  const takeNote = (chunk: Chunk): void => {
    const kept = chunkText(chunk)
      .split('\n')
      .filter((line) => line.startsWith('#') || /\d/.test(line));
    appendFileSync(join(ctx, chunk.note), `本块要点：\n\n${kept.map((line) => `- ${line}`).join('\n')}\n`);
  };

  before(async () => {
    server = await startTestServer();
    await server.createSpace('manual');
    writer = makeSandbox();
    const tokenFile = writer.write('token.txt', `${(await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token}\n`);
    const login = await run(writer, ['login', '--url', `http://127.0.0.1:${server.server.port}`, '--token-file', tokenFile]);
    assert.equal(login.code, 0, login.stderr);
    ctx = writer.path('work', 'ctx');
    draft = writer.path('work', 'draft');
  });

  after(async () => {
    writer.remove();
    await server.stop();
  });

  it('lowers the thresholds for long sources through the admin API', async () => {
    const current = await server.admin('GET', '/admin/rules');
    assert.equal(current.status, 200, current.text);
    assert.deepEqual(current.body.config.longSource, { singleModeMaxTokens: 24000, chunkTokenTarget: 12000, requireChunkNotes: true });

    // Only what is named changes; the rest of the configuration keeps its built-in value.
    const replaced = await server.admin('PUT', '/admin/rules', {
      version: RULES_VERSION,
      text: current.body.text,
      config: { longSource: { singleModeMaxTokens: 400, chunkTokenTarget: 200 } },
    });
    assert.equal(replaced.status, 200, replaced.text);
    assert.deepEqual(replaced.body.config.longSource, { singleModeMaxTokens: 400, chunkTokenTarget: 200, requireChunkNotes: true });
    assert.deepEqual(replaced.body.config.draft, current.body.config.draft);
  });

  it('lays a source over the threshold out in chunks, with a note file for each', async () => {
    writer.write('docs/ops/handbook.md', handbook());
    const imported = await cli('raw', 'import', writer.path('docs'));
    assert.equal(imported.code, 0, imported.stderr);
    rawId = imported.json.files[0].rawId;

    const layout = await fetchContext();
    chunks = layout.chunks;
    const index = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
    assert.equal(index.rulesVersion, RULES_VERSION);
    assert.ok(index.raws[0].estimatedTokens > 400, `${index.raws[0].estimatedTokens} tokens`);
    assert.equal(layout.mode, 'chunked');
    assert.ok(chunks.length >= 3, `${chunks.length} chunks`);
    assert.deepEqual(chunks.map((chunk) => chunk.index), chunks.map((_, at) => at + 1));
    assert.ok(chunks.every((chunk) => chunk.noteStatus === 'new'));

    // The whole source as before, and the same text again in parts.
    assert.equal(readFileSync(join(ctx, 'raw', `${rawId}.md`), 'utf8'), handbook());
    assert.equal(chunks.map(chunkText).join(''), handbook());
    assert.deepEqual(readdirSync(join(ctx, 'raw', rawId)).sort(), chunks.map((chunk) => chunk.file.split('/').pop()));
    for (const chunk of chunks) {
      const header = new RegExp(`^<!-- llmwiki-source-chunk ${chunk.index}/${chunks.length} rawId=${rawId} rev=1 lines=\\d+-\\d+ source_chunk_sha256:${chunk.sha256} -->\\n`);
      assert.match(readFileSync(join(ctx, chunk.file), 'utf8'), header);
      assert.equal(readFileSync(join(ctx, chunk.note), 'utf8'), `<!-- llmwiki-source-chunk note ${chunk.index}/${chunks.length} rawId=${rawId} source_chunk_sha256:${chunk.sha256} -->\n\n`);
    }
  });

  it('refuses to submit a draft while the notes are untouched, and writes nothing', async () => {
    // A draft that would be accepted: every section of the source under its own heading, with its figures.
    mkdirSync(join(draft, '01-门店运营手册'), { recursive: true });
    writeFileSync(
      join(draft, '01-门店运营手册', 'meta.json'),
      JSON.stringify({ type: 'manual', title: '门店运营手册', summary: '门店开店、收银、退换货、盘点和闭店的做法与限额', addSources: [rawId] }),
    );
    writeFileSync(join(draft, '01-门店运营手册', 'body.md'), SECTIONS.map(([title, text]) => `## ${title}\n\n${text}\n`).join('\n'));
    writeFileSync(join(draft, 'inputs.json'), JSON.stringify({ [rawId]: { status: 'done' } }));

    const refused = await cli('compile', 'apply', '--context', ctx, '--draft', draft);
    assert.equal(refused.code, 1);
    assert.equal(refused.json.code, 'notes_incomplete');
    assert.match(refused.json.message, /nothing was sent/);
    assert.deepEqual(
      refused.json.details.problems.map((problem: { file: string; status: string }) => [problem.file, problem.status]),
      chunks.map((chunk) => [chunk.note, 'empty']),
    );
    assert.deepEqual((await cli('wiki', 'list')).json.items, []);
    assert.equal((await cli('status')).json.counts.pendingRaws, 1);

    const notes = await cli('compile', 'notes', '--context', ctx);
    assert.equal(notes.code, 1);
    assert.equal(notes.json.code, 'notes_incomplete');
    assert.equal(notes.json.details.problems.length, chunks.length);
  });

  it('accepts the draft once every chunk has its note, and reads the entry back', async () => {
    // All but the last: still not enough.
    chunks.slice(0, -1).forEach(takeNote);
    const partly = await cli('compile', 'notes', '--context', ctx);
    assert.equal(partly.code, 1);
    assert.deepEqual(partly.json.details.problems.map((problem: { chunk: number }) => problem.chunk), [chunks.length]);

    takeNote(chunks.at(-1)!);
    const notes = await cli('compile', 'notes', '--context', ctx);
    assert.equal(notes.code, 0, notes.stderr);
    assert.equal(notes.json.complete, true);

    const applied = await cli('compile', 'apply', '--context', ctx, '--draft', draft);
    assert.equal(applied.code, 0, applied.stderr);
    assert.equal(applied.json.objects.length, 1);
    assert.equal(applied.json.objects[0].outcome, 'created');
    wikiId = applied.json.objects[0].wikiId;
    // Every section and figure of the source is in the entry: the server has nothing to remark on.
    assert.deepEqual(applied.json.warnings, []);
    assert.deepEqual(applied.json.processed.map((raw: { rawId: string }) => raw.rawId), [rawId]);
    // Stored as sent, and the first thing a search for its title returns.
    assert.deepEqual(applied.json.readBack, [{ wikiId, slug: applied.json.objects[0].slug, status: 'verified', searchRank: 1 }]);

    // Applying the same draft again writes nothing new, and what is stored is still what was sent.
    const again = await run(writer, ['compile', 'apply', '--context', ctx, '--draft', draft]);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /\nRead back: 1 of 1 entry matches what was sent\.\nSearched for by title: 1 of 1 found\.\n$/);

    const wiki = await cli('wiki', 'get', wikiId);
    assert.equal(wiki.json.rev, 1);
    for (const [title] of SECTIONS) assert.ok(wiki.json.body.includes(`## ${title}`), title);
    assert.equal((await cli('status')).json.counts.pendingRaws, 0);
  });

  it('keeps every note when the context is fetched again into the same directory', async () => {
    const before = chunks.map((chunk) => readFileSync(join(ctx, chunk.note), 'utf8'));
    const refused = await cli('compile', 'context', '--raw-path', 'ops/handbook.md', '--out', ctx);
    assert.equal(refused.json.code, 'dir_not_empty');

    const layout = await fetchContext('--force');
    assert.deepEqual(layout.chunks.map((chunk) => [chunk.sha256, chunk.noteStatus]), chunks.map((chunk) => [chunk.sha256, 'reused']));
    assert.deepEqual(layout.chunks.map((chunk) => readFileSync(join(ctx, chunk.note), 'utf8')), before);
    assert.equal((await cli('compile', 'notes', '--context', ctx)).code, 0);
  });

  it('asks for a new note only where the source changed', async () => {
    const edited = SECTIONS.map(([title, text]): [string, string] => [title, title === '退换货' ? text.replace('48 小时', '72 小时') : text]);
    writer.write('docs/ops/handbook.md', handbook(edited));
    assert.equal((await cli('raw', 'import', writer.path('docs'))).json.summary.updated, 1);

    const layout = await fetchContext('--force');
    const changed = layout.chunks.filter((chunk) => chunk.noteStatus === 'new');
    assert.equal(layout.chunks.length, chunks.length);
    assert.equal(changed.length, 1);
    assert.ok(chunkText(changed[0]!).includes('72 小时'));
    assert.ok(layout.chunks.every((chunk) => chunk.noteStatus === 'reused' || chunk === changed[0]));

    // The note on the text as it was is put aside, not thrown away.
    const old = chunks[changed[0]!.index - 1]!;
    const aside = join(ctx, 'notes', rawId, 'previous', `${old.sha256.slice(0, 12)}.md`);
    assert.ok(existsSync(aside));
    assert.match(readFileSync(aside, 'utf8'), /48 小时/);

    const notes = await cli('compile', 'notes', '--context', ctx);
    assert.equal(notes.code, 1);
    assert.deepEqual(notes.json.details.problems.map((problem: { chunk: number; status: string }) => [problem.chunk, problem.status]), [[changed[0]!.index, 'empty']]);
    assert.deepEqual(server.errors, []);
  });
});
