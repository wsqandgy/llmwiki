import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { canonicalJson, type CompileContextResponse, type CompileInput, type CompileOperation, type CompileReceipt } from '@llmwiki/contracts';

import { applyCompile, type CompileActor } from '../src/compile/apply.ts';
import { buildCompileContext } from '../src/compile/context.ts';
import { isApiError } from '../src/errors.ts';
import { buildGraph } from '../src/graph/service.ts';
import { purgeRaw, purgeWikiRevisions } from '../src/purge/service.ts';
import { archiveRaw, getRawById, importRaw, listRaw, prepareImport } from '../src/raw/service.ts';
import { findIndexProblems } from '../src/retrieval/index-writer.ts';
import { search } from '../src/retrieval/search.ts';
import { loadRules, replaceRules } from '../src/rules/store.ts';
import { changeTags, deleteTag, listTags, normalizeTag, renameTag } from '../src/tags/service.ts';
import { archiveWiki } from '../src/wiki/admin.ts';
import { getWiki, listWiki } from '../src/wiki/service.ts';
import { createTestDb, insertAgent, insertSpace, type TestDb } from './helpers.ts';

const WRITER: CompileActor = { agentId: 'a_writer', agentName: 'codex-a', ownerNote: 'docs team' };
const AGENT = { kind: 'agent', id: WRITER.agentId, name: WRITER.agentName, ownerNote: WRITER.ownerNote } as const;
const SPACE = 's_manual';

describe('tags, typed relations and the graph', () => {
  let t: TestDb;
  const deps = () => ({ db: t.db, clock: t.clock });
  const count = (sql: string, params: Array<string | number> = []): number => t.db.get<{ n: number }>(sql, params)!.n;

  const put = (path: string, body: string, spaceId = SPACE): string =>
    importRaw(deps(), spaceId, WRITER, prepareImport(path, body), { rev: 0, stateSeq: 0 }).rawId;
  const context = (request: Record<string, unknown>): CompileContextResponse => buildCompileContext(t.db, SPACE, request, loadRules(t.db));
  const submit = (ctx: CompileContextResponse, operations: CompileOperation[], inputs?: CompileInput[]): CompileReceipt => {
    const payload = {
      manifest: ctx.manifest,
      inputs: inputs ?? ctx.manifest.raws.map((raw) => ({ rawId: raw.rawId, status: 'done' as const })),
      operations,
    };
    const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
    return applyCompile(deps(), SPACE, WRITER, { requestId, ...payload });
  };
  const rejects = (fn: () => unknown, code: string, message?: RegExp): Record<string, unknown> => {
    let details: Record<string, unknown> | undefined;
    assert.throws(fn, (error: unknown) => {
      if (!isApiError(error)) throw error;
      assert.equal(error.code, code, error.message);
      if (message) assert.match(error.message, message);
      details = error.details ?? {};
      return true;
    });
    return details!;
  };
  const entry = (title: string, rawIds: string[], extra: Partial<CompileOperation> = {}): CompileOperation => ({
    type: 'manual',
    title,
    summary: `${title}怎样办理`,
    body: `## 步骤\n\n办理${title}时先提交申请，再由主管审批，最后归档备查。\n`,
    addSources: rawIds,
    ...extra,
  });
  const tag = (kind: 'wiki' | 'raw', id: string, add: string[] = [], remove: string[] = []): string[] =>
    changeTags(deps(), SPACE, AGENT, { kind, id, ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) }).tags;

  /** Three sources and one entry from each: 差旅报销, 住宿标准, 发票规范. */
  const seed = () => {
    const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销，住宿按住宿标准执行。\n');
    const hotel = put('policy/hotel.md', '# 住宿标准\n\n一类城市每晚 450 元。\n');
    const invoice = put('policy/invoice.md', '# 发票规范\n\n发票抬头必须是公司全称。\n');
    const [hotelEntry] = submit(context({ rawIds: [hotel] }), [entry('住宿标准', [hotel])]).objects;
    const [invoiceEntry] = submit(context({ rawIds: [invoice] }), [entry('发票规范', [invoice])]).objects;
    const [travelEntry] = submit(context({ rawIds: [travel] }), [entry('差旅报销', [travel])]).objects;
    return { travel, hotel, invoice, travelEntry: travelEntry!.wikiId, hotelEntry: hotelEntry!.wikiId, invoiceEntry: invoiceEntry!.wikiId };
  };

  beforeEach(() => {
    t = createTestDb();
    insertAgent(t.db, WRITER.agentId, WRITER.agentName);
    insertSpace(t.db, SPACE, 'manual');
    insertSpace(t.db, 's_private', 'private');
  });

  afterEach(() => {
    assert.deepEqual(findIndexProblems(t.db), [], 'the search index must match the business tables after every test');
    t.close();
  });

  describe('tags', () => {
    it('tidies a tag and refuses what could not be told apart or typed', () => {
      assert.deepEqual(normalizeTag('  制度 /  人事  '), { tag: '制度/人事', key: '制度/人事' });
      assert.deepEqual(normalizeTag('ＨＲ  Policy'), { tag: 'HR Policy', key: 'hr policy' });
      for (const bad of ['', '  ', '/a', 'a/', 'a//b', 'a,b', '#a', 'a\u0000b', 'x'.repeat(41), 42]) {
        assert.throws(() => normalizeTag(bad), (error: unknown) => isApiError(error) && error.code === 'invalid_request', String(bad));
      }
    });

    it('adds and removes as sets, keeps the first spelling, and leaves versions alone', () => {
      const { travelEntry, hotelEntry, travel } = seed();
      const before = getWiki(t.db, SPACE, travelEntry);

      assert.deepEqual(tag('wiki', travelEntry, ['制度/财务', 'HR']), ['hr', '制度/财务'].map((key) => (key === 'hr' ? 'HR' : key)));
      // The same change again changes nothing, and writes nothing to the audit trail.
      const audits = count(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'tags.change'`);
      assert.deepEqual(tag('wiki', travelEntry, ['制度/财务', 'hr']), ['HR', '制度/财务']);
      assert.equal(count(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'tags.change'`), audits);
      // Another entry writing the tag differently gets the spelling the space already has.
      assert.deepEqual(tag('wiki', hotelEntry, ['hr']), ['HR']);
      assert.deepEqual(tag('raw', travel, ['Hr', '原始制度']), ['HR', '原始制度']);
      assert.deepEqual(tag('wiki', travelEntry, [], ['HR', '没有这个']), ['制度/财务']);

      const after = getWiki(t.db, SPACE, travelEntry);
      assert.deepEqual([after.rev, after.stateSeq], [before.rev, before.stateSeq]);
      assert.deepEqual(after.tags, ['制度/财务']);
      assert.deepEqual(getRawById(t.db, SPACE, travel).tags, ['HR', '原始制度']);
      assert.deepEqual(listTags(t.db, SPACE).tags, [
        { tag: 'HR', wikis: 1, raws: 1 },
        { tag: '制度/财务', wikis: 1, raws: 0 },
        { tag: '原始制度', wikis: 0, raws: 1 },
      ]);
      // Nothing of the tags themselves in the audit trail.
      for (const row of t.db.all<{ detail: string }>(`SELECT detail FROM audit_events WHERE action LIKE 'tags.%'`)) {
        assert.doesNotMatch(row.detail, /HR|制度|原始/);
      }
    });

    it('refuses a change that names nothing, both ways at once, an unknown object, or too many tags', () => {
      const { travelEntry } = seed();
      rejects(() => changeTags(deps(), SPACE, AGENT, { kind: 'wiki', id: travelEntry }), 'invalid_request');
      rejects(() => changeTags(deps(), SPACE, AGENT, { kind: 'wiki', id: travelEntry, add: ['a'], remove: ['A'] }), 'invalid_request');
      rejects(() => changeTags(deps(), SPACE, AGENT, { kind: 'page', id: travelEntry, add: ['a'] }), 'invalid_request');
      rejects(() => changeTags(deps(), SPACE, AGENT, { kind: 'wiki', id: 'w_0000000000000000', add: ['a'] }), 'not_found');
      // An entry of another space is not found either.
      rejects(() => changeTags(deps(), 's_private', AGENT, { kind: 'wiki', id: travelEntry, add: ['a'] }), 'not_found');
      tag('wiki', travelEntry, Array.from({ length: 20 }, (_, index) => `t${index}`));
      rejects(() => tag('wiki', travelEntry, ['one-too-many']), 'invalid_request', /at most 20/);
      // The refused change left nothing behind.
      assert.equal(getWiki(t.db, SPACE, travelEntry).tags.length, 20);
      // A withdrawn entry cannot be tagged: nothing about it is confirmed to an agent.
      archiveWiki(deps(), SPACE, travelEntry);
      rejects(() => tag('wiki', travelEntry, [], ['t1']), 'not_found');
    });

    it('filters lists and searches, a parent tag standing for its children', () => {
      const { travelEntry, hotelEntry, invoiceEntry, travel, hotel } = seed();
      tag('wiki', travelEntry, ['制度/财务', '常用']);
      tag('wiki', hotelEntry, ['制度/行政']);
      tag('wiki', invoiceEntry, ['制度']);
      tag('raw', travel, ['制度/财务']);
      tag('raw', hotel, ['行政']);
      const slugs = (tags: string[], type?: string) =>
        listWiki(t.db, SPACE, { tags: tags.map((value) => normalizeTag(value)), ...(type ? { type } : {}) }).items.map((item) => item.slug);

      assert.deepEqual(slugs(['制度']), ['住宿标准', '发票规范', '差旅报销']);
      assert.deepEqual(slugs(['制度/财务']), ['差旅报销']);
      assert.deepEqual(slugs(['制度', '常用']), ['差旅报销']);
      // "制" is not a parent of "制度": the boundary is the slash.
      assert.deepEqual(slugs(['制']), []);
      assert.deepEqual(slugs(['制度'], 'concept'), []);
      assert.deepEqual(listWiki(t.db, SPACE).items.find((item) => item.slug === '差旅报销')!.tags, ['制度/财务', '常用']);
      assert.deepEqual(listRaw(t.db, SPACE, { tags: [normalizeTag('制度')] }).items.map((item) => item.path), ['policy/travel.md']);

      // Every entry says "主管审批"; the tag decides which of them come back.
      assert.equal(search(t.db, { spaceIds: [SPACE], query: '主管审批' }).wikis.length, 3);
      const finance = search(t.db, { spaceIds: [SPACE], query: '主管审批', tags: ['制度/财务'] });
      assert.deepEqual(finance.wikis.map((hit) => [hit.slug, hit.tags]), [['差旅报销', ['制度/财务', '常用']]]);
      assert.equal(search(t.db, { spaceIds: [SPACE], query: '主管审批', tags: ['制度'] }).wikis.length, 3);
      // Sources are filtered by their own tags.
      assert.deepEqual(search(t.db, { spaceIds: [SPACE], query: '每晚 450 元', tags: ['行政'] }).raws.map((hit) => [hit.path, hit.tags]), [['policy/hotel.md', ['行政']]]);
      assert.deepEqual(search(t.db, { spaceIds: [SPACE], query: '每晚 450 元', tags: ['制度/财务'] }).raws, []);
      // An exact name does not get past the filter.
      assert.deepEqual(search(t.db, { spaceIds: [SPACE], query: '住宿标准', tags: ['制度/财务'] }).wikis, []);
      assert.deepEqual(search(t.db, { spaceIds: [SPACE], query: '住宿标准', tags: ['没人用'] }).raws, []);
      rejects(() => search(t.db, { spaceIds: [SPACE], query: '住宿', tags: 'x' }), 'invalid_request');
    });

    it('is set through a compile draft, kept on update, and offered for reuse', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const [created] = submit(context({ rawIds: [travel] }), [entry('差旅报销', [travel], { tags: ['制度/财务', '常用'] })]).objects;
      assert.deepEqual(getWiki(t.db, SPACE, created!.wikiId).tags, ['制度/财务', '常用']);

      const ctx = context({ wikiIds: [created!.wikiId] });
      assert.deepEqual(ctx.candidates[0]!.tags, ['制度/财务', '常用']);
      assert.deepEqual(ctx.tags, [
        { tag: '制度/财务', wikis: 1, raws: 0 },
        { tag: '常用', wikis: 1, raws: 0 },
      ]);
      // An update that says nothing about tags keeps them; one that removes, removes.
      submit(ctx, [entry('差旅报销', [], { wikiId: created!.wikiId, tags: ['出差'], removeTags: ['常用'] })]);
      assert.deepEqual(getWiki(t.db, SPACE, created!.wikiId).tags, ['出差', '制度/财务']);
      rejects(() => submit(context({ rawIds: [travel] }), [entry('差旅报销补充', [travel], { removeTags: ['出差'] })]), 'invalid_request', /only applies when updating/);
      rejects(() => submit(context({ rawIds: [travel] }), [entry('差旅报销补充', [travel], { tags: ['a,b'] })]), 'invalid_request');
    });

    it('lets the administrator rename, merge and delete, children included', () => {
      const { travelEntry, hotelEntry, invoiceEntry, travel } = seed();
      tag('wiki', travelEntry, ['policy/finance', 'rules']);
      tag('wiki', hotelEntry, ['policy']);
      tag('wiki', invoiceEntry, ['Rules/finance']);
      tag('raw', travel, ['policy/finance']);

      // "policy" becomes "rules": its child follows, and where "rules" was already there the two merge.
      assert.deepEqual(renameTag(deps(), SPACE, 'Policy', 'rules'), { wikis: 2, raws: 1 });
      assert.deepEqual(getWiki(t.db, SPACE, travelEntry).tags, ['rules', 'Rules/finance']);
      assert.deepEqual(getWiki(t.db, SPACE, hotelEntry).tags, ['rules']);
      assert.deepEqual(getRawById(t.db, SPACE, travel).tags, ['Rules/finance']);
      // A change of spelling alone reaches every object.
      renameTag(deps(), SPACE, 'rules', 'Rules');
      assert.deepEqual(listTags(t.db, SPACE).tags.map((usage) => usage.tag), ['Rules', 'Rules/finance']);
      rejects(() => renameTag(deps(), SPACE, 'nothing', 'x'), 'not_found');

      assert.deepEqual(deleteTag(deps(), SPACE, 'rules/finance'), { wikis: 2, raws: 1 });
      assert.deepEqual(listTags(t.db, SPACE).tags, [{ tag: 'Rules', wikis: 2, raws: 0 }]);
      assert.deepEqual(deleteTag(deps(), SPACE, 'RULES'), { wikis: 2, raws: 0 });
      rejects(() => deleteTag(deps(), SPACE, 'rules'), 'not_found');
    });

    it('counts only what is in service, and goes when the content is purged', () => {
      const { travelEntry, hotelEntry, travel, hotel } = seed();
      tag('wiki', travelEntry, ['秘密项目']);
      tag('wiki', hotelEntry, ['秘密项目']);
      tag('raw', travel, ['秘密项目']);
      tag('raw', hotel, ['秘密项目']);

      // Archiving a source hides its entry; both keep their tags for when they come back.
      archiveRaw(deps(), SPACE, hotel);
      assert.deepEqual(listTags(t.db, SPACE).tags, [{ tag: '秘密项目', wikis: 1, raws: 1 }]);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_tags'), 2);

      purgeRaw(deps(), SPACE, travel, { withEntries: true });
      assert.equal(count('SELECT COUNT(*) AS n FROM raw_tags WHERE raw_id = ?', [travel]), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_tags WHERE wiki_id = ?', [travelEntry]), 0);
      purgeWikiRevisions(deps(), SPACE, hotelEntry, 'all');
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_tags'), 0);
      assert.deepEqual(listTags(t.db, SPACE).tags, []);
    });
  });

  describe('typed relations', () => {
    it('records a relation with the sources that say so, and shows it from both ends', () => {
      const { travel, travelEntry, hotelEntry } = seed();
      const ctx = context({ wikiIds: [travelEntry] });
      const receipt = submit(ctx, [entry('差旅报销', [], { wikiId: travelEntry, relations: [{ type: 'depends_on', target: '住宿标准', sources: [travel] }] })]);
      assert.equal(receipt.objects[0]!.droppedRelations, undefined);

      const from = getWiki(t.db, SPACE, travelEntry);
      assert.deepEqual(from.outRelations, [
        { wikiId: hotelEntry, slug: '住宿标准', title: '住宿标准', type: 'depends_on', sources: [{ rawId: travel, path: 'policy/travel.md', citedRev: 1 }] },
      ]);
      assert.deepEqual(from.inRelations, []);
      assert.deepEqual(getWiki(t.db, SPACE, hotelEntry).inRelations, [{ wikiId: travelEntry, slug: '差旅报销', title: '差旅报销', type: 'depends_on' }]);
      // The next context shows the relation the way a draft writes it.
      assert.deepEqual(context({ wikiIds: [travelEntry] }).candidates[0]!.relations, [{ type: 'depends_on', target: '住宿标准', sources: [travel] }]);
      // A search hit carries it too.
      const hit = search(t.db, { spaceIds: [SPACE], query: '差旅报销' }).wikis[0]!;
      assert.deepEqual(hit.relations, [{ wikiId: hotelEntry, slug: '住宿标准', title: '住宿标准', type: 'depends_on' }]);
    });

    it('can relate two entries written in the same submission', () => {
      const guide = put('ops/guide.md', '# 开店指南\n\n开店前检查收银系统，收银系统的使用见收银手册。\n');
      const receipt = submit(context({ rawIds: [guide] }), [
        entry('开店指南', [guide], { relations: [{ type: 'uses', target: '收银手册', sources: [guide] }] }),
        entry('收银手册', [guide]),
      ]);
      const [first, second] = receipt.objects;
      assert.deepEqual(getWiki(t.db, SPACE, first!.wikiId).outRelations.map((relation) => [relation.type, relation.wikiId]), [['uses', second!.wikiId]]);
    });

    it('refuses an unknown type, a missing target, itself, and evidence that is not a source of the entry', () => {
      const { travel, hotel, travelEntry } = seed();
      const update = (relations: NonNullable<CompileOperation['relations']>, extra: Partial<CompileOperation> = {}) =>
        submit(context({ wikiIds: [travelEntry] }), [entry('差旅报销', [], { wikiId: travelEntry, relations, ...extra })]);

      rejects(() => update([{ type: 'likes', target: '住宿标准', sources: [travel] }]), 'invalid_request', /must be one of: depends_on/);
      assert.equal(rejects(() => update([{ type: 'uses', target: '没有这一条', sources: [travel] }]), 'content_rejected')['check'], 'unknown_link');
      assert.equal(rejects(() => update([{ type: 'uses', target: '差旅报销', sources: [travel] }]), 'content_rejected')['check'], 'self_link');
      // The hotel source exists, but this entry does not cite it.
      rejects(() => update([{ type: 'uses', target: '住宿标准', sources: [hotel] }]), 'invalid_request', /not a source of this entry/);
      rejects(() => update([{ type: 'uses', target: '住宿标准', sources: [] }]), 'invalid_request', /at least one source/);
      rejects(() => update([{ type: 'uses', target: '住宿标准' } as never]), 'invalid_request');
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_relations'), 0);

      // The rules decide the vocabulary and the limit.
      replaceRules(t.db, t.clock, { version: 'team-v1', text: 'rules', config: { relations: { types: { blocks: { zh: '阻塞', en: 'blocks' } }, symmetric: [], maxPerEntry: 1 } } });
      rejects(() => update([{ type: 'depends_on', target: '住宿标准', sources: [travel] }]), 'invalid_request', /must be one of: blocks/);
      rejects(
        () =>
          update([
            { type: 'blocks', target: '住宿标准', sources: [travel] },
            { type: 'blocks', target: '发票规范', sources: [travel] },
          ]),
        'invalid_request',
        /the limit is 1/,
      );
      update([{ type: 'blocks', target: '住宿标准', sources: [travel] }]);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_relations'), 1);
      rejects(() => replaceRules(t.db, t.clock, { version: 'team-v2', text: 'rules', config: { relations: { symmetric: ['nope'] } } }), 'invalid_request');
    });

    it('keeps relations on update, merges their evidence, and removes only what is named', () => {
      const { travel, travelEntry, hotelEntry, invoiceEntry } = seed();
      const extra = put('policy/travel-2026.md', '# 差旅报销补充\n\n住宿超标部分自付，发票须符合发票规范。\n');
      const update = (operation: Partial<CompileOperation>, rawIds: string[] = []) =>
        submit(context({ rawIds, wikiIds: [travelEntry] }), [entry('差旅报销', [], { wikiId: travelEntry, ...operation })]);

      update({
        relations: [
          { type: 'depends_on', target: '住宿标准', sources: [travel] },
          { type: 'uses', target: '发票规范', sources: [travel] },
        ],
      });
      // An update that says nothing about relations keeps both.
      update({ summary: '差旅报销的时限与材料' });
      assert.equal(getWiki(t.db, SPACE, travelEntry).outRelations.length, 2);

      // Stating one again from a new source adds that source to its evidence.
      update({ addSources: [extra], relations: [{ type: 'depends_on', target: '住宿标准', sources: [extra] }] }, [extra]);
      const merged = getWiki(t.db, SPACE, travelEntry).outRelations.find((relation) => relation.type === 'depends_on')!;
      assert.deepEqual(merged.sources.map((source) => source.path), ['policy/travel-2026.md', 'policy/travel.md']);

      update({ removeRelations: [{ type: 'uses', target: '发票规范', reason: '原文并没有这层关系' }] });
      const kept = getWiki(t.db, SPACE, travelEntry);
      assert.deepEqual(kept.outRelations.map((relation) => [relation.type, relation.wikiId]), [['depends_on', hotelEntry]]);
      assert.deepEqual(getWiki(t.db, SPACE, invoiceEntry).inRelations, []);
      const notes = t.db.get<{ notes: string }>('SELECT change_notes AS notes FROM wiki_versions WHERE space_id = ? AND wiki_id = ? AND rev = ?', [SPACE, travelEntry, kept.rev])!;
      assert.deepEqual(JSON.parse(notes.notes).removedRelations, [{ type: 'uses', target: '发票规范', reason: '原文并没有这层关系' }]);
      // History keeps what each revision said.
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_relations WHERE wiki_id = ? AND wiki_rev = ?', [travelEntry, kept.rev - 1]), 2);
    });

    it('lets go of a relation whose only evidence stops being a source, and of one to a withdrawn entry', () => {
      const { travel, travelEntry, hotelEntry, invoiceEntry } = seed();
      const extra = put('policy/travel-2026.md', '# 差旅报销补充\n\n住宿超标部分自付，发票须符合发票规范。\n');
      const update = (operation: Partial<CompileOperation>, rawIds: string[] = []) =>
        submit(context({ rawIds, wikiIds: [travelEntry] }), [entry('差旅报销', [], { wikiId: travelEntry, ...operation })]).objects[0]!;

      update(
        {
          addSources: [extra],
          relations: [
            { type: 'depends_on', target: '住宿标准', sources: [travel, extra] },
            { type: 'uses', target: '发票规范', sources: [extra] },
          ],
        },
        [extra],
      );
      // Dropping the source takes away the relation it alone supported; the other keeps its remaining evidence.
      const receipt = update({ removeSources: [{ rawId: extra, reason: '补充规定已并入正文' }] });
      assert.deepEqual(receipt.droppedRelations, [{ type: 'uses', target: '发票规范', reason: 'no_source_left' }]);
      const now = getWiki(t.db, SPACE, travelEntry);
      assert.deepEqual(now.outRelations.map((relation) => [relation.slug, relation.sources.map((source) => source.rawId)]), [['住宿标准', [travel]]]);

      // The other entry is archived: the relation no longer shows, and the next update leaves it behind.
      archiveWiki(deps(), SPACE, hotelEntry);
      assert.deepEqual(getWiki(t.db, SPACE, travelEntry).outRelations, []);
      assert.deepEqual(update({ summary: '差旅报销的时限' }).droppedRelations, [{ type: 'depends_on', target: '住宿标准', reason: 'target_withdrawn' }]);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_relations WHERE wiki_id = ? AND wiki_rev = ?', [travelEntry, getWiki(t.db, SPACE, travelEntry).rev]), 0);
      assert.deepEqual(getWiki(t.db, SPACE, invoiceEntry).inRelations, []);
    });

    it('replaces a retired entry by its placeholder in the receipts that named it', () => {
      const { travel, travelEntry, hotelEntry } = seed();
      submit(context({ wikiIds: [travelEntry] }), [entry('差旅报销', [], { wikiId: travelEntry, relations: [{ type: 'depends_on', target: '住宿标准', sources: [travel] }] })]);
      archiveWiki(deps(), SPACE, hotelEntry);
      submit(context({ wikiIds: [travelEntry] }), [entry('差旅报销', [], { wikiId: travelEntry, summary: '时限' })]);
      purgeWikiRevisions(deps(), SPACE, hotelEntry, 'all');
      const receipts = t.db.all<{ result: string }>('SELECT result FROM compile_receipts').map((row) => row.result).join('\n');
      assert.match(receipts, new RegExp(`"target":"purged-${hotelEntry}"`));
      assert.doesNotMatch(receipts, /"target":"住宿标准"/);
    });

    it('brings an entry into a result through a typed relation, and says which', () => {
      const { travel, travelEntry } = seed();
      const spare = put('ops/receipt.md', '# 票据粘贴\n\n票据按时间顺序粘贴在 A4 纸上。\n');
      const [spareEntry] = submit(context({ rawIds: [spare] }), [entry('票据粘贴', [spare])]).objects;
      submit(context({ rawIds: [travel], wikiIds: [travelEntry] }), [
        entry('差旅报销', [], { wikiId: travelEntry, relations: [{ type: 'uses', target: '票据粘贴', sources: [travel] }] }),
      ]);
      const found = search(t.db, { spaceIds: [SPACE], query: '差旅报销' });
      const neighbour = found.wikis.find((hit) => hit.wikiId === spareEntry!.wikiId)!;
      assert.deepEqual(neighbour.via, { wikiId: travelEntry, slug: '差旅报销', linkType: 'relation', relationType: 'uses', direction: 'out' });
      // Seen from the other end.
      const back = search(t.db, { spaceIds: [SPACE], query: '票据粘贴' }).wikis.find((hit) => hit.wikiId === travelEntry)!;
      assert.deepEqual(back.via, { wikiId: spareEntry!.wikiId, slug: '票据粘贴', linkType: 'relation', relationType: 'uses', direction: 'in' });
      // A tag filter applies to what comes along as context, too.
      changeTags(deps(), SPACE, AGENT, { kind: 'wiki', id: travelEntry, add: ['财务'] });
      assert.deepEqual(search(t.db, { spaceIds: [SPACE], query: '差旅报销', tags: ['财务'] }).wikis.map((hit) => hit.wikiId), [travelEntry]);
    });

    it('cannot record evidence that the revision does not cite', () => {
      const { hotel, travelEntry, hotelEntry } = seed();
      // Straight at the tables: the foreign key is the rule, whatever the code above it does.
      t.db.run('INSERT INTO wiki_relations (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type) VALUES (?, ?, 1, ?, ?)', [SPACE, travelEntry, hotelEntry, 'uses']);
      assert.throws(() =>
        t.db.run('INSERT INTO wiki_relation_sources (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type, raw_id) VALUES (?, ?, 1, ?, ?, ?)', [
          SPACE,
          travelEntry,
          hotelEntry,
          'uses',
          hotel,
        ]),
      );
      t.db.run('DELETE FROM wiki_relations');
    });
  });

  describe('graph', () => {
    /** 差旅报销 → 住宿标准 (mention + depends_on), 差旅报销 ~ 发票规范 (related), 发票规范 → 住宿标准 (similar_to). */
    const linked = () => {
      const ids = seed();
      submit(context({ wikiIds: [ids.travelEntry] }), [
        entry('差旅报销', [], {
          wikiId: ids.travelEntry,
          body: '## 步骤\n\n出差返回后三十天内提交报销，住宿按[[住宿标准]]执行，由主管审批后归档备查。\n',
          related: ['发票规范'],
          relations: [{ type: 'depends_on', target: '住宿标准', sources: [ids.travel] }],
        }),
      ]);
      submit(context({ wikiIds: [ids.invoiceEntry] }), [
        entry('发票规范', [], { wikiId: ids.invoiceEntry, relations: [{ type: 'similar_to', target: '住宿标准', sources: [ids.invoice] }] }),
      ]);
      const lone = put('ops/misc.md', '# 工牌补办\n\n工牌遗失后到前台登记补办。\n');
      const [loneEntry] = submit(context({ rawIds: [lone] }), [entry('工牌补办', [lone])]).objects;
      return { ...ids, loneEntry: loneEntry!.wikiId };
    };

    it('gives the best-connected entries and the edges among them', () => {
      const { travelEntry, hotelEntry, invoiceEntry, loneEntry } = linked();
      changeTags(deps(), SPACE, AGENT, { kind: 'wiki', id: travelEntry, add: ['财务'] });
      const graph = buildGraph(t.db, SPACE);
      assert.equal(graph.focus, null);
      assert.deepEqual(graph.nodes.map((node) => [node.slug, node.degree]), [
        ['住宿标准', 3],
        ['差旅报销', 3],
        ['发票规范', 2],
        ['工牌补办', 0],
      ]);
      assert.deepEqual(graph.nodes.find((node) => node.wikiId === travelEntry)!.tags, ['财务']);
      const edges = graph.edges.map((edge) => `${edge.from}>${edge.to}:${edge.kind}${edge.relationType ? `/${edge.relationType}` : ''}`).sort();
      assert.deepEqual(
        edges,
        [
          `${travelEntry}>${hotelEntry}:mention`,
          `${travelEntry}>${invoiceEntry}:related`,
          `${travelEntry}>${hotelEntry}:relation/depends_on`,
          `${invoiceEntry}>${hotelEntry}:relation/similar_to`,
        ].sort(),
      );
      assert.deepEqual([graph.truncated, graph.totals], [false, { nodes: 4, edges: 4 }]);
      assert.ok(graph.nodes.some((node) => node.wikiId === loneEntry));

      // Cut to two: the edges kept are those between the two, and the answer says it was cut.
      const cut = buildGraph(t.db, SPACE, { limit: 2 });
      assert.deepEqual(cut.nodes.map((node) => node.slug), ['住宿标准', '差旅报销']);
      assert.equal(cut.edges.length, 2);
      assert.deepEqual([cut.truncated, cut.totals], [true, { nodes: 4, edges: 4 }]);
    });

    it('builds a neighbourhood around an entry, by id or slug, to the depth asked', () => {
      const { hotelEntry, invoiceEntry, travelEntry } = linked();
      // Only typed relations: 差旅报销 → 住宿标准 ← 发票规范.
      const near = buildGraph(t.db, SPACE, { focus: travelEntry, kinds: ['relation'] });
      assert.equal(near.focus, travelEntry);
      assert.deepEqual(near.nodes.map((node) => node.wikiId), [travelEntry, hotelEntry]);
      const far = buildGraph(t.db, SPACE, { focus: '差旅报销', depth: 2, kinds: ['relation'] });
      assert.deepEqual(far.nodes.map((node) => node.wikiId), [travelEntry, hotelEntry, invoiceEntry]);
      assert.deepEqual(far.totals, { nodes: 3, edges: 2 });
      rejects(() => buildGraph(t.db, SPACE, { focus: '没有这一条' }), 'not_found');
      rejects(() => buildGraph(t.db, 's_private', { focus: travelEntry }), 'not_found');
    });

    it('filters by tag and type, and leaves out what is not in service', () => {
      const { travelEntry, hotelEntry, invoiceEntry } = linked();
      changeTags(deps(), SPACE, AGENT, { kind: 'wiki', id: travelEntry, add: ['财务'] });
      changeTags(deps(), SPACE, AGENT, { kind: 'wiki', id: hotelEntry, add: ['财务/住宿'] });
      const finance = buildGraph(t.db, SPACE, { tags: [normalizeTag('财务')] });
      assert.deepEqual(finance.nodes.map((node) => node.slug), ['住宿标准', '差旅报销']);
      assert.equal(finance.edges.length, 2);
      // The focus is kept even when the filter would leave it out.
      assert.deepEqual(buildGraph(t.db, SPACE, { focus: invoiceEntry, tags: [normalizeTag('财务')] }).nodes.map((node) => node.slug), ['发票规范', '住宿标准', '差旅报销']);
      assert.deepEqual(buildGraph(t.db, SPACE, { type: 'concept' }).nodes, []);

      archiveWiki(deps(), SPACE, hotelEntry);
      const after = buildGraph(t.db, SPACE);
      assert.deepEqual(after.nodes.map((node) => node.slug).sort(), ['发票规范', '工牌补办', '差旅报销'].sort());
      assert.deepEqual(after.edges.map((edge) => edge.kind), ['related']);
    });
  });
});
