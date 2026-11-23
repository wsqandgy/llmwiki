import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkCoverage, checkEntryBody, numericFacts, type CoverageSource } from '../src/compile/content-checks.ts';
import { isApiError } from '../src/errors.ts';
import { DEFAULT_RULES_CONFIG } from '../src/rules/defaults.ts';

const checks = DEFAULT_RULES_CONFIG.checks;

function rejection(fn: () => unknown): Record<string, unknown> {
  let details: Record<string, unknown> | undefined;
  assert.throws(fn, (error: unknown) => {
    if (!isApiError(error, 'content_rejected')) throw error;
    details = error.details ?? {};
    return true;
  });
  return details!;
}

describe('figures', () => {
  const facts = (text: string): string[] => [...numericFacts(text)].sort();

  it('treats different spellings of one figure as the same', () => {
    assert.deepEqual(facts('上限 1,200 元，也写作 1200 元'), ['1200']);
    assert.deepEqual(facts('系数 3.50，即 3.5'), ['3.5']);
    assert.deepEqual(facts('折扣 40%，四成即 40'), ['40']);
    assert.deepEqual(facts('３０天内提交'), ['30']);
  });

  it('reads a zero-padded figure as the figure it is', () => {
    // A date written 2026-04-01 in one place and 2026 年 4 月 1 日 in another holds the same figures.
    assert.deepEqual([...numericFacts('自 2026-04-01 起，08:30 开门，编号 007，0.5 折')].sort(), ['0.5', '2026', '30']);
    assert.deepEqual([...numericFacts('自 2026 年 4 月 1 日起，8:30 开门')].sort(), ['2026', '30']);
  });

  it('leaves out single digits, which prove nothing, except as percentages', () => {
    assert.deepEqual(facts('共 5 步，每步 2 人'), []);
    assert.deepEqual(facts('手续费 5%'), ['5%']);
    assert.deepEqual(facts('版本 3.0'), []);
  });

  it('does not take numbering for figures', () => {
    assert.deepEqual(facts('12. 提交申请\n13) 等待审批\n14、归档'), []);
    assert.deepEqual(facts('## 3.2 限额 5000 元'), ['5000']);
    assert.deepEqual(facts('- 10. 第十项'), []);
  });

  it('keeps figures that merely start a line', () => {
    assert.deepEqual(facts('30 天内提交'), ['30']);
    assert.deepEqual(facts('2026、2027 两年的预算'), ['2026', '2027']);
    assert.deepEqual(facts('12.5% 的增幅'), ['12.5']);
  });
});

describe('checks on one body', () => {
  const prose = '出差返回后三十天内提交行程单、住宿发票和交通票据，逾期不予受理。';
  const check = (body: string): void => checkEntryBody(body, 0, '"operations[0]"', checks);

  it('rejects a line or a section that holds only a placeholder', () => {
    for (const line of ['待补充', '- TODO', '**TBD**', '（待完善）', '## 待补充', '> 此处填写', 'todo', '1. 待补充。']) {
      const details = rejection(() => check(`## 步骤\n\n${prose}\n\n${line}\n`));
      assert.equal(details['check'], 'placeholder', line);
      assert.equal(details['line'], 5, line);
    }
  });

  it('lets an entry talk about placeholders', () => {
    check(`## 约定\n\nTODO 注释用于标记未完成的工作，合并前必须清理。${prose}\n`);
    check(`## 约定\n\n提交前搜索 \`TODO\` 和 \`TBD\`。${prose}\n\n\`\`\`text\nTODO\n\`\`\`\n`);
    check(`## 排期\n\n${prose}\n\n| 事项 | 日期 |\n|---|---|\n| 上线 | TBD |\n`);
  });

  it('rejects traces of the reading process', () => {
    const details = rejection(() => check(`<!-- llmwiki-source-chunk 1/3 rawId=r_1 -->\n\n## 步骤\n\n${prose}\n`));
    assert.deepEqual([details['check'], details['marker']], ['scaffold_marker', '<!-- llmwiki-source-chunk']);
    assert.equal(rejection(() => check(`## 步骤\n\n${prose}\n\nsource_chunk_sha256:abc\n`))['check'], 'scaffold_marker');
  });

  it('tells a short entry from an empty outline', () => {
    assert.equal(rejection(() => check('## 步骤\n\n见原文。\n'))['check'], 'body_too_short');
    assert.equal(rejection(() => check('## 一、适用范围说明\n\n## 二、办理流程概览\n\n见原文。\n'))['check'], 'body_template_only');
    check('## 步骤\n\n部门负责人审批五千元以内的差旅费用。\n');
  });
});

describe('coverage of a source', () => {
  const filler = '本节由门店运营组维护，执行中遇到的问题请及时向区域经理反馈并记录在案。'.repeat(4);
  const SECTIONS: ReadonlyArray<readonly [string, string]> = [
    ['开店准备', '每天 08:30 前到店，撤防后巡视门窗和橱窗，打开招牌灯与阅读灯，清点 12 个货架的缺货标签，核对备用金 500 元并在登记表上签字。'],
    ['收银规则', '单笔超过 2000 元需店长复核签名，日结差额超过 50 元要写书面说明，小票与缴款回单装订保存 90 天，扫码支付失败时改用银行卡。'],
    ['退换货', '购买后 15 天内凭小票办理退货，折扣低于 70% 的特价商品只换不退，退款 48 小时内原路返回，污损或缺页的图书由主管鉴定。'],
    ['库存盘点', '每月 25 日闭店后全盘，抽盘比例 20%，差异率超过 1.5% 要组织复盘，盘点表由两名理货员交叉签字后归档保存 36 个月。'],
    ['闭店流程', '22:00 停止收银并广播清场，现金超过 3000 元当日存入银行夜间金库，关闭空调与音响，锁好后仓并确认安防系统设防。'],
  ];
  const body = SECTIONS.map(([title, text]) => `## ${title}\n\n${text}${filler}\n`).join('\n');
  const source = (extra: Partial<CoverageSource> = {}): CoverageSource => ({
    rawId: 'r_handbook',
    body,
    overviewOperation: undefined,
    hasOverview: false,
    existingText: [],
    explained: false,
    ...extra,
  });
  const padding = '门店日常运营的要点整理如下，供新员工上岗前阅读，具体数字以原文为准。'.repeat(8);
  /** An entry that says what these sections say. */
  const telling = (...titles: string[]): string => `${SECTIONS.filter(([title]) => titles.includes(title)).map(([, text]) => text).join('')}${padding}`;
  const ALL = SECTIONS.map(([title]) => title);
  const REST = ['退换货', '库存盘点', '闭店流程'];

  it('rejects a substantial source marked done with next to nothing written', () => {
    const details = rejection(() => checkCoverage([source()], ['开店准备和收银规则。'], checks));
    assert.equal(details['check'], 'draft_too_thin');
    assert.equal(details['rawId'], 'r_handbook');
    // Entries from earlier rounds count.
    assert.deepEqual(checkCoverage([source({ existingText: [body] })], ['补充一句。'], checks), []);
  });

  it('warns about sections the entries leave out, and rejects an overview that skips a large part', () => {
    const draft = [telling('开店准备', '收银规则')];
    const warnings = checkCoverage([source()], draft, checks);
    assert.deepEqual(warnings, [
      {
        code: 'sections_missing',
        message: '3 of the 5 sections of this source share few of their words with any entry',
        rawId: 'r_handbook',
        sections: REST,
      },
    ]);

    const details = rejection(() => checkCoverage([source({ overviewOperation: 0 })], draft, checks));
    assert.equal(details['check'], 'section_coverage');
    assert.equal(details['operation'], 0);
    assert.deepEqual([details['sections'], details['missingSections']], [REST, 3]);
    assert.equal(rejection(() => checkCoverage([source({ hasOverview: true })], draft, checks))['check'], 'section_coverage');

    // What earlier rounds wrote counts, and so does every entry of this submission.
    assert.deepEqual(checkCoverage([source({ hasOverview: true, existingText: [telling('退换货', '库存盘点')] })], [...draft, telling('闭店流程')], checks), []);
  });

  it('does not take a heading or a figure for the section', () => {
    // The table of contents, and every figure of the source in a row: nothing of what the sections say.
    const listing = `本手册包括${ALL.join('、')}五个部分。涉及的数字有 08:30、12、500、2000、50、90、15、70%、48、25、20%、1.5%、36、22:00、3000。${padding}`;
    const details = rejection(() => checkCoverage([source({ overviewOperation: 0 })], [listing], checks));
    assert.deepEqual([details['check'], details['sections']], ['section_coverage', ALL]);
  });

  it('finds a section that is told in other words', () => {
    const retold =
      '盘点安排在每月 25 日闭店之后，先全盘再按 20% 的比例抽盘；差异率一旦超过 1.5% 就要复盘。盘点表须有两名理货员交叉签字，归档后保存 36 个月。' +
      '闭店时 22:00 停止收银、广播清场，超过 3000 元的现金当日存进银行的夜间金库，然后关空调和音响，锁后仓，确认安防系统已经设防。';
    assert.deepEqual(checkCoverage([source({ hasOverview: true })], [telling('开店准备', '收银规则', '退换货'), retold], checks), []);
  });

  it('measures a section against how the same entries cover the others', () => {
    // A writer who compresses: every section is told, in half the characters and few of its word pairs.
    const TERSE: Record<string, string> = {
      开店准备: '8 点半到岗先撤防，查看门窗、橱窗，亮起招牌和阅读用灯，12 架缺货签点清，500 元备用金核过再签表。',
      收银规则: '2000 元以上的单笔找店长签核，日结差 50 元以上附说明，小票连同缴款单订好存 90 天，扫码不成就刷卡。',
      退换货: '15 天内持小票可退，折扣不到 70% 的特价品仅换，48 小时退回原支付渠道，书有污损缺页交主管定。',
      库存盘点: '每月 25 日闭店全盘，另抽盘 20%，差异率逾 1.5% 须复盘，盘点表经两名理货员互签，存档 36 个月。',
      闭店流程: '22:00 停收银、播清场，现金逾 3000 元当天入夜间金库，关空调音响，锁后仓，查安防已设防。',
    };
    const terse = (...titles: string[]): string => `${titles.map((title) => TERSE[title]).join('')}${padding}`;
    assert.deepEqual(checkCoverage([source({ hasOverview: true })], [terse(...ALL)], checks), []);

    // What such a writer leaves out is still found.
    const warnings = checkCoverage([source()], [terse('开店准备', '收银规则', '退换货', '闭店流程')], checks);
    assert.deepEqual(
      warnings.map((warning) => [warning.code, warning.sections]),
      [['sections_missing', ['库存盘点']]],
    );

    // The measure is the entries' own best: next to a section told in the source's words, the compressed ones look thin.
    const mixed = checkCoverage([source()], [terse('开店准备', '收银规则', '退换货', '库存盘点'), telling('闭店流程')], checks);
    assert.deepEqual(mixed[0]?.sections, ['开店准备', '退换货']);
  });

  it('says so when it lists only some of the missing sections', () => {
    const long = Array.from({ length: 24 }, (_, index) => {
      const mark = String.fromCodePoint(0x4e00 + 40 * index);
      const own = Array.from({ length: 14 }, (_unused, at) => `${mark}${String.fromCodePoint(0x5200 + 31 * index + at)}`).join('，');
      return `## 第 ${index + 1} 节\n\n${own}。${filler}\n`;
    }).join('\n');
    const [warning] = checkCoverage([source({ body: long })], [padding.repeat(2)], checks);
    assert.equal(warning?.message, '24 of the 24 sections of this source share few of their words with any entry; the first 20 are listed');
    assert.equal(warning?.sections?.length, 20);
  });

  it('accepts a large part left out when the agent says why, and still reports it', () => {
    const warnings = checkCoverage([source({ overviewOperation: 0, explained: true })], [telling('开店准备', '收银规则')], checks);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.message, /^3 of the 5 sections of this source share few of their words with any entry: \d+% of the text, accepted because a reason was given$/);
    assert.deepEqual(warnings[0]!.sections, REST);
    // A reason does not excuse a source that was not compiled at all.
    assert.equal(rejection(() => checkCoverage([source({ explained: true })], ['开店准备和收银规则。'], checks))['check'], 'draft_too_thin');
  });

  it('leaves alone what it cannot compare', () => {
    // Entries in another script share no words with the source whatever they say.
    const english = 'Opening: arrive by 08:30, check the 12 shelves and count the 500 yuan float. Tills: a manager signs off above 2000 yuan. '.repeat(6);
    assert.deepEqual(checkCoverage([source({ overviewOperation: 0 })], [english], checks), []);
    // A section too short to have words of its own, and the front matter of the document.
    const brief = `---\ntitle: 门店手册\nowner: 营运部\ntags: [门店, 手册, 营运, 收银, 盘点, 闭店, 开店, 退换货, 培训, 巡店]\n---\n\n${body}\n## 附则\n\n本手册自发布之日起执行。\n`;
    assert.deepEqual(checkCoverage([source({ body: brief, overviewOperation: 0 })], [telling(...ALL)], checks), []);
  });

  it('rejects entries that keep almost none of the figures of a source full of them', () => {
    const prices = Array.from({ length: 40 }, (_, index) => `- 档位${'甲乙丙丁戊'[index % 5]} 售价 ${1000 + index * 37} 元`).join('\n');
    const priced = source({ body: `## 价目\n\n${prices}\n` });
    const details = rejection(() => checkCoverage([priced], [`价目的要点。${padding}`], checks));
    assert.deepEqual([details['check'], details['sourceFacts'], details['coveredFacts']], ['numeric_coverage', 40, 0]);

    const some = checkCoverage([priced], [`价目：1000、1037、1074 元起。${padding}`], checks);
    assert.deepEqual(some.map((warning) => [warning.code, warning.message]), [['figures_missing', 'The entries keep 3 of the 40 figures in this source']]);
    const most = Array.from({ length: 10 }, (_, index) => String(1000 + index * 37)).join('、');
    assert.deepEqual(checkCoverage([priced], [`价目：${most} 元。${padding}`], checks), []);
  });
});
