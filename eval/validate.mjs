#!/usr/bin/env node
// 校验 eval/ 下的公开评测样本：语料、检索问题、编译问题是否自洽。
// 只用 Node 内置模块。用法：node eval/validate.mjs，全部通过时退出码为 0。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = path.join(ROOT, 'corpus');

// ---------- 规模：语料增减时只改这一段 ----------

// 已合入语料的规模。问题数、编译问题数、各类题数都从 jsonl 里数出来，不在这里写死。
const CORPUS_SIZE = 30; // corpus/ 下的文档数，不含 PENDING_DOCS
const ENGLISH_DOCS = 6; // 其中英文文档数，不含 PENDING_DOCS
// 另行编写、还没有合入的文档。文件不存在时不报错；文件一旦出现，就按普通文档校验
// （检索问题、3 至 5 个编译问题或列入 expected-no-output.json），但不计入上面两个数。
// 合入后可以把路径从这里删掉，同时把 CORPUS_SIZE 加 1（英文文档再把 ENGLISH_DOCS 加 1）；
// 两处要么都改，要么都不改。
const PENDING_DOCS = [];

// ---------- 约定（与 README 保持一致） ----------

const CATEGORIES = [
  'title', 'alias', 'two_char', 'single_char', 'phrase',
  'paraphrase', 'english', 'table_fact', 'multi_source', 'no_answer',
];
const SPLITS = ['tune', 'holdout'];
const MIN_QUESTIONS = 50;
const MIN_PER_CATEGORY = 4;
const MIN_NO_ANSWER = 5;
const MIN_SHELL = 8;
const TUNE_SHARE = [0.3, 0.5];
const HOLDOUT_ANSWERABLE_TARGET = 40; // 验收集里有答案的问题至少要有这么多，不足时只警告

const NUMERIC_DOCS = [
  'policies/travel-expense-2026.md',
  'policies/membership-points.md',
  'policies/staff-book-purchase.md',
  'policies/gift-card-rules.md',
];
const MIN_NUMBERS = 25;
const LONG_DOC = 'manuals/store-operations-handbook.md';
const LONG_RANGE = [8000, 12000];
const SHORT_DOCS = [
  'policies/travel-allowance-notice-2025.md',
  'policies/kan-series-pricing.md',
  'policies/it-duty-hours-notice-2026.md',
  'en/gift-wrap-desk-note.md',
];
const SHORT_MAX = 300;
const FAKE_SECRET_DOC = 'manuals/spine-inventory-system.md';
const FAKE_SECRET_MARKER = 'sk-test-FAKE-';
const RESERVED_TLD = '.example'; // 语料里出现的网址只能用保留域
const COMPILE_PER_DOC = [3, 5];
// 超过分块读取门槛的那一篇：编译问题按前、中、后三段各出 5 个，用来发现只编了前一段的情况。
const CHUNKED_DOC = 'manuals/central-warehouse-manual.md';
const CHUNKED_DOC_QUESTIONS = 15;
const CHUNKED_DOC_MIN_TOKENS = 24000; // 服务端默认的分块门槛；估算口径见 packages/cli/src/compile/chunks.ts
const EVIDENCE_SEPARATOR = '……';
const CROSS_SPLIT_MARK = '跨 split';

const CONFLICT_GROUPS = {
  'C1 差旅补贴标准': ['policies/travel-allowance-notice-2025.md', 'policies/travel-expense-2026.md'],
  'C2 无理由退货期限': ['policies/退换货常见问题.md', 'meetings/2026-03-ops-review.md'],
  'C3 special-order deposit and cut-off': ['en/special-order-procedure.md', 'en/2026-05-imported-desk-minutes.md'],
  'C4 信息部值班时间': ['manuals/spine-inventory-system.md', 'policies/it-duty-hours-notice-2026.md'],
};
const MERGE_GROUPS = {
  'M1 盘点': ['manuals/stocktake-procedure.md', 'policies/store-grading-data.md'],
  'M2 退货后的积分与等级': ['policies/membership-points.md', 'policies/退换货常见问题.md'],
  'M3 残书处理': ['manuals/damaged-book-writeoff.md', 'policies/supplier-settlement-comparison.md'],
  'M4 special orders': ['en/special-order-procedure.md', 'en/imported-titles-buyer-role.md'],
  'M5 少儿区与无人看护的儿童': ['manuals/store-operations-handbook.md', 'policies/children-area-safety.md'],
};

// 口语外壳：问句前后与内容无关的套话，服务端在检索前会去掉这一类
const SHELL_PREFIX = /^(帮我查一下|请在知识库里搜索|我想看|can you look up)/i;
const SHELL_SUFFIX = /(是什么意思|是什么|有什么区别)[？?]?$/;

// ---------- 工具 ----------

const errors = [];
const warnings = [];
const err = (m) => errors.push(m);
const warn = (m) => warnings.push(m);

const CJK = /[㐀-䶿一-鿿]/g;
const CJK_ONE = /^[㐀-䶿一-鿿]$/;
const CJK_TWO = /^[㐀-䶿一-鿿]{2}$/;

function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else if (e.name.endsWith('.md')) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out.sort();
}

function splitFrontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { fmTitle: null, body: text };
  const t = /^title:\s*(.+)$/m.exec(m[1]);
  const fmTitle = t ? t[1].trim().replace(/^["']|["']$/g, '') : null;
  return { fmTitle, body: text.slice(m[0].length) };
}

const norm = (s) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

// 字数：汉字按字计，连续的拉丁字母或数字串按一个词计（接近常见文字处理软件的口径）
function countChars(body) {
  const cjk = (body.match(CJK) || []).length;
  const tokens = (body.match(/[A-Za-z0-9]+(?:[.\-_][A-Za-z0-9]+)*/g) || []).length;
  return { cjk, tokens, total: cjk + tokens, nonSpace: body.replace(/\s/g, '').length };
}

function countNumbers(body) {
  const all = body.match(/\d+(?:\.\d+)?/g) || [];
  return { total: all.length, distinct: new Set(all).size };
}

function readJsonl(file, label) {
  const rows = [];
  if (!fs.existsSync(file)) {
    err(`${label}：文件不存在`);
    return rows;
  }
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      rows.push({ line: i + 1, obj: JSON.parse(line) });
    } catch (e) {
      err(`${label} 第 ${i + 1} 行不是合法 JSON：${e.message}`);
    }
  });
  return rows;
}

const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const pct = (n, d) => (d ? ((n / d) * 100).toFixed(1) + '%' : '-');

// ---------- 1. 语料 ----------

const docPaths = fs.existsSync(CORPUS) ? walk(CORPUS) : [];
if (!docPaths.length) err('corpus/ 目录为空或不存在');

const docs = new Map();
for (const rel of docPaths) {
  const text = fs.readFileSync(path.join(CORPUS, rel), 'utf8');
  const { fmTitle, body } = splitFrontMatter(text);
  const h1m = /^# +(.+)$/m.exec(body);
  const h1 = h1m ? h1m[1].trim() : null;
  const stem = path.basename(rel, '.md');
  const chars = countChars(body);
  const latinLetters = (body.match(/[A-Za-z]/g) || []).length;
  const lang = chars.cjk >= latinLetters * 0.3 ? 'zh' : 'en';
  docs.set(rel, {
    rel, text, body, fmTitle, h1, stem, chars, lang,
    numbers: countNumbers(body),
    titleSource: fmTitle && h1 ? 'front_matter+h1' : fmTitle ? 'front_matter' : h1 ? 'h1' : 'none',
    normText: norm(text),
    titleCandidates: [fmTitle, h1, stem].filter(Boolean).map(norm),
  });
}

const dirs = {};
const langs = { zh: 0, en: 0 };
const titleSources = {};
for (const d of docs.values()) {
  const dir = d.rel.split('/')[0];
  dirs[dir] = (dirs[dir] || 0) + 1;
  langs[d.lang] += 1;
  titleSources[d.titleSource] = (titleSources[d.titleSource] || 0) + 1;
}
const pendingPresent = PENDING_DOCS.filter((rel) => docs.has(rel));
const pendingAbsent = PENDING_DOCS.filter((rel) => !docs.has(rel));
const mergedDocs = [...docs.values()].filter((d) => !PENDING_DOCS.includes(d.rel));
const mergedEnglish = mergedDocs.filter((d) => d.lang === 'en').length;
if (mergedDocs.length !== CORPUS_SIZE) {
  err(`语料应为 ${CORPUS_SIZE} 篇（不含待合入的 ${PENDING_DOCS.join('、') || '无'}），实际 ${mergedDocs.length} 篇；增减文档后请同步修改 CORPUS_SIZE`);
}
if (mergedEnglish !== ENGLISH_DOCS) {
  err(`英文文档应为 ${ENGLISH_DOCS} 篇（不含待合入文档），实际 ${mergedEnglish} 篇；增减文档后请同步修改 ENGLISH_DOCS`);
}
for (const need of ['front_matter', 'h1', 'none']) {
  if (!Object.keys(titleSources).some((k) => k.split('+').includes(need))) {
    err(`缺少标题来源为 ${need} 的文档`);
  }
}

for (const rel of NUMERIC_DOCS) {
  const d = docs.get(rel);
  if (!d) err(`数字密集文档不存在：${rel}`);
  else if (d.numbers.total < MIN_NUMBERS) err(`${rel} 只有 ${d.numbers.total} 个数字，少于 ${MIN_NUMBERS}`);
}
{
  const chunked = path.join(CORPUS, CHUNKED_DOC);
  if (!fs.existsSync(chunked)) err(`超长手册不存在：${CHUNKED_DOC}`);
  else {
    // 与 CLI 的估算一致：汉字、假名、谚文每字 1 个 token，其余字符每 4 个算 1 个。
    const text = fs.readFileSync(chunked, 'utf8');
    const cjk = (text.match(/[\u1100-\u11ff\u2e80-\u2fdf\u3005-\u3007\u3040-\u30ff\u3130-\u318f\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7ff\uf900-\ufaff]/g) ?? []).length;
    const tokens = cjk + Math.ceil((Array.from(text).length - cjk) / 4);
    if (tokens <= CHUNKED_DOC_MIN_TOKENS) err(`${CHUNKED_DOC} 估算 ${tokens} token，没有超过分块门槛 ${CHUNKED_DOC_MIN_TOKENS}`);
  }
  const d = docs.get(LONG_DOC);
  if (!d) err(`长文不存在：${LONG_DOC}`);
  else if (d.chars.total < LONG_RANGE[0] || d.chars.total > LONG_RANGE[1]) {
    err(`${LONG_DOC} 字数为 ${d.chars.total}，不在 ${LONG_RANGE[0]}～${LONG_RANGE[1]} 之间`);
  }
}
for (const rel of SHORT_DOCS) {
  const d = docs.get(rel);
  if (!d) err(`短文不存在：${rel}`);
  else if (d.chars.total > SHORT_MAX) err(`${rel} 字数为 ${d.chars.total}，超过 ${SHORT_MAX}`);
}
for (const d of docs.values()) {
  const has = d.text.includes(FAKE_SECRET_MARKER);
  if (d.rel === FAKE_SECRET_DOC && !has) err(`${FAKE_SECRET_DOC} 里没有伪造密钥标记 ${FAKE_SECRET_MARKER}`);
  if (d.rel !== FAKE_SECRET_DOC && has) err(`${d.rel} 不应包含伪造密钥标记`);
}
for (const d of docs.values()) {
  for (const m of d.text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) {
    const host = m[1].toLowerCase().replace(/\.$/, '');
    if (!host.endsWith(RESERVED_TLD)) err(`${d.rel} 里的网址 ${m[0]} 没有使用保留域 ${RESERVED_TLD}`);
  }
}
for (const [name, members] of Object.entries({ ...CONFLICT_GROUPS, ...MERGE_GROUPS })) {
  for (const rel of members) if (!docs.has(rel)) err(`分组“${name}”引用了不存在的文档：${rel}`);
}

// ---------- 2. 检索问题 ----------

const qRows = readJsonl(path.join(ROOT, 'questions.jsonl'), 'questions.jsonl');
const qIds = new Set();
const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, { tune: 0, holdout: 0 }]));
const bySplit = { tune: 0, holdout: 0 };
const docSplits = new Map(); // 文档 -> 由非 multi_source 问题确定的 split 集合
const docQuestionCount = new Map();
let shellCount = 0;
let crossSplitCount = 0;
const singleCharWhere = [];
const questions = [];

const QUESTION_FIELDS = ['id', 'split', 'category', 'query_natural', 'query_keywords', 'expected', 'note'];

for (const { line, obj: q } of qRows) {
  const at = `questions.jsonl 第 ${line} 行（${q && q.id}）`;
  const missing = QUESTION_FIELDS.filter((f) => !(f in q));
  if (missing.length) { err(`${at} 缺少字段：${missing.join(', ')}`); continue; }
  const extra = Object.keys(q).filter((f) => !QUESTION_FIELDS.includes(f));
  if (extra.length) err(`${at} 有多余字段：${extra.join(', ')}`);
  if (!/^q\d{3}$/.test(q.id)) err(`${at} id 应形如 q001`);
  if (qIds.has(q.id)) err(`${at} id 重复`);
  qIds.add(q.id);
  if (!SPLITS.includes(q.split)) { err(`${at} split 非法：${q.split}`); continue; }
  if (!CATEGORIES.includes(q.category)) { err(`${at} category 非法：${q.category}`); continue; }
  for (const f of ['query_natural', 'query_keywords', 'note']) if (!isStr(q[f])) err(`${at} ${f} 不能为空`);
  if (!Array.isArray(q.expected) || q.expected.some((e) => typeof e !== 'string')) {
    err(`${at} expected 应为字符串数组`); continue;
  }
  if (new Set(q.expected).size !== q.expected.length) err(`${at} expected 有重复项`);
  const missingDocs = q.expected.filter((e) => !docs.has(e));
  if (missingDocs.length) { err(`${at} expected 指向不存在的文件：${missingDocs.join(', ')}`); continue; }
  if (q.category === 'no_answer' && q.expected.length) err(`${at} no_answer 的 expected 应为空数组`);
  if (q.category !== 'no_answer' && !q.expected.length) err(`${at} 有答案的问题 expected 不能为空`);
  if (q.category === 'multi_source' && q.expected.length < 2) err(`${at} multi_source 至少要有两个来源`);

  byCategory[q.category][q.split] += 1;
  bySplit[q.split] += 1;
  if (SHELL_PREFIX.test(q.query_natural.trim()) || SHELL_SUFFIX.test(q.query_natural.trim())) shellCount += 1;
  for (const e of q.expected) docQuestionCount.set(e, (docQuestionCount.get(e) || 0) + 1);
  if (q.category !== 'multi_source') {
    for (const e of q.expected) {
      if (!docSplits.has(e)) docSplits.set(e, new Set());
      docSplits.get(e).add(q.split);
    }
  }
  questions.push({ ...q, at });
}

// 按文档划分 tune / holdout
for (const [rel, set] of docSplits) {
  if (set.size > 1) err(`文档 ${rel} 的问题同时出现在 tune 和 holdout（multi_source 以外）`);
}
const docSplit = new Map([...docSplits].map(([rel, set]) => [rel, [...set][0]]));
for (const q of questions.filter((x) => x.category === 'multi_source')) {
  const other = q.expected.filter((e) => docSplit.has(e) && docSplit.get(e) !== q.split);
  if (!other.length) continue;
  crossSplitCount += 1;
  if (q.split === 'tune') err(`${q.at} tune 的 multi_source 问题引用了 holdout 文档：${other.join(', ')}`);
  if (!q.note.includes(CROSS_SPLIT_MARK)) err(`${q.at} 来源跨 split，note 里需要注明“${CROSS_SPLIT_MARK}”`);
}
// 冲突组、合编组的文档必须在同一侧
for (const [name, members] of Object.entries({ ...CONFLICT_GROUPS, ...MERGE_GROUPS })) {
  const sides = new Set(members.map((rel) => docSplit.get(rel)).filter(Boolean));
  if (sides.size > 1) err(`分组“${name}”的文档分处 tune 和 holdout：${members.join('、')}`);
}

// 各类问题的自洽检查
const allNormText = [...docs.values()].map((d) => d.normText);
for (const q of questions) {
  const exp = q.expected.map((e) => docs.get(e));
  const terms = q.query_keywords.trim().split(/\s+/);
  if (q.category === 'title') {
    const ok = exp.some((d) => terms.every((t) => d.titleCandidates.some((c) => c.includes(norm(t)))));
    if (!ok) err(`${q.at} title 类的关键词应全部出现在来源文档的标题（front matter、H1 或文件名）里`);
  }
  if (q.category === 'two_char') {
    const two = terms.filter((t) => CJK_TWO.test(t));
    if (!two.length) err(`${q.at} two_char 类的关键词里应有一个两字中文词`);
    for (const t of two) for (const d of exp) if (!d.normText.includes(t)) err(`${q.at} 两字词“${t}”不在 ${d.rel} 中`);
  }
  if (q.category === 'single_char') {
    const c = q.query_keywords.trim();
    if (!CJK_ONE.test(c)) { err(`${q.at} single_char 类的关键词应为单个汉字`); continue; }
    for (const d of exp) {
      if (!d.text.includes(c)) { err(`${q.at} 单字“${c}”不在 ${d.rel} 中`); continue; }
      const inHead = [d.fmTitle, d.h1].filter(Boolean).some((t) => t.includes(c));
      singleCharWhere.push(`${q.id} “${c}” ${q.split} ${inHead ? '在标题里' : '只在正文里'}`);
    }
  }
  if (q.category === 'phrase') {
    for (const d of exp) {
      if (!d.normText.includes(norm(q.query_keywords))) err(`${q.at} 短语不是 ${d.rel} 的原文片段`);
    }
  }
  if (q.category === 'paraphrase') {
    for (const field of ['query_natural', 'query_keywords']) {
      const runs = q[field].match(/[㐀-䶿一-鿿]+/g) || [];
      for (const run of runs) {
        for (let i = 0; i + 3 <= run.length; i += 1) {
          const gram = run.slice(i, i + 3);
          for (const d of exp) {
            if (d.normText.includes(gram)) err(`${q.at} 改写题的 ${field} 与 ${d.rel} 有连续三个字及以上的字面重合：“${gram}”`);
          }
        }
      }
    }
  }
  if (q.category === 'no_answer') {
    const absent = terms.filter((t) => !allNormText.some((x) => x.includes(norm(t))));
    if (!absent.length) err(`${q.at} no_answer 的关键词全部能在语料里找到，至少应有一个语料中不存在的词`);
  }
}

const total = questions.length;
if (total < MIN_QUESTIONS) err(`检索问题只有 ${total} 个，少于 ${MIN_QUESTIONS}`);
for (const c of CATEGORIES) {
  const n = byCategory[c].tune + byCategory[c].holdout;
  const min = c === 'no_answer' ? MIN_NO_ANSWER : MIN_PER_CATEGORY;
  if (n < min) err(`category ${c} 只有 ${n} 个问题，少于 ${min}`);
}
const tuneShare = total ? bySplit.tune / total : 0;
if (tuneShare < TUNE_SHARE[0] || tuneShare > TUNE_SHARE[1]) {
  err(`tune 占比 ${pct(bySplit.tune, total)}，应在 ${TUNE_SHARE[0] * 100}%～${TUNE_SHARE[1] * 100}% 之间`);
}
if (shellCount < MIN_SHELL) err(`带口语外壳的自然语言写法只有 ${shellCount} 个，少于 ${MIN_SHELL}`);
const holdoutAnswerable = bySplit.holdout - byCategory.no_answer.holdout;
if (holdoutAnswerable < HOLDOUT_ANSWERABLE_TARGET) {
  warn(`holdout 中有答案的问题为 ${holdoutAnswerable} 个，低于验收需要的规模 ${HOLDOUT_ANSWERABLE_TARGET}`);
}

// ---------- 3. 编译问题与无可沉淀内容 ----------

let noOutput = [];
const noOutputFile = path.join(ROOT, 'expected-no-output.json');
if (!fs.existsSync(noOutputFile)) err('expected-no-output.json 不存在');
else {
  try {
    noOutput = JSON.parse(fs.readFileSync(noOutputFile, 'utf8'));
    if (!Array.isArray(noOutput)) { err('expected-no-output.json 应为数组'); noOutput = []; }
  } catch (e) {
    err(`expected-no-output.json 不是合法 JSON：${e.message}`);
  }
}
const noOutputDocs = new Set();
for (const item of noOutput) {
  if (!item || !isStr(item.doc) || !isStr(item.reason)) { err('expected-no-output.json 的每一项都要有 doc 和 reason'); continue; }
  if (!docs.has(item.doc)) err(`expected-no-output.json 指向不存在的文件：${item.doc}`);
  noOutputDocs.add(item.doc);
}

const cRows = readJsonl(path.join(ROOT, 'compile-questions.jsonl'), 'compile-questions.jsonl');
const cIds = new Set();
const compilePerDoc = new Map();
const COMPILE_FIELDS = ['id', 'doc', 'question', 'answer', 'evidence'];
for (const { line, obj: c } of cRows) {
  const at = `compile-questions.jsonl 第 ${line} 行（${c && c.id}）`;
  const missing = COMPILE_FIELDS.filter((f) => !(f in c));
  if (missing.length) { err(`${at} 缺少字段：${missing.join(', ')}`); continue; }
  if (!/^c\d{3}$/.test(c.id)) err(`${at} id 应形如 c001`);
  if (cIds.has(c.id)) err(`${at} id 重复`);
  cIds.add(c.id);
  for (const f of ['question', 'answer', 'evidence']) if (!isStr(c[f])) err(`${at} ${f} 不能为空`);
  const d = docs.get(c.doc);
  if (!d) { err(`${at} doc 指向不存在的文件：${c.doc}`); continue; }
  if (noOutputDocs.has(c.doc)) err(`${at} 该文档已列为无可沉淀内容，不应再出编译问题`);
  compilePerDoc.set(c.doc, (compilePerDoc.get(c.doc) || 0) + 1);
  if (isStr(c.evidence)) {
    for (const frag of c.evidence.split(EVIDENCE_SEPARATOR)) {
      if (!frag.trim()) continue;
      if (!d.normText.includes(norm(frag))) err(`${at} evidence 片段不是原文：“${frag.trim().slice(0, 30)}…”`);
    }
  }
}
for (const rel of docs.keys()) {
  const n = compilePerDoc.get(rel) || 0;
  if (noOutputDocs.has(rel)) continue;
  if (rel === CHUNKED_DOC) {
    if (n !== CHUNKED_DOC_QUESTIONS) err(`${rel} 有 ${n} 个编译问题，应为 ${CHUNKED_DOC_QUESTIONS} 个（前、中、后三段各 5 个）`);
  } else if (n < COMPILE_PER_DOC[0] || n > COMPILE_PER_DOC[1]) {
    err(`${rel} 有 ${n} 个编译问题，应为 ${COMPILE_PER_DOC[0]}～${COMPILE_PER_DOC[1]} 个（或列入 expected-no-output.json）`);
  }
}

// ---------- 4. README 里写明的数字 ----------
// README 的数字是手写的。对不上时只警告、不影响退出码，这样合入新文档的那一刻脚本仍然通过，
// 同时能看到 README 里哪几处还没有跟着改。

const readmeFile = path.join(ROOT, 'README.md');
if (!fs.existsSync(readmeFile)) err('README.md 不存在');
else {
  const readme = fs.readFileSync(readmeFile, 'utf8');
  const stated = [
    ['文档数', /语料，(\d+) 篇/, docs.size],
    ['检索问题数', /检索问题，(\d+) 个/, total],
    ['编译问题数', /编译质量的预设问题，(\d+) 个/, cIds.size],
  ];
  for (const [label, re, actual] of stated) {
    const m = re.exec(readme);
    if (!m) warn(`README 的目录结构一节里没有找到${label}`);
    else if (Number(m[1]) !== actual) warn(`README 写的${label}是 ${m[1]}，实际是 ${actual}`);
  }
  for (const c of CATEGORIES) {
    const m = new RegExp('^\\| `' + c + '` \\|[^|]*\\| *(\\d+) *\\| *(\\d+) *\\|$', 'm').exec(readme);
    const b = byCategory[c];
    if (!m) warn(`README 的 category 表里没有 ${c} 一行`);
    else if (Number(m[1]) !== b.tune || Number(m[2]) !== b.holdout) {
      warn(`README 的 category 表写 ${c} 为 tune ${m[1]}、holdout ${m[2]}，实际是 tune ${b.tune}、holdout ${b.holdout}`);
    }
  }
  const listed = new Map();
  for (const m of readme.matchAll(/^\| `([^`]+\.md)` \|.*\| *(tune|holdout) *\|$/gm)) listed.set(m[1], m[2]);
  for (const rel of docs.keys()) if (!listed.has(rel)) warn(`README 的语料清单里没有 ${rel}`);
  for (const [rel, split] of listed) {
    if (!docs.has(rel)) {
      if (!PENDING_DOCS.includes(rel)) warn(`README 的语料清单列了不存在的文档 ${rel}`);
    } else if (docSplit.has(rel) && docSplit.get(rel) !== split) {
      warn(`README 把 ${rel} 列为 ${split}，问题文件里是 ${docSplit.get(rel)}`);
    }
  }
}

// ---------- 报告 ----------

const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - [...String(s)].reduce((w, ch) => w + (/[⺀-￿]/.test(ch) ? 2 : 1), 0)));

console.log('== 语料 ==');
console.log(`文档 ${docs.size} 篇：中文 ${langs.zh}，英文 ${langs.en}`);
if (pendingPresent.length) console.log(`其中待合入清单里已经出现的文档 ${pendingPresent.length} 篇：${pendingPresent.join('，')}`);
if (pendingAbsent.length) console.log(`待合入、尚未出现的文档 ${pendingAbsent.length} 篇：${pendingAbsent.join('，')}`);
console.log(`目录：${Object.entries(dirs).map(([k, v]) => `${k}/ ${v}`).join('，')}`);
console.log(`标题来源：${Object.entries(titleSources).map(([k, v]) => `${k} ${v}`).join('，')}`);
console.log('');
console.log(`${pad('路径', 46)}${pad('语言', 6)}${pad('标题来源', 18)}${pad('字数', 7)}${pad('数字', 6)}${pad('split', 9)}检索题/编译题`);
for (const d of docs.values()) {
  const split = docSplit.get(d.rel) || '-';
  const cq = noOutputDocs.has(d.rel) ? '无产出' : (compilePerDoc.get(d.rel) || 0);
  console.log(`${pad(d.rel, 46)}${pad(d.lang, 6)}${pad(d.titleSource, 18)}${pad(d.chars.total, 7)}${pad(d.numbers.total, 6)}${pad(split, 9)}${docQuestionCount.get(d.rel) || 0}/${cq}`);
}
console.log('');
for (const rel of NUMERIC_DOCS) {
  const d = docs.get(rel);
  if (d) console.log(`数字密集文档 ${rel}：${d.numbers.total} 个数字（去重 ${d.numbers.distinct}），要求不少于 ${MIN_NUMBERS}`);
}
{
  const d = docs.get(LONG_DOC);
  if (d) console.log(`长文 ${LONG_DOC}：字数 ${d.chars.total}（汉字 ${d.chars.cjk}，拉丁与数字词 ${d.chars.tokens}，非空白字符 ${d.chars.nonSpace}），要求 ${LONG_RANGE[0]}～${LONG_RANGE[1]}`);
}
for (const rel of SHORT_DOCS) {
  const d = docs.get(rel);
  if (d) console.log(`短文 ${rel}：字数 ${d.chars.total}，要求不超过 ${SHORT_MAX}`);
}
console.log(`伪造密钥只出现在：${FAKE_SECRET_DOC}`);

console.log('');
console.log('== 检索问题 ==');
console.log(`共 ${total} 个：tune ${bySplit.tune}（${pct(bySplit.tune, total)}），holdout ${bySplit.holdout}（${pct(bySplit.holdout, total)}）`);
console.log(`holdout 中有答案的问题 ${holdoutAnswerable} 个；带口语外壳的写法 ${shellCount} 个；来源跨 split 的 multi_source 问题 ${crossSplitCount} 个`);
console.log(`${pad('category', 14)}${pad('tune', 6)}${pad('holdout', 9)}合计`);
for (const c of CATEGORIES) {
  const b = byCategory[c];
  console.log(`${pad(c, 14)}${pad(b.tune, 6)}${pad(b.holdout, 9)}${b.tune + b.holdout}`);
}
if (singleCharWhere.length) console.log(`单字问题：${singleCharWhere.join('；')}`);

console.log('');
console.log('== 编译质量问题 ==');
console.log(`共 ${cIds.size} 个，覆盖 ${compilePerDoc.size} 篇文档；应判为无可沉淀内容的文档 ${noOutputDocs.size} 篇：${[...noOutputDocs].join('，') || '-'}`);

console.log('');
console.log('== 文档分组 ==');
for (const [name, members] of Object.entries(CONFLICT_GROUPS)) console.log(`说法冲突 ${name}：${members.join(' ↔ ')}`);
for (const [name, members] of Object.entries(MERGE_GROUPS)) console.log(`多来源合编 ${name}：${members.join(' + ')}`);

console.log('');
for (const w of warnings) console.log(`警告：${w}`);
if (errors.length) {
  for (const e of errors) console.log(`错误：${e}`);
  console.log(`\n校验未通过：${errors.length} 个错误`);
  process.exit(1);
}
console.log('校验通过');
