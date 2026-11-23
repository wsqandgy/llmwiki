/**
 * Notes on the chunks of a long source: one file per chunk, created by the CLI as a stub and
 * filled in by the model while it reads.
 *
 *   notes/<rawId>/chunk-0001.md       first line names the chunk; the notes go under it
 *   notes/<rawId>/previous/<…>.md     notes whose chunk is no longer part of the source
 *
 * The first line carries the checksum of the chunk. That is how a note is found again when
 * the context is fetched anew, and how `compile apply` knows that every chunk has been
 * written about. The CLI writes that line; the model never types a checksum.
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CliError, errnoOf, reasonOf } from '../errors.ts';
import { decodeUtf8 } from '../files.ts';
import { CHECKSUM_LABEL, CHUNK_MARKER } from './chunks.ts';
import type { ContextIndex } from './context-dir.ts';

/** A note says something once it has this many characters, white space aside, under its first line. */
export const MIN_NOTE_CHARS = 20;

const NOTE_DIR = 'notes';
const KEPT_DIR = 'previous';
/** Added to the name of a note while it is being put in place. */
const STAGED = '.new';
const NOTE_FILE = /^chunk-\d{4,}\.md(\.new)?$/;
const NOTE_HEADER = /^<!-- llmwiki-source-chunk note \d+\/\d+ rawId=r_[0-9a-z]{1,64} source_chunk_sha256:([0-9a-f]{64}) -->$/;

/** Name of the chunk file and of the note file of chunk `index`, in their own directories. */
export function chunkFileName(index: number): string {
  return `chunk-${String(index).padStart(4, '0')}.md`;
}

/** Relative to the context directory, with forward slashes. */
export function noteFile(rawId: string, index: number): string {
  return `${NOTE_DIR}/${rawId}/${chunkFileName(index)}`;
}

export function noteHeader(index: number, total: number, rawId: string, sha256: string): string {
  return `${CHUNK_MARKER} note ${index}/${total} rawId=${rawId} ${CHECKSUM_LABEL}${sha256} -->`;
}

/** The first line, without the white space an editor may have left after it, and the rest. */
function splitNote(text: string): { first: string; below: string } {
  const end = text.indexOf('\n');
  return end === -1 ? { first: text.trimEnd(), below: '' } : { first: text.slice(0, end).trimEnd(), below: text.slice(end + 1) };
}

function writtenChars(text: string): number {
  return Array.from(text.replace(/\s+/g, '')).length;
}

// ---- Keeping notes when a context is fetched again ----

interface OldNote {
  name: string;
  bytes: Buffer;
  /** Checksum of the chunk it was written for; undefined when its first line no longer says. */
  sha256: string | undefined;
  /** What was written: everything under the first line, or everything when that line is gone. */
  below: string;
  chars: number;
}

function readOldNotes(dir: string): OldNote[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return [];
    throw error;
  }
  const notes: OldNote[] = [];
  // Code-unit order: a note keeps its place among notes for the same text.
  for (const name of names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!NOTE_FILE.test(name) || !lstatSync(join(dir, name)).isFile()) continue;
    const bytes = readFileSync(join(dir, name));
    const text = decodeUtf8(bytes);
    // Not text any more, but somebody's work all the same: kept, never read.
    if (text === undefined) notes.push({ name, bytes, sha256: undefined, below: '', chars: bytes.length });
    else {
      const { first, below } = splitNote(text);
      const sha256 = NOTE_HEADER.exec(first)?.[1];
      const written = sha256 === undefined ? text : below;
      notes.push({ name, bytes, sha256, below: written, chars: writtenChars(written) });
    }
  }
  return notes;
}

/** A free name under `previous/`, or undefined when the very same file is already there. */
function keptName(dir: string, note: OldNote, claimed: Map<string, Buffer>): string | undefined {
  for (let n = 1; ; n += 1) {
    const name = note.sha256 === undefined ? `unknown-${n}.md` : `${note.sha256.slice(0, 12)}${n === 1 ? '' : `-${n}`}.md`;
    let existing = claimed.get(name);
    if (existing === undefined) {
      try {
        existing = readFileSync(join(dir, name));
      } catch (error) {
        if (errnoOf(error) === 'ENOENT') return name;
        // A directory has the name: the next one, then.
        if (errnoOf(error) === 'EISDIR') continue;
        throw error;
      }
    }
    if (existing.equals(note.bytes)) return undefined;
  }
}

export interface NotesPlan {
  /** `notes/<rawId>` of one source. */
  dir: string;
  /** One per chunk, in order. */
  notes: Array<{ name: string; text: string; status: 'new' | 'reused' }>;
  /** Notes with something written that belong to no chunk any more: copied to `previous/`. */
  kept: Array<{ name: string; bytes: Buffer }>;
  /** Names of the earlier layout that no note of this one takes over. */
  removed: string[];
}

/**
 * Decides what becomes of the notes already written for a source, given the chunks it is
 * laid out in now. Reads, and changes nothing.
 *
 * A note with something written whose chunk is still there, byte for byte, becomes the note
 * of that chunk, wherever the chunk has moved to. Every other chunk gets a stub.
 */
export function planNotes(contextDir: string, rawId: string, chunks: ReadonlyArray<{ index: number; sha256: string }>): NotesPlan {
  const dir = join(contextDir, NOTE_DIR, rawId);
  const old = readOldNotes(dir);
  const textOf = (note: OldNote): string => `${note.sha256}\n${note.below}`;

  const reusable = new Map<string, OldNote[]>();
  for (const note of old) {
    if (note.sha256 === undefined || note.chars < MIN_NOTE_CHARS) continue;
    const same = reusable.get(note.sha256) ?? [];
    // The same text twice is one note: an interrupted run leaves a note under two names.
    if (!same.some((other) => other.below === note.below)) same.push(note);
    reusable.set(note.sha256, same);
  }

  const taken = new Map<string, number>();
  const carried = new Set<string>();
  const notes = chunks.map((chunk): NotesPlan['notes'][number] => {
    const name = chunkFileName(chunk.index);
    const header = noteHeader(chunk.index, chunks.length, rawId, chunk.sha256);
    const candidates = reusable.get(chunk.sha256);
    if (candidates === undefined) return { name, text: `${header}\n\n`, status: 'new' };
    // Chunks with the same text take one note each while there are enough, then share the last.
    const used = taken.get(chunk.sha256) ?? 0;
    const note = candidates[Math.min(used, candidates.length - 1)]!;
    taken.set(chunk.sha256, used + 1);
    carried.add(textOf(note));
    return { name, text: `${header}\n${note.below}`, status: 'reused' };
  });

  const kept: NotesPlan['kept'] = [];
  const claimed = new Map<string, Buffer>();
  for (const note of old) {
    // An untouched stub is nobody's work. Anything else is, however little it says.
    if (note.chars === 0 || carried.has(textOf(note))) continue;
    carried.add(textOf(note));
    const name = keptName(join(dir, KEPT_DIR), note, claimed);
    if (name === undefined) continue;
    claimed.set(name, note.bytes);
    kept.push({ name, bytes: note.bytes });
  }

  const replaced = new Set(notes.flatMap((note) => [note.name, `${note.name}${STAGED}`]));
  return { dir, notes, kept, removed: old.map((note) => note.name).filter((name) => !replaced.has(name)) };
}

/**
 * Carries a plan out. What somebody wrote is on disk under one name or another at every
 * step: a note is written beside its final name first and moved over it second, and only
 * then do the names of the earlier layout go. A run that dies in between leaves `.new`
 * files, which the next run reads like any other note.
 */
export function writeNotes(plan: NotesPlan): void {
  mkdirSync(plan.dir, { recursive: true });
  if (plan.kept.length > 0) mkdirSync(join(plan.dir, KEPT_DIR), { recursive: true });
  for (const note of plan.kept) writeFileSync(join(plan.dir, KEPT_DIR, note.name), note.bytes);
  for (const note of plan.notes) writeFileSync(join(plan.dir, `${note.name}${STAGED}`), note.text, 'utf8');
  for (const note of plan.notes) renameSync(join(plan.dir, `${note.name}${STAGED}`), join(plan.dir, note.name));
  for (const name of plan.removed) rmSync(join(plan.dir, name), { force: true });
}

// ---- Checking that every chunk has been written about ----

export type NoteState = 'ok' | 'missing' | 'empty' | 'stale';

export interface ChunkNote {
  index: number;
  /** Relative to the context directory, with forward slashes. */
  note: string;
  status: NoteState;
}

export interface SourceNotes {
  rawId: string;
  path: string;
  rev: number;
  chunks: ChunkNote[];
}

function noteState(file: string, header: string): NoteState {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return 'missing';
    throw new CliError('file_error', `cannot read ${file}: ${reasonOf(error)}`);
  }
  const text = decodeUtf8(bytes);
  if (text === undefined) return 'stale';
  const { first, below } = splitNote(text);
  if (first !== header) return 'stale';
  return writtenChars(below) < MIN_NOTE_CHARS ? 'empty' : 'ok';
}

/**
 * The state of every chunk note of every source laid out in chunks; sources read whole are
 * left out.
 *
 *   missing  there is no note file
 *   stale    its first line is not the one the CLI wrote for this chunk
 *   empty    fewer than `MIN_NOTE_CHARS` characters are written under that line
 */
export function checkNotes(contextDir: string, index: ContextIndex): SourceNotes[] {
  const sources: SourceNotes[] = [];
  for (const raw of index.raws) {
    const chunks = raw.chunks;
    if (raw.mode !== 'chunked' || chunks === undefined) continue;
    sources.push({
      rawId: raw.rawId,
      path: raw.path,
      rev: raw.rev,
      chunks: chunks.map((chunk) => {
        const note = noteFile(raw.rawId, chunk.index);
        const header = noteHeader(chunk.index, chunks.length, raw.rawId, chunk.sha256);
        return { index: chunk.index, note, status: noteState(join(contextDir, ...note.split('/')), header) };
      }),
    });
  }
  return sources;
}

export interface NoteProblem {
  rawId: string;
  path: string;
  /** Number of the chunk, counted from 1. */
  chunk: number;
  /** The note file, relative to the context directory, with forward slashes. */
  file: string;
  status: Exclude<NoteState, 'ok'>;
  message: string;
}

/** Every note that is not written, with what to do about it. */
export function noteProblems(index: ContextIndex, sources: readonly SourceNotes[]): NoteProblem[] {
  const problems: NoteProblem[] = [];
  for (const source of sources) {
    const laidOut = index.raws.find((raw) => raw.rawId === source.rawId)?.chunks ?? [];
    for (const chunk of source.chunks) {
      if (chunk.status === 'ok') continue;
      const entry = laidOut.find((candidate) => candidate.index === chunk.index);
      const message =
        chunk.status === 'missing'
          ? 'is missing. Fetch the context again into the same directory with --force: that writes it again and keeps the notes already written'
          : chunk.status === 'empty'
            ? `has no notes yet. Read ${entry?.file ?? `chunk ${chunk.index}`} and write what it says under the first line`
            : 'does not start with the line the CLI wrote for this chunk. Put that line back as the first line, unchanged, with the notes under it' +
              (entry === undefined ? '' : `: ${noteHeader(chunk.index, laidOut.length, source.rawId, entry.sha256)}`);
      problems.push({ rawId: source.rawId, path: source.path, chunk: chunk.index, file: chunk.note, status: chunk.status, message });
    }
  }
  return problems;
}
