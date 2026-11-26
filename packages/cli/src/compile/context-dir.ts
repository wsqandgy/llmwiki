/**
 * The compile context on disk: what `compile context` writes for the model to read, and what
 * `compile apply` reads back.
 *
 *   context.json                 small index; read first
 *   rules.md                     the compile rules text
 *   rules.json                   the machine half of the rules
 *   raw/<rawId>.md               one source each: exactly the stored body
 *   raw/<rawId>/chunk-0001.md    a long source again, in parts: a header, a blank line, the text
 *   notes/<rawId>/chunk-0001.md  one note per part, for the model to fill in (see `notes.ts`)
 *   candidates/<wikiId>.md       one existing entry each: metadata block, blank line, body
 */
import { lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  CandidateReason,
  CompileContextCandidate,
  CompileContextRaw,
  CompileContextResponse,
  CompileManifest,
  CompileRebuildTarget,
  RulesConfig,
} from '@llmwiki/contracts';

import { CliError, errnoOf, reasonOf } from '../errors.ts';
import { isPlainObject, readJsonFile } from '../files.ts';
import { CHECKSUM_LABEL, CHUNK_MARKER, chunkSource, estimateTokens, type SourceChunk } from './chunks.ts';
import { chunkFileName, noteFile, planNotes, writeNotes, type NotesPlan } from './notes.ts';

export const CONTEXT_FORMAT_VERSION = 1;

const INDEX_FILE = 'context.json';
const RULES_TEXT_FILE = 'rules.md';
const RULES_CONFIG_FILE = 'rules.json';
const RAW_DIR = 'raw';
const CANDIDATE_DIR = 'candidates';

// Ids become file names, so nothing but an id may get that far, whatever the server sent.
const RAW_ID = /^r_[0-9a-z]{1,64}$/;
const WIKI_ID = /^w_[0-9a-z]{1,64}$/;
const RAW_FILE = /^r_[0-9a-z]{1,64}\.md$/;
const CHUNK_FILE = /^chunk-\d{4,}\.md$/;
const CANDIDATE_FILE = /^w_[0-9a-z]{1,64}\.md$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * How a source is laid out for reading: `single`, the whole body in one file, or `chunked`,
 * for a source too long to take in at once (`rules.json` → `longSource`), which is written
 * out a second time in parts, with a note file per part. `sourceLayout` is where that is
 * decided, and `compile apply` refuses modes it does not know.
 */
export type SourceMode = 'single' | 'chunked';

export interface ContextChunkEntry {
  /** Counted from 1. */
  index: number;
  /** The chunk and its note, relative to the context directory, with forward slashes. */
  file: string;
  note: string;
  /** Of the chunk's text, without the header the chunk file starts with. */
  sha256: string;
  estimatedTokens: number;
  /** First and last line of the chunk in the whole source, counted from 1. */
  lines: [number, number];
  /** Titles of the headings the chunk starts under, outermost first. */
  headingPath: string[];
  /** `reused`: the note was written for this very text under an earlier context, and kept. */
  noteStatus: 'new' | 'reused';
  /** Headings starting inside the chunk, with source line numbers. Older contexts omit this. */
  sections?: SourceChunk['sections'];
}

export interface ContextRawEntry {
  rawId: string;
  path: string;
  title: string;
  rev: number;
  bytes: number;
  /** An estimate that decides the layout and nothing else. Absent from an index written before chunks existed. */
  estimatedTokens: number;
  mode: SourceMode;
  /** The whole source, whatever the mode. Relative to the context directory, with forward slashes. */
  file: string;
  /** Only for `chunked`. */
  chunks?: ContextChunkEntry[];
  builtWikis: CompileContextRaw['builtWikis'];
}

export interface ContextCandidateEntry {
  wikiId: string;
  slug: string;
  type: string;
  title: string;
  summary: string;
  reason: CandidateReason;
  /** Null when the server left the body out; read the entry with `wiki get` before updating it. */
  file: string | null;
}

export interface ContextIndex {
  formatVersion: typeof CONTEXT_FORMAT_VERSION;
  createdAt: string;
  space: { id: string; name: string | null };
  /** Exactly what the server sent; `compile apply` sends it back unchanged. */
  manifest: CompileManifest;
  rulesVersion: string;
  limits: { maxOperations: number };
  raws: ContextRawEntry[];
  candidates: ContextCandidateEntry[];
  rebuild: CompileRebuildTarget | null;
  /** Tags already in use in the space, most used first: reuse one before making up another. */
  tags: string[];
}

interface Thresholds {
  singleModeMaxTokens: number;
  chunkTokenTarget: number;
}

/** Undefined when the rules say nothing usable about long sources, as with a server that predates them. */
function thresholdsOf(config: RulesConfig): Thresholds | undefined {
  const longSource: unknown = config.longSource;
  if (!isPlainObject(longSource)) return undefined;
  const { singleModeMaxTokens, chunkTokenTarget } = longSource;
  const usable = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 1;
  return usable(singleModeMaxTokens) && usable(chunkTokenTarget) ? { singleModeMaxTokens, chunkTokenTarget } : undefined;
}

interface SourceLayout {
  estimatedTokens: number;
  mode: SourceMode;
  file: string;
  /** Only for `chunked`. */
  chunks: SourceChunk[] | undefined;
}

function sourceLayout(raw: CompileContextRaw, thresholds: Thresholds | undefined): SourceLayout {
  const estimatedTokens = estimateTokens(raw.body);
  const file = `${RAW_DIR}/${raw.rawId}.md`;
  if (thresholds !== undefined && estimatedTokens > thresholds.singleModeMaxTokens) {
    const chunks = chunkSource(raw.body, thresholds.chunkTokenTarget);
    // One chunk is the whole source again: nothing to read in parts, nothing to take notes on.
    if (chunks.length > 1) return { estimatedTokens, mode: 'chunked', file, chunks };
  }
  return { estimatedTokens, mode: 'single', file, chunks: undefined };
}

function chunkFile(rawId: string, index: number): string {
  return `${RAW_DIR}/${rawId}/${chunkFileName(index)}`;
}

/** What a chunk file starts with: where the chunk belongs, and the checksum its note is matched by. */
function chunkHeader(raw: CompileContextRaw, chunk: SourceChunk, total: number): string {
  const lines = [
    `${CHUNK_MARKER} ${chunk.index}/${total} rawId=${raw.rawId} rev=${raw.rev} lines=${chunk.lines[0]}-${chunk.lines[1]} ${CHECKSUM_LABEL}${chunk.sha256} -->`,
  ];
  if (chunk.headingPath.length > 0) {
    // A title is the source's text: no line break and no `--` may get out of it, or the comment would end early.
    const titles = chunk.headingPath.map((title) => title.replace(/[\r\n]+/g, ' ').replace(/-{2,}/g, '-'));
    lines.push(`${CHUNK_MARKER} continues: ${titles.join(' > ')} -->`);
  }
  return lines.join('\n');
}

/** Fails unless `dir` is absent, empty, or about to be refreshed with `--force`. Changes nothing. */
export function checkOutputDir(dir: string, force: boolean): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const code = errnoOf(error);
    if (code === 'ENOENT') return;
    if (code === 'ENOTDIR') throw new CliError('file_error', `${dir} exists and is not a directory`);
    throw new CliError('file_error', `cannot read ${dir}: ${reasonOf(error)}`);
  }
  if (names.length > 0 && !force) {
    throw new CliError(
      'dir_not_empty',
      `${dir} is not empty. Choose another directory, or pass --force to replace the context files in it (other files are left alone)`,
    );
  }
}

function removeOwned(dir: string, owned: RegExp): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (owned.test(name) && lstatSync(join(dir, name)).isFile()) rmSync(join(dir, name));
  }
}

/** Removes the chunk files of every source, and a chunk directory that held nothing else. */
function removeChunks(rawDir: string): void {
  for (const name of readdirSync(rawDir)) {
    const dir = join(rawDir, name);
    if (!RAW_ID.test(name) || !lstatSync(dir).isDirectory()) continue;
    removeOwned(dir, CHUNK_FILE);
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  }
}

function candidateFile(candidate: CompileContextCandidate): string {
  const metadata = {
    wikiId: candidate.wikiId,
    slug: candidate.slug,
    type: candidate.type,
    entityType: candidate.entityType,
    title: candidate.title,
    aliases: candidate.aliases,
    summary: candidate.summary,
    evidence: candidate.evidence,
    judgment: candidate.judgment,
    sources: candidate.sources,
    related: candidate.related,
    // Absent when the server is older than typed relations and tags.
    relations: candidate.relations ?? [],
    tags: candidate.tags ?? [],
  };
  // JSON escapes line breaks inside strings, so no line of the block can close the fence early.
  return `\`\`\`json\n${JSON.stringify(metadata, null, 2)}\n\`\`\`\n\n${candidate.body ?? ''}`;
}

function assertContextResponse(response: CompileContextResponse): void {
  const ok =
    isPlainObject(response) &&
    isPlainObject(response.manifest) &&
    isPlainObject(response.rules) &&
    typeof response.rules.text === 'string' &&
    typeof response.rules.version === 'string' &&
    isPlainObject(response.rules.config) &&
    isPlainObject(response.rules.config.draft) &&
    Number.isSafeInteger(response.rules.config.draft.maxOperations) &&
    Array.isArray(response.raws) &&
    Array.isArray(response.candidates) &&
    response.raws.every((raw) => isPlainObject(raw) && typeof raw.rawId === 'string' && RAW_ID.test(raw.rawId) && typeof raw.body === 'string') &&
    response.candidates.every(
      (candidate) =>
        isPlainObject(candidate) &&
        typeof candidate.wikiId === 'string' &&
        WIKI_ID.test(candidate.wikiId) &&
        (candidate.body === null || typeof candidate.body === 'string'),
    );
  if (!ok) throw new CliError('bad_response', 'the server sent a compile context this CLI cannot read; nothing was written');
}

/**
 * Writes the context files into `dir`. Files from an earlier context are removed first, and
 * the index is written last, so a directory with a `context.json` is always complete.
 *
 * Notes are the one thing in the directory the CLI did not write, so they are not removed:
 * a note whose chunk is unchanged stays the note of that chunk (see `planNotes`).
 */
export function writeContextDir(
  dir: string,
  response: CompileContextResponse,
  space: ContextIndex['space'],
  createdAt: Date,
): ContextIndex {
  assertContextResponse(response);

  const thresholds = thresholdsOf(response.rules.config);
  const layouts = response.raws.map((raw) => sourceLayout(raw, thresholds));
  // Decided from what is on disk now, before anything in the directory changes.
  let notePlans: Array<NotesPlan | undefined>;
  try {
    notePlans = layouts.map((layout, position) =>
      layout.chunks === undefined ? undefined : planNotes(dir, response.raws[position]!.rawId, layout.chunks),
    );
  } catch (error) {
    throw new CliError('file_error', `cannot read the notes in ${dir}: ${reasonOf(error)}`);
  }

  const index: ContextIndex = {
    formatVersion: CONTEXT_FORMAT_VERSION,
    createdAt: createdAt.toISOString(),
    space,
    manifest: response.manifest,
    rulesVersion: response.rules.version,
    limits: { maxOperations: response.rules.config.draft.maxOperations },
    raws: response.raws.map((raw, position) => {
      const layout = layouts[position]!;
      const notes = notePlans[position]?.notes;
      return {
        rawId: raw.rawId,
        path: raw.path,
        title: raw.title,
        rev: raw.rev,
        bytes: raw.bytes,
        estimatedTokens: layout.estimatedTokens,
        mode: layout.mode,
        file: layout.file,
        ...(layout.chunks === undefined
          ? {}
          : {
              chunks: layout.chunks.map((chunk, at) => ({
                index: chunk.index,
                file: chunkFile(raw.rawId, chunk.index),
                note: noteFile(raw.rawId, chunk.index),
                sha256: chunk.sha256,
                estimatedTokens: chunk.estimatedTokens,
                lines: chunk.lines,
                headingPath: chunk.headingPath,
                sections: chunk.sections,
                noteStatus: notes?.[at]?.status ?? 'new',
              })),
            }),
        builtWikis: raw.builtWikis,
      };
    }),
    candidates: response.candidates.map((candidate) => ({
      wikiId: candidate.wikiId,
      slug: candidate.slug,
      type: candidate.type,
      title: candidate.title,
      summary: candidate.summary,
      reason: candidate.reason,
      file: candidate.body === null ? null : `${CANDIDATE_DIR}/${candidate.wikiId}.md`,
    })),
    rebuild: response.rebuild,
    tags: Array.isArray(response.tags) ? response.tags.flatMap((usage) => (typeof usage?.tag === 'string' ? [usage.tag] : [])) : [],
  };

  try {
    mkdirSync(join(dir, RAW_DIR), { recursive: true });
    mkdirSync(join(dir, CANDIDATE_DIR), { recursive: true });
    rmSync(join(dir, INDEX_FILE), { force: true });
    removeOwned(join(dir, RAW_DIR), RAW_FILE);
    removeChunks(join(dir, RAW_DIR));
    removeOwned(join(dir, CANDIDATE_DIR), CANDIDATE_FILE);

    writeFileSync(join(dir, RULES_TEXT_FILE), response.rules.text, 'utf8');
    writeFileSync(join(dir, RULES_CONFIG_FILE), `${JSON.stringify(response.rules.config, null, 2)}\n`, 'utf8');
    response.raws.forEach((raw, position) => {
      writeFileSync(join(dir, RAW_DIR, `${raw.rawId}.md`), raw.body, 'utf8');
      const chunks = layouts[position]!.chunks;
      if (chunks === undefined) return;
      mkdirSync(join(dir, RAW_DIR, raw.rawId), { recursive: true });
      for (const chunk of chunks) {
        // The text follows unchanged, so the checksum in the header can be checked by anyone.
        writeFileSync(join(dir, RAW_DIR, raw.rawId, chunkFileName(chunk.index)), `${chunkHeader(raw, chunk, chunks.length)}\n\n${chunk.text}`, 'utf8');
      }
    });
    for (const candidate of response.candidates) {
      if (candidate.body !== null) writeFileSync(join(dir, CANDIDATE_DIR, `${candidate.wikiId}.md`), candidateFile(candidate), 'utf8');
    }
    for (const plan of notePlans) if (plan !== undefined) writeNotes(plan);
    writeFileSync(join(dir, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  } catch (error) {
    throw new CliError('file_error', `cannot write the compile context to ${dir}: ${reasonOf(error)}`);
  }
  return index;
}

function invalidContext(dir: string, problem: string): CliError {
  return new CliError('context_invalid', `${join(dir, INDEX_FILE)} ${problem}. Fetch the context again with "llmwiki compile context"`);
}

/** Reads the index of a context directory and checks the parts a submission depends on. */
export function readContextIndex(dir: string): ContextIndex {
  const file = join(dir, INDEX_FILE);
  const value = readJsonFile(file, file, 'context_invalid');
  if (!isPlainObject(value)) throw invalidContext(dir, 'is not a context index');
  if (value['formatVersion'] !== CONTEXT_FORMAT_VERSION) {
    throw invalidContext(dir, `has format version ${JSON.stringify(value['formatVersion'])}, and this CLI reads version ${CONTEXT_FORMAT_VERSION}`);
  }
  const manifest = value['manifest'];
  if (
    !isPlainObject(manifest) ||
    typeof manifest['spaceId'] !== 'string' ||
    !Array.isArray(manifest['raws']) ||
    !manifest['raws'].every((raw) => isPlainObject(raw) && typeof raw['rawId'] === 'string')
  ) {
    throw invalidContext(dir, 'has no usable manifest');
  }
  const raws = value['raws'];
  if (!Array.isArray(raws) || !raws.every(isPlainObject)) throw invalidContext(dir, 'has no list of sources');
  for (const raw of raws) {
    if (raw['mode'] === 'single') continue;
    if (raw['mode'] !== 'chunked') {
      throw invalidContext(dir, `lays out a source as ${JSON.stringify(raw['mode'])}, which this CLI version does not support`);
    }
    // The id and the chunk numbers become the names of the note files that are checked.
    const chunks = raw['chunks'];
    const listed =
      typeof raw['rawId'] === 'string' &&
      RAW_ID.test(raw['rawId']) &&
      Array.isArray(chunks) &&
      chunks.length > 0 &&
      chunks.every(
        (chunk, position) =>
          isPlainObject(chunk) &&
          chunk['index'] === position + 1 &&
          typeof chunk['file'] === 'string' &&
          typeof chunk['sha256'] === 'string' &&
          SHA256.test(chunk['sha256']),
      );
    if (!listed) throw invalidContext(dir, 'lays out a source in chunks without listing them');
  }
  return value as unknown as ContextIndex;
}

/** Reads `rules.json` of a context directory and checks the parts the draft checks use. */
export function readContextRules(dir: string): RulesConfig {
  const file = join(dir, RULES_CONFIG_FILE);
  const value = readJsonFile(file, file, 'context_invalid');
  const strings = (list: unknown): boolean => Array.isArray(list) && list.every((item) => typeof item === 'string');
  if (
    !isPlainObject(value) ||
    !strings(value['types']) ||
    !strings(value['entityTypes']) ||
    !isPlainObject(value['evidence']) ||
    !strings(value['evidence']['requiredFor']) ||
    !isPlainObject(value['evidence']['values']) ||
    !isPlainObject(value['draft']) ||
    !Number.isSafeInteger(value['draft']['maxOperations'])
  ) {
    throw new CliError('context_invalid', `${file} is not a usable rules configuration. Fetch the context again with "llmwiki compile context"`);
  }
  return value as unknown as RulesConfig;
}
