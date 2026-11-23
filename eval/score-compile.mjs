#!/usr/bin/env node
/**
 * Scores a compiled space against the questions in compile-questions.jsonl.
 *
 *   node eval/score-compile.mjs [--cli llmwiki] [--space NAME] [--details] [--json]
 *
 * The space must hold this corpus, imported with its paths unchanged, and compiled by the
 * agent under test. Everything is read through the `llmwiki` CLI, with whatever login that
 * CLI has, so any deployment can be scored.
 *
 * What is counted
 *
 *   answerable   A question counts as answerable from the entries when every fragment of its
 *                evidence is told in one place of one entry written from its document, with
 *                every figure the standard answer takes from the fragment. told.mjs says
 *                how "told" is judged; it does not ask for the source's wording, so a
 *                writer who compresses is not marked down for it.
 *                A document with no entries fails all of its questions: writing nothing must
 *                not raise the score.
 *   unsupported  Figures in an entry that occur in none of the sources it cites.
 *   duplicates   Entries whose titles or aliases collide.
 *   no output    Documents listed in expected-no-output.json must have no entries and be
 *                marked compiled; every other document must have at least one.
 *
 * This is a mechanical reading. It tells whether the facts are there, not whether an entry
 * is well written, and a free paraphrase can still fail while being correct: of the entries
 * of a terse writer that a reading found to answer every question, it passes nine in ten.
 * So read the failures before quoting the score: --details prints, for each, the place in
 * the entries that comes closest. --control scores every question against the entries of
 * another document instead, which shows how often the rule passes by chance.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { numericFacts } from '../packages/server/src/compile/content-checks.ts';
import { reader, weightsOf } from './told.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    cli: { type: 'string', default: join(here, '..', 'node_modules', '.bin', 'llmwiki') },
    space: { type: 'string' },
    details: { type: 'boolean', default: false },
    control: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  },
});
const PASS_LINE = 0.85;

function cli(...args) {
  const space = values.space === undefined ? [] : ['--space', values.space];
  const out = execFileSync(values.cli, [...args, ...space, '--json'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(out);
}
const jsonl = (file) => readFileSync(join(here, file), 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));

// ---- What is in the space ----
const raws = new Map(cli('raw', 'list').items.map((raw) => [raw.path, raw]));
const entries = cli('wiki', 'list').items.map((item) => cli('wiki', 'get', item.wikiId));
const byDoc = new Map();
for (const entry of entries) {
  for (const source of entry.sources) byDoc.set(source.path, [...(byDoc.get(source.path) ?? []), entry]);
}
const textOf = (entry) => [entry.title, ...(entry.aliases ?? []), entry.summary, entry.judgment ?? '', entry.body].join('\n');
const corpus = (path) => readFileSync(join(here, 'corpus', path), 'utf8');

// ---- Questions ----
const questions = jsonl('compile-questions.jsonl');
const weight = weightsOf(join(here, 'corpus'));
const readers = new Map();
function readerOf(doc) {
  if (!readers.has(doc)) {
    const written = byDoc.get(doc) ?? [];
    readers.set(doc, reader(written.map((entry) => ({ title: entry.title, summary: entry.summary, text: textOf(entry) })), weight));
  }
  return readers.get(doc);
}
const fragmentsOf = (question) => question.evidence.split('……').filter((part) => part.trim() !== '');
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

/** Judges one question against the entries written from `doc`. */
function judge(question, doc) {
  const written = byDoc.get(doc) ?? [];
  if (written.length === 0) return { pass: false, why: raws.has(doc) ? 'no entry was written from this document' : 'the document is not in the space', closest: [] };
  const told = readerOf(doc);
  const answerFacts = numericFacts(question.answer);
  const reasons = [];
  const closest = [];
  for (const fragment of fragmentsOf(question)) {
    const wanted = [...numericFacts(fragment)].filter((fact) => answerFacts.has(fact));
    const found = told(fragment, wanted);
    if (found.told) continue;
    const quoted = `“${Array.from(fragment.trim()).slice(0, 24).join('')}…”`;
    reasons.push(
      found.missing.length > 0
        ? `no place in the entries has ${quoted} with the figures ${found.missing.join(', ')}`
        : `no place in the entries tells ${quoted}: the closest carries ${Math.round(found.share * 100)}% of it, and ${Math.round(found.bar * 100)}% is asked`,
    );
    if (found.entry >= 0) closest.push({ entry: written[found.entry].title, text: oneLine(found.text) });
  }
  return { pass: reasons.length === 0, why: reasons.join('; '), closest };
}

const results = questions.map((question) => ({ ...question, ...judge(question, question.doc), entries: (byDoc.get(question.doc) ?? []).length }));

if (values.control) {
  // The same questions against the entries of another document. Whatever passes here passes
  // without the entries saying it, or because the two documents share the fact.
  const docs = [...new Set(questions.map((question) => question.doc))].sort();
  const largest = [...byDoc.entries()].sort((a, b) => b[1].length - a[1].length)[0]?.[0];
  const turned = questions.map((question) => ({ question, doc: docs[(docs.indexOf(question.doc) + 7) % docs.length] }));
  const againstLargest = questions.filter((question) => question.doc !== largest).map((question) => ({ question, doc: largest }));
  const passes = (pairs) => pairs.filter(({ question, doc }) => judge(question, doc).pass);
  const report = [
    { control: 'another document, seven further down the list', of: turned.length, passed: passes(turned) },
    { control: `the document with the most entries (${largest})`, of: againstLargest.length, passed: passes(againstLargest) },
  ];
  if (values.json) {
    console.log(JSON.stringify(report.map((item) => ({ control: item.control, of: item.of, passed: item.passed.map(({ question, doc }) => ({ id: question.id, against: doc })) })), null, 2));
  } else {
    console.log(`against their own document: ${results.filter((result) => result.pass).length} of ${results.length}`);
    for (const item of report) {
      console.log(`against ${item.control}: ${item.passed.length} of ${item.of}`);
      for (const { question, doc } of item.passed) console.log(`  ${question.id} (${question.doc}) passes against ${doc}: ${oneLine(question.evidence).slice(0, 60)}`);
    }
  }
  process.exit(0);
}

// ---- Unsupported figures ----
const unsupported = [];
let figures = 0;
for (const entry of entries) {
  let sources;
  try {
    sources = entry.sources.map((source) => corpus(source.path)).join('\n');
  } catch {
    continue; // cites something that is not part of this corpus
  }
  const sourceFacts = numericFacts(sources);
  const squeezed = sources.replace(/[,，\s]/g, '');
  const said = `${entry.summary}\n${entry.body}`.replace(/\[\[[^\]]*\]\]/g, '').replace(/（来源：[^）]*）|\(source:[^)]*\)/gi, '');
  const facts = [...numericFacts(said)];
  figures += facts.length;
  // A figure may be spelt differently in the source ("1,200" and "1200" are the same): accept either reading.
  const absent = facts.filter((fact) => !sourceFacts.has(fact) && !squeezed.includes(fact.replace(/%$/, '')));
  if (absent.length > 0) unsupported.push({ wikiId: entry.wikiId, title: entry.title, figures: absent });
}

// ---- Duplicates ----
const fold = (text) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const names = new Map();
const duplicates = [];
for (const entry of entries) {
  for (const name of new Set([entry.title, ...(entry.aliases ?? [])].map(fold))) {
    const other = names.get(name);
    if (other !== undefined && other.wikiId !== entry.wikiId) duplicates.push({ name, entries: [other.title, entry.title] });
    else names.set(name, entry);
  }
}

// ---- Documents that should, and should not, produce entries ----
const noOutput = new Set(JSON.parse(readFileSync(join(here, 'expected-no-output.json'), 'utf8')).map((item) => item.doc));
const documents = [...new Set([...questions.map((question) => question.doc), ...noOutput])].sort();
const wrongOutput = [];
for (const doc of documents) {
  const raw = raws.get(doc);
  const count = (byDoc.get(doc) ?? []).length;
  if (raw === undefined) wrongOutput.push(`${doc}: not in the space`);
  else if (noOutput.has(doc) && count > 0) wrongOutput.push(`${doc}: ${count} entries, but it holds nothing worth keeping`);
  else if (noOutput.has(doc) && raw.compiled !== true) wrongOutput.push(`${doc}: not marked as compiled (it should be marked no_output)`);
  else if (!noOutput.has(doc) && count === 0) wrongOutput.push(`${doc}: no entries${raw.compiled === true ? ', although it is marked as compiled' : ''}`);
  else if (!noOutput.has(doc) && raw.compiled !== true) wrongOutput.push(`${doc}: ${count} entries, but still on the to-do list (partial, or changed since)`);
}

const passed = results.filter((result) => result.pass).length;
const summary = {
  questions: results.length,
  answerable: passed,
  rate: results.length === 0 ? 0 : passed / results.length,
  passLine: PASS_LINE,
  entries: entries.length,
  figuresChecked: figures,
  entriesWithUnsupportedFigures: unsupported.length,
  duplicates: duplicates.length,
  documentsWithWrongOutput: wrongOutput.length,
};

if (values.json) {
  console.log(JSON.stringify({ summary, results: results.map(({ id, doc, pass, why }) => ({ id, doc, pass, why })), unsupported, duplicates, wrongOutput }, null, 2));
} else {
  console.log('document                                             questions answerable entries');
  for (const doc of documents.filter((name) => !noOutput.has(name))) {
    const mine = results.filter((result) => result.doc === doc);
    console.log(`${doc.padEnd(52)} ${String(mine.length).padStart(9)} ${String(mine.filter((result) => result.pass).length).padStart(10)} ${String((byDoc.get(doc) ?? []).length).padStart(7)}`);
  }
  console.log(`\nanswerable from the entries: ${passed} of ${results.length} (${(summary.rate * 100).toFixed(1)}%); the line is ${PASS_LINE * 100}%`);
  console.log(`entries: ${entries.length}; figures checked against the cited sources: ${figures}; entries with a figure found in no cited source: ${unsupported.length}`);
  console.log(`colliding titles or aliases: ${duplicates.length}`);
  console.log(`documents with the wrong kind of output: ${wrongOutput.length}`);
  for (const line of wrongOutput) console.log(`  ${line}`);
  if (values.details) {
    for (const result of results.filter((item) => !item.pass)) {
      console.log(`  FAIL ${result.id} ${result.doc}: ${result.why}\n       Q: ${result.question}\n       A: ${result.answer}`);
      for (const place of result.closest) console.log(`       closest, in “${place.entry}”: ${place.text}`);
    }
    for (const item of unsupported) console.log(`  UNSUPPORTED ${item.wikiId} ${item.title}: ${item.figures.join(', ')}`);
    for (const item of duplicates) console.log(`  DUPLICATE "${item.name}": ${item.entries.join(' / ')}`);
  } else if (passed < results.length || unsupported.length + duplicates.length > 0) {
    console.log('\nRun again with --details to see each failure.');
  }
}
process.exitCode = summary.rate >= PASS_LINE && unsupported.length === 0 && duplicates.length === 0 && wrongOutput.length === 0 ? 0 : 1;
