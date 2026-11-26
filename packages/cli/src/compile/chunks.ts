/**
 * Laying a long source out for reading in parts: an estimate of how long it is, and a cut
 * into consecutive chunks that follows the structure of the Markdown where it can.
 *
 * Nothing here reads the disk, and nothing depends on the locale or the Unicode tables of
 * the running Node: the same source is cut the same way everywhere. A note written for a
 * chunk is found again by the checksum of that chunk, so a cut that moved between two
 * machines would throw notes away.
 */
import { sha256Hex } from '../files.ts';

/**
 * Starts every line the CLI adds to a chunk file or a note file, and labels the checksum in
 * it. The server refuses entry bodies that contain either, so a header copied into a draft
 * is caught.
 */
export const CHUNK_MARKER = '<!-- llmwiki-source-chunk';
export const CHECKSUM_LABEL = 'source_chunk_sha256:';

/** A final chunk smaller than this share of the target is joined to the one before it… */
const SMALL_TAIL = 0.1;
/** …when the two together stay within this multiple of the target. */
const MAX_OVERSHOOT = 1.25;

const MAX_TITLE_CHARS = 120;

// Han, Hiragana, Katakana and Hangul as fixed ranges. `\p{Script=…}` would follow the Unicode
// version of the running Node, and with it the cut.
const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x11ff], // Hangul Jamo
  [0x2e80, 0x2fdf], // Han radicals
  [0x3005, 0x3007], // 々 〆 〇
  [0x3040, 0x30ff], // Hiragana, Katakana
  [0x3130, 0x318f], // Hangul compatibility Jamo
  [0x31f0, 0x31ff], // Katakana phonetic extensions
  [0x3400, 0x4dbf], // Han extension A
  [0x4e00, 0x9fff], // Han
  [0xa960, 0xa97f], // Hangul Jamo extended A
  [0xac00, 0xd7ff], // Hangul syllables, Jamo extended B
  [0xf900, 0xfaff], // Han compatibility
  [0xff66, 0xff9f], // half-width Katakana
  [0x20000, 0x323af], // Han extensions B to H
];

function isCjk(code: number): boolean {
  if (code < 0x1100) return false;
  for (const [first, last] of CJK_RANGES) {
    if (code <= last) return code >= first;
  }
  return false;
}

/** Code points of a stretch of text, by how they are counted. Sizes add up; token counts do not. */
interface Size {
  cjk: number;
  other: number;
}

function sizeOf(text: string, start: number, end: number): Size {
  let cjk = 0;
  let other = 0;
  for (let at = start; at < end; ) {
    const code = text.codePointAt(at)!;
    if (isCjk(code)) cjk += 1;
    else other += 1;
    at += code > 0xffff ? 2 : 1;
  }
  return { cjk, other };
}

function tokens(size: Size): number {
  return size.cjk + Math.ceil(size.other / 4);
}

function plus(a: Size, b: Size): Size {
  return { cjk: a.cjk + b.cjk, other: a.other + b.other };
}

/**
 * Roughly how many tokens a model spends on `text`: one per CJK character (Han, Hiragana,
 * Katakana, Hangul) and one per four of all other code points, white space included.
 *
 * An estimate, used only to decide how a source is laid out for reading. No tokenizer agrees
 * with it exactly, and nothing is billed or limited by it.
 */
export function estimateTokens(text: string): number {
  return tokens(sizeOf(text, 0, text.length));
}

interface Line {
  start: number;
  /** Past the line break, when there is one. */
  end: number;
  size: Size;
  /** Nothing but white space, outside fenced code. */
  blank: boolean;
  /** The title, when this is a heading outside fenced code. */
  heading: string | undefined;
  /** Titles of the headings this line is under, outermost first. For a heading: of its parents. */
  path: readonly string[];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_START = /^ {0,3}(#{1,6})[ \t]/;

/** Read by hand past the `#`s: a pattern with two open ends takes quadratic time on a line of spaces. */
function headingOf(text: string): { level: number; title: string } | undefined {
  const start = HEADING_START.exec(text);
  if (!start) return undefined;
  let title = text.slice(start[0].length).trim();
  if (title === '') return undefined;
  // `## Title ##` is the same heading as `## Title`.
  let end = title.length;
  while (end > 0 && title[end - 1] === '#') end -= 1;
  if (end > 0 && end < title.length && /[ \t]/.test(title[end - 1]!)) title = title.slice(0, end).trimEnd();
  const characters = Array.from(title.replace(/\s+/g, ' '));
  return {
    level: start[1]!.length,
    title: characters.length > MAX_TITLE_CHARS ? `${characters.slice(0, MAX_TITLE_CHARS).join('')}…` : characters.join(''),
  };
}

function scanLines(body: string): Line[] {
  const lines: Line[] = [];
  const open: Array<{ level: number; title: string }> = [];
  let path: readonly string[] = [];
  /** The marker that opened the code block being read. */
  let fence: string | undefined;

  for (let start = 0; start < body.length; ) {
    const lineBreak = body.indexOf('\n', start);
    const end = lineBreak === -1 ? body.length : lineBreak + 1;
    const text = body.slice(start, lineBreak === -1 ? body.length : lineBreak);
    let blank = false;
    let heading: string | undefined;
    let above = path;

    const marker = FENCE.exec(text.endsWith('\r') ? text.slice(0, -1) : text);
    if (fence !== undefined) {
      // Closed by the same character, at least as many times, and nothing else on the line.
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && marker[2]!.trim() === '') fence = undefined;
    } else if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      // A backtick fence cannot have backticks after it: that is inline code.
      fence = marker[1]!;
    } else if (text.trim() === '') {
      blank = true;
    } else {
      const found = headingOf(text);
      if (found) {
        while (open.length > 0 && open[open.length - 1]!.level >= found.level) open.pop();
        above = open.map((entry) => entry.title);
        heading = found.title;
        open.push(found);
        path = [...above, heading];
      }
    }
    lines.push({ start, end, size: sizeOf(body, start, end), blank, heading, path: above });
    start = end;
  }
  return lines;
}

/** A stretch of the body that is never cut: what the chunks are packed from. */
interface Piece {
  start: number;
  end: number;
  size: Size;
}

/** Where a cut may fall, from the most to the least welcome. Below `LINES` comes a cut by code points. */
const SECTIONS = 0;
const PARAGRAPHS = 1;
const LINES = 2;

interface Span {
  /** Line numbers, `to` excluded. */
  from: number;
  to: number;
  size: Size;
  /** Holds headings and blank lines only. */
  bare: boolean;
}

/** Lines `from`…`to` as the units of one level. */
function spansOf(lines: readonly Line[], from: number, to: number, level: number, target: number): Span[] {
  const spans: Span[] = [];
  for (let at = from; at < to; at += 1) {
    const line = lines[at]!;
    const bare = line.blank || line.heading !== undefined;
    const last = spans[spans.length - 1];
    const starts =
      last === undefined ||
      (level === SECTIONS ? line.heading !== undefined : level === PARAGRAPHS ? lines[at - 1]!.blank && !line.blank : true);
    if (starts) spans.push({ from: at, to: at + 1, size: line.size, bare });
    else {
      last.to = at + 1;
      last.size = plus(last.size, line.size);
      last.bare &&= bare;
    }
  }
  // A heading stays with what it introduces, where the two fit into one chunk.
  const joined: Span[] = [];
  for (const span of spans) {
    const last = joined[joined.length - 1];
    if (last?.bare && tokens(plus(last.size, span.size)) <= target) {
      last.to = span.to;
      last.size = plus(last.size, span.size);
      last.bare = span.bare;
    } else joined.push(span);
  }
  return joined;
}

/** One line that alone exceeds the target, cut between code points. */
function slicesOf(body: string, line: Line, target: number): Piece[] {
  const pieces: Piece[] = [];
  let start = line.start;
  let size: Size = { cjk: 0, other: 0 };
  for (let at = line.start; at < line.end; ) {
    const code = body.codePointAt(at)!;
    const one: Size = isCjk(code) ? { cjk: 1, other: 0 } : { cjk: 0, other: 1 };
    if (at > start && tokens(plus(size, one)) > target) {
      pieces.push({ start, end: at, size });
      start = at;
      size = one;
    } else size = plus(size, one);
    // Two code units of one character are never separated.
    at += code > 0xffff ? 2 : 1;
  }
  pieces.push({ start, end: line.end, size });
  return pieces;
}

function cut(body: string, lines: readonly Line[], targetTokens: number): Piece[] {
  const target = targetTokens >= 1 ? targetTokens : 1;

  const units: Piece[] = [];
  const split = (from: number, to: number, level: number): void => {
    for (const span of spansOf(lines, from, to, level, target)) {
      if (tokens(span.size) <= target) units.push({ start: lines[span.from]!.start, end: lines[span.to - 1]!.end, size: span.size });
      else if (level < LINES) split(span.from, span.to, level + 1);
      else units.push(...slicesOf(body, lines[span.from]!, target));
    }
  };
  split(0, lines.length, SECTIONS);

  const chunks: Piece[] = [];
  for (const unit of units) {
    const last = chunks[chunks.length - 1];
    if (last !== undefined && tokens(plus(last.size, unit.size)) <= target) {
      last.end = unit.end;
      last.size = plus(last.size, unit.size);
    } else chunks.push({ ...unit });
  }

  const tail = chunks[chunks.length - 1];
  const before = chunks[chunks.length - 2];
  if (tail !== undefined && before !== undefined && tokens(tail.size) < target * SMALL_TAIL) {
    const both = plus(before.size, tail.size);
    if (tokens(both) <= target * MAX_OVERSHOOT) {
      before.end = tail.end;
      before.size = both;
      chunks.pop();
    }
  }
  return chunks;
}

/**
 * Cuts `body` into consecutive chunks of about `targetTokens` estimated tokens. Joined in
 * order, the chunks are exactly `body`: nothing is added, dropped or normalised.
 *
 * A cut falls, in this order of preference: before a heading; where one section alone is too
 * long, after the blank lines that end a paragraph; where one paragraph or code block alone
 * is too long, after a line; where one line alone is too long, between code points. Headings
 * and blank lines inside fenced code are code. Units are packed while the chunk stays within
 * the target, so no chunk exceeds it, except the last, which takes in a remainder too small
 * to stand alone.
 */
export function splitIntoChunks(body: string, targetTokens: number): string[] {
  return cut(body, scanLines(body), targetTokens).map((piece) => body.slice(piece.start, piece.end));
}

export interface SourceChunk {
  /** Counted from 1. */
  index: number;
  text: string;
  /** Of the UTF-8 bytes of `text`. */
  sha256: string;
  estimatedTokens: number;
  /** First and last line of the chunk in the whole source, counted from 1. */
  lines: [number, number];
  /** Titles of the headings the chunk starts under, outermost first. A heading it starts with is not one of them. */
  headingPath: string[];
  sections: Array<{ line: number; title: string }>;
}

/** `splitIntoChunks`, with what a reader needs to place each chunk in the source. */
export function chunkSource(body: string, targetTokens: number): SourceChunk[] {
  const lines = scanLines(body);
  let at = 0;
  return cut(body, lines, targetTokens).map((piece, position) => {
    while (lines[at]!.end <= piece.start) at += 1;
    const first = lines[at]!;
    const firstLine = at + 1;
    // A chunk that starts inside a heading line too long for one chunk is under that heading.
    const headingPath = piece.start > first.start && first.heading !== undefined ? [...first.path, first.heading] : [...first.path];
    while (lines[at]!.end < piece.end) at += 1;
    const text = body.slice(piece.start, piece.end);
    const sections = [];
    for (let line = firstLine - 1; line <= at; line += 1) {
      const heading = lines[line]!;
      if (heading.start >= piece.start && heading.heading !== undefined) sections.push({ line: line + 1, title: heading.heading });
    }
    return { index: position + 1, sections, text, sha256: sha256Hex(text), estimatedTokens: tokens(piece.size), lines: [firstLine, at + 1], headingPath };
  });
}
