import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import type { GraphResponse } from '@llmwiki/contracts';

import { startTestServer, type TestServer } from '../../server/test/support.ts';
import { renderDot, renderGraphText, renderMermaid } from '../src/commands/graph.ts';
import { makeSandbox, run, type Sandbox } from './support.ts';

const TRAVEL = '# 差旅报销\n\n出差返回后三十天内提交报销，住宿按住宿标准执行。\n';
const HOTEL = '# 住宿标准\n\n一类城市每晚 450 元，二类城市每晚 350 元。\n';

/** Tags, typed relations and the graph, the way an agent uses them: through the commands, against a real server. */
describe('tags, relations and the graph from the command line', () => {
  let server: TestServer;
  let url: string;
  let writer: string;
  let reader: string;
  let sandbox: Sandbox;

  const cli = (argv: string[]) => run(sandbox, argv);
  const json = async (argv: string[]) => {
    const result = await cli([...argv, '--json']);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const write = (path: string, text: string): string => {
    const file = join(sandbox.root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  /** Fetches a context for one source and writes a one-entry draft for it. */
  const draftFor = async (rawPath: string, name: string, meta: Record<string, unknown>, body: string) => {
    const context = join(sandbox.root, `ctx-${name}`);
    const fetched = (await json(['compile', 'context', '--raw-path', rawPath, '--out', context])).context;
    const rawId = fetched.raws[0].rawId as string;
    const draft = join(sandbox.root, `draft-${name}`);
    write(`draft-${name}/01-entry/meta.json`, JSON.stringify({ addSources: [rawId], ...meta }));
    write(`draft-${name}/01-entry/body.md`, body);
    write(`draft-${name}/inputs.json`, JSON.stringify({ [rawId]: { status: 'done' } }));
    return { context, draft, rawId, index: fetched };
  };

  before(async () => {
    server = await startTestServer();
    url = `http://127.0.0.1:${server.server.port}`;
    await server.createSpace('manual');
    writer = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    reader = (await server.createAgent('codex-b', { space: 'manual', role: 'read' })).token.token;
  });
  after(async () => {
    await server.stop();
  });
  beforeEach(() => {
    sandbox = makeSandbox();
    sandbox.saveLogin({ url, token: writer });
  });
  afterEach(() => sandbox.remove());

  it('tags sources on import, entries through a draft, and either by hand', async () => {
    write('docs/policy/travel.md', TRAVEL);
    write('docs/policy/hotel.md', HOTEL);
    const imported = await json(['raw', 'import', join(sandbox.root, 'docs'), '--tag', '制度', '--tag', '原件,2026']);
    assert.deepEqual(
      imported.files.map((file: { path: string; outcome: string; tags: string[] }) => [file.path, file.outcome, file.tags]),
      [
        ['policy/hotel.md', 'created', ['2026', '制度', '原件']],
        ['policy/travel.md', 'created', ['2026', '制度', '原件']],
      ],
    );
    // Importing the same files again with a tag they already carry sends nothing.
    const before = server.logs.length;
    const again = await json(['raw', 'import', join(sandbox.root, 'docs'), '--tag', '制度']);
    assert.deepEqual(again.files.map((file: { outcome: string; tags: string[] }) => [file.outcome, file.tags.length]), [['unchanged', 3], ['unchanged', 3]]);
    assert.equal(server.logs.slice(before).filter((line) => line.includes('"method":"POST"')).length, 0);

    const hotel = await draftFor(
      'policy/hotel.md',
      'hotel',
      { type: 'concept', title: '住宿标准', summary: '各类城市每晚的住宿上限', tags: ['制度/行政', '常用'] },
      '## 标准\n\n一类城市每晚 450 元，二类城市每晚 350 元。\n',
    );
    assert.deepEqual(hotel.index.tags, ['2026', '制度', '原件']);
    assert.equal((await cli(['compile', 'apply', '--context', hotel.context, '--draft', hotel.draft])).code, 0);

    const travel = await draftFor(
      'policy/travel.md',
      'travel',
      {
        type: 'manual',
        title: '差旅报销',
        summary: '出差报销的时限和住宿依据',
        tags: ['制度/财务'],
        relations: [{ type: 'depends_on', target: '住宿标准', sources: ['SELF'] }],
      },
      '## 步骤\n\n出差返回后三十天内提交报销，住宿按住宿标准执行，由主管审批后归档。\n',
    );
    // A relation needs a source that says so, and a type the rules know: both are caught before anything is sent.
    const metaFile = join(travel.draft, '01-entry', 'meta.json');
    const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
    writeFileSync(metaFile, JSON.stringify({ ...meta, relations: [{ type: 'likes', target: '住宿标准', sources: [] }], removeTags: 'x' }));
    const refused = await cli(['compile', 'apply', '--context', travel.context, '--draft', travel.draft]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /"relations" must be a list of \{"type": "\.\.\.", "target": "<slug>", "sources": \["<rawId>"\]\}/);
    assert.match(refused.stderr, /"removeTags" must be a list of non-empty strings/);
    writeFileSync(metaFile, JSON.stringify({ ...meta, relations: [{ type: 'likes', target: '住宿标准', sources: [travel.rawId] }] }));
    assert.match((await cli(['compile', 'apply', '--context', travel.context, '--draft', travel.draft])).stderr, /"relations": "type" must be one of: depends_on, part_of/);
    writeFileSync(metaFile, JSON.stringify({ ...meta, relations: [{ type: 'depends_on', target: '住宿标准', sources: [travel.rawId] }] }));
    const applied = await cli(['compile', 'apply', '--context', travel.context, '--draft', travel.draft]);
    assert.equal(applied.code, 0, applied.stderr);

    // By hand: an entry by slug, a source by path.
    const added = await cli(['tag', 'add', '常用', '审批', '--wiki', '差旅报销']);
    assert.equal(added.stdout, 'Entry 差旅报销 now carries: 制度/财务, 审批, 常用\n');
    assert.equal((await cli(['tag', 'remove', '审批', '--wiki', '差旅报销'])).stdout, 'Entry 差旅报销 now carries: 制度/财务, 常用\n');
    assert.equal((await cli(['tag', 'remove', '2026,原件', '--path', 'policy/travel.md'])).stdout, 'Source policy/travel.md now carries: 制度\n');
    assert.match((await cli(['tag', 'add', 'x'])).stderr, /exactly one of --wiki ID_OR_SLUG, --path SOURCE_PATH or --id RAW_ID/);
    assert.equal((await cli(['tag', 'add', 'x', '--wiki', '没有这一条'])).code, 1);

    const listed = await cli(['tag', 'list']);
    assert.match(listed.stdout, /^TAG\s+ENTRIES\s+SOURCES\n2026\s+0\s+1\n制度\s+0\s+2\n制度\/行政\s+1\s+0\n制度\/财务\s+1\s+0\n原件\s+0\s+1\n常用\s+2\s+0\n$/);

    // A reader sees tags and may not change them.
    sandbox.saveLogin({ url, token: reader });
    assert.equal((await cli(['tag', 'list'])).code, 0);
    const denied = await cli(['tag', 'add', 'x', '--wiki', '差旅报销']);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /\(forbidden\)/);
  });

  it('shows tags and relations where an entry is read, and filters by tag', async () => {
    const entry = await cli(['wiki', 'get', '差旅报销']);
    assert.match(entry.stdout, /Tags: {6}制度\/财务, 常用\n/);
    assert.match(entry.stdout, /Relations:\n {2}depends_on {2}住宿标准 {2}住宿标准 {2}\(w_[0-9a-z]{16}; says so: policy\/travel\.md@1\)\n/);
    assert.match((await cli(['wiki', 'get', '住宿标准'])).stdout, /Related from:\n {2}差旅报销 {2}depends_on {2}this entry/);

    const slugs = async (argv: string[]) => (await json(['wiki', 'list', ...argv])).items.map((item: { slug: string }) => item.slug);
    assert.deepEqual(await slugs([]), ['住宿标准', '差旅报销']);
    assert.deepEqual(await slugs(['--tag', '制度']), ['住宿标准', '差旅报销']);
    assert.deepEqual(await slugs(['--tag', '制度/财务']), ['差旅报销']);
    assert.deepEqual(await slugs(['--tag', '制度', '--type', 'concept']), ['住宿标准']);
    assert.equal((await cli(['wiki', 'list', '--tag', '没人用'])).stdout, 'No wiki entries in this space match.\n');
    assert.deepEqual((await json(['raw', 'list', '--tag', '原件'])).items.map((item: { path: string }) => item.path), ['policy/hotel.md']);

    const found = await cli(['query', '--tag', '制度/财务', '住宿']);
    assert.match(found.stdout, /^Results for "住宿" in space manual, tagged 制度\/财务\n/);
    assert.match(found.stdout, /1\. 差旅报销 {2}\[manual\]/);
    assert.match(found.stdout, / {3}Tags: 制度\/财务, 常用\n {3}Relations: depends_on 住宿标准\n/);
    assert.doesNotMatch(found.stdout, /住宿标准 {2}\[concept\]/);
    // Without the filter the other entry is found as well.
    assert.match((await cli(['query', '住宿'])).stdout, /住宿标准 {2}\[concept\]/);
  });

  it('prints the graph as text, Mermaid or DOT', async () => {
    const text = await cli(['graph']);
    assert.match(text.stdout, /^2 entries, 1 edge\n\nEntries \(links in and out\)\n/);
    assert.match(text.stdout, / {2}差旅报销 {2}\[manual\] {2}1 {2}#制度\/财务 #常用\n/);
    assert.match(text.stdout, /\nEdges\n {2}差旅报销 {2}--depends_on--> {2}住宿标准\n$/);

    const mermaid = await cli(['graph', '--focus', '住宿标准', '--depth', '2', '--format', 'mermaid']);
    assert.equal(mermaid.stdout, 'graph LR\n  n1["住宿标准"]\n  n2["差旅报销"]\n  n2 -->|depends_on| n1\n');
    const dot = await cli(['graph', '--format', 'dot', '--edges', 'relation']);
    assert.match(dot.stdout, /^digraph llmwiki \{\n {2}rankdir=LR;\n/);
    assert.match(dot.stdout, /"w_[0-9a-z]{16}" -> "w_[0-9a-z]{16}" \[label="depends_on"\];\n\}\n$/);
    assert.deepEqual((await json(['graph', '--edges', 'mention'])).edges, []);
    // Asked for both, the caller gets both: the graph as data, and the diagram inside it.
    const both = await json(['graph', '--focus', '住宿标准', '--format', 'mermaid']);
    assert.equal(both.nodes.length, 2);
    assert.deepEqual(both.rendering, { format: 'mermaid', text: 'graph LR\n  n1["住宿标准"]\n  n2["差旅报销"]\n  n2 -->|depends_on| n1' });
    assert.equal((await json(['graph'])).rendering, undefined);
    assert.equal((await json(['graph', '--limit', '1'])).truncated, true);

    for (const [argv, message] of [
      [['graph', '--format', 'png'], /--format must be one of: text, mermaid, dot/],
      [['graph', '--depth', '2'], /--depth needs --focus/],
      [['graph', '--focus', 'x', '--depth', '9'], /--depth must be a whole number from 1 to 3/],
      [['graph', '--edges', 'friendship'], /--edges takes one or more of: mention, related, relation/],
    ] as const) {
      const result = await cli([...argv]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, message);
    }
    assert.equal((await cli(['graph', '--focus', '没有这一条'])).code, 1);
  });

  it('writes tags and relations into an export', async () => {
    const dir = join(sandbox.root, 'export');
    assert.equal((await cli(['export', '--out', dir])).code, 0);
    const exported = readFileSync(join(dir, 'wiki', '差旅报销.md'), 'utf8');
    assert.match(exported, /\nrelations:\n {2}- type: "depends_on"\n {4}target: "住宿标准"\n {4}source: "policy\/travel\.md"\n/);
    assert.match(exported, /\ntags:\n {2}- "制度\/财务"\n {2}- "常用"\n/);
    // An entry without either says nothing about them.
    const plain = readFileSync(join(dir, 'wiki', '住宿标准.md'), 'utf8');
    assert.doesNotMatch(plain, /\nrelations:/);
    assert.match(plain, /\ntags:\n {2}- "制度\/行政"\n {2}- "常用"\n/);
  });
});

describe('graph output', () => {
  const graph: GraphResponse = {
    spaceId: 's_0000000000000001',
    focus: null,
    nodes: [
      { wikiId: 'w_000000000000000a', slug: 'refund-policy', title: 'Refund "policy"\nfor stores', type: 'concept', tags: [], degree: 3 },
      { wikiId: 'w_000000000000000b', slug: 'till', title: 'Till', type: 'entity', tags: ['ops'], degree: 2 },
      { wikiId: 'w_000000000000000c', slug: 'lonely', title: 'Lonely', type: 'manual', tags: [], degree: 0 },
    ],
    edges: [
      { from: 'w_000000000000000a', to: 'w_000000000000000b', kind: 'mention' },
      { from: 'w_000000000000000a', to: 'w_000000000000000b', kind: 'related' },
      { from: 'w_000000000000000b', to: 'w_000000000000000a', kind: 'relation', relationType: 'part_of' },
    ],
    truncated: true,
    totals: { nodes: 40, edges: 77 },
  };

  it('keeps a quote or a line break in a title from breaking the diagram', () => {
    assert.equal(
      renderMermaid(graph),
      [
        'graph LR',
        '  n1["Refund #quot;policy#quot; for stores"]',
        '  n2["Till"]',
        '  n3["Lonely"]',
        '  n1 --> n2',
        '  n1 -.-> n2',
        '  n2 -->|part_of| n1',
        '  %% Showing 3 entries of 40; raise --limit, or narrow it with --focus, --tag or --type.',
      ].join('\n'),
    );
    const dot = renderDot(graph);
    assert.match(dot, /"w_000000000000000a" \[label="Refund \\"policy\\" for stores"\];/);
    assert.match(dot, /"w_000000000000000a" -> "w_000000000000000b" \[style=dashed\];/);
    assert.match(dot, /\/\/ Showing 3 entries of 40/);
  });

  it('says in text how much of the graph is shown', () => {
    const text = renderGraphText(graph);
    assert.match(text, /^3 entries, 3 edges\nShowing 3 entries of 40;/);
    assert.match(text, / {2}till {2}\[entity\] {2}2 {2}#ops\n/);
    assert.match(text, / {2}till {2}--part_of--> {2}refund-policy$/);
    assert.equal(renderGraphText({ ...graph, nodes: [], edges: [], truncated: false }), '0 entries, 0 edges');
  });
});
