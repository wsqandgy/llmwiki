import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { canonicalJson, type CompileApplyRequest, type CompileContextResponse, type CompileReceipt } from '@llmwiki/contracts';

import { renderReceipt } from '../src/commands/compile.ts';
import { estimateTokens } from '../src/compile/chunks.ts';
import {
  RULES,
  SPACE_ID,
  TOKEN,
  failure,
  makeSandbox,
  run,
  startFakeServer,
  type FakeHandler,
  type FakeReply,
  type FakeServer,
  type Recorded,
  type Sandbox,
} from './support.ts';

const RAW_A = 'r_000000000000000a';
const RAW_B = 'r_000000000000000b';
const WIKI_FULL = 'w_0000000000000001';
const WIKI_BRIEF = 'w_0000000000000002';
const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');

const TRAVEL_BODY = '# 差旅报销规定\n\n员工出差需在返回后 30 天内提交报销申请。\n\n```json\n{"not": "metadata"}\n```\n\nno trailing newline';
const INVOICE_BODY = '# 发票规范\n\n发票抬头须为公司全称。\n';
const CANDIDATE_BODY = '# 差旅报销\n\n提交材料包括行程单和票据，见 [[发票规范]]。\n';

const CONTEXT: CompileContextResponse = {
  manifest: {
    spaceId: SPACE_ID,
    raws: [
      { rawId: RAW_A, rev: 2, stateSeq: 3 },
      { rawId: RAW_B, rev: 1, stateSeq: 1 },
    ],
    wikis: [
      { wikiId: WIKI_FULL, rev: 4, stateSeq: 5 },
      { wikiId: WIKI_BRIEF, rev: 1, stateSeq: 1 },
    ],
    rebuildWikiId: null,
    rulesVersion: 'default-v1',
  },
  rules: { version: 'default-v1', text: '# Compile rules\n\nWrite one entry per topic.\n', config: RULES },
  raws: [
    {
      rawId: RAW_A,
      path: 'policy/travel.md',
      title: '差旅报销规定',
      rev: 2,
      bytes: Buffer.byteLength(TRAVEL_BODY),
      body: TRAVEL_BODY,
      builtWikis: [{ wikiId: WIKI_FULL, slug: '差旅报销', type: 'manual', title: '差旅报销' }],
    },
    { rawId: RAW_B, path: 'policy/invoice.md', title: '发票规范', rev: 1, bytes: Buffer.byteLength(INVOICE_BODY), body: INVOICE_BODY, builtWikis: [] },
  ],
  candidates: [
    {
      wikiId: WIKI_FULL,
      slug: '差旅报销',
      rev: 4,
      type: 'manual',
      entityType: null,
      title: '差旅报销',
      aliases: ['出差报销'],
      summary: '出差报销要交哪些材料、怎样提交',
      evidence: null,
      judgment: null,
      sources: [{ rawId: RAW_A, path: 'policy/travel.md', rev: 1 }],
      related: ['发票规范'],
      relations: [{ type: 'depends_on', target: '住宿标准', sources: [RAW_A] }],
      tags: ['制度/财务'],
      body: CANDIDATE_BODY,
      reason: 'cites_source',
    },
    {
      wikiId: WIKI_BRIEF,
      slug: 'petty-cash',
      rev: 1,
      type: 'concept',
      entityType: null,
      title: 'Petty cash',
      aliases: [],
      summary: 'What the petty cash float is for',
      evidence: null,
      judgment: null,
      sources: [{ rawId: RAW_B, path: 'policy/invoice.md', rev: 1 }],
      related: [],
      relations: [],
      tags: [],
      body: null,
      reason: 'body_match',
    },
  ],
  rebuild: null,
  tags: [
    { tag: '制度/财务', wikis: 3, raws: 1 },
    { tag: '常用', wikis: 1, raws: 0 },
  ],
};

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function receiptFor(requestId: string): CompileReceipt {
  return {
    requestId,
    spaceId: SPACE_ID,
    rulesVersion: 'default-v1',
    objects: [
      { wikiId: 'w_00000000000000aa', slug: '差旅报销-海外', rev: 1, stateSeq: 1, outcome: 'created', sources: [{ rawId: RAW_A, rev: 2 }] },
      {
        wikiId: WIKI_FULL,
        slug: '差旅报销',
        rev: 5,
        stateSeq: 6,
        outcome: 'updated',
        sources: [
          { rawId: RAW_A, rev: 2 },
          { rawId: RAW_B, rev: 1 },
        ],
        droppedRelated: ['备用金'],
      },
    ],
    inputs: [
      { rawId: RAW_A, status: 'done' },
      { rawId: RAW_B, status: 'partial' },
    ],
    processed: [{ rawId: RAW_A, rev: 2 }],
    warnings: [{ code: 'numeric_fact_coverage', message: 'Only 3 of 24 figures from the source appear in the draft', operation: 1 }],
    createdAt: '2026-01-01T00:05:00.000Z',
  };
}

interface DraftEntry {
  meta?: unknown;
  /** Written as given, so a test can use CRLF or invalid bytes. */
  body?: string | Uint8Array;
}

const NEW_ENTRY = {
  type: 'strategy',
  title: '差旅报销（海外）',
  summary: '海外出差的报销材料与汇率口径',
  evidence: 'in_use',
  addSources: [RAW_A],
};
const UPDATE_ENTRY = {
  wikiId: WIKI_FULL,
  type: 'manual',
  title: '差旅报销',
  summary: '出差报销要交哪些材料、怎样提交',
  aliases: ['出差报销', '报销流程'],
  addSources: [RAW_A, RAW_B],
  removeAliases: [{ alias: '费用报销', reason: '泛称，与其他条目混淆' }],
  related: ['发票规范'],
};
const VALID_DRAFT: Record<string, DraftEntry> = {
  '01-overseas': { meta: NEW_ENTRY, body: '# 差旅报销（海外）\r\n\r\n按出发当日汇率折算。\r\n' },
  '02-travel': { meta: UPDATE_ENTRY, body: '# 差旅报销\n\n提交材料包括行程单和票据。\n' },
};
const VALID_INPUTS = { [RAW_B]: { status: 'no_output', reason: 'Nothing beyond what the invoice entry already says' }, [RAW_A]: { status: 'partial' } };

/** The entries of `receiptFor` as the server stores what `VALID_DRAFT` sends: titles and bodies trimmed. */
const STORED: Readonly<Record<string, { wikiId: string; slug: string; rev: number; title: string; body: string }>> = {
  w_00000000000000aa: { wikiId: 'w_00000000000000aa', slug: '差旅报销-海外', rev: 1, title: '差旅报销（海外）', body: '# 差旅报销（海外）\n\n按出发当日汇率折算。' },
  [WIKI_FULL]: { wikiId: WIKI_FULL, slug: '差旅报销', rev: 5, title: '差旅报销', body: '# 差旅报销\n\n提交材料包括行程单和票据。' },
};

describe('compile', () => {
  let sandbox: Sandbox;
  let server: FakeServer | undefined;
  let applyReplies: FakeReply[];
  /** What reading an entry returns, by id; an id that is not here is not found. */
  let stored: Record<string, FakeReply>;
  /** Ids of the entries a search returns, whatever is searched for; undefined makes the search fail. */
  let searchable: string[] | undefined;

  /**
   * A server that hands out `CONTEXT`, resolves `policy/invoice.md`, answers submissions from
   * `applyReplies`, and serves the entries in `stored`.
   */
  const handler: FakeHandler = (request: Recorded) => {
    const space = `/api/v1/spaces/${SPACE_ID}`;
    if (request.pathname === '/api/v1/spaces') return { body: { spaces: [{ id: SPACE_ID, name: 'manual', role: 'write' }] } };
    if (request.pathname === `${space}/raw/by-path`) {
      return request.query.get('path') === 'policy/invoice.md'
        ? { body: { rawId: RAW_B, path: 'policy/invoice.md', body: INVOICE_BODY } }
        : failure('not_found', 'No such source in this space');
    }
    if (request.pathname === `${space}/compile/context`) return { body: CONTEXT };
    if (request.pathname === `${space}/compile/apply`) return applyReplies.shift() ?? { body: receiptFor(request.json.requestId) };
    if (request.pathname.startsWith(`${space}/compile/receipts/`)) {
      const requestId = request.pathname.split('/').at(-1)!;
      return requestId === 'f'.repeat(64) ? { body: receiptFor(requestId) } : failure('not_found', 'No such receipt');
    }
    if (request.pathname.startsWith(`${space}/wiki/`)) return stored[request.pathname.split('/').at(-1)!] ?? failure('not_found', 'No such entry');
    if (request.pathname === `${space}/query` && searchable !== undefined) {
      return { body: { query: request.json.query, normalizedQuery: request.json.query, wikis: searchable.map((wikiId) => ({ wikiId })), raws: [] } };
    }
    return undefined;
  };

  /** `inputs` is the content of inputs.json; null leaves the file out. */
  function writeDraft(name: string, entries: Record<string, DraftEntry>, inputs: unknown = VALID_INPUTS): string {
    const dir = sandbox.path(name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [entry, files] of Object.entries(entries)) {
      mkdirSync(join(dir, entry));
      if (files.meta !== undefined) writeFileSync(join(dir, entry, 'meta.json'), typeof files.meta === 'string' ? files.meta : JSON.stringify(files.meta, null, 2));
      if (files.body !== undefined) writeFileSync(join(dir, entry, 'body.md'), files.body);
    }
    if (inputs !== null) writeFileSync(join(dir, 'inputs.json'), typeof inputs === 'string' ? inputs : JSON.stringify(inputs));
    return dir;
  }

  async function fetchContext(name = 'ctx'): Promise<string> {
    const dir = sandbox.path(name);
    const result = await run(sandbox, ['compile', 'context', '--raw-id', RAW_A, '--out', dir], { now: () => CREATED_AT });
    assert.equal(result.code, 0, result.stderr);
    return dir;
  }

  const applyCalls = (): Recorded[] => server!.calls().filter((call) => call.pathname.endsWith('/compile/apply'));
  const wikiReads = (): string[] => server!.calls().filter((call) => call.pathname.includes('/wiki/')).map((call) => `${call.method} ${call.pathname}`);

  beforeEach(async () => {
    sandbox = makeSandbox();
    applyReplies = [];
    searchable = undefined;
    stored = Object.fromEntries(Object.entries(STORED).map(([wikiId, wiki]) => [wikiId, { body: wiki }]));
    server = await startFakeServer(handler);
    sandbox.saveLogin({ url: server.url, token: TOKEN });
  });
  afterEach(async () => {
    await server?.close();
    sandbox.remove();
  });

  describe('context', () => {
    it('writes the context directory: index, rules, one file per source and per candidate with a body', async () => {
      const dir = sandbox.path('work', 'ctx');
      const result = await run(
        sandbox,
        ['compile', 'context', '--raw-id', RAW_A, '--raw-path', 'policy/invoice.md', '--raw-id', RAW_A, '--wiki-id', WIKI_FULL, '--out', dir],
        { now: () => CREATED_AT },
      );
      assert.equal(result.code, 0, result.stderr);

      const call = server!.calls().find((entry) => entry.pathname.endsWith('/compile/context'))!;
      assert.equal(call.method, 'POST');
      assert.deepEqual(call.json, { rawIds: [RAW_A, RAW_B], wikiIds: [WIKI_FULL] });

      assert.deepEqual(readdirSync(dir).sort(), ['candidates', 'context.json', 'raw', 'rules.json', 'rules.md']);
      assert.deepEqual(readdirSync(join(dir, 'raw')).sort(), [`${RAW_A}.md`, `${RAW_B}.md`]);
      assert.deepEqual(readdirSync(join(dir, 'candidates')), [`${WIKI_FULL}.md`]);

      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8')), {
        formatVersion: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        space: { id: SPACE_ID, name: 'manual' },
        manifest: CONTEXT.manifest,
        rulesVersion: 'default-v1',
        limits: { maxOperations: 5 },
        raws: [
          {
            rawId: RAW_A,
            path: 'policy/travel.md',
            title: '差旅报销规定',
            rev: 2,
            bytes: Buffer.byteLength(TRAVEL_BODY),
            estimatedTokens: estimateTokens(TRAVEL_BODY),
            mode: 'single',
            file: `raw/${RAW_A}.md`,
            builtWikis: [{ wikiId: WIKI_FULL, slug: '差旅报销', type: 'manual', title: '差旅报销' }],
          },
          {
            rawId: RAW_B,
            path: 'policy/invoice.md',
            title: '发票规范',
            rev: 1,
            bytes: Buffer.byteLength(INVOICE_BODY),
            // 14 Chinese characters, and 6 other code points at four to a token.
            estimatedTokens: 16,
            mode: 'single',
            file: `raw/${RAW_B}.md`,
            builtWikis: [],
          },
        ],
        candidates: [
          { wikiId: WIKI_FULL, slug: '差旅报销', type: 'manual', title: '差旅报销', summary: '出差报销要交哪些材料、怎样提交', reason: 'cites_source', file: `candidates/${WIKI_FULL}.md` },
          { wikiId: WIKI_BRIEF, slug: 'petty-cash', type: 'concept', title: 'Petty cash', summary: 'What the petty cash float is for', reason: 'body_match', file: null },
        ],
        rebuild: null,
        tags: ['制度/财务', '常用'],
      });

      assert.equal(readFileSync(join(dir, 'rules.md'), 'utf8'), CONTEXT.rules.text);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'rules.json'), 'utf8')), RULES);
      // Exactly the stored body: nothing added, not even a final line break.
      assert.ok(readFileSync(join(dir, 'raw', `${RAW_A}.md`)).equals(Buffer.from(TRAVEL_BODY, 'utf8')));
      assert.equal(readFileSync(join(dir, 'raw', `${RAW_B}.md`), 'utf8'), INVOICE_BODY);

      const candidate = readFileSync(join(dir, 'candidates', `${WIKI_FULL}.md`), 'utf8');
      const block = /^```json\n([\s\S]*?)\n```\n\n/.exec(candidate);
      assert.ok(block, 'a candidate file starts with a fenced json block and a blank line');
      assert.deepEqual(JSON.parse(block[1]!), {
        wikiId: WIKI_FULL,
        slug: '差旅报销',
        type: 'manual',
        entityType: null,
        title: '差旅报销',
        aliases: ['出差报销'],
        summary: '出差报销要交哪些材料、怎样提交',
        evidence: null,
        judgment: null,
        sources: [{ rawId: RAW_A, path: 'policy/travel.md', rev: 1 }],
        related: ['发票规范'],
        relations: [{ type: 'depends_on', target: '住宿标准', sources: [RAW_A] }],
        tags: ['制度/财务'],
      });
      assert.deepEqual(Object.keys(JSON.parse(block[1]!)), ['wikiId', 'slug', 'type', 'entityType', 'title', 'aliases', 'summary', 'evidence', 'judgment', 'sources', 'related', 'relations', 'tags']);
      assert.equal(candidate.slice(block[0].length), CANDIDATE_BODY);

      assert.match(result.stdout, /^Wrote the compile context to /);
      assert.match(result.stdout, / {2}Space: {7}manual \(s_0000000000000001\)\n {2}Rules: {7}default-v1 \(at most 5 entries per submission\)\n {2}Sources: {5}2\n/);
      assert.match(result.stdout, /summary only; read it with "llmwiki wiki get w_0000000000000002" before updating it/);
      assert.match(result.stdout, /\nRead context\.json and rules\.md first\. Write a draft directory, then run:\n {2}llmwiki compile apply --context .* --draft DRAFT_DIR\n$/);
      assert.doesNotMatch(result.stdout, /chunk|notes/);
    });

    it('prints the index, not the sources, with --json', async () => {
      const dir = sandbox.path('ctx');
      const result = await run(sandbox, ['compile', 'context', '--rebuild-wiki', WIKI_BRIEF, '--out', dir, '--json'], { now: () => CREATED_AT });
      assert.equal(result.code, 0, result.stderr);
      const printed = JSON.parse(result.stdout);
      assert.equal(printed.dir, dir);
      assert.deepEqual(printed.context, JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8')));
      assert.ok(!result.stdout.includes('30 天内'));
      assert.deepEqual(server!.calls().find((entry) => entry.pathname.endsWith('/compile/context'))!.json, { rebuildWikiId: WIKI_BRIEF });
    });

    it('refuses a directory that is not empty, before asking the server', async () => {
      const dir = sandbox.path('ctx');
      sandbox.write('ctx/notes.md', 'mine\n');
      const result = await run(sandbox, ['compile', 'context', '--raw-id', RAW_A, '--out', dir]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /is not empty\. Choose another directory, or pass --force/);
      assert.match(result.stderr, /\(dir_not_empty\)/);
      assert.deepEqual(server!.requests, []);
      assert.deepEqual(readdirSync(dir), ['notes.md']);

      const file = sandbox.write('plain-file', 'x');
      const notDir = await run(sandbox, ['compile', 'context', '--raw-id', RAW_A, '--out', file, '--force']);
      assert.equal(notDir.code, 1);
      assert.match(notDir.stderr, /exists and is not a directory \(file_error\)/);
    });

    it('with --force replaces the files it owns and nothing else', async () => {
      const dir = sandbox.path('ctx');
      sandbox.write('ctx/context.json', '{"formatVersion": 1, "stale": true}');
      sandbox.write('ctx/rules.md', 'old rules');
      sandbox.write('ctx/raw/r_00000000000000zz.md', 'a source of the previous context');
      sandbox.write('ctx/raw/README.txt', 'mine');
      sandbox.write('ctx/candidates/w_00000000000000zz.md', 'a candidate of the previous context');
      sandbox.write('ctx/notes/r_000000000000000a/chunk-0001.md', 'my notes');
      sandbox.write('ctx/draft-ideas.md', 'mine');

      const result = await run(sandbox, ['compile', 'context', '--raw-id', RAW_A, '--out', dir, '--force'], { now: () => CREATED_AT });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(readdirSync(dir).sort(), ['candidates', 'context.json', 'draft-ideas.md', 'notes', 'raw', 'rules.json', 'rules.md']);
      assert.deepEqual(readdirSync(join(dir, 'raw')).sort(), ['README.txt', `${RAW_A}.md`, `${RAW_B}.md`]);
      assert.deepEqual(readdirSync(join(dir, 'candidates')), [`${WIKI_FULL}.md`]);
      assert.equal(readFileSync(join(dir, 'notes', RAW_A, 'chunk-0001.md'), 'utf8'), 'my notes');
      assert.equal(readFileSync(join(dir, 'rules.md'), 'utf8'), CONTEXT.rules.text);
      assert.equal(JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8')).stale, undefined);
    });

    it('leaves an existing context alone when the server refuses', async () => {
      const dir = await fetchContext();
      const before = readFileSync(join(dir, 'context.json'), 'utf8');
      const result = await run(sandbox, ['compile', 'context', '--raw-path', 'policy/gone.md', '--out', dir, '--force']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /^error: No such source in this space \(not_found\)/);
      assert.equal(readFileSync(join(dir, 'context.json'), 'utf8'), before);
    });

    it('writes nothing when the server sends ids that cannot be file names', async () => {
      await server!.close();
      server = await startFakeServer((request) =>
        request.pathname.endsWith('/compile/context')
          ? { body: { ...CONTEXT, raws: [{ ...CONTEXT.raws[0]!, rawId: '../../escape' }] } }
          : handler(request),
      );
      sandbox.saveLogin({ url: server.url, token: TOKEN });
      const result = await run(sandbox, ['compile', 'context', '--raw-id', RAW_A, '--out', sandbox.path('ctx')]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /\(bad_response\)/);
      assert.ok(!existsSync(sandbox.path('ctx')));
      assert.ok(!existsSync(sandbox.path('escape.md')));
    });
  });

  describe('apply', () => {
    it('assembles the draft into one submission and prints the receipt', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 0, result.stderr);

      const [call, ...more] = applyCalls();
      assert.deepEqual(more, []);
      assert.equal(call!.method, 'POST');
      assert.equal(call!.pathname, `/api/v1/spaces/${SPACE_ID}/compile/apply`);
      const sent = call!.json as CompileApplyRequest;
      assert.deepEqual(Object.keys(sent).sort(), ['inputs', 'manifest', 'operations', 'requestId']);
      assert.deepEqual(sent.manifest, CONTEXT.manifest, 'the manifest goes back exactly as it came');
      // One entry per source, in manifest order whatever the order in inputs.json.
      assert.deepEqual(sent.inputs, [
        { rawId: RAW_A, status: 'partial' },
        { rawId: RAW_B, status: 'no_output', reason: 'Nothing beyond what the invoice entry already says' },
      ]);
      // Directory order, only the fields the draft set, and the body with LF line endings.
      assert.deepEqual(sent.operations, [
        { ...NEW_ENTRY, body: '# 差旅报销（海外）\n\n按出发当日汇率折算。\n' },
        { ...UPDATE_ENTRY, body: '# 差旅报销\n\n提交材料包括行程单和票据。\n' },
      ]);
      assert.deepEqual(Object.keys(sent.operations[0]!).sort(), ['addSources', 'body', 'evidence', 'summary', 'title', 'type']);
      assert.equal(sent.requestId, sha256(canonicalJson({ manifest: sent.manifest, inputs: sent.inputs, operations: sent.operations })));
      assert.match(sent.requestId, /^[0-9a-f]{64}$/);

      assert.equal(
        result.stdout,
        [
          `Applied to space ${SPACE_ID} under rules default-v1 at 2026-01-01T00:05:00.000Z`,
          'Wiki entries:',
          `  created  差旅报销-海外  w_00000000000000aa  rev 1  sources: ${RAW_A}@2`,
          `  updated  差旅报销  ${WIKI_FULL}  rev 5  sources: ${RAW_A}@2, ${RAW_B}@1`,
          '           related entries dropped because they are no longer active: 备用金',
          `Sources now compiled: ${RAW_A}@2`,
          'Warnings:',
          '  02-travel: Only 3 of 24 figures from the source appear in the draft (numeric_fact_coverage)',
          `Request id: ${sent.requestId}`,
          'Read back: 2 of 2 entries match what was sent.',
          '',
        ].join('\n'),
      );
      assert.equal(result.stderr, '');
      // Read after the write, one request per entry of the receipt.
      assert.deepEqual(wikiReads(), [`GET /api/v1/spaces/${SPACE_ID}/wiki/w_00000000000000aa`, `GET /api/v1/spaces/${SPACE_ID}/wiki/${WIKI_FULL}`]);
      // Then each entry is searched for by its title. This server does not answer searches, which is reported by saying nothing.
      assert.deepEqual(
        server!.calls().slice(-5).map((call) => call.pathname.split('/').slice(5).join('/')),
        ['compile/apply', 'wiki/w_00000000000000aa', 'query', `wiki/${WIKI_FULL}`, 'query'],
      );

      const asJson = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--json']);
      assert.deepEqual(JSON.parse(asJson.stdout), {
        ...receiptFor(sent.requestId),
        readBack: [
          { wikiId: 'w_00000000000000aa', slug: '差旅报销-海外', status: 'verified' },
          { wikiId: WIKI_FULL, slug: '差旅报销', status: 'verified' },
        ],
      });
      assert.equal(asJson.stderr, '');
    });

    it('searches for every written entry by its title and says which ones a reader would not find', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      // The second entry is found in third place, behind two others; the first is not found at all.
      searchable = ['w_00000000000000xx', 'w_00000000000000yy', WIKI_FULL];

      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(
        result.stdout.endsWith(
          ['Read back: 2 of 2 entries match what was sent.', 'Searched for by title: 1 of 2 found; not among the first ten results:', '  差旅报销-海外  w_00000000000000aa', ''].join('\n'),
        ),
        result.stdout,
      );
      const asJson = JSON.parse((await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--json'])).stdout);
      assert.deepEqual(asJson.readBack, [
        { wikiId: 'w_00000000000000aa', slug: '差旅报销-海外', status: 'verified', searchRank: null },
        { wikiId: WIKI_FULL, slug: '差旅报销', status: 'verified', searchRank: 3 },
      ]);
      // The title is what is searched for, as the server stores it.
      assert.deepEqual(server!.calls().filter((call) => call.pathname.endsWith('/query')).slice(-2).map((call) => call.json.limit), [10, 10]);

      searchable = [WIKI_FULL, 'w_00000000000000aa'];
      assert.match((await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft])).stdout, /\nSearched for by title: 2 of 2 found\.\n$/);
    });

    it('reports an entry that has moved on or cannot be confirmed, without failing the submission', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      const run2 = (...more: string[]) => run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, ...more]);
      const statuses = async (): Promise<unknown[]> => {
        const result = await run2('--json');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stderr, '', 'with --json a successful run leaves stderr alone');
        return JSON.parse(result.stdout).readBack;
      };
      const created = STORED['w_00000000000000aa']!;
      const updated = STORED[WIKI_FULL]!;

      // Someone wrote after this submission, as when an old request is applied again: not a failure.
      stored[WIKI_FULL] = { body: { ...updated, rev: 7, title: 'Travel', body: 'rewritten since' } };
      // Line endings and outer white space are not differences; anything else in the text is.
      stored[created.wikiId] = { body: { ...created, body: `\n${created.body.replaceAll('\n', '\r\n')}\n\n` } };
      assert.deepEqual(await statuses(), [
        { wikiId: created.wikiId, slug: created.slug, status: 'verified' },
        { wikiId: WIKI_FULL, slug: '差旅报销', status: 'superseded', reason: 'rev 7 was written after this submission, which wrote rev 5' },
      ]);
      const superseded = await run2();
      assert.equal(superseded.code, 0);
      assert.equal(superseded.stderr, '');
      assert.match(
        superseded.stdout,
        new RegExp(`\nRequest id: [0-9a-f]{64}\nRead back: 1 of 2 entries match what was sent\\.\n {2}superseded {2}差旅报销 {2}${WIKI_FULL} {2}rev 7 was written after this submission, which wrote rev 5\n$`),
      );

      const cases: Array<[FakeReply | undefined, string]> = [
        [{ body: { ...created, body: `${created.body} 另有补充。` } }, 'the stored text is not the text sent'],
        [{ body: { ...created, title: '差旅报销' } }, 'the stored title is not the one sent'],
        [{ body: { ...created, rev: 0 } }, 'the server shows rev 0, and the receipt says rev 1'],
        [{ body: { wikiId: created.wikiId } }, 'the server sent an entry this CLI cannot read'],
        [undefined, 'it could not be read: No such entry (not_found)'],
        [failure('internal', 'Something went wrong'), 'it could not be read: Something went wrong (internal)'],
      ];
      stored[WIKI_FULL] = { body: updated };
      for (const [reply, reason] of cases) {
        if (reply === undefined) delete stored[created.wikiId];
        else stored[created.wikiId] = reply;
        assert.deepEqual(await statuses(), [
          { wikiId: created.wikiId, slug: created.slug, status: 'unverified', reason },
          { wikiId: WIKI_FULL, slug: '差旅报销', status: 'verified' },
        ]);
        const text = await run2();
        assert.equal(text.code, 0, 'the write has happened; reading it back cannot undo that');
        assert.ok(text.stdout.endsWith(`Read back: 1 of 2 entries match what was sent.\n  unverified  ${created.slug}  ${created.wikiId}  ${reason}\n`), text.stdout);
        assert.equal(text.stderr, `warning: ${created.slug} (${created.wikiId}) was written but could not be confirmed: ${reason}\n`);
      }

      // A server that stops answering after the write is given up on once, not once per entry.
      stored[created.wikiId] = 'drop';
      stored[WIKI_FULL] = 'drop';
      const lost = await run2();
      assert.equal(lost.code, 0);
      assert.deepEqual(lost.sleeps, [500, 1000, 2000, 4000]);
      assert.match(lost.stdout, /\nRead back: 0 of 2 entries match what was sent\.\n {2}unverified .* \(network_error\)\n {2}unverified .* \(network_error\)\n$/);
      assert.equal(lost.stderr.split('\n').filter((line) => line.startsWith('warning: ')).length, 2);
      stored[WIKI_FULL] = { body: updated };

      // A receipt that does not answer the operations one for one confirms nothing.
      applyReplies = [{ body: { ...receiptFor('0'.repeat(64)), objects: receiptFor('').objects.slice(1) } }];
      stored[created.wikiId] = { body: created };
      assert.deepEqual(await statuses(), [
        { wikiId: WIKI_FULL, slug: '差旅报销', status: 'unverified', reason: 'the receipt does not list one entry for each entry sent' },
      ]);
    });

    it('skips reading back with --no-read-back, and has nothing to read back when nothing was written', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      const skipped = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--no-read-back']);
      assert.equal(skipped.code, 0, skipped.stderr);
      assert.match(skipped.stdout, /\nRequest id: [0-9a-f]{64}\n$/);
      const asJson = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--no-read-back', '--json']);
      assert.deepEqual(JSON.parse(asJson.stdout), receiptFor(applyCalls()[0]!.json.requestId));
      assert.deepEqual(wikiReads(), []);

      applyReplies = [{ body: { ...receiptFor('0'.repeat(64)), objects: [] } }, { body: { ...receiptFor('0'.repeat(64)), objects: [] } }];
      const nothing = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', writeDraft('empty', {})]);
      assert.match(nothing.stdout, /No wiki entry was written\.\n/);
      assert.doesNotMatch(nothing.stdout, /Read back/);
      assert.deepEqual(JSON.parse((await run(sandbox, ['compile', 'apply', '--context', context, '--draft', sandbox.path('empty'), '--json'])).stdout).readBack, []);
      assert.deepEqual(wikiReads(), []);

      const elsewhere = await run(sandbox, ['compile', 'receipt', 'f'.repeat(64), '--no-read-back']);
      assert.equal(elsewhere.code, 2);
      assert.match(elsewhere.stderr, /--no-read-back cannot be used with "compile receipt"/);
    });

    it('takes --space when it names the space of the context, and sends nothing when it names another', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', { notes: {} }, { [RAW_A]: { status: 'no_output', reason: 'A meeting notice with nothing lasting' }, [RAW_B]: { status: 'done' } });
      // An agent told to name the space with every command names it here as well.
      for (const same of ['manual', 'Manual', SPACE_ID]) {
        const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--space', same]);
        assert.equal(result.code, 0, `${same}: ${result.stderr}`);
      }
      assert.equal(applyCalls().length, 3);
      assert.ok(applyCalls().every((call) => call.pathname === `/api/v1/spaces/${SPACE_ID}/compile/apply`));

      const other = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--space', 'handbook', '--json']);
      assert.equal(other.code, 1);
      const failure = JSON.parse(other.stderr);
      assert.equal(failure.code, 'space_mismatch');
      assert.match(failure.message, /--space names "handbook", but the context in .+ was fetched from the space "manual"/);
      assert.equal(applyCalls().length, 3, 'a draft is never sent to a space its context is not from');
    });

    it('accepts a draft that writes nothing and only accounts for the sources', async () => {
      const context = await fetchContext();
      const draft = writeDraft(
        'draft',
        { notes: {} },
        { [RAW_A]: { status: 'no_output', reason: 'A meeting notice with nothing lasting' }, [RAW_B]: { status: 'done' } },
      );
      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(applyCalls()[0]!.json.operations, []);
    });

    it('gives the same draft the same request id, and any change a different one', async () => {
      const context = await fetchContext();
      const idOf = async (entries: Record<string, DraftEntry>, inputs: unknown = VALID_INPUTS): Promise<string> => {
        const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', writeDraft('draft', entries, inputs), '--json']);
        assert.equal(result.code, 0, result.stderr);
        return JSON.parse(result.stdout).requestId as string;
      };

      const original = await idOf(VALID_DRAFT);
      assert.equal(await idOf(VALID_DRAFT), original, 'unchanged draft');
      const reordered = {
        '01-overseas': { meta: Object.fromEntries(Object.entries(NEW_ENTRY).reverse()), body: VALID_DRAFT['01-overseas']!.body! },
        '02-travel': VALID_DRAFT['02-travel']!,
      };
      assert.equal(await idOf(reordered, { [RAW_A]: VALID_INPUTS[RAW_A], [RAW_B]: VALID_INPUTS[RAW_B] }), original, 'key order carries no meaning');
      // CRLF and LF are the same text once normalised.
      assert.equal(await idOf({ ...VALID_DRAFT, '01-overseas': { meta: NEW_ENTRY, body: '# 差旅报销（海外）\n\n按出发当日汇率折算。\n' } }), original);

      const changes: Array<[string, Record<string, DraftEntry>, unknown?]> = [
        ['one character of a body', { ...VALID_DRAFT, '02-travel': { meta: UPDATE_ENTRY, body: '# 差旅报销\n\n提交材料包括行程单和票据！\n' } }],
        ['a summary', { ...VALID_DRAFT, '01-overseas': { meta: { ...NEW_ENTRY, summary: '海外出差的报销材料' }, body: VALID_DRAFT['01-overseas']!.body! } }],
        ['an added field', { ...VALID_DRAFT, '01-overseas': { meta: { ...NEW_ENTRY, judgment: '2026 年起执行' }, body: VALID_DRAFT['01-overseas']!.body! } }],
        ['one entry fewer', { '02-travel': VALID_DRAFT['02-travel']! }],
        ['the order of the entries', { '03-overseas': VALID_DRAFT['01-overseas']!, '02-travel': VALID_DRAFT['02-travel']! }],
        ['a source status', VALID_DRAFT, { ...VALID_INPUTS, [RAW_A]: { status: 'done' } }],
      ];
      const seen = new Set([original]);
      for (const [what, entries, inputs] of changes) {
        const id = await idOf(entries, inputs);
        assert.ok(!seen.has(id), `changing ${what} must change the request id`);
        seen.add(id);
      }
    });

    it('retries a busy server with the very same submission', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      applyReplies = [failure('busy', 'The database is busy; retry shortly'), 'drop'];
      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.sleeps, [500, 1000]);
      const calls = applyCalls();
      assert.equal(calls.length, 3);
      assert.ok(calls.every((call) => call.raw.equals(calls[0]!.raw)), 'every attempt is byte-identical');
      assert.equal(new Set(calls.map((call) => call.json.requestId)).size, 1);
    });

    it('collects every problem in a draft, names the files, and sends nothing', async () => {
      const context = await fetchContext();
      const draft = writeDraft(
        'draft',
        {
          '01-unknown-key': { meta: { ...NEW_ENTRY, titel: 'typo', body: 'text', Summary: 'x' }, body: 'text\n' },
          '02-bad-type': { meta: { type: 'essay', title: '  ', summary: 7, addSources: [RAW_A] }, body: 'text\n' },
          '03-entity': { meta: { type: 'entity', title: 'Ledger', summary: 'The ledger system', entityType: 'spaceship', addSources: [RAW_A] }, body: 'text\n' },
          '04-strategy': { meta: { type: 'strategy', title: 'Key rotation', summary: 'How to rotate keys', evidence: 'rumoured', addSources: [RAW_A] }, body: 'text\n' },
          '05-no-sources': { meta: { type: 'concept', title: 'Float', summary: 'What a float is', addSources: [] }, body: ' \r\n\t\n' },
          '06-shapes': {
            meta: {
              wikiId: WIKI_FULL,
              type: 'manual',
              title: 'Travel',
              summary: 'Travel expenses',
              aliases: 'travel',
              removeSources: [{ rawId: RAW_A }],
              removeRelated: [{ slug: 'x', reason: 'y', extra: 1 }],
              confirmNew: true,
              shrinkReason: '',
              evidence: null,
            },
            body: 'text\n',
          },
          '07-meta-only': { meta: NEW_ENTRY },
          '08-body-only': { body: 'text\n' },
          '09-not-json': { meta: '{"type": "concept",', body: Buffer.from([0x23, 0x20, 0xff, 0xfe]) },
          'empty-dir': {},
        },
        { [RAW_A]: { status: 'finished', note: 1 }, r_00000000000000zz: { status: 'done' } },
      );
      sandbox.write('draft/meta.json', '{}');

      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.deepEqual(applyCalls(), [], 'nothing reached the server');

      const lines = result.stderr.trimEnd().split('\n');
      assert.match(lines[0]!, /^error: the draft in .* has 24 problems; nothing was sent \(draft_invalid\)$/);
      const problems = lines.slice(1, -1).map((line) => line.trim());
      const expected: Array<[string, RegExp]> = [
        ['meta.json', /belongs inside a sub-directory of the draft/],
        ['01-unknown-key/meta.json', /unknown keys "titel", "body", "Summary" \(the text belongs in body\.md\); allowed: wikiId, slug, type,/],
        ['02-bad-type/meta.json', /"type" must be one of: source_summary, concept, entity, comparison, strategy, manual/],
        ['02-bad-type/meta.json', /"title" must be a non-empty string/],
        ['02-bad-type/meta.json', /"summary" must be a non-empty string/],
        ['03-entity/meta.json', /an entry of type "entity" needs "entityType", one of: system, module, api, metric, table, role, workflow, document/],
        ['04-strategy/meta.json', /an entry of type "strategy" needs "evidence", one of: verified, in_use, proposed/],
        ['05-no-sources/meta.json', /a new entry \(no "wikiId"\) must name the sources it is written from in "addSources"/],
        ['05-no-sources/body.md', /must not be empty/],
        ['06-shapes/meta.json', /"evidence" must be a non-empty string/],
        ['06-shapes/meta.json', /"shrinkReason" must be a non-empty string/],
        ['06-shapes/meta.json', /"aliases" must be a list of non-empty strings/],
        ['06-shapes/meta.json', /"removeSources" must be a list of \{"rawId": "\.\.\.", "reason": "\.\.\."\}/],
        ['06-shapes/meta.json', /"removeRelated" must be a list of \{"slug": "\.\.\.", "reason": "\.\.\."\}/],
        ['06-shapes/meta.json', /"confirmNew" must be \{"reason": "\.\.\."\}/],
        ['07-meta-only/', /has meta\.json but no body\.md; an entry needs both/],
        ['08-body-only/', /has body\.md but no meta\.json; an entry needs both/],
        ['09-not-json/meta.json', /is not valid JSON/],
        ['09-not-json/body.md', /is not valid UTF-8/],
        ['.', /has 8 entries, and one submission may write at most 5/],
        ['inputs.json', /the entry for r_000000000000000a has unknown key "note"; allowed: status, reason/],
        ['inputs.json', /the entry for r_000000000000000a needs "status", one of: done, partial, no_output/],
        ['inputs.json', new RegExp(`has no entry for source ${RAW_B} \\(policy/invoice\\.md\\); mark it done, partial or no_output`)],
        ['inputs.json', /names source r_00000000000000zz, which is not part of this context/],
      ];
      for (const [file, message] of expected) {
        assert.ok(
          problems.some((problem) => problem.startsWith(`${file}: `) && message.test(problem)),
          `expected a problem for ${file} matching ${message}\n${problems.join('\n')}`,
        );
      }
      assert.match(lines.at(-1)!, /Fix the draft and run the same command again\./);

      const asJson = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--json']);
      assert.equal(asJson.code, 1);
      const error = JSON.parse(asJson.stderr);
      assert.equal(error.code, 'draft_invalid');
      assert.equal(error.retryable, false);
      assert.equal(error.details.problems.length, problems.length);
      assert.deepEqual(error.details.problems[0], { file: 'meta.json', message: 'belongs inside a sub-directory of the draft, one per entry, such as 01-title/meta.json' });
      assert.deepEqual(applyCalls(), []);
    });

    it('checks the source statuses in inputs.json', async () => {
      const context = await fetchContext();
      const cases: Array<[unknown, RegExp]> = [
        [null, /inputs\.json: is missing; it must mark every source of the context as done, partial or no_output/],
        ['[]', /inputs\.json: must contain a JSON object/],
        [{ [RAW_A]: 'done', [RAW_B]: { status: 'done' } }, /the entry for r_000000000000000a must be an object such as \{"status": "done"\}/],
        [{ [RAW_A]: { status: 'no_output' }, [RAW_B]: { status: 'done' } }, /the entry for r_000000000000000a is "no_output" and needs a "reason"/],
        [{ [RAW_A]: { status: 'no_output', reason: '  ' }, [RAW_B]: { status: 'done' } }, /the entry for r_000000000000000a has a "reason" that is not a non-empty string/],
      ];
      for (const [inputs, message] of cases) {
        const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', writeDraft('draft', VALID_DRAFT, inputs)]);
        assert.equal(result.code, 1);
        assert.match(result.stderr, message);
        assert.match(result.stderr, /has 1 problem; nothing was sent \(draft_invalid\)/);
      }
      assert.deepEqual(applyCalls(), []);
    });

    it('shows a conflict with the stale objects and what to do next, and does not retry', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      applyReplies = [
        failure('version_conflict', 'Something in this context changed after it was fetched', {
          stale: [
            { kind: 'raw', id: RAW_A, expectedStateSeq: 3, currentStateSeq: 4 },
            { kind: 'wiki', id: WIKI_FULL, expectedStateSeq: 5, currentStateSeq: 6 },
          ],
        }),
      ];
      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 1);
      assert.deepEqual(result.sleeps, []);
      assert.equal(applyCalls().length, 1);
      assert.equal(
        result.stderr,
        [
          'error: Something in this context changed after it was fetched (version_conflict)',
          '  stale:',
          `    - kind=raw, id=${RAW_A}, expectedStateSeq=3, currentStateSeq=4`,
          `    - kind=wiki, id=${WIKI_FULL}, expectedStateSeq=5, currentStateSeq=6`,
          `  A source or entry changed after this context was fetched. Fetch a fresh context ("llmwiki compile context ... --out ${context} --force"), compare the draft with it, and apply again.`,
          '  Entries of this submission: operations[0] = 01-overseas, operations[1] = 02-travel',
          '',
        ].join('\n'),
      );
    });

    it('shows the candidates of a possible duplicate and how to go on', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      const details = { operation: 0, candidates: [{ wikiId: 'w_00000000000000bb', slug: '海外差旅', title: '海外差旅', status: 'active', reason: 'similar_title' }] };
      applyReplies = [failure('possible_duplicate', 'operations[0] may repeat an existing entry', details)];
      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /^error: operations\[0\] may repeat an existing entry \(possible_duplicate\)\n/);
      assert.match(result.stderr, / {4}- wikiId=w_00000000000000bb, slug=海外差旅, title=海外差旅, status=active, reason=similar_title\n/);
      assert.match(result.stderr, /Read each candidate with "llmwiki wiki get ID"/);
      assert.match(result.stderr, /add "confirmNew": \{"reason": "\.\.\."\} to meta\.json/);
      assert.match(result.stderr, /\n {2}operations\[0\] is the entry in 01-overseas\/\n$/);

      applyReplies = [failure('possible_duplicate', 'operations[0] may repeat an existing entry', details)];
      const asJson = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--json']);
      assert.deepEqual(JSON.parse(asJson.stderr), {
        code: 'possible_duplicate',
        message: 'operations[0] may repeat an existing entry',
        retryable: false,
        details,
      });
    });

    it('says how to find out what happened when the answer to a submission is lost', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      applyReplies = ['drop', 'drop', 'drop', 'drop', 'drop'];
      const result = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.equal(result.code, 1);
      assert.deepEqual(result.sleeps, [500, 1000, 2000, 4000]);
      const requestId = applyCalls()[0]!.json.requestId as string;
      assert.match(result.stderr, /\(network_error\)/);
      assert.ok(result.stderr.includes(`llmwiki compile receipt ${requestId} --context ${context}`));
      assert.match(result.stderr, /Applying the unchanged draft again is safe/);
    });

    it('refuses a context it cannot read', async () => {
      const draft = writeDraft('draft', VALID_DRAFT);
      const missing = await run(sandbox, ['compile', 'apply', '--context', sandbox.path('nowhere'), '--draft', draft]);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /\(context_invalid\)/);

      const context = await fetchContext();
      const index = JSON.parse(readFileSync(join(context, 'context.json'), 'utf8'));
      writeFileSync(join(context, 'context.json'), JSON.stringify({ ...index, formatVersion: 2 }));
      const newer = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.match(newer.stderr, /has format version 2, and this CLI reads version 1.*\(context_invalid\)/);

      // A layout this version does not know is not guessed at, and neither is one that names no chunks.
      writeFileSync(join(context, 'context.json'), JSON.stringify({ ...index, raws: [{ ...index.raws[0], mode: 'paged' }, index.raws[1]] }));
      const unknown = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.match(unknown.stderr, /lays out a source as "paged", which this CLI version does not support/);
      const chunk = { index: 1, file: `raw/${RAW_A}/chunk-0001.md`, note: `notes/${RAW_A}/chunk-0001.md`, sha256: 'a'.repeat(64) };
      for (const broken of [{}, { chunks: [] }, { chunks: [{ ...chunk, index: 2 }] }, { chunks: [{ ...chunk, sha256: '../x' }] }, { chunks: [chunk], rawId: '../../etc' }]) {
        writeFileSync(join(context, 'context.json'), JSON.stringify({ ...index, raws: [{ ...index.raws[0], mode: 'chunked', ...broken }, index.raws[1]] }));
        const chunked = await run(sandbox, ['compile', 'notes', '--context', context]);
        assert.match(chunked.stderr, /lays out a source in chunks without listing them.*\(context_invalid\)/, JSON.stringify(broken));
      }

      // An index written before long sources were laid out in chunks is still read.
      writeFileSync(join(context, 'context.json'), JSON.stringify({ ...index, raws: index.raws.map(({ estimatedTokens: _absent, ...raw }: { estimatedTokens: number }) => raw) }));
      assert.equal((await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft])).code, 0);
      assert.equal(applyCalls().length, 1);

      writeFileSync(join(context, 'context.json'), JSON.stringify(index));
      writeFileSync(join(context, 'rules.json'), '{"types": "all"}');
      const rules = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      assert.match(rules.stderr, /rules\.json is not a usable rules configuration.*\(context_invalid\)/);

      const noDraft = await run(sandbox, ['compile', 'apply', '--context', await fetchContext('ctx2'), '--draft', sandbox.path('no-draft')]);
      assert.match(noDraft.stderr, /cannot read the draft directory .*no such directory \(file_error\)/);
      assert.equal(applyCalls().length, 1);
    });

    it('names the source of a coverage warning and lists its sections', () => {
      const sections = Array.from({ length: 23 }, (_, at) => `第 ${at + 1} 节，含逗号`);
      const receipt: CompileReceipt = {
        ...receiptFor('0'.repeat(64)),
        inputs: [
          { rawId: RAW_A, status: 'done', path: 'policy/travel.md' },
          { rawId: RAW_B, status: 'partial' },
        ],
        processed: [{ rawId: RAW_A, rev: 2, path: 'policy/travel.md' }],
        warnings: [
          { code: 'sections_missing', message: '2 of the 5 sections of this source share few of their words with any entry', rawId: RAW_A, sections: ['住宿标准', '餐补'] },
          { code: 'sections_missing', message: '23 of the 40 sections of this source share few of their words with any entry', rawId: RAW_B, sections },
          { code: 'numeric_coverage', message: 'Only 3 of 24 figures of this source appear in the entries', operation: 1, rawId: RAW_A },
          { code: 'title_long', message: 'The title is longer than 60 Chinese characters, or 120 Latin letters', operation: 0 },
          { code: 'notice', message: 'Something about the whole submission' },
        ],
      };
      const text = renderReceipt(receipt, ['01-overseas', '02-travel']);
      assert.equal(
        text.slice(text.indexOf('Warnings:'), text.indexOf('Request id:')),
        [
          'Warnings:',
          // By path where the receipt gives one, by id where it does not.
          '  policy/travel.md: 2 of the 5 sections of this source share few of their words with any entry (sections_missing)',
          '    - 住宿标准',
          '    - 餐补',
          `  ${RAW_B}: 23 of the 40 sections of this source share few of their words with any entry (sections_missing)`,
          ...sections.slice(0, 20).map((section) => `    - ${section}`),
          '    and 3 more',
          '  02-travel, policy/travel.md: Only 3 of 24 figures of this source appear in the entries (numeric_coverage)',
          '  01-overseas: The title is longer than 60 Chinese characters, or 120 Latin letters (title_long)',
          '  Something about the whole submission (notice)',
          '',
        ].join('\n'),
      );
      // A path known only from the sources of an entry is used too.
      const viaObject = renderReceipt({
        ...receipt,
        inputs: [],
        processed: [],
        objects: [{ ...receipt.objects[0]!, sources: [{ rawId: RAW_B, rev: 1, path: 'policy/invoice.md' }] }],
        warnings: [receipt.warnings[1]!],
      });
      assert.match(viaObject, /\n {2}policy\/invoice\.md: 23 of the 40 sections/);
    });

    it('says which source a rejection is about, lists its sections, and what to do', async () => {
      const context = await fetchContext();
      const draft = writeDraft('draft', VALID_DRAFT);
      const apply = () => run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft]);
      const entries = '  Entries of this submission: operations[0] = 01-overseas, operations[1] = 02-travel';
      const thin = '  The entries leave out most of what the source says: add what is missing, or mark the source "partial" in inputs.json if more rounds are planned.';
      const leftOut =
        '  Read the sections listed above again and write what they say into entries, or mark the source "partial" in inputs.json if more rounds are planned. ' +
        'If they hold nothing worth keeping, keep "done" and add a "reason" to the source in inputs.json that says what was left out and why.';

      const sections = Array.from({ length: 22 }, (_, at) => `Section ${at + 1}, with a comma`);
      const coverage = { check: 'section_coverage', rawId: RAW_A, operation: 1, sections };
      applyReplies = [failure('content_rejected', 'The overview of this source leaves out 22 of its 30 sections', coverage)];
      const rejected = await apply();
      assert.equal(rejected.code, 1);
      assert.equal(
        rejected.stderr,
        [
          'error: The overview of this source leaves out 22 of its 30 sections (content_rejected)',
          '  check: section_coverage',
          `  rawId: ${RAW_A}`,
          '  operation: 1',
          '  sections:',
          ...sections.slice(0, 20).map((section) => `    - ${section}`),
          '    and 2 more',
          leftOut,
          '  operations[1] is the entry in 02-travel/',
          `  Source ${RAW_A} is policy/travel.md (raw/${RAW_A}.md in the context).`,
          '',
        ].join('\n'),
      );
      // The machine-readable form is what the server sent.
      applyReplies = [failure('content_rejected', 'The overview of this source leaves out 22 of its 30 sections', coverage)];
      const asJson = await run(sandbox, ['compile', 'apply', '--context', context, '--draft', draft, '--json']);
      assert.deepEqual(JSON.parse(asJson.stderr).details, coverage);

      applyReplies = [failure('content_rejected', 'Almost none of the figures of this source are in the entries', { check: 'numeric_coverage', rawId: RAW_B, sourceFacts: 24, coveredFacts: 1 })];
      assert.equal(
        (await apply()).stderr,
        [
          'error: Almost none of the figures of this source are in the entries (content_rejected)',
          '  check: numeric_coverage',
          `  rawId: ${RAW_B}`,
          '  sourceFacts: 24',
          '  coveredFacts: 1',
          thin,
          entries,
          `  Source ${RAW_B} is policy/invoice.md (raw/${RAW_B}.md in the context).`,
          '',
        ].join('\n'),
      );

      applyReplies = [failure('content_rejected', 'This source is marked done, but the entries say next to nothing', { check: 'draft_too_thin', rawId: 'r_00000000000000zz' })];
      const unknownSource = (await apply()).stderr;
      assert.ok(unknownSource.includes(thin));
      assert.doesNotMatch(unknownSource, /Source r_00000000000000zz is/);

      const trace = '  Remove the placeholder or reading trace from body.md; write only what the source supports.';
      applyReplies = [
        failure('content_rejected', '"operations[0]": line 5 holds only a placeholder', { operation: 0, check: 'placeholder', term: 'TODO', line: 5 }),
        failure('content_rejected', '"operations[1]": the body repeats a trace of the reading process', { operation: 1, check: 'scaffold_marker', marker: '<!-- llmwiki-source-chunk' }),
        failure('content_rejected', '"operations[0]": the body links to "[[nowhere]]"', { operation: 0, check: 'unknown_link', target: 'nowhere' }),
      ];
      assert.equal(
        (await apply()).stderr,
        ['error: "operations[0]": line 5 holds only a placeholder (content_rejected)', '  operation: 0', '  check: placeholder', '  term: TODO', '  line: 5', trace, '  operations[0] is the entry in 01-overseas/', ''].join('\n'),
      );
      const marker = (await apply()).stderr;
      assert.ok(marker.includes('  marker: <!-- llmwiki-source-chunk\n'));
      assert.ok(marker.includes(`${trace}\n  operations[1] is the entry in 02-travel/\n`));
      // A check whose message says it all keeps the general advice.
      assert.ok((await apply()).stderr.includes('  target: nowhere\n  Fix the draft as described and apply again.\n'));
    });
  });

  describe('receipt', () => {
    it('looks a submission up in the space of a context or of --space', async () => {
      const context = await fetchContext();
      const requestId = 'f'.repeat(64);
      const viaContext = await run(sandbox, ['compile', 'receipt', requestId, '--context', context]);
      assert.equal(viaContext.code, 0, viaContext.stderr);
      assert.match(viaContext.stdout, /^Applied to space s_0000000000000001 under rules default-v1/);
      assert.match(viaContext.stdout, / {2}entry 2: Only 3 of 24 figures/);
      assert.match(viaContext.stdout, new RegExp(`Request id: ${requestId}\n$`));

      const viaSpace = await run(sandbox, ['compile', 'receipt', requestId, '--space', 'manual', '--json']);
      assert.deepEqual(JSON.parse(viaSpace.stdout), receiptFor(requestId));
      const lookups = server!.calls().filter((call) => call.pathname.includes('/compile/receipts/'));
      assert.deepEqual(lookups.map((call) => [call.method, call.pathname]), [
        ['GET', `/api/v1/spaces/${SPACE_ID}/compile/receipts/${requestId}`],
        ['GET', `/api/v1/spaces/${SPACE_ID}/compile/receipts/${requestId}`],
      ]);

      const unknown = await run(sandbox, ['compile', 'receipt', 'e'.repeat(64), '--context', context]);
      assert.equal(unknown.code, 1);
      assert.match(unknown.stderr, /^error: No such receipt \(not_found\)\n {2}No submission with this id was applied in this space/);

      const both = await run(sandbox, ['compile', 'receipt', requestId, '--context', context, '--space', 'manual']);
      assert.equal(both.code, 2);
      // Looking a receipt up reads nothing back: it says what was written then, not what is there now.
      assert.deepEqual(wikiReads(), []);
    });
  });
});
