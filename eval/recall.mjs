// Compare every fixed question, including previously correct ones, against the selected build.
import { retrievalQuality } from './retrieval-quality.mjs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeBody } from '../packages/contracts/src/text.ts';

const { values } = parseArgs({ options: {
  cli: { type: 'string', default: 'llmwiki' }, space: { type: 'string' }, out: { type: 'string' },
  baseline: { type: 'string' }, offline: { type: 'boolean' }, 'verify-only': { type: 'boolean' }, 'facts-only': { type: 'boolean' }, 'variants-only': { type: 'boolean' },
} });
const root = import.meta.dirname;
const fixture = join(root, 'fixed-v1');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifest = read(join(fixture, 'manifest.json'));
const files = readdirSync(join(root, 'corpus'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
  .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
const inputs = [...files, 'questions.jsonl', 'compile-questions.jsonl', 'e2e-questions.json', 'expected-no-output.json'].sort();
if (JSON.stringify(inputs) !== JSON.stringify(Object.keys(manifest.files).sort())) throw Error('fixed-v1 file list changed');
for (const file of inputs) {
  if (hash(readFileSync(join(root, file))) !== manifest.files[file]) throw Error('fixed-v1 changed: ' + file);
}
const suiteHash = hash(JSON.stringify(manifest.files));
const compiledFile = readFileSync(join(fixture, 'compiled.json'));
if (hash(compiledFile) !== manifest.compiledSha256) throw Error('compiled snapshot changed');
const variantsFile = readFileSync(join(root, 'paraphrases-v1.jsonl'));
const variantsHash = hash(variantsFile);
if (variantsHash !== read(join(fixture, 'accepted.json')).variants.questionsSha256) throw Error('paraphrases-v1 changed');
if (values['facts-only'] && values['variants-only']) throw Error('choose one evaluation mode');
if (values['verify-only']) { console.log('verified fixed-v1 ' + suiteHash); process.exit(0); }
if (values.offline && values.space) throw Error('choose --offline or --space NAME');
if (!values.offline && (!values.space || !values.out)) throw Error('supply --offline or --space NAME and --out NEW-REPORT.json');
if (values.out && existsSync(values.out)) throw Error('output file already exists: ' + values.out);
const baseline = read(values.baseline ?? join(fixture, 'accepted.json'));
if (baseline.suiteHash !== suiteHash) throw Error('baseline is for a different fixture');
const execute = promisify(execFile);
async function cli(args) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await execute(values.cli, ['--space', values.space, '--json', ...args], { maxBuffer: 8 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (error) {
      if (attempt >= 5 || !/rate_limit|rate limit|"busy"/i.test(error.stderr ?? '')) throw Error('CLI failed: ' + args[0] + ' ' + (error.stderr ?? error.message).slice(0, 400));
      await sleep(2000 * 2 ** attempt);
    }
  }
}
async function versions() {
  const raws = (await cli(['raw', 'list'])).items;
  const wikis = (await cli(['wiki', 'list'])).items;
  const sorted = (rows) => rows.sort((a, b) => a[0].localeCompare(b[0], 'en'));
  return { raws: sorted(raws.map((r) => [r.path, r.contentHash, r.rev])), wikis: sorted(wikis.map((w) => [w.wikiId, w.rev, w.stateSeq])) };
}
let local;
if (values.offline) {
  if (baseline.compiledSha256 && baseline.compiledSha256 !== manifest.compiledSha256) throw Error('baseline expects a different compiled snapshot');
  const { openFixedIndex } = await import('./fixed-index.mjs');
  local = openFixedIndex(root, JSON.parse(compiledFile));
  process.on('exit', local.close);
}
const start = local ? undefined : await versions();
if (start) {
  const cloud = new Map(start.raws.map(([path, digest]) => [path, digest]));
  if (cloud.size !== files.length || files.some((file) => cloud.get(file.slice('corpus/'.length)) !== hash(normalizeBody(readFileSync(join(root, file), 'utf8'))))) {
    throw Error('space must contain exactly the pinned source paths and contents');
  }
}
async function checkVersions() {
  if (start && JSON.stringify(await versions()) !== JSON.stringify(start)) throw Error('source or entry revisions changed during evaluation');
}

const query = (text) => local ? local.query(text) : cli(['query', '--', text]);
if (values['variants-only']) {
  if (baseline.variants?.questionsSha256 !== variantsHash) throw Error('baseline is for a different paraphrase suite');
  const questions = variantsFile.toString('utf8').trim().split('\n').map(JSON.parse);
  const details = [];
  const misses = [];
  for (const q of questions) {
    const hits = await query(q.query);
    const raw = hits.raws.slice(0, 5).map((r) => r.path);
    const wiki = hits.wikis.slice(0, 5).map((w) => w.sources.map((s) => s.path));
    const found = new Set([...raw, ...wiki.flat()]);
    const pass = q.expected.length ? q.expected.some((p) => found.has(p)) : !raw.length && !wiki.length;
    if (!pass) misses.push(q.id);
    details.push({ id: q.id, raw, wiki });
  }
  await checkVersions();
  misses.sort();
  const prev = baseline.variants.misses;
  const diff = { gained: prev.filter((id) => !misses.includes(id)), lost: misses.filter((id) => !prev.includes(id)) };
  const quality = retrievalQuality(questions, details);
  const report = { suiteHash, space: values.space ?? 'offline', versions: start,
    variants: { questionsSha256: variantsHash, misses, quality, details }, diff };
  if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ quality, diff }, null, 2));
  process.exit(diff.lost.length ? 1 : 0);
}
if (values['facts-only']) {
  const { scoreRetrievedFacts } = await import('./retrieved-facts.mjs');
  const { weightsOf } = await import('./told.mjs');
  const snapshot = new Map(JSON.parse(compiledFile).wikis.map((w) => [w.slug, w]));
  const getEntry = async (hit) => {
    if (local) return snapshot.get(hit.slug);
    const w = await cli(['wiki', 'get', hit.wikiId]);
    if (w.rev !== hit.rev || w.wikiId !== hit.wikiId) throw Error('entry version changed during evaluation');
    return w;
  };
  const facts = readFileSync(join(root, 'compile-questions.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const result = await scoreRetrievedFacts(facts, query, getEntry, weightsOf(join(root, 'corpus')));
  await checkVersions();
  let lostAny = false;
  const diff = {};
  if (baseline.facts) {
    for (const [metric, now] of Object.entries(result.misses)) {
      const prev = baseline.facts.misses[metric];
      const lost = now.filter((id) => !prev.includes(id));
      diff[metric] = { lost, gained: prev.filter((id) => !now.includes(id)) };
      if (lost.length) lostAny = true;
    }
  }
  const report = { suiteHash, space: values.space ?? 'offline', versions: start, facts: result, diff };
  if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ summary: result.summary, diff }, null, 2));
  process.exit(lostAny ? 1 : 0);
}
const questions = readFileSync(join(root, 'questions.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
function totals(items, misses) {
  const positives = items.filter((q) => q.expected.length);
  const negatives = items.filter((q) => !q.expected.length);
  const correct = (subset, metric) => subset.filter((q) => !misses[metric].includes(q.id)).length;
  const multi = positives.filter((q) => q.category === 'multi_source');
  const recall = multi.map((q) => q.expected.filter((path) => !misses.missingSources.includes(q.id + '/' + path)).length / q.expected.length);
  return {
    answerable: positives.length, either: correct(positives, 'either'), raw: correct(positives, 'raw'), wiki: correct(positives, 'wiki'),
    unanswerable: negatives.length, empty: correct(negatives, 'empty'),
    multiSourceRecall: recall.length ? recall.reduce((a, b) => a + b, 0) / recall.length : null,
  };
}
const result = {};
for (const mode of ['natural', 'keywords']) {
  const misses = { either: [], raw: [], wiki: [], empty: [], missingSources: [] };
  const details = [];
  let index = 0;
  async function worker() {
    while (index < questions.length) {
      const q = questions[index++];
      // Use the normal CLI limit, as in the first run. Score the first five from each list.
      const text = q['query_' + mode];
      const res = await query(text);
      const raw = res.raws.slice(0, 5).map((r) => r.path);
      const wiki = res.wikis.slice(0, 5).map((w) => w.sources.map((s) => s.path));
      const covered = q.expected.filter((path) => raw.includes(path) || wiki.flat().includes(path));
      if (!q.expected.length) {
        if (res.raws.length || res.wikis.length) misses.empty.push(q.id);
      } else {
        if (!covered.length) misses.either.push(q.id);
        if (!raw.some((path) => q.expected.includes(path))) misses.raw.push(q.id);
        if (!wiki.flat().some((path) => q.expected.includes(path))) misses.wiki.push(q.id);
        if (q.category === 'multi_source') {
          for (const path of q.expected) if (!covered.includes(path)) misses.missingSources.push(q.id + '/' + path);
        }
      }
      details.push({ id: q.id, raw, wiki });
    }
  }
  await Promise.all(Array.from({ length: local ? 1 : 3 }, worker));
  for (const list of Object.values(misses)) list.sort();
  const groups = ['tune', 'holdout', ...new Set(questions.map((q) => q.category))];
  const summary = { all: totals(questions, misses) };
  for (const group of groups) summary[group] = totals(questions.filter((q) => q.split === group || q.category === group), misses);
  result[mode] = { summary, quality: retrievalQuality(questions, details), misses, details: details.sort((a, b) => a.id.localeCompare(b.id)) };
}
await checkVersions();
const diff = {};
let regressed = false;
for (const [mode, { misses }] of Object.entries(result)) {
  diff[mode] = {};
  for (const [metric, now] of Object.entries(misses)) {
    const before = baseline[mode].misses[metric];
    const lost = now.filter((id) => !before.includes(id));
    diff[mode][metric] = { lost, gained: before.filter((id) => !now.includes(id)), misses: now.length };
    if (lost.length) regressed = true;
  }
}
if (values.out) writeFileSync(values.out, JSON.stringify({ suiteHash, ...(local ? { compiledSha256: manifest.compiledSha256 } : {}), space: values.space ?? 'offline', versions: start, ...result, diff }, null, 2) + '\n', { flag: 'wx' });
console.table(Object.fromEntries(Object.entries(result).map(([mode, r]) => [mode, r.summary.all])));
console.table(Object.fromEntries(Object.entries(result).map(([mode, r]) => [mode,
  Object.fromEntries(Object.entries(r.quality).map(([metric, value]) =>
    [metric, value.rate === null ? 'n/a' : (100 * value.rate).toFixed(1) + '%'])),
])));
console.log(JSON.stringify(diff, null, 2));
if (regressed) process.exitCode = 1;
