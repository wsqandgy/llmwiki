/**
 * How the server behaves with a knowledge base of real size.
 *
 *   node packages/server/bench/scale.ts [--docs 10000] [--queries 400] [--keep]
 *
 * Starts a real server process on an empty data directory and does everything over HTTP,
 * as agents do: imports `--docs` sources, compiles one entry from each, then measures
 *
 *   - the size of the database against the size of the text in it;
 *   - queries on the idle server, and queries while another agent keeps importing and compiling;
 *   - how long a restart, an offline reindex and a backup take.
 *
 * The documents are synthetic. Their sentences are drawn from the public evaluation corpus
 * and given invented terms and figures, so that every document has something only it says.
 * That makes the sizes and timings realistic; it says nothing about retrieval quality, which
 * `retrieval.ts` measures. Queries are checked for hits only to be sure that they do real
 * work.
 *
 * The numbers describe the machine this runs on. Say which one when quoting them.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { canonicalJson } from '@llmwiki/contracts';

import { call } from '../test/support.ts';

const { values } = parseArgs({
  options: {
    docs: { type: 'string', default: '10000' },
    queries: { type: 'string', default: '400' },
    keep: { type: 'boolean', default: false },
  },
});
const DOCS = Number(values.docs);
const QUERIES = Number(values.queries);
const BATCH = 5;

// ---- Deterministic text ----

/** mulberry32: the same documents on every run and every machine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const corpusDir = join(import.meta.dirname, '..', '..', '..', 'eval', 'corpus');
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : name.endsWith('.md') ? [full] : [];
  });
}
const chineseFiles = walk(corpusDir).filter((file) => !file.includes(`${join('corpus', 'en')}`));
const SENTENCES = chineseFiles
  .flatMap((file) => readFileSync(file, 'utf8').split(/[。；\n]/u))
  .map((sentence) => sentence.replace(/^[#>\-*|\s\d.、]+/u, '').replace(/\|/g, '，').trim())
  .filter((sentence) => Array.from(sentence).length >= 12 && Array.from(sentence).length <= 90 && !sentence.startsWith('---'));
const HAN = [...new Set(Array.from(SENTENCES.join('')).filter((ch) => /\p{Script=Han}/u.test(ch)))];

interface Doc {
  path: string;
  title: string;
  alias: string;
  /** A two-character term that only this document uses. */
  term: string;
  body: string;
  entryBody: string;
  summary: string;
  phrase: string;
}

function makeDoc(index: number): Doc {
  const next = random(index + 1);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const word = (length: number): string => Array.from({ length }, () => pick(HAN)).join('');
  const title = `${word(2)}${word(2)}${word(2)}${pick(['规定', '流程', '说明', '办法', '手册', '细则'])}`;
  const alias = `${word(3)}${pick(['制度', '指引', '要点'])}`;
  const term = `${word(2)}`;
  // Section counts and lengths spread widely, as real documents do: most are short, a few are long.
  const sections = 2 + Math.floor(-Math.log(1 - next()) * 2.5);
  const parts: string[] = [`# ${title}`, '', `${title}也叫${alias}，编号 KB-${String(index).padStart(5, '0')}。`];
  const entry: string[] = [];
  let phrase = '';
  for (let section = 0; section < sections; section += 1) {
    const heading = `${word(2)}与${word(2)}`;
    const count = 2 + Math.floor(-Math.log(1 - next()) * 3);
    const lines: string[] = [];
    for (let line = 0; line < count; line += 1) {
      const sentence = pick(SENTENCES).replace(/\d+/g, () => String(10 + Math.floor(next() * 990)));
      lines.push(line === 0 ? `${term}环节：${sentence}，由${word(3)}负责。` : `${sentence}。`);
    }
    if (phrase === '') phrase = Array.from(lines[0]!).slice(4, 14).join('');
    parts.push('', `## ${heading}`, '', lines.join(''));
    // The entry tells two thirds of every section in the source's own words.
    entry.push(`## ${heading}`, '', lines.filter((_, at) => at % 3 !== 2).join(''), '');
  }
  return {
    path: `kb/${String(Math.floor(index / 200)).padStart(3, '0')}/doc-${String(index).padStart(5, '0')}.md`,
    title,
    alias,
    term,
    body: `${parts.join('\n')}\n`,
    entryBody: entry.join('\n'),
    summary: `${title}的适用范围与${term}环节的要求`,
    phrase,
  };
}

// ---- Measuring ----

function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}
function summary(times: number[]): string {
  const sorted = [...times].sort((a, b) => a - b);
  const ms = (value: number): string => `${value.toFixed(value < 10 ? 1 : 0)} ms`;
  return `n=${sorted.length} median ${ms(percentile(sorted, 0.5))}, p95 ${ms(percentile(sorted, 0.95))}, p99 ${ms(percentile(sorted, 0.99))}, max ${ms(sorted.at(-1) ?? 0)}`;
}
async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const started = performance.now();
  const result = await fn();
  return [result, performance.now() - started];
}
const megabytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// ---- The server process ----

const bin = join(import.meta.dirname, '..', 'src', 'bin.ts');
const dataDir = join(mkdtempSync('/tmp/lws-'), 'd');
const env = { ...process.env, LLMWIKI_DATA_DIR: dataDir };
const serverCommand = (args: string[]) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8' });

interface Running {
  child: ChildProcess;
  port: number;
  startupMs: number;
}
async function startServer(): Promise<Running> {
  const started = performance.now();
  const child = spawn(process.execPath, [bin, 'start', '--port', '0', '--rate-limit', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((resolve, reject) => {
    let buffered = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      if (buffered.length > 4096) return;
      buffered += chunk.toString('utf8');
      const match = /"msg":"Server started"[^\n]*"port":(\d+)/.exec(buffered);
      if (match) resolve(Number(match[1]));
    });
    child.once('exit', (code) => reject(new Error(`the server exited with ${code}`)));
  });
  const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
  if (!ready.ok) throw new Error('the server is not ready');
  return { child, port, startupMs: performance.now() - started };
}
async function stopServer(running: Running): Promise<void> {
  running.child.kill('SIGTERM');
  await new Promise((resolve) => running.child.once('exit', resolve));
}
function rssOf(running: Running): number {
  const out = spawnSync('ps', ['-o', 'rss=', '-p', String(running.child.pid)], { encoding: 'utf8' }).stdout.trim();
  return Number(out) * 1024;
}

let running: Running | undefined;
try {
  console.log(`machine: ${platform()} ${release()} ${arch()}, ${cpus().length} × ${cpus()[0]?.model ?? 'cpu'}, ${megabytes(totalmem())} RAM, Node ${process.version}`);
  console.log(`documents: ${DOCS} sources and as many entries; sentence pool ${SENTENCES.length} sentences from ${chineseFiles.length} public documents\n`);

  const init = serverCommand(['init']);
  if (init.status !== 0) throw new Error(init.stderr);
  running = await startServer();
  const socketPath = join(dataDir, 'admin.sock');
  const admin = (method: string, path: string, body: unknown) => call({ socketPath }, method, path, { body });
  const spaceId = (await admin('POST', '/admin/spaces', { name: 'bench' })).body.id as string;
  const writer = (await admin('POST', '/admin/agents', { name: 'writer', grant: { space: 'bench', role: 'write' } })).body.token.token as string;
  const reader = (await admin('POST', '/admin/agents', { name: 'reader', grant: { space: 'bench', role: 'read' } })).body.token.token as string;

  const api = async (token: string, method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${running!.port}/api/v1/spaces/${spaceId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const parsed = await response.json();
    if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(parsed).slice(0, 400)}`);
    return parsed;
  };

  let confirmed = 0;
  /** Imports one batch of sources and compiles one entry from each; returns the three latencies. */
  const ingest = async (docs: readonly Doc[]): Promise<{ importMs: number[]; contextMs: number; applyMs: number }> => {
    const importMs: number[] = [];
    const rawIds: string[] = [];
    for (const doc of docs) {
      const [imported, ms] = await timed(() => api(writer, 'PUT', '/raw/by-path', { path: doc.path, body: doc.body, expectedRev: 0, expectedStateSeq: 0 }));
      importMs.push(ms);
      rawIds.push(imported.rawId);
    }
    const [context, contextMs] = await timed(() => api(writer, 'POST', '/compile/context', { rawIds }));
    const submit = (confirm: boolean): Promise<unknown> => {
      const payload = {
        manifest: context.manifest,
        inputs: rawIds.map((rawId) => ({ rawId, status: 'done' })),
        operations: docs.map((doc, at) => ({
          type: 'manual',
          title: doc.title,
          summary: doc.summary,
          aliases: [doc.alias],
          body: doc.entryBody,
          addSources: [rawIds[at]],
          ...(confirm ? { confirmNew: { reason: 'synthetic documents for the scale benchmark' } } : {}),
        })),
      };
      const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
      return api(writer, 'POST', '/compile/apply', { requestId, ...payload });
    };
    // As an agent would: every new name is compared with every name there is. Invented
    // titles are now and then alike; only then is the check waved through.
    const [, applyMs] = await timed(async () => {
      try {
        await submit(false);
      } catch (error) {
        if (!String(error).includes('possible_duplicate')) throw error;
        confirmed += 1;
        await submit(true);
      }
    });
    return { importMs, contextMs, applyMs };
  };

  // ---- Load ----
  const docs = Array.from({ length: DOCS }, (_, index) => makeDoc(index));
  const sourceChars = docs.map((doc) => Array.from(doc.body).length).sort((a, b) => a - b);
  const entryChars = docs.map((doc) => Array.from(doc.entryBody).length).sort((a, b) => a - b);
  const spread = (sorted: number[]): string => `median ${percentile(sorted, 0.5)}, p90 ${percentile(sorted, 0.9)}, max ${sorted.at(-1)} characters`;
  console.log(`sources: ${spread(sourceChars)}; total ${megabytes(docs.reduce((sum, doc) => sum + Buffer.byteLength(doc.body), 0))}`);
  console.log(`entries: ${spread(entryChars)}; total ${megabytes(docs.reduce((sum, doc) => sum + Buffer.byteLength(doc.entryBody), 0))}`);

  const loadStarted = performance.now();
  const imports: number[] = [];
  const contexts: number[] = [];
  const applies: number[] = [];
  const reserve = Math.min(500, Math.floor(DOCS / 10) - (Math.floor(DOCS / 10) % BATCH));
  for (let at = 0; at < DOCS - reserve; at += BATCH) {
    const result = await ingest(docs.slice(at, at + BATCH));
    imports.push(...result.importMs);
    contexts.push(result.contextMs);
    applies.push(result.applyMs);
  }
  const loadSeconds = (performance.now() - loadStarted) / 1000;
  const tenth = Math.max(1, Math.floor(applies.length / 10));
  console.log(`\nloaded ${DOCS - reserve} sources and entries in ${loadSeconds.toFixed(0)} s (${((DOCS - reserve) / loadSeconds).toFixed(0)} documents/s, one writer)`);
  console.log(`  import one source:        ${summary(imports)}`);
  console.log(`  compile context, 5 srcs:  ${summary(contexts)}`);
  console.log(`  compile apply, 5 entries: ${summary(applies)}`);
  console.log(`  submissions that met a similar name and were confirmed as new: ${confirmed}`);
  console.log(`  apply, first tenth vs last tenth of the load: median ${percentile([...applies.slice(0, tenth)].sort((a, b) => a - b), 0.5).toFixed(1)} ms -> ${percentile([...applies.slice(-tenth)].sort((a, b) => a - b), 0.5).toFixed(1)} ms`);

  // ---- Queries ----
  const next = random(987654321);
  const loaded = docs.slice(0, DOCS - reserve);
  const sample = (): Doc => loaded[Math.floor(next() * loaded.length)]!;
  type Query = { kind: string; text: string; expect?: string };
  const queries: Query[] = [];
  for (let at = 0; at < QUERIES; at += 1) {
    const doc = sample();
    const kind = ['title', 'alias', 'term', 'phrase', 'natural', 'none'][at % 6]!;
    if (kind === 'title') queries.push({ kind, text: doc.title, expect: doc.path });
    else if (kind === 'alias') queries.push({ kind, text: doc.alias, expect: doc.path });
    else if (kind === 'term') queries.push({ kind, text: `${doc.term} ${doc.title.slice(0, 2)}`, expect: doc.path });
    else if (kind === 'phrase') queries.push({ kind, text: doc.phrase, expect: doc.path });
    else if (kind === 'natural') queries.push({ kind, text: `帮我查一下${doc.title}里${doc.term}环节由谁负责`, expect: doc.path });
    else queries.push({ kind, text: `xq${at}zv 量子引力 wormhole${at}` });
  }
  const runQueries = async (label: string, clients: number): Promise<void> => {
    const times: number[] = [];
    let found = 0;
    let answerable = 0;
    let cursor = 0;
    await Promise.all(
      Array.from({ length: clients }, async () => {
        while (cursor < queries.length) {
          const query = queries[cursor++]!;
          const [response, ms] = await timed(() => api(reader, 'POST', '/query', { query: query.text }));
          times.push(ms);
          if (query.expect === undefined) continue;
          answerable += 1;
          const paths = [...response.raws.slice(0, 5).map((hit: any) => hit.path), ...response.wikis.slice(0, 5).flatMap((hit: any) => hit.sources.map((source: any) => source.path))];
          if (paths.includes(query.expect)) found += 1;
        }
      }),
    );
    console.log(`  ${label.padEnd(34)} ${summary(times)}; expected document in the top five for ${found} of ${answerable}`);
  };

  console.log('\nqueries over HTTP, with authentication, entries and source evidence:');
  await runQueries('warm-up (not counted)', 4);
  await runQueries('idle server, 1 client', 1);
  await runQueries('idle server, 8 clients', 8);

  let writing = true;
  let written = 0;
  const writerLoop = (async () => {
    for (let at = DOCS - reserve; at < DOCS && writing; at += BATCH) {
      await ingest(docs.slice(at, at + BATCH));
      written += BATCH;
    }
  })();
  await runQueries('while one agent imports+compiles', 4);
  writing = false;
  await writerLoop;
  console.log(`  (${written} sources were imported and compiled meanwhile)`);

  // ---- Size, restart, reindex, backup ----
  const rss = rssOf(running);
  await stopServer(running);
  running = undefined;
  const dbBytes = statSync(join(dataDir, 'llmwiki.db')).size;
  const textBytes = docs.slice(0, DOCS - reserve + written).reduce((sum, doc) => sum + Buffer.byteLength(doc.body) + Buffer.byteLength(doc.entryBody), 0);
  console.log(`\nserver memory at the end: ${megabytes(rss)} resident`);
  console.log(`database file: ${megabytes(dbBytes)} for ${megabytes(textBytes)} of source and entry text (${(dbBytes / textBytes).toFixed(1)} times the text)`);

  const [reindex, reindexMs] = await timed(async () => serverCommand(['reindex']));
  if (reindex.status !== 0) throw new Error(reindex.stderr);
  console.log(`offline reindex: ${(reindexMs / 1000).toFixed(1)} s (${reindex.stdout.trim()})`);
  const [backup, backupMs] = await timed(async () => serverCommand(['backup', '--json']));
  if (backup.status !== 0) throw new Error(backup.stderr);
  console.log(`backup: ${(backupMs / 1000).toFixed(1)} s, ${megabytes(JSON.parse(backup.stdout).bytes)}`);
  running = await startServer();
  console.log(`restart until ready: ${running.startupMs.toFixed(0)} ms`);
  await runQueries('after restart, 1 client', 1);
} finally {
  if (running) await stopServer(running);
  if (values.keep) console.log(`\ndata directory kept: ${dataDir}`);
  else rmSync(join(dataDir, '..'), { recursive: true, force: true });
}
