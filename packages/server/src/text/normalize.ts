import { createHash } from 'node:crypto';

import { normalizeBody } from '@llmwiki/contracts';

import { ApiError } from '../errors.ts';

export const MAX_PATH_LENGTH = 512;
export const MAX_TITLE_LENGTH = 200;

export { normalizeBody };

export function contentHash(normalizedBody: string): string {
  return createHash('sha256').update(normalizedBody, 'utf8').digest('hex');
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

/**
 * Validates and canonicalises the logical path of a source inside a space.
 *
 * Slashes are unified, the text is NFC-normalised and case is preserved. Absolute paths,
 * empty paths and anything that climbs out of the root are rejected rather than repaired:
 * a path that needed repairing is more likely a client bug than a user's intent.
 */
export function normalizeRawPath(input: unknown): string {
  if (typeof input !== 'string') throw new ApiError('invalid_request', '"path" must be a string');
  const unified = input.replace(/\\/g, '/').normalize('NFC');
  if (CONTROL_CHARACTER.test(unified)) throw new ApiError('invalid_request', 'The path contains control characters');
  if (unified.startsWith('/') || WINDOWS_DRIVE.test(unified)) {
    throw new ApiError('invalid_request', 'The path must be relative to the import root, not absolute');
  }

  const segments: string[] = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') throw new ApiError('invalid_request', 'The path must not contain ".." segments');
    segments.push(segment);
  }
  if (segments.length === 0) throw new ApiError('invalid_request', 'The path must not be empty');

  const path = segments.join('/');
  if (path.length > MAX_PATH_LENGTH) {
    throw new ApiError('invalid_request', `The path must be at most ${MAX_PATH_LENGTH} characters`);
  }
  return path;
}

/** Text with compatibility forms folded and case removed: the basis for every comparison. */
export function foldText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/**
 * Key for "is this the same name?" comparisons of titles, aliases and slugs:
 * folded, with all whitespace removed.
 */
export function nameKey(text: string): string {
  return foldText(text).replace(/\s+/gu, '');
}

function clampTitle(title: string): string {
  const collapsed = title.replace(/\s+/gu, ' ').trim();
  return collapsed.length > MAX_TITLE_LENGTH ? collapsed.slice(0, MAX_TITLE_LENGTH).trimEnd() : collapsed;
}

/** File name without directories and without its last extension. */
export function fileStem(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export interface FrontMatterSplit {
  /** Text between the `---` fences, or null when the document has no front matter. */
  frontMatter: string | null;
  /** The document without its front matter. */
  content: string;
}

/** Splits a leading YAML front matter block (`---` … `---`) from the document. */
export function splitFrontMatter(body: string): FrontMatterSplit {
  if (!body.startsWith('---\n')) return { frontMatter: null, content: body };
  const lines = body.split('\n');
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!.trimEnd();
    if (line === '---' || line === '...') {
      return {
        frontMatter: lines.slice(1, index).join('\n'),
        content: lines.slice(index + 1).join('\n'),
      };
    }
  }
  return { frontMatter: null, content: body };
}

/** Reads a top-level `title:` scalar. Deliberately not a YAML parser: nothing else is needed. */
function frontMatterTitle(frontMatter: string): string | undefined {
  for (const line of frontMatter.split('\n')) {
    const match = /^title\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[1]!.trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) {
      value = quoted[2]!;
    } else {
      // An unquoted scalar ends at a trailing comment.
      value = value.replace(/\s+#.*$/, '');
    }
    if (value !== '' && !/^[|>]/.test(value)) return value;
  }
  return undefined;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX_H1 = /^ {0,3}#(?!#)\s+(.+?)(?:\s+#+)?\s*$/;

function firstLevelOneHeading(content: string): string | undefined {
  let fence: string | undefined;
  for (const line of content.split('\n')) {
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === undefined) fence = marker[0]!;
      else if (marker[0] === fence) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const heading = ATX_H1.exec(line);
    if (heading) return heading[1]!;
  }
  return undefined;
}

/**
 * Title of a source, in order of preference: front matter `title`, the first level-one
 * heading outside code blocks, then the file name without its extension.
 */
export function extractTitle(normalizedBody: string, path: string): string {
  const { frontMatter, content } = splitFrontMatter(normalizedBody);
  const candidates = [
    frontMatter === null ? undefined : frontMatterTitle(frontMatter),
    firstLevelOneHeading(content),
    fileStem(path),
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const title = clampTitle(candidate);
    if (title !== '') return title;
  }
  return clampTitle(path);
}

export const MAX_SLUG_LENGTH = 120;

const HAN = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
const SPACE_BETWEEN_CJK = new RegExp(`(?<=[${HAN}])\\s+(?=[${HAN}])`, 'gu');
// Characters that would break `[[slug]]` or `[[slug|label]]` links.
const LINK_UNSAFE = /[[\]|#\u0000-\u001f\u007f]+/gu;

/**
 * Canonical form of a wiki slug. Two titles that normalise to the same slug are the same
 * entry, so the form is deliberately forgiving: compatibility characters are folded, Latin
 * letters are lower-cased, whitespace between CJK characters disappears, and any other run
 * of whitespace becomes a single hyphen. Returns an empty string when nothing usable is left.
 */
export function normalizeSlug(text: string): string {
  return text
    .normalize('NFKC')
    .replace(LINK_UNSAFE, ' ')
    .trim()
    .replace(SPACE_BETWEEN_CJK, '')
    .replace(/\s+/gu, '-')
    .toLowerCase()
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Slugs of this shape are handed out by the server when an entry's revisions are purged. */
export function isReservedSlug(slug: string): boolean {
  return /^purged-w_[0-9a-z]{16}$/.test(slug);
}
