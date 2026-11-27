import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { QueryResponse } from '@llmwiki/contracts';

import { isApiError } from '../src/errors.ts';
import { archiveRaw, importRaw, prepareImport, restoreRaw, type Actor, type ServiceDeps } from '../src/raw/service.ts';
import { inStatedRange, quantities } from '../src/retrieval/focus.ts';
import { findIndexProblems } from '../src/retrieval/index-writer.ts';
import { buildQueryTerms, selectExcerpt, selectPassage } from '../src/retrieval/passage.ts';
import { normalizeQuery, spokenKeywords } from '../src/retrieval/query-normalize.ts';
import { rebuildIndex } from '../src/retrieval/reindex.ts';
import { ensureTokenizerVersion, search } from '../src/retrieval/search.ts';
import { createTestDb, insertAgent, insertSpace, seedWiki, type TestDb } from './helpers.ts';

const WRITER: Actor = { agentId: 'a_writer', agentName: 'codex-a', ownerNote: '' };

const TRAVEL = `# 差旅报销规定

员工出差需在返回后 30 天内提交报销申请，逾期不予受理。

## 住宿标准

| 城市级别 | 每晚上限 |
| --- | --- |
| 一线城市 | 600 元 |
| 其他城市 | 400 元 |

## 票据要求

报销时须提供增值税发票原件，发票抬头必须为公司全称。
`;

const LEAVE = `# 年假制度

入职满一年的员工每年享有 10 天带薪年假。

## 申请流程

提前三个工作日在系统中提交申请，由直属主管审批。
`;

const API_KEYS = `# API key rotation

Rotate every API key every 90 days.

## Steps

1. Create a new key in the console.
2. Deploy the new key to every service.
3. Revoke the old key.
`;

const TAX = `# 个人所得税申报指南

每年三月至六月办理上一年度的汇算清缴。
`;

describe('query normalisation', () => {
  it('matches a spoken quantity only inside a range with the same unit', () => {
    assert.ok(inStatedRange('| 4 至 9 件 | 免运费 |', quantities('买五六件能免运费吗？')));
    assert.ok(!inStatedRange('| 4 至 5 件 | 免运费 |', quantities('买五六件能免运费吗？')));
    assert.ok(!inStatedRange('| 4 至 9 天 | 免运费 |', quantities('买五六件能免运费吗？')));
    assert.ok(!inStatedRange('| 4 天至 9 件 |', quantities('买五件')));
    assert.ok(inStatedRange('| 10 元到 20 元 |', quantities('十六元')));
  });

  it('keeps independent content words for spoken Chinese and leaves ordinary keyword searches alone', () => {
    assert.deepEqual(spokenKeywords('维修 工单'), []);
    assert.deepEqual(spokenKeywords('how do I open a ticket?'), []);
    const words = spokenKeywords('现在这个水泵维修到底应该找谁呢？');
    assert.ok(words.includes('水泵') && words.includes('维修'));
    assert.ok(!words.includes('现在') && !words.includes('应该'));
  });
  const cases: Array<[string, string]> = [
    ['帮我查一下差旅报销是什么', '差旅报销'],
    ['请帮我在知识库里搜索年假制度', '年假制度'],
    ['请在知识库里搜索“丙”', '“丙”'],
    ['请问发票抬头是什么意思？', '发票抬头'],
    ['存放自行车的地方在哪儿？', '存放自行车的地方'],
    ['海关查验如何处理？', '海关查验'],
    ['我想了解一下年假政策', '年假政策'],
    ['查一下报销流程', '报销流程'],
    ['年假和事假有什么区别', '年假和事假'],
    ['出差可以报销吗？', '出差可以报销'],
    ['What is the API key rotation policy?', 'the API key rotation policy'],
    ['please find the vacation policy', 'the vacation policy'],
    // Words that only look like wrapping must survive.
    ['查询接口文档', '查询接口文档'],
    ['我想家政策', '我想家政策'],
    ['找回密码流程', '找回密码流程'],
    ['毛呢', '毛呢'],
    ['find command usage', 'find command usage'],
    ['是什么', '是什么'],
    ['  差旅   报销  ', '差旅 报销'],
  ];
  for (const [input, expected] of cases) {
    it(`${JSON.stringify(input)} → ${JSON.stringify(expected)}`, () => {
      assert.equal(normalizeQuery(input), expected);
    });
  }
});

describe('excerpt selection', () => {
  const terms = buildQueryTerms;

  it('keeps the table header with the matching rows only', () => {
    const excerpt = selectExcerpt(TRAVEL, terms('一线城市'));
    assert.deepEqual(excerpt.headingPath, ['差旅报销规定', '住宿标准']);
    assert.match(excerpt.text, /^\| 城市级别 \| 每晚上限 \|\n\| --- \| --- \|\n\| 一线城市 \| 600 元 \|/);
    assert.doesNotMatch(excerpt.text, /其他城市/);
  });

  it('shows a comparison row with the header even when a paragraph touches the table', () => {
    const body = '以下是一览表。\n| 条件 | 普通件 | 保价件 |\n|---|---|---|\n| 赔付限额 | 30 元 | 80 元 |\n| 入库时间 | 当天 | 次日 |';
    const excerpt = selectExcerpt(body, terms('两类包裹的赔付限额分别是多少'));
    assert.ok(excerpt.text.startsWith('| 条件 | 普通件 | 保价件 |'));
    assert.ok(excerpt.text.includes('| 赔付限额 | 30 元 | 80 元 |'));
  });

  it('prefers the block under a matching heading', () => {
    const excerpt = selectExcerpt(LEAVE, terms('申请流程'));
    assert.deepEqual(excerpt.headingPath, ['年假制度', '申请流程']);
    assert.match(excerpt.text, /提前三个工作日/);
  });

  it('falls back to the opening when nothing matches', () => {
    const excerpt = selectExcerpt(LEAVE, terms('火星'));
    assert.match(excerpt.text, /^入职满一年/);
  });

  it('cuts a long paragraph to a window around the hit, at sentence boundaries', () => {
    const filler = '这一句与问题无关。'.repeat(120);
    const long = `# 长文\n\n${filler}关键条款：试用期最长不得超过六个月。${filler}\n`;
    const excerpt = selectExcerpt(long, terms('试用期'), 200);
    assert.match(excerpt.text, /试用期最长不得超过六个月/);
    assert.ok(excerpt.text.length <= 204, `excerpt is ${excerpt.text.length} characters`);
    assert.ok(excerpt.text.startsWith('…') && excerpt.text.endsWith('…'));
  });

  it('never cuts a code block in the middle of a line and closes the fence', () => {
    const lines = Array.from({ length: 200 }, (_, index) => `step_${index} --flag value_${index}`);
    lines[150] = 'rotate_key --target production';
    const doc = `# Runbook\n\n\`\`\`sh\n${lines.join('\n')}\n\`\`\`\n`;
    const excerpt = selectExcerpt(doc, terms('rotate_key'), 300);
    const shown = excerpt.text.split('\n');
    assert.equal(shown[0], '```sh');
    assert.equal(shown[shown.length - 1], '```');
    assert.ok(shown.includes('rotate_key --target production'));
    for (const line of shown.slice(1, -1)) assert.ok(lines.includes(line), `partial line: ${line}`);
  });
});

describe('search', () => {
  let t: TestDb;
  let deps: ServiceDeps;
  const rawIds: Record<string, string> = {};

  const put = (spaceId: string, path: string, body: string): string => {
    const result = importRaw(deps, spaceId, WRITER, prepareImport(path, body), { rev: 0, stateSeq: 0 });
    rawIds[`${spaceId}:${path}`] = result.rawId;
    return result.rawId;
  };
  const find = (query: string, spaceIds = ['s_manual'], limit?: number): QueryResponse =>
    search(t.db, { spaceIds, query, ...(limit === undefined ? {} : { limit }) });
  const wikiIds = (response: QueryResponse): string[] => response.wikis.map((hit) => `${hit.spaceId}/${hit.wikiId}`);
  const rawPaths = (response: QueryResponse): string[] => response.raws.map((hit) => hit.path);

  beforeEach(() => {
    t = createTestDb();
    deps = { db: t.db, clock: t.clock };
    insertAgent(t.db, WRITER.agentId, WRITER.agentName);
    insertSpace(t.db, 's_manual', 'manual');
    insertSpace(t.db, 's_private', 'private');

    const travel = put('s_manual', 'policy/travel.md', TRAVEL);
    put('s_manual', 'policy/leave.md', LEAVE);
    put('s_manual', 'ops/api-keys.md', API_KEYS);
    put('s_manual', 'finance/tax-filing.md', TAX);
    const privateTravel = put('s_private', 'policy/travel.md', '# 差旅报销规定\n\n私有空间的住宿上限为每晚 9999 元。\n');

    seedWiki(t.db, {
      spaceId: 's_manual',
      id: 'w_travel',
      slug: '差旅报销',
      type: 'manual',
      agentId: WRITER.agentId,
      aliases: ['出差报销', 'Travel Reimbursement'],
      summary: '出差报销要交哪些材料、怎样提交',
      body: '出差返回后 30 天内提交申请。提交材料包括行程单和票据，票据要求见 [[发票规范]]。\n',
      sources: [[travel, 1]],
    });
    seedWiki(t.db, {
      spaceId: 's_manual',
      id: 'w_invoice',
      slug: '发票规范',
      agentId: WRITER.agentId,
      summary: '发票抬头和税号怎样填写',
      judgment: '现行有效',
      body: '发票抬头必须为公司全称，税号须与营业执照一致。\n',
      sources: [[travel, 1]],
    });
    seedWiki(t.db, {
      spaceId: 's_manual',
      id: 'w_overview',
      slug: '差旅报销规定-概览',
      type: 'source_summary',
      title: '差旅报销规定 概览',
      agentId: WRITER.agentId,
      summary: '差旅报销规定的要点',
      body: '本文档规定差旅报销的时限、住宿标准和票据要求。差旅报销须在 30 天内提交。\n',
      sources: [[travel, 1]],
    });
    seedWiki(t.db, {
      spaceId: 's_private',
      id: 'w_private',
      slug: '差旅报销',
      agentId: WRITER.agentId,
      body: '私有空间的住宿上限为每晚 9999 元。\n',
      sources: [[privateTravel, 1]],
    });
    t.db.run(
      `INSERT INTO wiki_links (space_id, wiki_id, wiki_rev, to_wiki_id, link_type) VALUES ('s_manual', 'w_travel', 1, 'w_invoice', 'mention')`,
    );
  });

  afterEach(() => t.close());

  it('checks a named subject against the accessible sources before returning partial topic matches', () => {
    put('s_manual', 'collection.md', '# 展品登记\n\n馆藏瓷器由保管员逐件登记，每月核对。');
    put('s_private', 'fees.md', '# 保险费\n\n馆藏瓷器的保险费是每件 80 元。');
    const query = '馆藏瓷器的保险费是多少？';
    const missing = find(query);
    assert.deepEqual(missing.raws, []);
    assert.deepEqual(missing.wikis, []);
    assert.ok(missing.absentTerms?.includes('保险费'));
    assert.deepEqual(rawPaths(find(query, ['s_private'])), ['fees.md']);
  });

  it('retrieves a paraphrased passage and respects space, tags and archival after warming the cache', () => {
    const body = '# 失物服务\n\n旅客遗失行李时，由服务台登记并协助寻回。';
    const doc = put('s_manual', 'luggage.md', body);
    put('s_private', 'internal.md', body);
    const query = '乘客丢失包裹应找服务人员';
    const hit = find(query).raws.find((r) => r.rawId === doc);
    assert.ok(hit);
    assert.equal(hit.spaceId, 's_manual');
    assert.ok(body.includes(hit.excerpt.text));
    assert.deepEqual(search(t.db, { spaceIds: ['s_manual'], tags: ['missing'], query }).raws, []);
    archiveRaw(deps, 's_manual', doc);
    assert.ok(!find(query).raws.some((r) => r.path === 'luggage.md' || r.path === 'internal.md'));
  });

  it('uses the bounded FTS candidate pool when the collection outgrows an exhaustive scan', () => {
    for (let i = 0; i < 97; i++) put('s_manual', `shelf-${i}.md`, `# 标牌 ${i}\n\n陈列区灯具按编号登记，每月核验。`);
    const body = '# 车务\n\n轮胎漏气时联系修理厂，由维修人员补胎。';
    const doc = put('s_manual', 'wheel.md', body);
    const hit = find('汽车轮胎漏气应该找谁帮忙').raws.find((r) => r.rawId === doc);
    assert.ok(hit && body.includes(hit.excerpt.text));
  });

  it('preserves partial evidence for an A-not-A question with spaces', () => {
    const query = '差旅报销规定 褪色 换不换';
    assert.ok(find(query).raws.length > 0);
    assert.deepEqual(find('差旅报销规定 星舰 曲速').raws, []);
  });

  it('finds two concrete words inside a spoken question and keeps the same space boundary', () => {
    put('s_manual', 'repairs.md', '# 设备联系册\n\n水泵维修由值班工程师受理。');
    put('s_private', 'other.md', '# 厂务\n\n水泵维修由厂务值班员受理。');
    assert.deepEqual(rawPaths(find('现在这个水泵维修到底应该找谁呢？')), ['repairs.md']);
  });

  it('finds a source that has not been compiled yet', () => {
    const response = find('年假');
    assert.deepEqual(wikiIds(response), []);
    assert.deepEqual(rawPaths(response), ['policy/leave.md']);
    assert.equal(response.raws[0]!.rev, 1);
    assert.equal(response.raws[0]!.title, '年假制度');
  });

  it('finds a two-character word in entries and in sources', () => {
    const response = find('发票');
    assert.equal(wikiIds(response)[0], 's_manual/w_invoice');
    assert.ok(rawPaths(response).includes('policy/travel.md'));
  });

  it('finds a single character inside a longer title, and after that inside body text', () => {
    const response = find('税');
    // The title counts for more than the body, where 税 is half of 增值税发票.
    assert.deepEqual(rawPaths(response), ['finance/tax-filing.md', 'policy/travel.md']);
    assert.match(response.raws[1]!.excerpt.text, /增值税发票/);
    // A character that occurs nowhere still finds nothing.
    assert.deepEqual([find('龘').wikis, find('龘').raws], [[], []]);
    // The entry mentions 税 only in its body and summary; summary is a head field.
    assert.deepEqual(wikiIds({ ...response, wikis: response.wikis.filter((hit) => hit.via === undefined) }), ['s_manual/w_invoice']);
  });

  it('adds entries one link away from a match, after everything that matched, and says how they are connected', () => {
    // 差旅报销 links to 发票规范 in its text; only 发票规范 says anything about 税.
    const incoming = find('税');
    assert.deepEqual(
      incoming.wikis.map((hit) => [hit.wikiId, hit.via]),
      [
        ['w_invoice', undefined],
        ['w_travel', { wikiId: 'w_invoice', slug: '发票规范', linkType: 'mention', direction: 'in' }],
      ],
    );
    assert.equal(incoming.wikis[1]!.title, '差旅报销');
    assert.ok(incoming.wikis[1]!.excerpt.text.length > 0);

    // Followed the other way round, and never ahead of an entry that matched by itself.
    const outgoing = find('出差报销');
    const direct = outgoing.wikis.filter((hit) => hit.via === undefined);
    assert.deepEqual(outgoing.wikis.slice(0, direct.length), direct);
    assert.equal(direct[0]!.wikiId, 'w_travel');
    const invoice = outgoing.wikis.find((hit) => hit.wikiId === 'w_invoice')!;
    if (invoice.via !== undefined) assert.deepEqual(invoice.via, { wikiId: 'w_travel', slug: '差旅报销', linkType: 'mention', direction: 'out' });

    // Context never takes a place from a match, and an entry out of service is not context.
    assert.deepEqual(wikiIds(find('税', ['s_manual'], 1)), ['s_manual/w_invoice']);
    t.db.run(`UPDATE wiki SET status = 'archived' WHERE id = 'w_travel'`);
    assert.deepEqual(wikiIds(find('税')), ['s_manual/w_invoice']);
  });

  it('returns nothing when a question shares only a few characters with the corpus', () => {
    const response = find('报销火星基地的预算流程');
    assert.deepEqual(wikiIds(response), []);
    assert.deepEqual(rawPaths(response), []);
  });

  it('returns nothing for a query with no searchable characters', () => {
    const response = find('？？！！');
    assert.deepEqual(response.wikis, []);
    assert.deepEqual(response.raws, []);
  });

  it('strips conversational wrapping before searching', () => {
    const response = find('帮我查一下差旅报销是什么');
    assert.equal(response.normalizedQuery, '差旅报销');
    assert.equal(wikiIds(response)[0], 's_manual/w_travel');
  });

  it('puts an exact title or alias match first, in any letter case', () => {
    assert.equal(wikiIds(find('差旅报销'))[0], 's_manual/w_travel');
    assert.equal(wikiIds(find('出差报销'))[0], 's_manual/w_travel');
    assert.equal(wikiIds(find('travel reimbursement'))[0], 's_manual/w_travel');
  });

  it('never ranks a source overview by its title, but still finds it by content', () => {
    const response = find('差旅报销规定 概览');
    assert.notEqual(wikiIds(response)[0], undefined);
    const overviewOnly = find('住宿标准');
    assert.deepEqual(wikiIds(overviewOnly), ['s_manual/w_overview']);
    // For the entry's own topic, the entry outranks the overview that repeats the words.
    const topic = wikiIds(find('差旅报销'));
    assert.ok(topic.indexOf('s_manual/w_travel') < topic.indexOf('s_manual/w_overview'));
  });

  it('returns sources with the cited and current revision, and outgoing links', () => {
    const before = find('差旅报销').wikis.find((hit) => hit.wikiId === 'w_travel')!;
    assert.deepEqual(before.sources, [
      { rawId: rawIds['s_manual:policy/travel.md'], path: 'policy/travel.md', citedRev: 1, currentRev: 1, updated: false },
    ]);
    assert.deepEqual(before.links, [{ wikiId: 'w_invoice', slug: '发票规范', title: '发票规范', linkType: 'mention' }]);

    importRaw(deps, 's_manual', WRITER, prepareImport('policy/travel.md', `${TRAVEL}\n新增一条。\n`), { rev: 1, stateSeq: 1 });
    const after = find('差旅报销').wikis.find((hit) => hit.wikiId === 'w_travel')!;
    assert.equal(after.sources[0]!.citedRev, 1);
    assert.equal(after.sources[0]!.currentRev, 2);
    assert.equal(after.sources[0]!.updated, true);
  });

  it('shows the matching table row with its header as source evidence', () => {
    const hit = find('一线城市 住宿标准').raws.find((raw) => raw.path === 'policy/travel.md')!;
    assert.deepEqual(hit.excerpt.headingPath, ['差旅报销规定', '住宿标准']);
    assert.match(hit.excerpt.text, /城市级别.*每晚上限/);
    assert.match(hit.excerpt.text, /一线城市 \| 600 元/);
  });

  it('searches English text by whole words, case-insensitively', () => {
    assert.deepEqual(rawPaths(find('ROTATE api KEY')), ['ops/api-keys.md']);
    assert.deepEqual(rawPaths(find('rotation')), ['ops/api-keys.md']);
    // No stemming and no substring matching.
    assert.deepEqual(rawPaths(find('rotat')), []);
  });

  it('stops returning an archived source and the entries hidden with it', () => {
    const travel = rawIds['s_manual:policy/travel.md']!;
    archiveRaw(deps, 's_manual', travel);
    const response = find('差旅报销');
    assert.deepEqual(wikiIds(response), []);
    assert.deepEqual(rawPaths(response), []);
    assert.deepEqual(findIndexProblems(t.db), []);

    restoreRaw(deps, 's_manual', travel);
    const restored = find('差旅报销');
    assert.deepEqual(rawPaths(restored), ['policy/travel.md']);
    // Hidden entries stay hidden until they are restored or recompiled.
    assert.deepEqual(wikiIds(restored), []);
  });

  it('keeps spaces apart: same slug in two spaces, and nothing from a space that was not asked for', () => {
    const manualOnly = find('差旅报销');
    assert.ok(wikiIds(manualOnly).every((id) => id.startsWith('s_manual/')));
    assert.ok(manualOnly.raws.every((raw) => raw.spaceId === 's_manual'));
    assert.doesNotMatch(JSON.stringify(manualOnly), /9999/);
    assert.deepEqual(find('9999').raws, []);

    const both = find('差旅报销', ['s_manual', 's_private']);
    assert.ok(wikiIds(both).includes('s_manual/w_travel'));
    assert.ok(wikiIds(both).includes('s_private/w_private'));
    assert.deepEqual(new Set(both.raws.map((raw) => raw.spaceId)), new Set(['s_manual', 's_private']));

    assert.deepEqual(find('差旅报销', []).wikis, []);
    assert.deepEqual(find('差旅报销', ['s_unknown']).wikis, []);
  });

  it('honours the limit and validates input', () => {
    assert.equal(find('差旅报销', ['s_manual'], 1).wikis.length, 1);
    for (const bad of ['', '   ', 42, 'x'.repeat(501)]) {
      assert.throws(() => search(t.db, { spaceIds: ['s_manual'], query: bad }), (error: unknown) => isApiError(error, 'invalid_request'));
    }
    assert.throws(() => search(t.db, { spaceIds: ['s_manual'], query: 'a', limit: 0 }), (error: unknown) => isApiError(error, 'invalid_request'));
  });

  it('refuses to search an index written by a different tokenizer version', () => {
    ensureTokenizerVersion(t.db);
    assert.equal(find('年假').raws.length, 1);
    t.db.run(`UPDATE meta SET value = 'older-tokenizer' WHERE key = 'tokenizer_version'`);
    assert.throws(() => find('年假'), (error: unknown) => isApiError(error, 'maintenance'));
  });

  it('says which terms of a keyword query occur nowhere in what was searched', () => {
    // 发票 is found; 火星 is not in any source or entry, so the hits are about invoices only.
    const mixed = find('发票 火星');
    assert.ok(mixed.wikis.length > 0);
    assert.deepEqual(mixed.absentTerms, ['火星']);
    // Reported whether or not anything else was found.
    assert.deepEqual([find('发票 火星基地').wikis, find('发票 火星基地').absentTerms], [[], ['火星基地']]);

    // Nothing to report when every term exists somewhere, or when the query is a sentence.
    assert.equal(find('发票 住宿').absentTerms, undefined);
    assert.equal(find('报销火星基地的预算流程').absentTerms, undefined);
    assert.equal(find('火星基地').absentTerms, undefined);
    // English: content words only, in the caller's spelling.
    assert.deepEqual(find('How do I rotate the VPN key?').absentTerms, ['VPN']);
    assert.deepEqual(find('kubernetes 证书 续期').absentTerms, ['kubernetes', '证书', '续期']);

    // A term that exists only in a space that was not searched counts as absent: nothing is
    // learned about spaces the caller did not ask for.
    assert.deepEqual(find('住宿 私有空间').absentTerms, ['私有空间']);
    assert.equal(find('住宿 私有空间', ['s_manual', 's_private']).absentTerms, undefined);
    // Out of service means out of this answer too.
    archiveRaw(deps, 's_manual', rawIds['s_manual:policy/leave.md']!);
    assert.deepEqual(find('发票 年假').absentTerms, ['年假']);
  });

  it('rebuilds the whole index from the stored content', () => {
    ensureTokenizerVersion(t.db);
    // One entry is hidden: it must stay out of search and keep its names.
    archiveRaw(deps, 's_manual', rawIds['s_manual:policy/travel.md']!);
    const names = (): unknown[] => t.db.all('SELECT space_id, name_key, wiki_id, source FROM wiki_names ORDER BY 1, 2, 3, 4').map((row) => ({ ...row }));
    const queries = ['发票', '年假', '税', 'travel reimbursement', '住宿标准'];
    const answers = (): unknown[] => queries.map((query) => find(query, ['s_manual', 's_private']));
    const before = { names: names(), answers: answers() };
    const hidden = t.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM wiki WHERE status = 'hidden'`)!.n;
    assert.ok(hidden > 0);

    // The index is lost, and what is left of it was written by another tokenizer.
    t.db.write(() => {
      t.db.exec(`INSERT INTO raw_fts (raw_fts) VALUES ('delete-all')`);
      t.db.exec('DELETE FROM raw_search');
      t.db.exec('DELETE FROM wiki_names');
      t.db.run(`UPDATE meta SET value = 'older-tokenizer' WHERE key = 'tokenizer_version'`);
    });
    assert.notDeepEqual(findIndexProblems(t.db), []);

    const report = rebuildIndex(t.db);
    assert.equal(report.hiddenWikis, hidden);
    assert.equal(report.raws, t.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM raw WHERE status = 'active'`)!.n);
    assert.equal(report.wikis, t.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM wiki WHERE status = 'active'`)!.n);
    assert.deepEqual(findIndexProblems(t.db), []);
    assert.deepEqual({ names: names(), answers: answers() }, before);
    // Doing it again changes nothing.
    assert.deepEqual(rebuildIndex(t.db), report);
    assert.deepEqual(answers(), before.answers);
  });
});

describe('questions in several parts, and English questions', () => {
  let t: TestDb;
  let deps: ServiceDeps;

  const PROCEDURE = `# Special orders

## Steps

1. Quote the price from the distributor list.
2. Take the deposit: 30% of the quoted price, minimum CNY 50.
3. Orders are consolidated every Thursday at 16:00, the weekly cut-off.
`;
  // The newer decision: each half of the question is answered in a different section.
  const MINUTES = `# Supplier sync minutes, May 2026

## 1. Deposit

From 1 July 2026 the special-order deposit rises from 30% to 40% of the quoted price.

## 2. Cut-off

Starting in June, the weekly cut-off moves from Thursday 16:00 to Wednesday 12:00.

## 3. Other business

${'The team also discussed shelf labels, till rolls, parking permits and the summer rota at some length. '.repeat(8)}
`;
  const UNRELATED = `# Gift wrapping

Wrapping is free for receipts above CNY 150. Ribbon colours are red, green and gold.
`;
  const TRAVEL_2026 = `# 差旅与报销管理制度

## 一、住宿标准

出差目的地分为三档，住宿标准按档执行。

| 档位 | 城市 | 住宿上限（元/晚） |
|---|---|---:|
| 一类 | 临岚、禾港 | 450 |
| 二类 | 汀阳、栎城 | 360 |

## 二、城际交通

${'高铁乘坐二等座；机票须提前七天预订；自驾按每公里补贴，过路费凭票报销；改签费每人每年可报两次，超出部分个人承担，最少提前一天申请，不能多报。'.repeat(4)}
`;

  const find = (query: string): QueryResponse => search(t.db, { spaceIds: ['s_manual'], query });
  const paths = (response: QueryResponse): string[] => response.raws.map((hit) => hit.path);

  beforeEach(() => {
    t = createTestDb();
    deps = { db: t.db, clock: t.clock };
    insertAgent(t.db, WRITER.agentId, WRITER.agentName);
    insertSpace(t.db, 's_manual', 'manual');
    for (const [path, body] of [
      ['en/special-orders.md', PROCEDURE],
      ['en/minutes-2026-05.md', MINUTES],
      ['en/gift-wrap.md', UNRELATED],
      ['policies/travel-2026.md', TRAVEL_2026],
    ] as const) {
      importRaw(deps, 's_manual', WRITER, prepareImport(path, body), { rev: 0, stateSeq: 0 });
    }
  });

  afterEach(() => t.close());

  it('returns a document that answers the parts of a question in different sections', () => {
    // No single passage of the minutes holds enough of the whole question; each half is
    // covered by its own section. Missing it would hide the newer rule from the reader.
    const response = find('What deposit is required for a special order, and when is the weekly cut-off?');
    assert.ok(paths(response).includes('en/special-orders.md'));
    assert.ok(paths(response).includes('en/minutes-2026-05.md'));
    assert.ok(!paths(response).includes('en/gift-wrap.md'));
  });

  it('does the same for a Chinese question in two clauses, and shows the passage that answers it', () => {
    const hit = find('去临岚出差，住宿每晚最多能报多少').raws.find((raw) => raw.path === 'policies/travel-2026.md');
    assert.ok(hit, 'the policy must be returned');
    // The table with the city and the limit. Its lead-in sentence supplies "出差", so the two
    // together cover the first clause; the longer block further down shares more single
    // characters with the question but none of its words, and must not be shown instead.
    assert.deepEqual(hit.excerpt.headingPath, ['差旅与报销管理制度', '一、住宿标准']);
    assert.match(hit.excerpt.text, /临岚、禾港 \| 450/);
  });

  it('does not ask an English answer to repeat the question words', () => {
    assert.deepEqual(paths(find('What is the deposit for a special order?')).slice(0, 2).sort(), ['en/minutes-2026-05.md', 'en/special-orders.md']);
    assert.deepEqual(paths(find('Which ribbon colours do we have?')), ['en/gift-wrap.md']);
  });

  it('still returns nothing when no part of the question is covered', () => {
    for (const query of ['How do I reset my VPN password?', '员工年假怎么算，病假要提前几天申请', 'Kubernetes ingress 证书怎么续期']) {
      const response = find(query);
      assert.deepEqual(paths(response), [], query);
      assert.deepEqual(response.wikis, [], query);
    }
  });

  it('splits a query into parts only at real boundaries', () => {
    const two = buildQueryTerms('what deposit is required for a special order, and when is the weekly cut-off');
    assert.deepEqual(two.units.map((unit) => unit.token), ['deposit', 'required', 'special', 'order', 'weekly', 'cut', 'off']);
    assert.equal(two.clauses.length, 2);
    // A word counts as two characters; function words are not required at all.
    assert.equal(two.required, 8);

    // A version number or a file name is not a sentence boundary.
    assert.equal(buildQueryTerms('Node.js v1.2 安装要求').clauses.length, 0);
    // Parts too small to stand for the question do not qualify on their own.
    assert.deepEqual(buildQueryTerms('退款、改价怎么处理').clauses.map((clause) => clause.to - clause.from), [6]);
    // A query made only of function words keeps them, so it still has to match something.
    assert.deepEqual(buildQueryTerms('what is it').units.map((unit) => unit.token), ['what', 'is', 'it']);
    assert.equal(buildQueryTerms('差旅报销').clauses.length, 0);
  });
});
