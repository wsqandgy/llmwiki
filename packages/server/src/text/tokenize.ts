/**
 * Deterministic tokenizer for the full-text index.
 *
 * It depends only on Unicode property tables for scripts and letters, never on ICU word
 * segmentation, so the same text yields the same tokens on every Node version. Changing
 * anything here changes what is stored in the index: bump `TOKENIZER_VERSION`, and the
 * server will demand a reindex.
 */
import { foldText } from './normalize.ts';

export const TOKENIZER_VERSION = 'cjk-bigram-1';

/** Scripts written without spaces between words: indexed as overlapping character pairs. */
const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
// A CJK character is also a letter, so the word branch must exclude it explicitly;
// otherwise "API接口" would become one token.
const RUN = new RegExp(`[${CJK}]+|(?:(?![${CJK}])[\\p{L}\\p{N}])+`, 'gu');
const CJK_START = new RegExp(`^[${CJK}]`, 'u');

export interface TokenSets {
  /**
   * Tokens that carry ranking: a pair for every two adjacent CJK characters (a lone CJK
   * character stays as it is), and whole words for everything else. No stemming.
   */
  ranking: string[];
  /**
   * One token per CJK character and per word. Used only to decide whether a field covers
   * enough of the query, and for single-character queries on head fields.
   */
  unigrams: string[];
}

export function isCjkToken(token: string): boolean {
  return CJK_START.test(token);
}

/**
 * The text folded and cut into runs: each run is either a stretch of CJK characters or one
 * word of letters and digits. Punctuation and whitespace separate runs and are dropped.
 */
export function scriptRuns(text: string): string[] {
  return Array.from(foldText(text).matchAll(RUN), (match) => match[0]);
}

export function tokenize(text: string): TokenSets {
  const ranking: string[] = [];
  const unigrams: string[] = [];
  for (const run of scriptRuns(text)) {
    if (!isCjkToken(run)) {
      ranking.push(run);
      unigrams.push(run);
      continue;
    }
    const characters = Array.from(run);
    for (const character of characters) unigrams.push(character);
    if (characters.length === 1) {
      ranking.push(characters[0]!);
      continue;
    }
    for (let index = 0; index + 1 < characters.length; index += 1) {
      ranking.push(characters[index]! + characters[index + 1]!);
    }
  }
  return { ranking, unigrams };
}

/** Space-separated tokens, the form stored in an FTS5 column. */
export function indexText(tokens: readonly string[]): string {
  return tokens.join(' ');
}

/**
 * Compact record of which unigrams a field contains, stored next to the index row.
 * Line 1 holds the distinct CJK characters with no separator; line 2 the distinct words,
 * space-separated with a leading and trailing space so a word can be found as ` word `.
 */
export function unigramSignature(unigrams: readonly string[]): string {
  const characters = new Set<string>();
  const words = new Set<string>();
  for (const token of unigrams) {
    if (isCjkToken(token)) characters.add(token);
    else words.add(token);
  }
  if (characters.size === 0 && words.size === 0) return '';
  return `${[...characters].join('')}\n ${[...words].join(' ')} `;
}

/** How many of `queryUnigrams` (duplicates counted) occur in a field with this signature. */
export function countCovered(signature: string, queryUnigrams: readonly string[]): number {
  if (signature === '') return 0;
  const split = signature.indexOf('\n');
  const characters = signature.slice(0, split);
  const words = signature.slice(split + 1);
  let covered = 0;
  for (const token of queryUnigrams) {
    if (isCjkToken(token) ? characters.includes(token) : words.includes(` ${token} `)) covered += 1;
  }
  return covered;
}

/** Like `countCovered`, for a token that may occur in any of several fields. */
export function countCoveredAny(signatures: readonly string[], queryUnigrams: readonly string[]): number {
  let covered = 0;
  for (const token of queryUnigrams) {
    if (signatures.some((signature) => countCovered(signature, [token]) === 1)) covered += 1;
  }
  return covered;
}

/** FTS5 string literal for one token. Tokens contain only letters and digits, but quote anyway. */
export function quoteToken(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}
