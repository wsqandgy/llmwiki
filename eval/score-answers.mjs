#!/usr/bin/env node
/**
 * Scores the answers an agent gave, end to end: with the skill, the CLI and its own model,
 * rewriting queries and reading results as it sees fit.
 *
 *   node eval/score-answers.mjs ANSWERS.jsonl [--details] [--json]
 *
 * ANSWERS.jsonl has one line per question the agent was asked:
 *
 *   {"id": "q061", "answer": "…", "sources": ["policies/membership-points.md"]}
 *
 * `id` is an id from questions.jsonl or compile-questions.jsonl. `sources` are the paths of
 * the sources the answer rests on, as the knowledge base reported them: for a wiki entry
 * the paths under its `sources`, for source evidence its `path`. An empty list means the
 * agent found nothing to answer with.
 *
 * What is counted
 *
 *   cited     The answer cites at least one of the question's correct sources. For a
 *             question the corpus cannot answer, citing nothing is the correct outcome.
 *   figures   For compile questions only: every figure that the standard answer takes from
 *             the evidence is in the agent's answer.
 *
 * Whether an answer is well put is not judged here. A wrong answer that cites the right
 * document counts as cited; read the answers before quoting the score.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { numericFacts } from '../packages/server/src/compile/content-checks.ts';

const here = dirname(fileURLToPath(import.meta.url));
const { values, positionals } = parseArgs({
  options: { details: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } },
  allowPositionals: true,
});
if (positionals.length !== 1) {
  console.error('usage: node eval/score-answers.mjs ANSWERS.jsonl [--details] [--json]');
  process.exit(2);
}
const jsonl = (file) => readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));

const questions = new Map();
for (const question of jsonl(join(here, 'questions.jsonl'))) {
  questions.set(question.id, { kind: question.category, text: question.query_natural, expected: question.expected });
}
for (const question of jsonl(join(here, 'compile-questions.jsonl'))) {
  questions.set(question.id, { kind: 'compile', text: question.question, expected: [question.doc], answer: question.answer, evidence: question.evidence });
}

const results = [];
const problems = [];
const seen = new Set();
for (const [index, given] of jsonl(positionals[0]).entries()) {
  const question = questions.get(given.id);
  if (question === undefined) {
    problems.push(`line ${index + 1}: unknown question id ${JSON.stringify(given.id)}`);
    continue;
  }
  if (seen.has(given.id)) {
    problems.push(`line ${index + 1}: ${given.id} is answered twice; the first answer counts`);
    continue;
  }
  seen.add(given.id);
  if (!Array.isArray(given.sources) || !given.sources.every((source) => typeof source === 'string') || typeof given.answer !== 'string') {
    problems.push(`line ${index + 1}: ${given.id} needs "answer" (text) and "sources" (a list of paths)`);
    continue;
  }
  const cited = question.expected.length === 0 ? given.sources.length === 0 : given.sources.some((source) => question.expected.includes(source));
  const result = { id: given.id, kind: question.kind, cited, question: question.text, sources: given.sources, expected: question.expected };
  if (question.kind === 'compile') {
    const evidenceFacts = numericFacts(question.evidence);
    const wanted = [...numericFacts(question.answer)].filter((fact) => evidenceFacts.has(fact));
    const said = numericFacts(given.answer);
    result.missingFigures = wanted.filter((fact) => !said.has(fact));
    result.figures = result.missingFigures.length === 0;
  }
  results.push(result);
}

const rate = (items, key) => (items.length === 0 ? null : items.filter((item) => item[key]).length / items.length);
const answerable = results.filter((result) => result.expected.length > 0);
const unanswerable = results.filter((result) => result.expected.length === 0);
const compile = results.filter((result) => result.kind === 'compile');
const summary = {
  answered: results.length,
  citedCorrectSource: { of: answerable.length, rate: rate(answerable, 'cited') },
  citedNothingWhenThereIsNoAnswer: { of: unanswerable.length, rate: rate(unanswerable, 'cited') },
  figuresRight: { of: compile.length, rate: rate(compile, 'figures') },
  problems: problems.length,
};

if (values.json) {
  console.log(JSON.stringify({ summary, results, problems }, null, 2));
} else {
  const percent = (value) => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
  console.log(`answers scored: ${results.length}`);
  console.log(`cited a correct source:               ${answerable.filter((item) => item.cited).length} of ${answerable.length} (${percent(summary.citedCorrectSource.rate)})`);
  if (unanswerable.length > 0) console.log(`cited nothing when there is no answer: ${unanswerable.filter((item) => item.cited).length} of ${unanswerable.length} (${percent(summary.citedNothingWhenThereIsNoAnswer.rate)})`);
  if (compile.length > 0) console.log(`figures of the standard answer given:  ${compile.filter((item) => item.figures).length} of ${compile.length} (${percent(summary.figuresRight.rate)})`);
  const kinds = [...new Set(results.map((result) => result.kind))].sort();
  for (const kind of kinds) {
    const mine = results.filter((result) => result.kind === kind);
    console.log(`  ${kind.padEnd(14)} ${mine.filter((item) => item.cited).length} of ${mine.length}`);
  }
  for (const problem of problems) console.log(`problem: ${problem}`);
  if (values.details) {
    for (const result of results.filter((item) => !item.cited || item.figures === false)) {
      console.log(`  ${result.id} ${result.cited ? '' : 'WRONG SOURCE '}${result.figures === false ? `MISSING FIGURES ${result.missingFigures.join(', ')} ` : ''}| ${result.question}`);
      if (!result.cited) console.log(`      cited ${JSON.stringify(result.sources)}; correct: ${JSON.stringify(result.expected)}`);
    }
  }
}
process.exitCode = problems.length === 0 ? 0 : 1;
