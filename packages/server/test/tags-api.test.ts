import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { canonicalJson, type CompileOperation } from '@llmwiki/contracts';

import { main } from '../src/cli/main.ts';
import { startTestServer, type TestServer } from './support.ts';

/** Tags, typed relations and the graph through a real server, with real tokens and grants. */
describe('public API: tags, relations and the graph', () => {
  let server: TestServer;
  let manual: string;
  let closed: string;
  let writer: string;
  let reader: string;
  let outsider: string;
  let travel: string;
  let hotel: string;
  let travelEntry: string;
  let hotelEntry: string;

  const space = (): string => `/api/v1/spaces/${manual}`;
  const post = (token: string, path: string, body: unknown) => server.api('POST', `${space()}${path}`, { token, body });
  const get = (token: string, path: string) => server.api('GET', `${space()}${path}`, { token });
  const put = async (path: string, body: string): Promise<string> =>
    (await server.api('PUT', `${space()}/raw/by-path`, { token: writer, body: { path, body, expectedRev: 0, expectedStateSeq: 0 } })).body.rawId;
  const compile = async (request: Record<string, unknown>, operations: CompileOperation[]) => {
    const ctx = (await post(writer, '/compile/context', request)).body;
    const payload = {
      manifest: ctx.manifest,
      inputs: ctx.manifest.raws.map((raw: { rawId: string }) => ({ rawId: raw.rawId, status: 'done' })),
      operations,
    };
    const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
    return post(writer, '/compile/apply', { requestId, ...payload });
  };
  const entry = (title: string, rawIds: string[], extra: Partial<CompileOperation> = {}): CompileOperation => ({
    type: 'manual',
    title,
    summary: `${title}怎样办理`,
    body: `## 步骤\n\n办理${title}时先提交申请，再由主管审批，最后归档备查。\n`,
    addSources: rawIds,
    ...extra,
  });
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
    manual = await server.createSpace('manual');
    closed = await server.createSpace('closed');
    writer = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    reader = (await server.createAgent('reader-c', { space: 'manual', role: 'read' })).token.token;
    outsider = (await server.createAgent('outsider', { space: 'closed', role: 'write' })).token.token;
    travel = await put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销，住宿按住宿标准执行。\n');
    hotel = await put('policy/hotel.md', '# 住宿标准\n\n一类城市每晚 450 元。\n');
    hotelEntry = (await compile({ rawIds: [hotel] }, [entry('住宿标准', [hotel], { tags: ['制度/行政'] })])).body.objects[0].wikiId;
    const created = await compile({ rawIds: [travel] }, [
      entry('差旅报销', [travel], { tags: ['制度/财务'], relations: [{ type: 'depends_on', target: '住宿标准', sources: [travel] }] }),
    ]);
    assert.equal(created.status, 200, created.text);
    travelEntry = created.body.objects[0].wikiId;
  });

  after(async () => {
    await server.stop();
  });

  it('says which optional features it has', async () => {
    const meta = await server.api('GET', '/api/v1/meta');
    assert.deepEqual(meta.body.capabilities, ['tags', 'relations', 'graph']);
  });

  it('lets a writer tag entries and sources, and a reader only look', async () => {
    const tagged = await post(writer, '/tags', { kind: 'raw', id: travel, add: ['制度/财务', '原件'] });
    assert.deepEqual([tagged.status, tagged.body], [200, { kind: 'raw', id: travel, tags: ['制度/财务', '原件'] }]);
    assert.deepEqual((await post(writer, '/tags', { kind: 'wiki', id: travelEntry, add: ['常用'], remove: ['没有'] })).body.tags, ['制度/财务', '常用']);

    const listed = await get(reader, '/tags');
    assert.deepEqual(listed.body.tags, [
      { tag: '制度/行政', wikis: 1, raws: 0 },
      { tag: '制度/财务', wikis: 1, raws: 1 },
      { tag: '原件', wikis: 0, raws: 1 },
      { tag: '常用', wikis: 1, raws: 0 },
    ]);
    assert.deepEqual((await get(reader, `/wiki/${travelEntry}`)).body.tags, ['制度/财务', '常用']);
    assert.deepEqual((await get(reader, `/raw/${travel}`)).body.tags, ['制度/财务', '原件']);

    const refused = await post(reader, '/tags', { kind: 'wiki', id: travelEntry, add: ['x'] });
    assert.deepEqual([refused.status, refused.body.code], [403, 'forbidden']);
    // Neither the tags nor the objects of a space are visible from another one.
    assert.equal((await get(outsider, '/tags')).status, 403);
    assert.equal((await post(outsider, '/tags', { kind: 'wiki', id: travelEntry, add: ['x'] })).status, 403);
    const elsewhere = await server.api('POST', `/api/v1/spaces/${closed}/tags`, { token: outsider, body: { kind: 'wiki', id: travelEntry, add: ['x'] } });
    assert.deepEqual([elsewhere.status, elsewhere.body.code], [404, 'not_found']);
    assert.equal((await post(writer, '/tags', { kind: 'wiki', id: travelEntry, add: ['a,b'] })).status, 400);
    assert.equal((await post(writer, '/tags', { kind: 'wiki', id: travelEntry, add: ['a'], extra: 1 })).status, 400);
    assert.equal((await server.api('GET', `${space()}/tags`)).status, 401);
  });

  it('filters lists and queries by tag', async () => {
    const slugs = async (query: string) => (await get(reader, `/wiki?${query}`)).body.items.map((item: { slug: string }) => item.slug);
    assert.deepEqual(await slugs(`tag=${encodeURIComponent('制度')}`), ['住宿标准', '差旅报销']);
    assert.deepEqual(await slugs(`tag=${encodeURIComponent('制度/财务,常用')}`), ['差旅报销']);
    assert.deepEqual(await slugs(`tag=${encodeURIComponent('制度')}&tag=${encodeURIComponent('常用')}`), ['差旅报销']);
    assert.deepEqual(await slugs('type=concept'), []);
    assert.equal((await get(reader, `/wiki?tag=${encodeURIComponent('a#b')}`)).status, 400);
    assert.deepEqual(
      (await get(reader, `/raw?tag=${encodeURIComponent('原件')}`)).body.items.map((item: { path: string }) => item.path),
      ['policy/travel.md'],
    );

    const found = await post(reader, '/query', { query: '主管审批', tags: ['制度/行政'] });
    assert.deepEqual(found.body.wikis.map((hit: { slug: string; tags: string[] }) => [hit.slug, hit.tags]), [['住宿标准', ['制度/行政']]]);
    const everywhere = await server.api('POST', '/api/v1/query', { token: reader, body: { query: '主管审批', spaces: 'all', tags: ['常用'] } });
    assert.deepEqual(everywhere.body.wikis.map((hit: { slug: string }) => hit.slug), ['差旅报销']);
    assert.equal((await post(reader, '/query', { query: '主管审批', tags: 'x' })).status, 400);
  });

  it('shows a typed relation with its evidence, and from the other end', async () => {
    const from = (await get(reader, `/wiki/${travelEntry}`)).body;
    assert.deepEqual(from.outRelations, [
      { wikiId: hotelEntry, slug: '住宿标准', title: '住宿标准', type: 'depends_on', sources: [{ rawId: travel, path: 'policy/travel.md', citedRev: 1 }] },
    ]);
    assert.deepEqual((await get(reader, `/wiki/${hotelEntry}`)).body.inRelations, [
      { wikiId: travelEntry, slug: '差旅报销', title: '差旅报销', type: 'depends_on' },
    ]);
    // What a submission gets back when the relation is not acceptable.
    const refused = await compile({ wikiIds: [travelEntry] }, [
      entry('差旅报销', [], { wikiId: travelEntry, relations: [{ type: 'depends_on', target: '住宿标准', sources: [hotel] }] }),
    ]);
    assert.deepEqual([refused.status, refused.body.code], [400, 'invalid_request']);
    const unknown = await compile({ wikiIds: [travelEntry] }, [
      entry('差旅报销', [], { wikiId: travelEntry, relations: [{ type: 'depends_on', target: '没有这一条', sources: [travel] }] }),
    ]);
    assert.deepEqual([unknown.status, unknown.body.details.check], [422, 'unknown_link']);
  });

  it('serves the graph of a space to its readers', async () => {
    const graph = await get(reader, '/graph');
    assert.equal(graph.status, 200);
    assert.deepEqual(graph.body.nodes.map((node: { slug: string; degree: number }) => [node.slug, node.degree]).sort(), [
      ['住宿标准', 1],
      ['差旅报销', 1],
    ]);
    assert.deepEqual(graph.body.edges, [{ from: travelEntry, to: hotelEntry, kind: 'relation', relationType: 'depends_on' }]);
    assert.deepEqual([graph.body.focus, graph.body.truncated, graph.body.totals], [null, false, { nodes: 2, edges: 1 }]);

    const around = await get(reader, `/graph?focus=${encodeURIComponent('住宿标准')}&depth=1&limit=1`);
    assert.deepEqual([around.body.focus, around.body.nodes.length, around.body.truncated], [hotelEntry, 1, true]);
    assert.deepEqual((await get(reader, '/graph?kind=mention,related')).body.edges, []);
    assert.deepEqual((await get(reader, `/graph?tag=${encodeURIComponent('制度/财务')}`)).body.nodes.map((node: { slug: string }) => node.slug), ['差旅报销']);
    assert.equal((await get(reader, '/graph?kind=friendship')).status, 400);
    assert.equal((await get(reader, '/graph?depth=0')).status, 400);
    assert.equal((await get(reader, '/graph?focus=nothing-here')).status, 404);
    assert.equal((await get(outsider, '/graph')).status, 403);
  });

  it('lets the administrator list, rename and delete tags from the server', async () => {
    const listed = await adminCli('admin', 'tag', 'list', '--space', 'manual');
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /^TAG\s+ENTRIES\s+SOURCES\n制度\/行政\s+1\s+0\n制度\/财务\s+1\s+1\n/);

    const renamed = await adminCli('admin', 'tag', 'rename', '制度', '规章', '--space', 'manual');
    assert.equal(renamed.code, 0, renamed.stderr);
    assert.match(renamed.stdout, /2 entries and 1 sources changed/);
    assert.deepEqual((await get(reader, `/wiki/${travelEntry}`)).body.tags, ['常用', '规章/财务']);

    // Deleting needs to be said twice.
    assert.equal((await adminCli('admin', 'tag', 'delete', '规章', '--space', 'manual')).code, 2);
    const deleted = await adminCli('admin', 'tag', 'delete', '规章', '--space', 'manual', '--yes', '--json');
    assert.deepEqual(JSON.parse(deleted.stdout), { wikis: 2, raws: 1 });
    assert.deepEqual((await get(reader, '/tags')).body.tags.map((usage: { tag: string }) => usage.tag), ['原件', '常用']);
    assert.equal((await adminCli('admin', 'tag', 'delete', '规章', '--space', 'manual', '--yes')).code, 1);
    assert.equal((await adminCli('admin', 'tag', 'rename', '常用', 'a,b', '--space', 'manual')).code, 1);
    assert.equal((await adminCli('admin', 'tag', 'list')).code, 2);
  });
});
