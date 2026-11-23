/**
 * Retrieval benchmark over the public evaluation corpus in `eval/`.
 *
 *   node packages/server/bench/retrieval.ts [--split tune|holdout|all] [--misses] [--baseline]
 *
 * Imports every corpus file into a throw-away database and runs each question in both of
 * its wordings. Until entries are compiled, only the source-evidence channel can answer,
 * so "top five" means the five sources returned next to the (empty) entry list.
 *
 * Tune on the `tune` split only. `holdout` is for acceptance: looking at its misses while
 * changing the ranking defeats its purpose.
 *
 * `--baseline` runs the same questions through what a general-purpose full-text setup does
 * with Chinese when nothing is tuned for it: every character is a word, every word of the
 * question is optional, the title counts three times the body, and BM25 decides. No cleaning
 * of the question, no phrase boost, no minimum match. The search under test should not lose
 * to it in any category.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { systemClock } from '../src/clock.ts';
import { openDatabase } from '../src/db/driver.ts';
import { loadMigrations, migrate } from '../src/db/migrate.ts';
import { importRaw, prepareImport } from '../src/raw/service.ts';
import { search } from '../src/retrieval/search.ts';
import { tokenize } from '../src/text/tokenize.ts';

interface Question {
  id: string;
  split: 'tune' | 'holdout';
  category: string;
  query_natural: string;
  query_keywords: string;
  expected: string[];
}

const { values } = parseArgs({
  options: {
    split: { type: 'string', default: 'tune' },
    misses: { type: 'boolean', default: false },
    baseline: { type: 'boolean', default: false },
  },
});

const evalDir = join(import.meta.dirname, '..', '..', '..', 'eval');
const corpusDir = join(evalDir, 'corpus');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : name.endsWith('.md') ? [full] : [];
  });
}

const workDir = mkdtempSync(join(tmpdir(), 'llmwiki-bench-'));
const db = openDatabase({ path: join(workDir, 'bench.db') });
try {
  migrate(db, loadMigrations(), systemClock);
  db.run(`INSERT INTO spaces (id, name, created_at) VALUES ('s_eval', 'eval', ?)`, [systemClock()]);
  db.run(`INSERT INTO agents (id, name, created_at) VALUES ('a_bench', 'bench', ?)`, [systemClock()]);
  const actor = { agentId: 'a_bench', agentName: 'bench', ownerNote: '' };
  const deps = { db, clock: systemClock };

  const files = walk(corpusDir);
  for (const file of files) {
    const path = relative(corpusDir, file).split(sep).join('/');
    importRaw(deps, 's_eval', actor, prepareImport(path, readFileSync(file, 'utf8')), { rev: 0, stateSeq: 0 });
  }

  const questions = readFileSync(join(evalDir, 'questions.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Question)
    .filter((question) => values.split === 'all' || question.split === values.split);

  interface Tally {
    n: number;
    hit5: number;
    top1: number;
    recall5: number;
  }
  interface Found {
    /** Paths of the sources, best first. */
    paths: string[];
    /** True when nothing at all came back, entries included. */
    empty: boolean;
    note: string;
  }
  interface Run {
    tallies: Map<string, Tally>;
    misses: string[];
    latencies: number[];
  }

  /** Asks every question in both wordings and scores what comes back. */
  function run(find: (query: string) => Found): Run {
    const tallies = new Map<string, Tally>();
    const tally = (key: string): Tally => {
      let entry = tallies.get(key);
      if (!entry) tallies.set(key, (entry = { n: 0, hit5: 0, top1: 0, recall5: 0 }));
      return entry;
    };
    const misses: string[] = [];
    const latencies: number[] = [];
    for (const question of questions) {
      for (const wording of ['natural', 'keywords'] as const) {
        const query = wording === 'natural' ? question.query_natural : question.query_keywords;
        const started = performance.now();
        const found = find(query);
        latencies.push(performance.now() - started);
        const got = found.paths.slice(0, 5);

        let hit: boolean;
        let top1: boolean;
        let recall: number;
        if (question.expected.length === 0) {
          // A question without an answer is answered correctly by returning nothing.
          hit = top1 = found.empty;
          recall = hit ? 1 : 0;
        } else {
          hit = question.expected.some((path) => got.includes(path));
          top1 = got[0] !== undefined && question.expected.includes(got[0]);
          recall = question.expected.filter((path) => got.includes(path)).length / question.expected.length;
        }
        for (const key of [`${question.category} / ${wording}`, `ALL / ${wording}`]) {
          // The total is over the questions that have an answer; the ones without are a category of their own.
          if (key.startsWith('ALL') && question.expected.length === 0) continue;
          const entry = tally(key);
          entry.n += 1;
          entry.hit5 += hit ? 1 : 0;
          entry.top1 += top1 ? 1 : 0;
          entry.recall5 += recall;
        }
        if (!hit) misses.push(`${question.id} [${question.category}/${wording}] ${JSON.stringify(query)}${found.note}; expected ${JSON.stringify(question.expected)}; got ${JSON.stringify(got)}`);
      }
    }
    return { tallies, misses, latencies };
  }

  const tested = run((query) => {
    const response = search(db, { spaceIds: ['s_eval'], query });
    return {
      paths: response.raws.map((hit) => hit.path),
      empty: response.raws.length === 0 && response.wikis.length === 0,
      note: ` → normalised ${JSON.stringify(response.normalizedQuery)}`,
    };
  });
  const { tallies, misses, latencies } = tested;

  const percent = (part: number, whole: number): string => `${((part / whole) * 100).toFixed(1)}%`.padStart(7);
  console.log(`corpus: ${files.length} sources · split: ${values.split} · questions: ${questions.length} × 2 wordings`);
  console.log(`${'category / wording'.padEnd(28)} ${'n'.padStart(4)} ${'Hit@5'.padStart(7)} ${'Top1'.padStart(7)} ${'Recall@5'.padStart(9)}`);
  for (const [key, entry] of [...tallies.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(
      `${key.padEnd(28)} ${String(entry.n).padStart(4)} ${percent(entry.hit5, entry.n)} ${percent(entry.top1, entry.n)} ${percent(entry.recall5, entry.n).padStart(9)}`,
    );
  }
  latencies.sort((a, b) => a - b);
  console.log(`query latency: median ${latencies[Math.floor(latencies.length / 2)]!.toFixed(1)} ms, p95 ${latencies[Math.floor(latencies.length * 0.95)]!.toFixed(1)} ms (in-process, no HTTP)`);
  if (values.misses) {
    console.log(`\nmisses (${misses.length}):`);
    for (const miss of misses) console.log(`  ${miss}`);
  }

  if (values.baseline) {
    const words = (text: string): string => tokenize(text).unigrams.join(' ');
    db.exec(`CREATE VIRTUAL TABLE baseline_fts USING fts5(path UNINDEXED, title, body, tokenize = 'unicode61')`);
    for (const row of db.all<{ path: string; title: string; body: string }>(
      `SELECT r.path AS path, v.title AS title, v.body AS body FROM raw r JOIN raw_versions v ON v.space_id = r.space_id AND v.raw_id = r.id AND v.rev = r.current_rev`,
    )) {
      db.run('INSERT INTO baseline_fts (path, title, body) VALUES (?, ?, ?)', [row.path, words(row.title), words(row.body)]);
    }
    const baseline = run((query) => {
      const terms = [...new Set(tokenize(query).unigrams)];
      const paths =
        terms.length === 0
          ? []
          : db
              .all<{ path: string }>(`SELECT path FROM baseline_fts WHERE baseline_fts MATCH ? ORDER BY bm25(baseline_fts, 0, 3, 1) LIMIT 5`, [
                terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR '),
              ])
              .map((row) => row.path);
      return { paths, empty: paths.length === 0, note: '' };
    });
    console.log(`\nagainst the baseline (single characters, every word optional, plain BM25), Hit@5:`);
    console.log(`${'category / wording'.padEnd(28)} ${'n'.padStart(4)} ${'tested'.padStart(8)} ${'baseline'.padStart(9)}`);
    const behind: string[] = [];
    for (const [key, entry] of [...tallies.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const other = baseline.tallies.get(key)!;
      const worse = entry.hit5 < other.hit5;
      if (worse) behind.push(key);
      console.log(`${key.padEnd(28)} ${String(entry.n).padStart(4)} ${percent(entry.hit5, entry.n).padStart(8)} ${percent(other.hit5, other.n).padStart(9)}${worse ? '   BEHIND' : ''}`);
    }
    console.log(behind.length === 0 ? 'The search under test is at or ahead of the baseline in every category.' : `Behind the baseline in: ${behind.join(', ')}`);
  }
} finally {
  db.close();
  rmSync(workDir, { recursive: true, force: true });
}
