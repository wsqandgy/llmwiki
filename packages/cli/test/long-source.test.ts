import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { CompileContextResponse, CompileReceipt } from '@llmwiki/contracts';

import { RULES, SPACE_ID, TOKEN, makeSandbox, run, startFakeServer, type FakeHandler, type FakeServer, type Run, type Sandbox } from './support.ts';

const RAW_LONG = 'r_00000000000000aa';
const RAW_SHORT = 'r_00000000000000bb';
const WIKI_ID = 'w_00000000000000cc';

/** Small enough that a few short sections are a long source: one section fills a chunk, two do not fit. */
const LONG_SOURCE = { singleModeMaxTokens: 60, chunkTokenTarget: 40, requireChunkNotes: true };
/** In place of `longSource`: rules that do not have the setting at all, as a server from before it sends them. */
const ABSENT = Symbol('absent');

/** 29 estimated tokens. */
function section(title: string, fill: string): string {
  return `## ${title}\n\n${fill.repeat(100)}\n\n`;
}

// A title that would end an HTML comment early if it were copied into one as it is.
const TITLE_TEXT = 'Store handbook -- 2026 --> draft';
const TITLE = `# ${TITLE_TEXT}\n\n`;
const OPENING = section('Opening', 'a');
const CHECKOUT = section('Checkout', 'b');
const RETURNS = section('Returns', 'c');
const CLOSING = section('Closing', 'd');
const HANDBOOK = `${TITLE}${OPENING}${CHECKOUT}${RETURNS}${CLOSING}`;
/** How `HANDBOOK` is cut: the title goes with the first section, then one section each. */
const CHUNKS = [`${TITLE}${OPENING}`, CHECKOUT, RETURNS, CLOSING];
const MEMO = '# Memo\n\nThe till float is 500.\n';

const ENTRY = { type: 'manual', title: 'Store handbook', summary: 'How a store opens, takes payment, handles returns and closes', addSources: [RAW_LONG] };
const ENTRY_BODY = '## Steps\n\nOpen the tills, take payment, handle returns, close the store.\n';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function chunkName(index: number): string {
  return `chunk-000${index}.md`;
}

function noteHeader(index: number, total: number, text: string): string {
  return `<!-- llmwiki-source-chunk note ${index}/${total} rawId=${RAW_LONG} source_chunk_sha256:${sha256(text)} -->`;
}

function contextOf(body: string, rev = 1, longSource: unknown = LONG_SOURCE): CompileContextResponse {
  const { longSource: _default, ...config } = RULES;
  return {
    manifest: {
      spaceId: SPACE_ID,
      raws: [
        { rawId: RAW_LONG, rev, stateSeq: rev },
        { rawId: RAW_SHORT, rev: 1, stateSeq: 1 },
      ],
      wikis: [],
      rebuildWikiId: null,
      rulesVersion: 'default-v1',
    },
    rules: {
      version: 'default-v1',
      text: '# Compile rules\n',
      config: (longSource === ABSENT ? config : { ...config, longSource }) as CompileContextResponse['rules']['config'],
    },
    raws: [
      { rawId: RAW_LONG, path: 'ops/handbook.md', title: 'Store handbook', rev, bytes: Buffer.byteLength(body), body, builtWikis: [] },
      { rawId: RAW_SHORT, path: 'ops/memo.md', title: 'Memo', rev: 1, bytes: Buffer.byteLength(MEMO), body: MEMO, builtWikis: [] },
    ],
    candidates: [],
    rebuild: null,
    tags: [],
  };
}

interface IndexChunk {
  index: number;
  file: string;
  note: string;
  sha256: string;
  noteStatus: string;
}

describe('compile: a long source', () => {
  let sandbox: Sandbox;
  let server: FakeServer;
  /** What the server hands out; a test replaces it to let the source change. */
  let context: CompileContextResponse;
  let ctx: string;

  const handler: FakeHandler = (request) => {
    const space = `/api/v1/spaces/${SPACE_ID}`;
    if (request.pathname === '/api/v1/spaces') return { body: { spaces: [{ id: SPACE_ID, name: 'manual', role: 'write' }] } };
    if (request.pathname === `${space}/compile/context`) return { body: context };
    if (request.pathname === `${space}/compile/apply`) {
      const receipt: CompileReceipt = {
        requestId: request.json.requestId,
        spaceId: SPACE_ID,
        rulesVersion: 'default-v1',
        objects: [{ wikiId: WIKI_ID, slug: 'store-handbook', rev: 1, stateSeq: 1, outcome: 'created', sources: [{ rawId: RAW_LONG, rev: 1 }] }],
        inputs: request.json.inputs,
        processed: [],
        warnings: [],
        createdAt: '2026-01-01T00:05:00.000Z',
      };
      return { body: receipt };
    }
    if (request.pathname === `${space}/wiki/${WIKI_ID}`) return { body: { wikiId: WIKI_ID, slug: 'store-handbook', rev: 1, title: ENTRY.title, body: ENTRY_BODY.trim() } };
    return undefined;
  };

  /** Fetches the context into `ctx` and returns the long source as the index lists it. */
  async function fetchContext(...more: string[]): Promise<{ result: Run; mode: string; chunks: IndexChunk[] }> {
    const result = await run(sandbox, ['compile', 'context', '--raw-id', RAW_LONG, '--out', ctx, '--json', ...more]);
    assert.equal(result.code, 0, result.stderr);
    const raw = JSON.parse(result.stdout).context.raws[0];
    assert.deepEqual(raw, JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8')).raws[0]);
    return { result, mode: raw.mode, chunks: raw.chunks ?? [] };
  }

  const notesDir = (): string => join(ctx, 'notes', RAW_LONG);
  const notePath = (index: number): string => join(notesDir(), chunkName(index));
  const readNote = (index: number): string => readFileSync(notePath(index), 'utf8');
  /** What the model does: leaves the first line alone and writes under it. */
  const takeNote = (index: number, text: string): void => appendFileSync(notePath(index), text);
  const takeNotes = (...indexes: number[]): void => indexes.forEach((index) => takeNote(index, `Notes on chunk ${index} as first written: floats, limits, who signs.\n`));
  const listed = (dir: string): string[] => readdirSync(dir).sort();

  function writeDraft(inputs: unknown = { [RAW_LONG]: { status: 'done' }, [RAW_SHORT]: { status: 'no_output', reason: 'Repeats the handbook' } }): string {
    const dir = sandbox.path('draft');
    mkdirSync(join(dir, '01-handbook'), { recursive: true });
    writeFileSync(join(dir, '01-handbook', 'meta.json'), JSON.stringify(ENTRY));
    writeFileSync(join(dir, '01-handbook', 'body.md'), ENTRY_BODY);
    writeFileSync(join(dir, 'inputs.json'), JSON.stringify(inputs));
    return dir;
  }

  beforeEach(async () => {
    sandbox = makeSandbox();
    ctx = sandbox.path('ctx');
    context = contextOf(HANDBOOK);
    server = await startFakeServer(handler);
    sandbox.saveLogin({ url: server.url, token: TOKEN });
  });
  afterEach(async () => {
    await server.close();
    sandbox.remove();
  });

  describe('context', () => {
    it('lays the source out in chunks, each with a header, and a note file for each', async () => {
      context = contextOf(HANDBOOK, 3);
      const { chunks } = await fetchContext();

      assert.deepEqual(listed(ctx), ['candidates', 'context.json', 'notes', 'raw', 'rules.json', 'rules.md']);
      assert.deepEqual(listed(join(ctx, 'raw')), [RAW_LONG, `${RAW_LONG}.md`, `${RAW_SHORT}.md`]);
      assert.deepEqual(listed(join(ctx, 'raw', RAW_LONG)), [1, 2, 3, 4].map(chunkName));
      assert.deepEqual(listed(join(ctx, 'notes')), [RAW_LONG]);
      assert.deepEqual(listed(notesDir()), [1, 2, 3, 4].map(chunkName));
      // The whole source is there as before, whatever else is.
      assert.equal(readFileSync(join(ctx, 'raw', `${RAW_LONG}.md`), 'utf8'), HANDBOOK);

      const index = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
      assert.equal(index.formatVersion, 1);
      assert.deepEqual(index.raws, [
        {
          rawId: RAW_LONG,
          path: 'ops/handbook.md',
          title: 'Store handbook',
          rev: 3,
          bytes: 493,
          estimatedTokens: 124,
          mode: 'chunked',
          file: `raw/${RAW_LONG}.md`,
          chunks: CHUNKS.map((text, at) => ({
            index: at + 1,
            file: `raw/${RAW_LONG}/${chunkName(at + 1)}`,
            note: `notes/${RAW_LONG}/${chunkName(at + 1)}`,
            sha256: sha256(text),
            estimatedTokens: [38, 29, 29, 29][at],
            lines: [[1, 6], [7, 10], [11, 14], [15, 18]][at],
            // The title as the source has it; only the comment in the chunk file is made safe.
            headingPath: at === 0 ? [] : [TITLE_TEXT],
            sections: [
              [{ line: 1, title: TITLE_TEXT }, { line: 3, title: 'Opening' }],
              [{ line: 7, title: 'Checkout' }],
              [{ line: 11, title: 'Returns' }],
              [{ line: 15, title: 'Closing' }],
            ][at],
            noteStatus: 'new',
          })),
          builtWikis: [],
        },
        { rawId: RAW_SHORT, path: 'ops/memo.md', title: 'Memo', rev: 1, bytes: 31, estimatedTokens: 8, mode: 'single', file: `raw/${RAW_SHORT}.md`, builtWikis: [] },
      ]);
      assert.deepEqual(chunks, index.raws[0].chunks);

      const chunkFiles = [1, 2, 3, 4].map((number) => readFileSync(join(ctx, 'raw', RAW_LONG, chunkName(number)), 'utf8'));
      assert.equal(chunkFiles[0], `<!-- llmwiki-source-chunk 1/4 rawId=${RAW_LONG} rev=3 lines=1-6 source_chunk_sha256:${sha256(CHUNKS[0]!)} -->\n\n${CHUNKS[0]}`);
      assert.equal(
        chunkFiles[2],
        `<!-- llmwiki-source-chunk 3/4 rawId=${RAW_LONG} rev=3 lines=11-14 source_chunk_sha256:${sha256(RETURNS)} -->\n` +
          `<!-- llmwiki-source-chunk continues: Store handbook - 2026 -> draft -->\n\n${RETURNS}`,
      );
      // Without their headers the chunks are the source, to the byte.
      assert.equal(chunkFiles.map((file) => file.slice(file.indexOf('\n\n') + 2)).join(''), HANDBOOK);
      for (const file of chunkFiles) {
        const header = file.slice(0, file.indexOf('\n\n'));
        assert.ok(header.split('\n').every((line) => line.startsWith('<!-- llmwiki-source-chunk ') && line.endsWith(' -->') && line.indexOf('--', 4) === line.length - 3), header);
      }

      // A note is one line the CLI wrote and a blank line; the model writes under them.
      [1, 2, 3, 4].forEach((number) => assert.equal(readNote(number), `${noteHeader(number, 4, CHUNKS[number - 1]!)}\n\n`));
    });

    it('says what to do with a long source', async () => {
      const result = await run(sandbox, ['compile', 'context', '--raw-id', RAW_LONG, '--out', ctx]);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(
        result.stdout.includes(
          [
            '  Sources:     2',
            `    raw/${RAW_LONG}.md  ops/handbook.md@1  493 bytes`,
            `      long (about 124 tokens): laid out in 4 chunks, raw/${RAW_LONG}/chunk-0001.md to chunk-0004.md; notes go in notes/${RAW_LONG}/ (none written yet)`,
            `    raw/${RAW_SHORT}.md  ops/memo.md@1  31 bytes`,
            '  Candidates:  0',
          ].join('\n'),
        ),
        result.stdout,
      );
      assert.ok(
        result.stdout.endsWith(
          [
            'Read context.json and rules.md first. A source laid out in chunks is too long to take in at once:',
            'read its chunks in order and, after each one, write what it says under the first line of its note file. Then run:',
            `  llmwiki compile notes --context ${ctx}`,
            'until it passes. Only then write a draft directory from the notes, and run:',
            `  llmwiki compile apply --context ${ctx} --draft DRAFT_DIR`,
            '',
          ].join('\n'),
        ),
        result.stdout,
      );

      takeNotes(1, 2, 3);
      const again = await run(sandbox, ['compile', 'context', '--raw-id', RAW_LONG, '--out', ctx, '--force']);
      assert.match(again.stdout, new RegExp(`notes go in notes/${RAW_LONG}/ \\(3 of 4 kept from the earlier context\\)\\n`));
    });

    it('reads every source whole when the rules say nothing usable about long sources, or one chunk would hold it', async () => {
      const cases: unknown[] = [
        ABSENT,
        null,
        'chunked',
        { singleModeMaxTokens: 60 },
        { singleModeMaxTokens: '60', chunkTokenTarget: 40 },
        { singleModeMaxTokens: 60, chunkTokenTarget: 0 },
        // Not long by these rules.
        { singleModeMaxTokens: 124, chunkTokenTarget: 40 },
        // Long, but a chunk is as large as the source.
        { singleModeMaxTokens: 60, chunkTokenTarget: 124 },
      ];
      for (const [position, longSource] of cases.entries()) {
        context = contextOf(HANDBOOK, 1, longSource);
        ctx = sandbox.path(`ctx-${position}`);
        const { mode, chunks } = await fetchContext();
        assert.equal(mode, 'single', `case ${position}`);
        assert.deepEqual(chunks, []);
        assert.ok(!('chunks' in JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8')).raws[0]));
        assert.deepEqual(listed(ctx), ['candidates', 'context.json', 'raw', 'rules.json', 'rules.md']);
        assert.deepEqual(listed(join(ctx, 'raw')), [`${RAW_LONG}.md`, `${RAW_SHORT}.md`]);
      }
      context = contextOf(HANDBOOK, 1, { singleModeMaxTokens: 123, chunkTokenTarget: 123 });
      ctx = sandbox.path('ctx-two');
      assert.equal((await fetchContext()).chunks.length, 2);
    });

    it('keeps every note when the source has not changed', async () => {
      await fetchContext();
      takeNotes(1, 2, 3, 4);
      const before = [1, 2, 3, 4].map(readNote);

      const refused = await run(sandbox, ['compile', 'context', '--raw-id', RAW_LONG, '--out', ctx]);
      assert.match(refused.stderr, /\(dir_not_empty\)/);

      const { chunks } = await fetchContext('--force');
      assert.deepEqual(chunks.map((chunk) => chunk.noteStatus), ['reused', 'reused', 'reused', 'reused']);
      assert.deepEqual([1, 2, 3, 4].map(readNote), before);
      assert.deepEqual(listed(notesDir()), [1, 2, 3, 4].map(chunkName));
    });

    it('keeps the notes of unchanged chunks when one section was edited, and puts the other note aside', async () => {
      await fetchContext();
      takeNotes(1, 2, 3, 4);
      const before = [1, 2, 3, 4].map(readNote);

      const edited = section('Returns', 'e');
      context = contextOf(`${TITLE}${OPENING}${CHECKOUT}${edited}${CLOSING}`, 2);
      const { chunks } = await fetchContext('--force');
      assert.deepEqual(chunks.map((chunk) => chunk.noteStatus), ['reused', 'reused', 'new', 'reused']);
      assert.deepEqual([readNote(1), readNote(2), readNote(4)], [before[0], before[1], before[3]]);
      assert.equal(readNote(3), `${noteHeader(3, 4, edited)}\n\n`);
      // What was written about the old text is still there to read, under the checksum of that text.
      assert.deepEqual(listed(notesDir()), [chunkName(1), chunkName(2), chunkName(3), chunkName(4), 'previous']);
      assert.deepEqual(listed(join(notesDir(), 'previous')), [`${sha256(RETURNS).slice(0, 12)}.md`]);
      assert.equal(readFileSync(join(notesDir(), 'previous', `${sha256(RETURNS).slice(0, 12)}.md`), 'utf8'), before[2]);
      // The chunk file is the new text.
      assert.ok(readFileSync(join(ctx, 'raw', RAW_LONG, chunkName(3)), 'utf8').endsWith(`\n\n${edited}`));
    });

    it('lets a note follow its chunk to a new number, and loses nothing that was written', async () => {
      await fetchContext();
      // Chunk 3 is left as the stub it was created as.
      takeNotes(1, 2, 4);
      const before = [1, 2, 3, 4].map(readNote);
      const written = (index: number): string => before[index - 1]!.slice(before[index - 1]!.indexOf('\n') + 1);

      // A new first section: the title now goes with it, and every chunk after it moves down by one.
      const welcome = section('Welcome', 'w');
      context = contextOf(`${TITLE}${welcome}${OPENING}${CHECKOUT}${RETURNS}${CLOSING}`, 2);
      const moved = await fetchContext('--force');
      assert.deepEqual(moved.chunks.map((chunk) => chunk.noteStatus), ['new', 'new', 'reused', 'new', 'reused']);
      assert.equal(readNote(1), `${noteHeader(1, 5, `${TITLE}${welcome}`)}\n\n`);
      assert.equal(readNote(2), `${noteHeader(2, 5, OPENING)}\n\n`);
      // The same notes under a first line that says where the chunk is now.
      assert.equal(readNote(3), `${noteHeader(3, 5, CHECKOUT)}\n${written(2)}`);
      assert.equal(readNote(4), `${noteHeader(4, 5, RETURNS)}\n\n`);
      assert.equal(readNote(5), `${noteHeader(5, 5, CLOSING)}\n${written(4)}`);
      // The note on the old first chunk matches nothing now. The untouched stub is simply gone.
      const aside = `${sha256(CHUNKS[0]!).slice(0, 12)}.md`;
      assert.deepEqual(listed(join(notesDir(), 'previous')), [aside]);
      assert.equal(readFileSync(join(notesDir(), 'previous', aside), 'utf8'), before[0]);
      assert.deepEqual(listed(notesDir()), [...[1, 2, 3, 4, 5].map(chunkName), 'previous']);
      assert.deepEqual(listed(join(ctx, 'raw', RAW_LONG)), [1, 2, 3, 4, 5].map(chunkName));

      // Notes that cannot be matched: one written over its first line, one too short to count.
      writeFileSync(notePath(1), 'Written from scratch, first line and all.\n');
      takeNote(2, 'too short\n');
      const short = readNote(2);
      // Fewer chunks: the files of the chunks that are gone go too.
      context = contextOf(`${TITLE}${welcome}${OPENING}${CHECKOUT}`, 3);
      const shorter = await fetchContext('--force');
      assert.deepEqual(shorter.chunks.map((chunk) => chunk.noteStatus), ['new', 'new', 'reused']);
      assert.equal(readNote(1), `${noteHeader(1, 3, `${TITLE}${welcome}`)}\n\n`);
      assert.equal(readNote(2), `${noteHeader(2, 3, OPENING)}\n\n`);
      assert.equal(readNote(3), `${noteHeader(3, 3, CHECKOUT)}\n${written(2)}`);
      assert.deepEqual(listed(notesDir()), [chunkName(1), chunkName(2), chunkName(3), 'previous']);
      assert.deepEqual(listed(join(ctx, 'raw', RAW_LONG)), [1, 2, 3].map(chunkName));
      const previous = (name: string): string => readFileSync(join(notesDir(), 'previous', name), 'utf8');
      assert.deepEqual(listed(join(notesDir(), 'previous')), [aside, `${sha256(CLOSING).slice(0, 12)}.md`, `${sha256(OPENING).slice(0, 12)}.md`, 'unknown-1.md'].sort());
      assert.equal(previous('unknown-1.md'), 'Written from scratch, first line and all.\n');
      assert.equal(previous(`${sha256(OPENING).slice(0, 12)}.md`), short);
      assert.equal(previous(`${sha256(CLOSING).slice(0, 12)}.md`), `${noteHeader(5, 5, CLOSING)}\n${written(4)}`);
      assert.equal(previous(aside), before[0]);

      // A name under previous/ is never reused for other text, and the same text is not kept twice.
      for (const text of ['A second note that lost its first line.\n', 'A second note that lost its first line.\n', 'And a third.\n']) {
        writeFileSync(notePath(1), text);
        await fetchContext('--force');
      }
      assert.equal(previous('unknown-1.md'), 'Written from scratch, first line and all.\n');
      assert.equal(previous('unknown-2.md'), 'A second note that lost its first line.\n');
      assert.equal(previous('unknown-3.md'), 'And a third.\n');
      assert.equal(listed(join(notesDir(), 'previous')).length, 6);

      // No longer long: the chunks go, and the notes stay where they are.
      context = contextOf(MEMO, 4);
      assert.equal((await fetchContext('--force')).mode, 'single');
      assert.deepEqual(listed(join(ctx, 'raw')), [`${RAW_LONG}.md`, `${RAW_SHORT}.md`]);
      assert.equal(readNote(3), `${noteHeader(3, 3, CHECKOUT)}\n${written(2)}`);
    });

    it('leaves alone what it did not write, in the notes directory and next to the chunks', async () => {
      await fetchContext();
      takeNotes(1);
      sandbox.write(`ctx/notes/${RAW_LONG}/outline.md`, 'my own outline\n');
      sandbox.write(`ctx/notes/r_00000000000000zz/chunk-0001.md`, 'notes on a source of another context\n');
      sandbox.write(`ctx/raw/${RAW_LONG}/scratch.txt`, 'mine\n');
      sandbox.write('ctx/raw/r_00000000000000zz/chunk-0001.md', 'a chunk of another context\n');
      sandbox.write('ctx/raw/r_00000000000000zz/chunk-0002.md', 'and another\n');
      sandbox.write('ctx/raw/r_00000000000000yy/chunk-0001.md', 'a chunk of a third context\n');
      sandbox.write('ctx/raw/r_00000000000000yy/mine.txt', 'mine\n');

      const { chunks } = await fetchContext('--force');
      assert.deepEqual(chunks.map((chunk) => chunk.noteStatus), ['reused', 'new', 'new', 'new']);
      assert.deepEqual(listed(notesDir()), [...[1, 2, 3, 4].map(chunkName), 'outline.md']);
      assert.equal(readFileSync(join(ctx, 'notes', 'r_00000000000000zz', 'chunk-0001.md'), 'utf8'), 'notes on a source of another context\n');
      // Chunk files are the CLI's own, of whichever context; a directory that held nothing else goes with them.
      assert.deepEqual(listed(join(ctx, 'raw')), [RAW_LONG, `${RAW_LONG}.md`, `${RAW_SHORT}.md`, 'r_00000000000000yy']);
      assert.deepEqual(listed(join(ctx, 'raw', RAW_LONG)), [...[1, 2, 3, 4].map(chunkName), 'scratch.txt']);
      assert.deepEqual(listed(join(ctx, 'raw', 'r_00000000000000yy')), ['mine.txt']);
    });

    it('changes nothing when a note that has to be put aside cannot be', async () => {
      await fetchContext();
      takeNotes(1, 2, 3, 4);
      const index = readFileSync(join(ctx, 'context.json'), 'utf8');
      const before = [1, 2, 3, 4].map(readNote);
      writeFileSync(join(notesDir(), 'previous'), 'a file where the directory for notes put aside would go\n');

      context = contextOf(`${TITLE}${OPENING}${CHECKOUT}${section('Returns', 'e')}${CLOSING}`, 2);
      const result = await run(sandbox, ['compile', 'context', '--raw-id', RAW_LONG, '--out', ctx, '--force']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /^error: cannot read the notes in .* \(file_error\)\n/);
      // Found out before anything was written: the context is the one that was there.
      assert.equal(readFileSync(join(ctx, 'context.json'), 'utf8'), index);
      assert.deepEqual([1, 2, 3, 4].map(readNote), before);
      assert.ok(readFileSync(join(ctx, 'raw', RAW_LONG, chunkName(3)), 'utf8').endsWith(`\n\n${RETURNS}`));
    });

    it('picks up the notes of a run that died while putting them in place', async () => {
      await fetchContext();
      takeNotes(1, 2, 3, 4);
      const before = [1, 2, 3, 4].map(readNote);
      // As after a crash between writing the notes under their temporary names and moving them:
      // one note exists only under its temporary name, another under both.
      renameSync(notePath(2), `${notePath(2)}.new`);
      writeFileSync(`${notePath(3)}.new`, before[2]!);
      rmSync(join(ctx, 'context.json'));

      const { chunks } = await fetchContext('--force');
      assert.deepEqual(chunks.map((chunk) => chunk.noteStatus), ['reused', 'reused', 'reused', 'reused']);
      assert.deepEqual([1, 2, 3, 4].map(readNote), before);
      assert.deepEqual(listed(notesDir()), [1, 2, 3, 4].map(chunkName));
    });
  });

  describe('notes', () => {
    it('says which chunks still need a note, and passes once every one is written', async () => {
      await fetchContext();
      const check = (...more: string[]): Promise<Run> => run(sandbox, ['compile', 'notes', '--context', ctx, ...more]);
      const requests = server.requests.length;

      const untouched = await check();
      assert.equal(untouched.code, 1);
      assert.equal(untouched.stdout, '');
      assert.equal(
        untouched.stderr,
        [
          `error: 4 of 4 chunk notes in ${ctx} are not written (notes_incomplete)`,
          '  ops/handbook.md@1: 0 of 4 chunk notes written',
          ...[1, 2, 3, 4].map(
            (number) =>
              `    notes/${RAW_LONG}/${chunkName(number)}: has no notes yet. Read raw/${RAW_LONG}/${chunkName(number)} and write what it says under the first line`,
          ),
          `  Write the notes listed, then run "llmwiki compile notes --context ${ctx}" again. Write the draft only when it passes.`,
          '',
        ].join('\n'),
      );

      takeNotes(1);
      // Twenty characters that are not white space make a note; nineteen do not.
      takeNote(2, `${'x'.repeat(19)}  \n\n`);
      rmSync(notePath(3));
      writeFileSync(notePath(4), `Closing: the till is counted and the float of 500 goes back into the safe.\n`);
      const mixed = await check();
      assert.equal(mixed.code, 1);
      assert.equal(
        mixed.stderr,
        [
          `error: 3 of 4 chunk notes in ${ctx} are not written (notes_incomplete)`,
          '  ops/handbook.md@1: 1 of 4 chunk notes written',
          `    notes/${RAW_LONG}/chunk-0002.md: has no notes yet. Read raw/${RAW_LONG}/chunk-0002.md and write what it says under the first line`,
          `    notes/${RAW_LONG}/chunk-0003.md: is missing. Fetch the context again into the same directory with --force: that writes it again and keeps the notes already written`,
          `    notes/${RAW_LONG}/chunk-0004.md: does not start with the line the CLI wrote for this chunk. Put that line back as the first line, unchanged, with the notes under it: ${noteHeader(4, 4, CLOSING)}`,
          `  Write the notes listed, then run "llmwiki compile notes --context ${ctx}" again. Write the draft only when it passes.`,
          '',
        ].join('\n'),
      );

      const asJson = await check('--json');
      assert.equal(asJson.code, 1);
      assert.equal(asJson.stdout, '');
      const error = JSON.parse(asJson.stderr);
      assert.deepEqual([error.code, error.retryable], ['notes_incomplete', false]);
      assert.deepEqual(
        error.details.problems.map((problem: Record<string, unknown>) => [problem['rawId'], problem['path'], problem['chunk'], problem['file'], problem['status']]),
        [
          [RAW_LONG, 'ops/handbook.md', 2, `notes/${RAW_LONG}/chunk-0002.md`, 'empty'],
          [RAW_LONG, 'ops/handbook.md', 3, `notes/${RAW_LONG}/chunk-0003.md`, 'missing'],
          [RAW_LONG, 'ops/handbook.md', 4, `notes/${RAW_LONG}/chunk-0004.md`, 'stale'],
        ],
      );
      assert.match(error.details.problems[0].message, /^has no notes yet\./);

      // A first line for another text, or for another chunk, is not this chunk's line either.
      writeFileSync(notePath(3), `${noteHeader(3, 4, 'some other text')}\n\nNotes on a text this chunk no longer is.\n`);
      writeFileSync(notePath(4), `${noteHeader(3, 4, CLOSING)}\n\nNotes under the line of a different chunk number.\n`);
      assert.deepEqual(
        JSON.parse((await check('--json')).stderr).details.problems.map((problem: { chunk: number; status: string }) => [problem.chunk, problem.status]),
        [[2, 'empty'], [3, 'stale'], [4, 'stale']],
      );

      takeNote(2, 'x');
      // Following the advice for a stale note: the line goes back, the notes stay under it. An editor's CRLF is not a change.
      writeFileSync(notePath(3), `${noteHeader(3, 4, RETURNS)}\r\n\r\nReturns within 15 days with the receipt.\r\n`);
      writeFileSync(notePath(4), `${noteHeader(4, 4, CLOSING)}\nClosing: the till is counted and the float goes back into the safe.`);
      const done = await check();
      assert.equal(done.code, 0, done.stderr);
      assert.equal(
        done.stdout,
        [
          'ops/handbook.md@1: 4 of 4 chunk notes written',
          'Every chunk has its note. Write the draft from the notes, going back to a chunk where a detail is needed, then run:',
          `  llmwiki compile apply --context ${ctx} --draft DRAFT_DIR`,
          '',
        ].join('\n'),
      );
      assert.deepEqual(JSON.parse((await check('--json')).stdout), {
        complete: true,
        sources: [
          {
            rawId: RAW_LONG,
            path: 'ops/handbook.md',
            rev: 1,
            chunks: [1, 2, 3, 4].map((number) => ({ index: number, note: `notes/${RAW_LONG}/${chunkName(number)}`, status: 'ok' })),
          },
        ],
      });
      assert.equal(server.requests.length, requests, 'checking notes never asks the server');
    });

    it('has nothing to check when no source is laid out in chunks', async () => {
      context = contextOf(MEMO);
      await fetchContext();
      const result = await run(sandbox, ['compile', 'notes', '--context', ctx]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, 'No source of this context is laid out in chunks, so there are no notes to write.\n');
      assert.deepEqual(JSON.parse((await run(sandbox, ['compile', 'notes', '--context', ctx, '--json'])).stdout), { complete: true, sources: [] });

      const usage = await run(sandbox, ['compile', 'notes']);
      assert.equal(usage.code, 2);
      assert.match(usage.stderr, /--context DIR is required/);
      const noContext = await run(sandbox, ['compile', 'notes', '--context', sandbox.path('nowhere')]);
      assert.equal(noContext.code, 1);
      assert.match(noContext.stderr, /\(context_invalid\)/);
      // The space is the context's own; naming it is allowed, naming another is a mistake worth stopping for.
      assert.equal((await run(sandbox, ['compile', 'notes', '--context', ctx, '--space', 'manual'])).code, 0);
      assert.equal((await run(sandbox, ['compile', 'notes', '--context', ctx, '--space', SPACE_ID])).code, 0);
      const elsewhere = await run(sandbox, ['compile', 'notes', '--context', ctx, '--space', 'handbook']);
      assert.equal(elsewhere.code, 1);
      assert.match(elsewhere.stderr, /--space names "handbook", but the context in .+ was fetched from the space "manual" \(s_0000000000000001\) \(space_mismatch\)/);
    });
  });

  describe('apply', () => {
    const applyCalls = (): number => server.calls().filter((call) => call.pathname.endsWith('/compile/apply')).length;

    it('sends nothing until every chunk of a long source has its note', async () => {
      await fetchContext();
      const draft = writeDraft();
      const apply = (...more: string[]): Promise<Run> => run(sandbox, ['compile', 'apply', '--context', ctx, '--draft', draft, ...more]);
      const requests = server.requests.length;

      takeNotes(1, 2, 3);
      const refused = await apply();
      assert.equal(refused.code, 1);
      assert.equal(refused.stdout, '');
      assert.equal(
        refused.stderr,
        [
          `error: 1 of 4 chunk notes in ${ctx} is not written; nothing was sent (notes_incomplete)`,
          '  ops/handbook.md@1: 3 of 4 chunk notes written',
          `    notes/${RAW_LONG}/chunk-0004.md: has no notes yet. Read raw/${RAW_LONG}/chunk-0004.md and write what it says under the first line`,
          '  A long source is read chunk by chunk, with a note for each, before a draft is written from it. ' +
            `Write the notes listed, check them with "llmwiki compile notes --context ${ctx}", then apply again.`,
          '',
        ].join('\n'),
      );
      const asJson = await apply('--json');
      assert.equal(asJson.code, 1);
      const error = JSON.parse(asJson.stderr);
      assert.equal(error.code, 'notes_incomplete');
      assert.deepEqual(error.details.problems.map((problem: { file: string; status: string }) => [problem.file, problem.status]), [[`notes/${RAW_LONG}/chunk-0004.md`, 'empty']]);

      // However the source is marked: it cannot be judged from its first chunks either.
      for (const status of [{ status: 'partial' }, { status: 'no_output', reason: 'Nothing lasting in it' }]) {
        writeDraft({ [RAW_LONG]: status, [RAW_SHORT]: { status: 'done' } });
        assert.match((await apply()).stderr, /\(notes_incomplete\)/);
      }
      assert.equal(server.requests.length, requests, 'nothing was sent, not even a version check');

      // A draft with problems of its own hears about those first.
      writeFileSync(join(draft, 'inputs.json'), '{}');
      assert.match((await apply()).stderr, /\(draft_invalid\)/);

      writeDraft();
      takeNotes(4);
      const applied = await apply();
      assert.equal(applied.code, 0, applied.stderr);
      assert.match(applied.stdout, /\nRead back: 1 of 1 entry matches what was sent\.\n$/);
      assert.equal(applyCalls(), 1);
    });

    it('does not ask for notes when the rules do not require them', async () => {
      context = contextOf(HANDBOOK, 1, { ...LONG_SOURCE, requireChunkNotes: false });
      const { chunks } = await fetchContext();
      assert.equal(chunks.length, 4);
      assert.ok(existsSync(notePath(1)));
      const applied = await run(sandbox, ['compile', 'apply', '--context', ctx, '--draft', writeDraft()]);
      assert.equal(applied.code, 0, applied.stderr);
      assert.equal(applyCalls(), 1);
      // Asked directly, the notes are still what they are.
      assert.equal((await run(sandbox, ['compile', 'notes', '--context', ctx])).code, 1);
    });
  });
});
