// Run the frozen expanded fixture against a named space. Never modifies the space.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { retrievalQuality } from '../retrieval-quality.mjs';
import { normalizeBody } from '../../packages/contracts/src/text.ts';

const { values } = parseArgs({ options: { cli: { type: 'string', default: 'llmwiki' }, space: { type: 'string' }, out: { type: 'string' } } });
if (!values.space || !values.out || existsSync(values.out)) throw Error('Supply --space NAME --out NEW-FILE.json');
const read = name => readFileSync(join(import.meta.dirname, name), 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex');
const manifest = read('manifest.json');
for (const [file, digest] of Object.entries(JSON.parse(manifest))) {
  if (hash(read(file)) !== digest) throw Error('Fixture changed: ' + file);
}
const facts = Object.fromEntries(read('../compile-questions.jsonl').trimEnd().split('\n').map(line => {
  const fact = JSON.parse(line);
  return [fact.id, fact];
}));
Object.assign(facts, JSON.parse(read('extra-facts.json')));
const rows = file => read(file).trimEnd().split('\n').slice(1).map(line => line.split('\t'));
const questions = [];
function add(id, group, query, refs) {
  questions.push({ id, group, query, refs, expected: refs.map(ref => facts[ref].doc) });
}
for (const [ref, direct, spoken] of rows('pairs.tsv')) {
  add('direct-' + ref, 'direct', direct, [ref]);
  add('colloquial-' + ref, 'colloquial', spoken, [ref]);
}
const number = n => String(n + 1).padStart(2, '0');
rows('multi.tsv').forEach(([refs, query], i) => add('multi-' + number(i), 'multi', query, refs.split(',')));
rows('negatives.tsv').forEach(([group, , query], i) => add(group + '-' + number(i), group, query, []));
const audit = read('audit.txt').trim().split('\n');
const execute = promisify(execFile);
async function cli(args) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await execute(values.cli, ['--space', values.space, '--json', ...args], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (e) {
      if (attempt < 5 && /rate.limit|busy|timeout|ECONNRESET|ETIMEDOUT/i.test(e.stderr ?? '')) {
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      throw Error('Cloud CLI failed during ' + args[0] + ' (' + (e.code ?? 'parse') + ')');
    }
  }
}
const sorted = rows => rows.sort((a, b) => a[0].localeCompare(b[0], 'en'));
async function snapshot() {
  const [r, w] = await Promise.all([cli(['raw', 'list']), cli(['wiki', 'list'])]);
  return { raws: sorted(r.items.map(x => [x.path, x.contentHash, x.rev])), wikis: sorted(w.items.map(x => [x.wikiId, x.rev, x.stateSeq])) };
}
const versions = await snapshot();
const rawRev = new Map(versions.raws.map(([p,,rev]) => [p, rev]));
const wikiRev = new Map(versions.wikis.map(([id, rev]) => [id, rev]));
const corpus = Object.entries(JSON.parse(read('../fixed-v1/manifest.json')).files).filter(([f]) => f.startsWith('corpus/'));
const cloudHashes = new Map(versions.raws.map(([path, digest]) => [path, digest]));
if (rawRev.size !== corpus.length) throw Error('Source count differs from corpus');
for (const [file, digest] of corpus) {
  const body = read('../' + file);
  if (hash(body) !== digest || hash(normalizeBody(body)) !== cloudHashes.get(file.slice(7))) throw Error('Corpus mismatch: ' + file);
}
const redact = s => s.replace(/\bsk-[\w-]+/gi, '[redacted]');
const details = new Array(questions.length);
const spaceIds = new Set();
let next = 0;
async function worker() {
  while (next < questions.length) {
    const i = next++;
    const q = questions[i];
    const result = await cli(['query', '--', q.query]);
    if (result.query !== q.query) throw Error('Query echo mismatch');
    const raws = result.raws.slice(0, 5), wikis = result.wikis.slice(0, 5);
    for (const r of raws) {
      spaceIds.add(r.spaceId);
      if (rawRev.get(r.path) !== r.rev) throw Error('Raw revision mismatch');
    }
    for (const w of wikis) {
      spaceIds.add(w.spaceId);
      if (wikiRev.get(w.wikiId) !== w.rev || w.sources.some(s => rawRev.get(s.path) !== s.citedRev || s.updated)) throw Error('Wiki citation revision mismatch');
    }
    details[i] = { ...q, raw: raws.map(r => r.path), wiki: wikis.map(w => w.sources.map(s => s.path)),
      wikiTitles: wikis.map(w => w.title), ...(audit.includes(q.id) ? {
        expectedAnswers: q.refs.map(ref => facts[ref].answer),
        excerpts: [...raws.map(r => ({ sources: [r.path], text: redact(r.excerpt.text) })),
          ...wikis.map(w => ({ sources: w.sources.map(s => s.path), text: redact(w.excerpt.text) }))],
      } : {}) };
  }
}
await Promise.all(Array.from({ length: 3 }, worker));
if (spaceIds.size !== 1 || JSON.stringify(versions) !== JSON.stringify(await snapshot())) throw Error('Space or revisions changed');
const groups = {};
for (const group of new Set(questions.map(q => q.group))) {
  const items = details.filter(q => q.group === group);
  groups[group] = retrievalQuality(items, items);
}
const metrics = retrievalQuality(questions, details);
const itemsWith = q => new Set([...q.raw, ...q.wiki.flat()]);
const complete = q => q.expected.every(p => itemsWith(q).has(p));
const pairs = { both: 0, directOnly: 0, colloquialOnly: 0, neither: 0 };
const byId = new Map(details.map(r => [r.id, r]));
for (const d of details.filter(q => q.group === 'direct')) {
  const spoken = complete(byId.get('colloquial-' + d.refs[0]));
  pairs[complete(d) ? spoken ? 'both' : 'directOnly' : spoken ? 'colloquialOnly' : 'neither']++;
}
const multiComplete = details.filter(q => q.group === 'multi' && complete(q)).length;
const report = { suiteHash: hash(manifest), space: values.space, spaceId: [...spaceIds][0], measuredAt: new Date().toISOString(), versions, metrics, groups, pairs, multiComplete, details };
writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ metrics, groups, pairs, multiComplete }));
