import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  canonicalJson,
  type CompileContextResponse,
  type CompileInput,
  type CompileOperation,
  type CompileReceipt,
} from '@llmwiki/contracts';

import { applyCompile, getReceipt, nameSimilarity, type CompileActor } from '../src/compile/apply.ts';
import { buildCompileContext } from '../src/compile/context.ts';
import { isApiError } from '../src/errors.ts';
import { getStatus } from '../src/maintenance/status.ts';
import { archiveRaw, importRaw, prepareImport, restoreRaw } from '../src/raw/service.ts';
import { findIndexProblems } from '../src/retrieval/index-writer.ts';
import { search } from '../src/retrieval/search.ts';
import { loadRules, replaceRules } from '../src/rules/store.ts';
import { archiveWiki, restoreWiki } from '../src/wiki/admin.ts';
import { getWiki, getWikiBySlug, listWiki } from '../src/wiki/service.ts';
import { createTestDb, insertAgent, insertSpace, type TestDb } from './helpers.ts';

const WRITER: CompileActor = { agentId: 'a_writer', agentName: 'codex-a', ownerNote: 'docs team' };
const OTHER: CompileActor = { agentId: 'a_other', agentName: 'claude-b', ownerNote: '' };
const SPACE = 's_manual';

/** Prose long enough to trip the shrink check when it is cut down. */
const LONG_BODY = `## 提交材料\n\n${'出差返回后三十天内提交行程单、住宿发票和交通票据，逾期不予受理。'.repeat(20)}\n`;

describe('compile', () => {
  let t: TestDb;
  const deps = () => ({ db: t.db, clock: t.clock });
  const count = (sql: string, params: string[] = []): number => t.db.get<{ n: number }>(sql, params)!.n;

  const put = (path: string, body: string, expected = { rev: 0, stateSeq: 0 }, spaceId = SPACE): string =>
    importRaw(deps(), spaceId, WRITER, prepareImport(path, body), expected).rawId;
  const context = (request: Record<string, unknown>, spaceId = SPACE): CompileContextResponse =>
    buildCompileContext(t.db, spaceId, request, loadRules(t.db));

  interface Draft {
    operations: CompileOperation[];
    inputs?: CompileInput[];
  }
  const request = (ctx: CompileContextResponse, draft: Draft) => {
    const inputs = draft.inputs ?? ctx.manifest.raws.map((raw) => ({ rawId: raw.rawId, status: 'done' as const }));
    const payload = { manifest: ctx.manifest, inputs, operations: draft.operations };
    return { requestId: createHash('sha256').update(canonicalJson(payload)).digest('hex'), ...payload };
  };
  const submit = (ctx: CompileContextResponse, draft: Draft, actor = WRITER): CompileReceipt =>
    applyCompile(deps(), ctx.manifest.spaceId, actor, request(ctx, draft));
  const rejects = (fn: () => unknown, code: string): Record<string, unknown> => {
    let details: Record<string, unknown> | undefined;
    assert.throws(fn, (error: unknown) => {
      if (!isApiError(error)) throw error;
      assert.equal(error.code, code, error.message);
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

  beforeEach(() => {
    t = createTestDb();
    insertAgent(t.db, WRITER.agentId, WRITER.agentName);
    insertAgent(t.db, OTHER.agentId, OTHER.agentName);
    insertSpace(t.db, SPACE, 'manual');
    insertSpace(t.db, 's_private', 'private');
  });

  afterEach(() => {
    assert.deepEqual(findIndexProblems(t.db), [], 'the search index must match the business tables after every test');
    t.close();
  });

  describe('context', () => {
    it('returns the sources, the rules and a manifest of everything that was shown', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const ctx = context({ rawIds: [travel] });
      assert.deepEqual(ctx.manifest, {
        spaceId: SPACE,
        raws: [{ rawId: travel, rev: 1, stateSeq: 1 }],
        wikis: [],
        rebuildWikiId: null,
        rulesVersion: 'default-v1',
      });
      assert.equal(ctx.raws[0]!.body, '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      assert.equal(ctx.rules.version, 'default-v1');
      assert.match(ctx.rules.text, /条目类型/);
      assert.equal(ctx.rules.config.draft.maxOperations, 5);
      assert.deepEqual(ctx.candidates, []);
      assert.equal(ctx.rebuild, null);
    });

    it('offers entries built on the same source, on identical content, and on the same topic', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const copy = put('archive/travel-copy.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const leave = put('policy/leave.md', '# 年假制度\n\n入职满一年享有十天年假。\n');
      const first = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] });
      submit(context({ rawIds: [leave] }), { operations: [entry('年假制度', [leave])] });

      const again = context({ rawIds: [travel] });
      assert.deepEqual(again.candidates.map((candidate) => [candidate.slug, candidate.reason]), [['差旅报销', 'cites_source']]);
      assert.match(again.candidates[0]!.body!, /先提交申请/);
      assert.deepEqual(again.raws[0]!.builtWikis.map((built) => built.wikiId), [first.objects[0]!.wikiId]);
      assert.deepEqual(again.manifest.wikis, [{ wikiId: first.objects[0]!.wikiId, rev: 1, stateSeq: 1 }]);

      assert.deepEqual(context({ rawIds: [copy] }).candidates.map((candidate) => candidate.reason), ['same_content']);

      const related = put('notes/annual-leave-faq.md', '# 年假制度问答\n\n年假制度的常见问题。\n');
      const byTopic = context({ rawIds: [related] }).candidates.map((candidate) => [candidate.slug, candidate.reason]);
      assert.deepEqual(byTopic, [['年假制度', 'title_match']]);
    });

    it('rejects sources that are missing, withdrawn or in another space, and oversized requests', () => {
      const gone = put('a.md', 'text one\n');
      archiveRaw(deps(), SPACE, gone);
      const elsewhere = put('b.md', 'text two\n', { rev: 0, stateSeq: 0 }, 's_private');
      rejects(() => context({ rawIds: [gone] }), 'not_found');
      rejects(() => context({ rawIds: [elsewhere] }), 'not_found');
      rejects(() => context({ rawIds: ['r_0000000000000000'] }), 'not_found');
      rejects(() => context({}), 'invalid_request');
      rejects(() => context({ rawIds: ['not-an-id'] }), 'invalid_request');
      rejects(() => context({ rawIds: Array.from({ length: 11 }, (_, index) => `r_${String(index).padStart(16, '0')}`) }), 'invalid_request');
    });
  });

  describe('apply', () => {
    it('creates entries with sources, a receipt and a searchable index row', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const extra = put('policy/travel-extra.md', '# 补充规定\n\n海外出差另行审批。\n');
      const receipt = submit(context({ rawIds: [travel, extra] }), {
        operations: [entry('差旅报销', [travel, extra], { aliases: ['出差报销'], judgment: '自 2026-01 起执行' })],
      });

      assert.equal(receipt.objects.length, 1);
      const created = receipt.objects[0]!;
      assert.equal(created.outcome, 'created');
      assert.equal(created.slug, '差旅报销');
      assert.equal(created.rev, 1);
      assert.deepEqual(
        created.sources.map((source) => [source.rawId, source.rev]).sort(),
        [[extra, 1], [travel, 1]].sort(),
      );
      assert.deepEqual(receipt.processed.map((item) => item.rawId).sort(), [travel, extra].sort());
      // Sources are named by path as well as id, so a reader of the receipt can cite them.
      assert.deepEqual(created.sources.map((source) => source.path).sort(), ['policy/travel-extra.md', 'policy/travel.md']);
      assert.deepEqual(
        receipt.inputs.map((input) => [input.path, input.status]).sort(),
        [['policy/travel-extra.md', 'done'], ['policy/travel.md', 'done']],
      );

      const wiki = getWiki(t.db, SPACE, created.wikiId);
      assert.equal(wiki.title, '差旅报销');
      assert.deepEqual(wiki.aliases, ['出差报销']);
      assert.equal(wiki.judgment, '自 2026-01 起执行');
      assert.equal(wiki.rulesVersion, 'default-v1');
      assert.deepEqual(wiki.author, { name: 'codex-a', ownerNote: 'docs team' });
      assert.equal(wiki.sources.length, 2);
      assert.equal(getWikiBySlug(t.db, SPACE, '差旅 报销').wikiId, created.wikiId);
      assert.deepEqual(listWiki(t.db, SPACE).items.map((item) => item.slug), ['差旅报销']);

      assert.equal(search(t.db, { spaceIds: [SPACE], query: '出差报销' }).wikis[0]!.wikiId, created.wikiId);
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 0);
      assert.deepEqual(getReceipt(t.db, SPACE, WRITER.agentId, receipt.requestId), receipt);
    });

    it('returns the original receipt for a retry and writes nothing twice', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const ctx = context({ rawIds: [travel] });
      const draft = { operations: [entry('差旅报销', [travel])] };
      const first = submit(ctx, draft);
      // The response was lost; the client sends the very same request again.
      const second = submit(ctx, draft);
      assert.deepEqual(second, first);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_versions'), 1);
      assert.equal(count('SELECT COUNT(*) AS n FROM compile_receipts'), 1);

      // The same id with different content is a client bug, not a retry.
      const tampered = { ...request(ctx, draft), operations: [entry('另一个标题', [travel])] };
      rejects(() => applyCompile(deps(), SPACE, WRITER, tampered), 'idempotency_conflict');
      // Receipts are per agent: another agent neither sees it nor is answered with it.
      rejects(() => getReceipt(t.db, SPACE, OTHER.agentId, first.requestId), 'not_found');
    });

    it('lets only one of two writers who started from the same context win', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const created = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      const shared = context({ rawIds: [travel] });
      const update = (note: string): Draft => ({
        operations: [entry('差旅报销', [travel], { wikiId: created.wikiId, body: `## 步骤\n\n${note}：先提交申请，再由主管审批，最后归档备查。\n` })],
      });

      assert.equal(submit(shared, update('甲的修改'), WRITER).objects[0]!.rev, 2);
      const details = rejects(() => submit(shared, update('乙的修改'), OTHER), 'version_conflict');
      assert.deepEqual(details['stale'], [{ kind: 'wiki', id: created.wikiId, expectedStateSeq: 1, currentStateSeq: 2 }]);
      assert.match(getWiki(t.db, SPACE, created.wikiId).body, /甲的修改/);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_versions'), 2);
    });

    it('rejects a context fetched before a source was archived, even after it is restored', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const before = context({ rawIds: [travel] });
      archiveRaw(deps(), SPACE, travel);
      rejects(() => submit(before, { operations: [entry('差旅报销', [travel])] }), 'version_conflict');
      restoreRaw(deps(), SPACE, travel);
      // The content revision is the same again, but the state sequence has moved on.
      const details = rejects(() => submit(before, { operations: [entry('差旅报销', [travel])] }), 'version_conflict');
      assert.deepEqual(details['stale'], [{ kind: 'raw', id: travel, expectedStateSeq: 1, currentStateSeq: 3 }]);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki'), 0);
    });

    it('rejects a submission prepared under rules that have since been replaced', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const ctx = context({ rawIds: [travel] });
      replaceRules(t.db, t.clock, { version: 'team-v2', text: '# Team rules\n\nWrite short entries.\n', config: { draft: { maxOperations: 2 } } });
      const details = rejects(() => submit(ctx, { operations: [entry('差旅报销', [travel])] }), 'rules_changed');
      assert.deepEqual(details, { contextRulesVersion: 'default-v1', currentRulesVersion: 'team-v2' });

      const fresh = context({ rawIds: [travel] });
      assert.equal(fresh.rules.text, '# Team rules\n\nWrite short entries.\n');
      assert.equal(fresh.rules.config.draft.maxOperations, 2);
      assert.equal(fresh.rules.config.rulesVersion, 'team-v2');
      const receipt = submit(fresh, { operations: [entry('差旅报销', [travel])] });
      assert.equal(getWiki(t.db, SPACE, receipt.objects[0]!.wikiId).rulesVersion, 'team-v2');
      rejects(() => submit(fresh, { operations: [entry('甲', [travel]), entry('乙', [travel]), entry('丙', [travel])] }), 'invalid_request');
    });

    it('rejects the whole batch when it cites a source or updates an entry outside the context', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const outside = put('policy/leave.md', '# 年假制度\n\n入职满一年享有十天年假。\n');
      const unrelated = submit(context({ rawIds: [outside] }), { operations: [entry('年假制度', [outside])] }).objects[0]!;
      const ctx = context({ rawIds: [travel] });
      const versions = count('SELECT COUNT(*) AS n FROM wiki_versions');

      const citing = rejects(
        () => submit(ctx, { operations: [entry('差旅报销', [travel]), entry('票据要求', [travel, outside])] }),
        'target_not_in_context',
      );
      assert.equal(citing['rawId'], outside);
      const updating = rejects(
        () => submit(ctx, { operations: [entry('差旅报销', [travel]), entry('年假制度', [travel], { wikiId: unrelated.wikiId })] }),
        'target_not_in_context',
      );
      assert.equal(updating['wikiId'], unrelated.wikiId);

      // Nothing of either batch was written: no entry, source, link, index row or receipt.
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_versions'), versions);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki'), 1);
      assert.equal(count('SELECT COUNT(*) AS n FROM compile_receipts'), 1);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_search'), 1);
    });

    it('accepts links and weak relations to active entries that were not in the context', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const invoice = put('policy/invoice.md', '# 发票规范\n\n发票抬头必须为公司全称。\n');
      const leave = put('policy/leave.md', '# 年假制度\n\n入职满一年享有十天年假。\n');
      const invoiceEntry = submit(context({ rawIds: [invoice] }), { operations: [entry('发票规范', [invoice])] }).objects[0]!;
      const leaveEntry = submit(context({ rawIds: [leave] }), { operations: [entry('年假制度', [leave])] }).objects[0]!;

      const ctx = context({ rawIds: [travel] });
      assert.ok(!ctx.manifest.wikis.some((wiki) => wiki.wikiId === leaveEntry.wikiId));
      const receipt = submit(ctx, {
        operations: [
          entry('差旅报销', [travel], {
            body: '## 步骤\n\n提交材料包括行程单和票据，票据要求见 [[发票规范]]；`[[不是链接]]` 只是示例。\n',
            related: ['年假制度'],
          }),
        ],
      });
      const wiki = getWiki(t.db, SPACE, receipt.objects[0]!.wikiId);
      assert.deepEqual(wiki.outLinks.map((link) => [link.slug, link.linkType]), [
        ['发票规范', 'mention'],
        ['年假制度', 'related'],
      ]);
      assert.deepEqual(getWiki(t.db, SPACE, invoiceEntry.wikiId).inLinks.map((link) => [link.slug, link.linkType]), [['差旅报销', 'mention']]);

      const details = rejects(
        () => submit(context({ rawIds: [travel] }), { operations: [entry('审批权限', [travel], { body: '## 步骤\n\n详见 [[不存在的条目]]，其余内容照常填写完整。\n' })] }),
        'content_rejected',
      );
      assert.equal(details['check'], 'unknown_link');
    });

    it('lets entries of one submission link to each other', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const receipt = submit(context({ rawIds: [travel] }), {
        operations: [
          entry('差旅报销', [travel], { body: '## 步骤\n\n提交材料包括行程单和票据，票据要求见 [[票据要求]]。\n' }),
          entry('票据要求', [travel], { related: ['差旅报销'] }),
        ],
      });
      const [first, second] = receipt.objects;
      assert.deepEqual(getWiki(t.db, SPACE, first!.wikiId).outLinks.map((link) => link.wikiId), [second!.wikiId]);
      assert.deepEqual(getWiki(t.db, SPACE, first!.wikiId).inLinks.map((link) => [link.wikiId, link.linkType]), [[second!.wikiId, 'related']]);
    });

    it('is not disturbed when a candidate it did not use is changed by somebody else', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      const mine = context({ rawIds: [travel] });
      assert.equal(mine.candidates[0]!.wikiId, existing.wikiId);

      // Somebody else updates the candidate while my draft is being written.
      submit(context({ rawIds: [travel] }), {
        operations: [entry('差旅报销', [travel], { wikiId: existing.wikiId, aliases: ['出差报销'] })],
      }, OTHER);

      const receipt = submit(mine, { operations: [entry('票据要求', [travel])] });
      assert.equal(receipt.objects[0]!.outcome, 'created');
    });

    it('cites each source once, at the revision the agent read', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n第一版。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      put('policy/travel.md', '# 差旅报销\n\n第二版。\n', { rev: 1, stateSeq: 1 });
      put('policy/travel.md', '# 差旅报销\n\n第三版。\n', { rev: 2, stateSeq: 2 });

      const ctx = context({ rawIds: [travel] });
      assert.equal(ctx.manifest.raws[0]!.rev, 3);
      assert.deepEqual(ctx.candidates[0]!.sources.map((source) => source.rev), [1]);

      // A new entry that uses the source: revision 3 from the manifest, not 1 from the candidate.
      const created = submit(ctx, { operations: [entry('票据要求', [travel])] }).objects[0]!;
      assert.deepEqual(created.sources, [{ rawId: travel, rev: 3, path: 'policy/travel.md' }]);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_sources WHERE wiki_id = ?', [created.wikiId]), 1);

      // The existing entry still cites revision 1 and is flagged as built on an older version.
      assert.deepEqual(getWiki(t.db, SPACE, existing.wikiId).sources.map((source) => [source.citedRev, source.currentRev, source.updated]), [[1, 3, true]]);
      assert.equal(getStatus(t.db, SPACE).counts.staleWikis, 1);
    });

    it('keeps an old source at its revision when another source is compiled into the same entry', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n第一版。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      put('policy/travel.md', '# 差旅报销\n\n第二版。\n', { rev: 1, stateSeq: 1 });
      const extra = put('policy/travel-extra.md', '# 补充规定\n\n海外出差另行审批。\n');

      const ctx = context({ rawIds: [extra], wikiIds: [existing.wikiId] });
      const updated = submit(ctx, { operations: [entry('差旅报销', [extra], { wikiId: existing.wikiId })] }).objects[0]!;
      assert.equal(updated.outcome, 'updated');
      assert.deepEqual(
        getWiki(t.db, SPACE, existing.wikiId).sources.map((source) => [source.path, source.citedRev, source.updated]),
        [['policy/travel-extra.md', 1, false], ['policy/travel.md', 1, true]],
      );
    });

    it('takes over a source from a candidate the agent read, at the revision that candidate cites', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n第一版。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      put('policy/travel.md', '# 差旅报销\n\n第二版。\n', { rev: 1, stateSeq: 1 });
      const invoice = put('policy/invoice.md', '# 发票规范\n\n报销时发票抬头必须为公司全称。\n');

      // `travel` is not in this context; it is only cited by the candidate.
      const ctx = context({ rawIds: [invoice], wikiIds: [existing.wikiId] });
      const created = submit(ctx, { operations: [entry('发票规范', [invoice, travel])] }).objects[0]!;
      assert.deepEqual(
        created.sources.map((source) => [source.path, source.rev]).sort(),
        [['policy/invoice.md', 1], ['policy/travel.md', 1]],
      );
    });

    it('refuses to leave an entry without a source', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      const ctx = context({ rawIds: [travel] });
      const operation = entry('差旅报销', [], { wikiId: existing.wikiId, removeSources: [{ rawId: travel, reason: '内容已删去' }] });
      delete operation.addSources;
      rejects(() => submit(ctx, { operations: [operation] }), 'sources_empty');
      assert.equal(getWiki(t.db, SPACE, existing.wikiId).rev, 1);
    });

    it('keeps a source on the to-do list until it is marked done', () => {
      const handbook = put('handbook.md', '# 门店手册\n\n共六个主题。\n');
      const round1 = context({ rawIds: [handbook] });
      submit(round1, {
        inputs: [{ rawId: handbook, status: 'partial' }],
        operations: ['开店', '收银', '补货', '盘点', '闭店'].map((title) => entry(title, [handbook])),
      });
      // Still waiting, but visibly not untouched: five entries have been built from it.
      const waiting = getStatus(t.db, SPACE).pendingRaws!.items[0]!;
      assert.deepEqual([waiting.processedRev, waiting.entries], [0, 5]);

      const round2 = context({ rawIds: [handbook] });
      assert.equal(round2.raws[0]!.builtWikis.length, 5);
      const receipt = submit(round2, { operations: [entry('退换货', [handbook])] });
      assert.deepEqual(receipt.processed, [{ rawId: handbook, rev: 1, path: 'handbook.md' }]);
      assert.deepEqual(receipt.inputs, [{ rawId: handbook, status: 'done', path: 'handbook.md' }]);
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 0);
    });

    it('records a source with nothing worth keeping as processed, without writing an entry', () => {
      const notice = put('meetings/notice.md', '# 会议通知\n\n周三下午两点开会，议程待定。\n');
      const ctx = context({ rawIds: [notice] });
      rejects(() => submit(ctx, { inputs: [{ rawId: notice, status: 'no_output' }], operations: [] }), 'invalid_request');
      const receipt = submit(ctx, { inputs: [{ rawId: notice, status: 'no_output', reason: '只有议程，没有结论' }], operations: [] });
      assert.deepEqual(receipt.objects, []);
      // The status is kept; the agent's reason may quote the source and is not.
      assert.deepEqual(receipt.inputs, [{ rawId: notice, status: 'no_output', path: 'meetings/notice.md' }]);
      assert.doesNotMatch(t.db.get<{ result: string }>('SELECT result FROM compile_receipts')!.result, /只有议程|meetings\/notice/);
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki'), 0);
    });
  });

  describe('content protection', () => {
    it('rejects an update that cuts a long entry in half, unless a reason is given', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel], { body: LONG_BODY })] }).objects[0]!;
      const short = '## 提交材料\n\n出差返回后三十天内提交行程单、住宿发票和交通票据。\n';

      const details = rejects(
        () => submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel], { wikiId: existing.wikiId, body: short })] }),
        'markdown_shrink_rejected',
      );
      assert.equal(details['operation'], 0);
      assert.ok((details['newChars'] as number) < (details['previousChars'] as number) / 2);
      assert.equal(getWiki(t.db, SPACE, existing.wikiId).rev, 1);

      submit(context({ rawIds: [travel] }), {
        operations: [entry('差旅报销', [travel], { wikiId: existing.wikiId, body: short, shrinkReason: '海外部分已拆到单独的条目' })],
      });
      const notes = t.db.get<{ notes: string }>('SELECT change_notes AS notes FROM wiki_versions WHERE wiki_id = ? AND rev = 2', [existing.wikiId])!;
      assert.equal(JSON.parse(notes.notes).shrinkReason, '海外部分已拆到单独的条目');
    });

    it('measures titles and summaries in Chinese characters, a Latin letter being half of one', () => {
      const guide = put('en/guide.md', '# Audio guide\n\nA unit is lent against an identity document and returned the same day.\n');
      const warned = (summary: string, title: string, slug?: string): string[] =>
        submit(context({ rawIds: [guide] }), {
          operations: [entry(title, [guide], { summary, confirmNew: { reason: 'another wording of the same test' }, ...(slug === undefined ? {} : { slug }) })],
        }).warnings.map((warning) => warning.code);

      // 160 letters are as long to read as 80 Chinese characters.
      assert.deepEqual(warned('a'.repeat(160), 'Audio guide lending'), []);
      assert.deepEqual(warned('a'.repeat(161), 'Audio guide returns'), ['summary_long']);
      assert.deepEqual(warned('导'.repeat(80), '语音导览机出借'), []);
      assert.deepEqual(warned('导'.repeat(81), '语音导览机归还'), ['summary_long']);
      // A title that long cannot name itself; with a slug of its own it is accepted, and remarked on.
      assert.deepEqual(warned('A unit is lent against an identity document.', 'b'.repeat(121), 'a-very-long-title'), ['title_long']);
    });

    it('rejects a body that says next to nothing', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const details = rejects(
        () => submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel], { body: '## 步骤\n\n见原文。\n' })] }),
        'content_rejected',
      );
      assert.equal(details['check'], 'body_too_short');
    });

    it('refuses a second entry with the same slug, whatever its status, and confirmNew does not help', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      const again = (extra: Partial<CompileOperation> = {}) => () =>
        submit(context({ rawIds: [travel] }), { operations: [entry('差旅 报销', [travel], extra)] });

      assert.equal(rejects(again(), 'slug_conflict')['slug'], '差旅报销');
      rejects(again({ confirmNew: { reason: '确实是另一个主题' } }), 'slug_conflict');
      archiveWiki(deps(), SPACE, existing.wikiId);
      rejects(again({ confirmNew: { reason: '确实是另一个主题' } }), 'slug_conflict');
    });

    it('stops at a same or similar name until the agent confirms it is a different topic', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const existing = submit(context({ rawIds: [travel] }), {
        operations: [entry('差旅报销', [travel], { aliases: ['出差报销'] })],
      }).objects[0]!;
      const attempt = (title: string, extra: Partial<CompileOperation> = {}) => () =>
        submit(context({ rawIds: [travel] }), { operations: [entry(title, [travel], extra)] });

      // Same name as an existing alias, under a different slug.
      const exact = rejects(attempt('出差报销'), 'possible_duplicate');
      assert.deepEqual(exact['candidates'], [
        { wikiId: existing.wikiId, status: 'active', type: 'manual', reason: 'same_name', slug: '差旅报销', title: '差旅报销' },
      ]);
      // Similar name, same type.
      const similar = rejects(attempt('差旅报销流程'), 'possible_duplicate') as { candidates: Array<{ reason: string }> };
      assert.equal(similar.candidates[0]!.reason, 'similar_name');
      // A similar name of a different type is a legitimate separate entry.
      assert.equal(attempt('差旅报销流程', { type: 'concept' })().objects[0]!.outcome, 'created');
      // Confirmed: written, with the reason on record.
      const confirmed = attempt('差旅报销（海外）', { confirmNew: { reason: '只讲海外出差，流程不同' } })().objects[0]!;
      const notes = t.db.get<{ notes: string }>('SELECT change_notes AS notes FROM wiki_versions WHERE wiki_id = ?', [confirmed.wikiId])!;
      assert.equal(JSON.parse(notes.notes).confirmNew, '只讲海外出差，流程不同');
    });

    it('does not judge a retried request to be a duplicate of what it created itself', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const ctx = context({ rawIds: [travel] });
      const draft = { operations: [entry('差旅报销', [travel], { aliases: ['出差报销'] })] };
      const first = submit(ctx, draft);
      assert.deepEqual(submit(ctx, draft), first);
    });

    it('shows a hidden duplicate only by id, type and status', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const other = put('policy/other.md', '# 其他规定\n\n另一份资料。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销细则', [travel])] }).objects[0]!;
      archiveRaw(deps(), SPACE, travel);

      const details = rejects(
        () => submit(context({ rawIds: [other] }), { operations: [entry('差旅报销细则说明', [other])] }),
        'possible_duplicate',
      );
      assert.deepEqual(details['candidates'], [{ wikiId: existing.wikiId, status: 'hidden', type: 'manual', reason: 'similar_name' }]);
    });

    it('remarks on a name that two entries answer to, where it does not stop the submission', () => {
      const store = put('manuals/store.md', '# 门店报损\n\n门店发现残书后当天在系统里登记，由店长审批。\n');
      const warehouse = put('manuals/warehouse.md', '# 仓内报损\n\n中心仓发现残书后移入隔离区，由仓配主管审批。\n');
      const first = submit(context({ rawIds: [store] }), { operations: [entry('门店残书报损', [store], { aliases: ['残书报损'] })] }).objects[0]!;

      // A new entry with the same alias is stopped until the agent says it is another topic; then it is told.
      const second = entry('仓内残书报损', [warehouse], { aliases: ['残书报损'] });
      const ctx = context({ rawIds: [warehouse] });
      rejects(() => submit(ctx, { operations: [second] }), 'possible_duplicate');
      const confirmed = submit(ctx, { operations: [{ ...second, confirmNew: { reason: '仓内流程与门店流程不同' } }] });
      assert.deepEqual(confirmed.warnings.map((warning) => [warning.code, warning.operation]), [['name_shared', 0]]);
      assert.match(confirmed.warnings[0]!.message, /^"残书报损" is also a name of the entry "门店残书报损"\./);

      // An update is never stopped for a name, so it is told as well; and no longer once the alias is gone.
      const update = (extra: Partial<CompileOperation>) =>
        submit(context({ rawIds: [warehouse], wikiIds: [confirmed.objects[0]!.wikiId] }), {
          operations: [{ ...second, wikiId: confirmed.objects[0]!.wikiId, body: '## 步骤\n\n中心仓发现残书后移入隔离区，登记环节代码，由仓配主管审批。\n', ...extra }],
        }).warnings.map((warning) => warning.code);
      assert.deepEqual(update({}), ['name_shared']);
      assert.deepEqual(update({ aliases: [], removeAliases: [{ alias: '残书报损', reason: '与门店条目的别名相同' }], body: '## 步骤\n\n中心仓发现残书后移入隔离区，登记环节代码，由仓配主管审批并留存记录。\n' }), []);
      // The entry that had the name first is not touched by any of this.
      assert.deepEqual(getWiki(t.db, SPACE, first.wikiId).aliases, ['残书报损']);
    });

    it('keeps aliases and weak relations that an update does not mention', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const invoice = put('policy/invoice.md', '# 发票规范\n\n发票抬头必须为公司全称。\n');
      const leave = put('policy/leave.md', '# 年假制度\n\n入职满一年享有十天年假。\n');
      submit(context({ rawIds: [invoice] }), { operations: [entry('发票规范', [invoice])] });
      submit(context({ rawIds: [leave] }), { operations: [entry('年假制度', [leave])] });
      const existing = submit(context({ rawIds: [travel] }), {
        operations: [entry('差旅报销', [travel], { aliases: ['出差报销', '差旅费'], related: ['发票规范', '年假制度'] })],
      }).objects[0]!;

      // The update lists one new alias and nothing else.
      const ctx = context({ rawIds: [travel] });
      assert.deepEqual(ctx.candidates[0]!.related, ['发票规范', '年假制度']);
      submit(ctx, { operations: [entry('差旅报销', [travel], { wikiId: existing.wikiId, aliases: ['Travel Reimbursement'] })] });
      let wiki = getWiki(t.db, SPACE, existing.wikiId);
      assert.deepEqual(wiki.aliases, ['出差报销', '差旅费', 'Travel Reimbursement']);
      assert.deepEqual(wiki.outLinks.map((link) => link.slug), ['发票规范', '年假制度']);
      assert.equal(wiki.slug, '差旅报销');

      // Removal has to be explicit, and says why.
      submit(context({ rawIds: [travel] }), {
        operations: [
          entry('差旅报销', [travel], {
            wikiId: existing.wikiId,
            removeAliases: [{ alias: '差旅费', reason: '泛称' }],
            removeRelated: [{ slug: '年假制度', reason: '没有关系' }],
          }),
        ],
      });
      wiki = getWiki(t.db, SPACE, existing.wikiId);
      assert.deepEqual(wiki.aliases, ['出差报销', 'Travel Reimbursement']);
      assert.deepEqual(wiki.outLinks.map((link) => link.slug), ['发票规范']);
      assert.equal(search(t.db, { spaceIds: [SPACE], query: 'travel reimbursement' }).wikis[0]!.wikiId, existing.wikiId);
    });

    it('drops a weak relation whose target was withdrawn, and says so', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const invoice = put('policy/invoice.md', '# 发票规范\n\n发票抬头必须为公司全称。\n');
      submit(context({ rawIds: [invoice] }), { operations: [entry('发票规范', [invoice])] });
      const existing = submit(context({ rawIds: [travel] }), {
        operations: [entry('差旅报销', [travel], { related: ['发票规范'] })],
      }).objects[0]!;
      archiveRaw(deps(), SPACE, invoice);

      const receipt = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel], { wikiId: existing.wikiId })] });
      assert.deepEqual(receipt.objects[0]!.droppedRelated, ['发票规范']);
      assert.deepEqual(getWiki(t.db, SPACE, existing.wikiId).outLinks, []);
    });

    it('enforces the vocabulary of the rules', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const ctx = context({ rawIds: [travel] });
      const bad = (extra: Partial<CompileOperation>) => () => submit(ctx, { operations: [entry('差旅报销', [travel], extra)] });
      rejects(bad({ type: 'essay' }), 'invalid_request');
      rejects(bad({ type: 'entity' }), 'invalid_request');
      rejects(bad({ type: 'entity', entityType: 'spaceship' }), 'invalid_request');
      rejects(bad({ type: 'strategy' }), 'invalid_request');
      rejects(bad({ type: 'strategy', evidence: '已验证' }), 'invalid_request');
      rejects(bad({ type: 'manual', evidence: 'verified' }), 'invalid_request');
      rejects(() => submit(ctx, { operations: Array.from({ length: 6 }, (_, index) => entry(`条目${index}号`, [travel])) }), 'invalid_request');
      rejects(() => submit(ctx, { inputs: [], operations: [entry('差旅报销', [travel])] }), 'invalid_request');
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki'), 0);

      const strategy = submit(ctx, {
        operations: [entry('淡季促销', [travel], { type: 'strategy', evidence: 'deprecated', body: '## 做法\n\n淡季对滞销品类做限时折扣，以清理库存为目标。\n' })],
      }).objects[0]!;
      const wiki = getWiki(t.db, SPACE, strategy.wikiId);
      assert.equal(wiki.evidence, 'deprecated');
      // The label is searchable in both languages.
      assert.equal(search(t.db, { spaceIds: [SPACE], query: '已废弃' }).wikis[0]?.wikiId, strategy.wikiId);
      assert.equal(search(t.db, { spaceIds: [SPACE], query: 'deprecated' }).wikis[0]?.wikiId, strategy.wikiId);
    });

    it('allows one overview per source', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const overview = (title: string): CompileOperation =>
        entry(title, [travel], { type: 'source_summary', body: '## 要点\n\n本文档规定差旅报销的时限、标准和票据要求。\n' });
      rejects(() => submit(context({ rawIds: [travel] }), { operations: [overview('差旅制度概览'), overview('差旅制度总览')] }), 'invalid_request');
      submit(context({ rawIds: [travel] }), { operations: [overview('差旅制度概览')] });
      const details = rejects(
        () => submit(context({ rawIds: [travel] }), { operations: [{ ...overview('完全不同的名字'), confirmNew: { reason: '想再写一条' } }] }),
        'possible_duplicate',
      ) as { candidates: Array<{ reason: string }> };
      assert.equal(details.candidates[0]!.reason, 'same_sources');
    });

    it('rolls back every entry of a batch when the quota runs out part-way', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const used = count(`SELECT used_bytes AS n FROM spaces WHERE id = '${SPACE}'`);
      t.db.run('UPDATE spaces SET quota_bytes = ? WHERE id = ?', [used + 150, SPACE]);
      rejects(
        () => submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel]), entry('票据要求', [travel]), entry('审批流程', [travel])] }),
        'quota_exceeded',
      );
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki'), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki_versions'), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM compile_receipts'), 0);
      assert.equal(count(`SELECT used_bytes AS n FROM spaces WHERE id = '${SPACE}'`), used);
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 1);
    });
  });

  describe('coverage of a source marked done', () => {
    const filler = '本节由门店运营组维护，执行中遇到的问题请及时向区域经理反馈并记录在案。'.repeat(4);
    const SECTIONS: ReadonlyArray<readonly [string, string]> = [
      ['开店准备', '每天 08:30 前到店，撤防后巡视门窗和橱窗，打开招牌灯与阅读灯，清点 12 个货架的缺货标签，核对备用金 500 元并在登记表上签字。'],
      ['收银规则', '单笔超过 2000 元需店长复核签名，日结差额超过 50 元要写书面说明，小票与缴款回单装订保存 90 天，扫码支付失败时改用银行卡。'],
      ['退换货', '购买后 15 天内凭小票办理退货，折扣低于 70% 的特价商品只换不退，退款 48 小时内原路返回，污损或缺页的图书由主管鉴定。'],
      ['库存盘点', '每月 25 日闭店后全盘，抽盘比例 20%，差异率超过 1.5% 要组织复盘，盘点表由两名理货员交叉签字后归档保存 36 个月。'],
      ['闭店流程', '22:00 停止收银并广播清场，现金超过 3000 元当日存入银行夜间金库，关闭空调与音响，锁好后仓并确认安防系统设防。'],
    ];
    const HANDBOOK = `# 门店手册\n\n${SECTIONS.map(([title, text]) => `## ${title}\n\n${text}${filler}\n`).join('\n')}`;
    /** A body that says what these sections say, and enough besides not to count as a stub. */
    const about = (titles: string[]): string =>
      `## 要点\n\n${SECTIONS.filter(([title]) => titles.includes(title)).map(([title, text]) => `${title}：${text}`).join('\n\n')}\n\n` +
      `${'新员工上岗前应通读并签字确认。'.repeat(12)}\n`;
    const MISSING = ['退换货', '库存盘点', '闭店流程'];

    it('holds back "done" until the entries cover the source, counting earlier rounds', () => {
      const handbook = put('manuals/handbook.md', HANDBOOK);
      const overview = entry('门店手册概览', [handbook], { type: 'source_summary', body: about(['开店准备', '收银规则']) });

      // An overview of two sections out of five is not a compiled source.
      const first = context({ rawIds: [handbook] });
      const details = rejects(() => submit(first, { operations: [overview] }), 'content_rejected');
      assert.equal(details['check'], 'section_coverage');
      assert.deepEqual([details['rawId'], details['operation'], details['sections']], [handbook, 0, MISSING]);
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki'), 0);

      // Saying so honestly is accepted: the source stays on the to-do list.
      submit(first, { operations: [overview], inputs: [{ rawId: handbook, status: 'partial' }] });
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 1);

      // The last round only has to add what the earlier ones left, but it does have to.
      const second = context({ rawIds: [handbook] });
      const lazy = entry('退换货办理', [handbook], { body: about(['退换货']) });
      const stillMissing = rejects(() => submit(second, { operations: [lazy] }), 'content_rejected');
      assert.deepEqual([stillMissing['check'], stillMissing['sections']], ['section_coverage', ['库存盘点', '闭店流程']]);
      const receipt = submit(second, { operations: [entry('退换货与盘点闭店', [handbook], { body: about(MISSING) })] });
      assert.deepEqual(receipt.warnings, []);
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 0);
    });

    it('only warns when no overview promises the whole source, and keeps source text out of the stored receipt', () => {
      const handbook = put('manuals/handbook.md', HANDBOOK);
      const ctx = context({ rawIds: [handbook] });
      const draft = { operations: [entry('开店与收银', [handbook], { body: about(['开店准备', '收银规则']) })] };

      const receipt = submit(ctx, draft);
      assert.deepEqual(receipt.warnings.map((warning) => [warning.code, warning.rawId, warning.sections]), [['sections_missing', handbook, MISSING]]);
      // Headings are text of the source. A receipt outlives the source, so it does not repeat them.
      const stored = getReceipt(t.db, SPACE, WRITER.agentId, receipt.requestId);
      assert.deepEqual(stored.warnings, [{ code: 'sections_missing', message: '3 of the 5 sections of this source share few of their words with any entry', rawId: handbook }]);
      assert.doesNotMatch(t.db.get<{ result: string }>('SELECT result FROM compile_receipts')!.result, /退换货/);
      assert.deepEqual(submit(ctx, draft).warnings, stored.warnings);
    });

    it('lets the agent leave a large part out when it says why, and reports it all the same', () => {
      const handbook = put('manuals/handbook.md', HANDBOOK);
      const ctx = context({ rawIds: [handbook] });
      const overview = entry('门店手册概览', [handbook], { type: 'source_summary', body: about(['开店准备', '收银规则']) });
      assert.equal(rejects(() => submit(ctx, { operations: [overview] }), 'content_rejected')['check'], 'section_coverage');

      const reason = '后三节是已停用旧流程的存档，现行做法见新版手册';
      const receipt = submit(ctx, { operations: [overview], inputs: [{ rawId: handbook, status: 'done', reason }] });
      assert.deepEqual(receipt.warnings.map((warning) => [warning.code, warning.rawId, warning.sections]), [['sections_missing', handbook, MISSING]]);
      assert.match(receipt.warnings[0]!.message, /accepted because a reason was given$/);
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 0);
      // The reason may quote the source, so it is not kept; that one was given is.
      const kept = t.db.get<{ result: string }>('SELECT result FROM compile_receipts')!.result;
      assert.doesNotMatch(kept, /旧流程/);
      assert.match(kept, /accepted because a reason was given/);
    });

    it('rejects stubs, placeholders and reading traces, and writes nothing', () => {
      const handbook = put('manuals/handbook.md', HANDBOOK);
      const ctx = context({ rawIds: [handbook] });
      const check = (body: string | undefined): unknown =>
        rejects(() => submit(ctx, { operations: [entry('门店运营要点', [handbook], body === undefined ? {} : { body })] }), 'content_rejected')['check'];

      // Two sentences for a thousand characters of source.
      assert.equal(check(undefined), 'draft_too_thin');
      const full = about(SECTIONS.map(([title]) => title!));
      assert.equal(check(`${full}\n## 例外\n\n待补充\n`), 'placeholder');
      assert.equal(check(`<!-- llmwiki-source-chunk 1/2 rawId=${handbook} -->\n\n${full}`), 'scaffold_marker');
      assert.equal(count('SELECT COUNT(*) AS n FROM wiki'), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM compile_receipts'), 0);

      // A source with nothing worth keeping is said to be so, with a reason, not papered over.
      submit(ctx, { operations: [], inputs: [{ rawId: handbook, status: 'no_output', reason: '内容已被新版手册完全取代' }] });
      assert.equal(getStatus(t.db, SPACE).counts.pendingRaws, 0);
    });

    it('rejects entries that drop the figures of a source full of them', () => {
      const prices = Array.from({ length: 40 }, (_, index) => `- 档位${'甲乙丙丁戊'[index % 5]} 售价 ${1000 + index * 37} 元`).join('\n');
      const priceList = put('pricing/list.md', `# 价目表\n\n${prices}\n`);
      const ctx = context({ rawIds: [priceList] });
      const body = (figures: string): string => `## 价目表\n\n${figures}${'各档位的售价按季度调整，调整前一周通知门店。'.repeat(12)}\n`;

      const details = rejects(() => submit(ctx, { operations: [entry('价目表', [priceList], { body: body('') })] }), 'content_rejected');
      assert.deepEqual([details['check'], details['rawId'], details['sourceFacts'], details['coveredFacts']], ['numeric_coverage', priceList, 40, 0]);

      const receipt = submit(ctx, { operations: [entry('价目表', [priceList], { body: body('甲档 1000 元，乙档 1037 元，丙档 1074 元。') })] });
      assert.deepEqual(receipt.warnings.map((warning) => [warning.code, warning.rawId]), [['figures_missing', priceList]]);
    });
  });

  describe('withdrawn sources', () => {
    it('hides the entry, keeps it hidden when the source returns, and lets the administrator restore it', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const extra = put('policy/travel-extra.md', '# 补充规定\n\n海外出差另行审批。\n');
      const existing = submit(context({ rawIds: [travel, extra] }), { operations: [entry('差旅报销', [travel, extra])] }).objects[0]!;

      const archived = archiveRaw(deps(), SPACE, extra);
      assert.deepEqual(archived.hiddenWikis.map((wiki) => wiki.wikiId), [existing.wikiId]);
      assert.equal(getStatus(t.db, SPACE).hiddenWikis!.items[0]!.wikiId, existing.wikiId);
      rejects(() => getWiki(t.db, SPACE, existing.wikiId), 'not_found');
      // It cannot be updated like an ordinary entry, and not restored while a source is missing.
      rejects(() => context({ rawIds: [travel], wikiIds: [existing.wikiId] }), 'not_found');
      rejects(() => restoreWiki(deps(), SPACE, existing.wikiId), 'conflict');

      restoreRaw(deps(), SPACE, extra);
      rejects(() => getWiki(t.db, SPACE, existing.wikiId), 'not_found');
      const restored = restoreWiki(deps(), SPACE, existing.wikiId);
      assert.equal(restored.status, 'active');
      assert.equal(getWiki(t.db, SPACE, existing.wikiId).stateSeq, 3);
      assert.equal(search(t.db, { spaceIds: [SPACE], query: '差旅报销' }).wikis[0]!.wikiId, existing.wikiId);
    });

    it('rebuilds a hidden entry from the sources that remain, without ever returning its old text', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const secret = put('policy/withdrawn.md', '# 内部标准\n\n高管住宿标准为每晚 8888 元。\n');
      const existing = submit(context({ rawIds: [travel, secret] }), {
        operations: [
          entry('差旅报销', [travel, secret], {
            aliases: ['高管标准8888'],
            summary: '含高管住宿 8888 元标准',
            body: '## 步骤\n\n先提交申请。高管住宿标准为每晚 8888 元，其余人员按常规标准执行。\n',
          }),
        ],
      }).objects[0]!;
      archiveRaw(deps(), SPACE, secret);

      // An agent that only now gets involved asks for a rebuild context.
      const ctx = context({ rebuildWikiId: existing.wikiId });
      assert.doesNotMatch(JSON.stringify(ctx), /8888/);
      assert.deepEqual(ctx.rebuild, {
        wikiId: existing.wikiId,
        slug: '差旅报销',
        type: 'manual',
        entityType: null,
        validSources: [{ rawId: travel, path: 'policy/travel.md' }],
        withdrawnSources: 1,
      });
      assert.deepEqual(ctx.raws.map((raw) => raw.rawId), [travel]);
      assert.equal(ctx.manifest.rebuildWikiId, existing.wikiId);

      // Without the rebuild context the hidden entry cannot be written to.
      const receipt = submit(ctx, {
        operations: [entry('差旅报销', [travel], { wikiId: existing.wikiId, body: '## 步骤\n\n出差返回后三十天内提交报销申请，由主管审批。\n' })],
      }, OTHER);
      assert.equal(receipt.objects[0]!.outcome, 'rebuilt');
      assert.deepEqual(receipt.objects[0]!.sources, [{ rawId: travel, rev: 1, path: 'policy/travel.md' }]);

      const wiki = getWiki(t.db, SPACE, existing.wikiId);
      assert.equal(wiki.rev, 2);
      // Old aliases are not carried over: they may repeat withdrawn content.
      assert.deepEqual(wiki.aliases, []);
      assert.doesNotMatch(JSON.stringify(wiki), /8888/);
      assert.deepEqual(wiki.sources.map((source) => source.rawId), [travel]);
      assert.equal(getStatus(t.db, SPACE).counts.hiddenWikis, 0);
      const notes = t.db.get<{ notes: string }>('SELECT change_notes AS notes FROM wiki_versions WHERE wiki_id = ? AND rev = 2', [existing.wikiId])!;
      assert.deepEqual(JSON.parse(notes.notes).droppedSources, [secret]);
      assert.deepEqual(search(t.db, { spaceIds: [SPACE], query: '8888' }).wikis, []);
    });

    it('does not let an archived entry be written to or rebuilt', () => {
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const existing = submit(context({ rawIds: [travel] }), { operations: [entry('差旅报销', [travel])] }).objects[0]!;
      const ctx = context({ rawIds: [travel] });
      archiveWiki(deps(), SPACE, existing.wikiId);
      rejects(() => submit(ctx, { operations: [entry('差旅报销', [travel], { wikiId: existing.wikiId })] }), 'version_conflict');
      rejects(() => context({ rebuildWikiId: existing.wikiId }), 'not_found');
      rejects(() => context({ rawIds: [travel], wikiIds: [existing.wikiId] }), 'not_found');
    });
  });

  it('measures name similarity by shared character pairs', () => {
    assert.equal(nameSimilarity('差旅报销', '差旅报销'), 1);
    assert.ok(nameSimilarity('差旅报销', '差旅报销流程') >= 0.7);
    assert.ok(nameSimilarity('年假', '年假制度') < 0.7);
    assert.equal(nameSimilarity('差旅报销', '发票规范'), 0);
    assert.equal(nameSimilarity('a', 'b'), 0);
  });
});
