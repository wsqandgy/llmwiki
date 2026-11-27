/**
 * Chooses what to show of a matching document, and measures how much of the query that
 * passage really covers. Excerpts are cut from the original Markdown when a query runs;
 * nothing is pre-chunked at import time.
 */
import { parseBlocks, type Block } from '../text/markdown.ts';
import { foldText, nameKey } from '../text/normalize.ts';
import { isCjkToken, scriptRuns, tokenize } from '../text/tokenize.ts';

/** Share of a query that a field, a passage or a clause has to contain to count as covering it. */
export const MIN_MATCH_RATIO = 0.6;

/**
 * English words that shape a question without saying what it is about. They are left out of
 * the coverage requirement: counting "what", "is", "for" and "the" would demand that the
 * answer repeat the question's grammar. A closed list on purpose; anything that might be a
 * topic word is not on it.
 */
const FUNCTION_WORDS = new Set(
  (
    'a an the is are was were be been am do does did of to in on at for with by from as and or but if ' +
    'it its this that these those i my me we our us you your he she they them their ' +
    'what which who whom whose when where why how can could should would will shall may might must ' +
    'have has had there here about any some'
  ).split(' '),
);

/** A clause shorter than this (two words, or four CJK characters) is too small to stand for the question. */
const MIN_CLAUSE_WEIGHT = 4;

/**
 * A passage that covers one part of a question must still contain this share of the whole
 * question. Without the floor, the generic half of an unanswerable question ("…, and how
 * many days ahead must I apply") would be "answered" by any passage about applying ahead.
 */
const PART_FLOOR_RATIO = 0.4;

// Where one question ends and the next begins. A full stop only counts before whitespace, so
// "Node.js" and "v1.2" stay whole.
const CLAUSE_BREAK = /[，；。！？、;!?,]+|\.(?=\s|$)|\s+(?:and|or)\s+|以及|并且|还有/giu;

interface Unit {
  token: string;
  /** A CJK character counts 1 and a word 2, since a word carries about as much as a two-character term. */
  weight: number;
  /**
   * For a CJK character inside a longer run: the character pairs it belongs to. Finding one
   * of them shows that the word around the character is present, not merely the character.
   * Empty for words and for a character standing alone, where the token itself is the evidence.
   */
  pairs: readonly string[];
}

interface Clause {
  /** Range of `units` this clause spans. */
  from: number;
  to: number;
  required: number;
}

export interface QueryTerms {
  /**
   * Distinct tokens that say what the query is about: CJK character pairs and content words.
   * They decide which passage of a document is shown.
   */
  tokens: readonly string[];
  /** The whole query, folded and with whitespace removed. Empty when shorter than two characters. */
  phrase: string;
  /** What a passage has to contain: one unit per CJK character and one per content word. */
  units: readonly Unit[];
  /** Weight of units a passage must contain to cover the query as a whole. */
  required: number;
  /** Weight a passage must contain of the whole query when it covers only one part of it. */
  partFloor: number;
  /**
   * When the query asks several things ("what is the deposit, and when is the cut-off"),
   * each part that is substantial enough may be covered on its own. A document often
   * answers the parts in different sections, and no single passage holds enough of the
   * whole question. A part is only covered by words: CJK characters count towards it when
   * they are found as part of a pair. Scattered single characters are enough to pass the
   * whole-question test, where many of them are needed, but not this shortcut.
   */
  clauses: readonly Clause[];
}

function unitsOf(text: string, keepFunctionWords: boolean): Unit[] {
  const units: Unit[] = [];
  for (const run of scriptRuns(text)) {
    if (isCjkToken(run)) {
      const characters = Array.from(run);
      characters.forEach((character, index) => {
        const pairs: string[] = [];
        if (index > 0) pairs.push(characters[index - 1]! + character);
        if (index + 1 < characters.length) pairs.push(character + characters[index + 1]!);
        units.push({ token: character, weight: 1, pairs });
      });
    } else if (keepFunctionWords || !FUNCTION_WORDS.has(run)) {
      units.push({ token: run, weight: 2, pairs: [] });
    }
  }
  return units;
}

const weightOf = (units: readonly Unit[]): number => units.reduce((sum, unit) => sum + unit.weight, 0);

export function buildQueryTerms(normalizedQuery: string): QueryTerms {
  const parts = normalizedQuery.split(CLAUSE_BREAK).filter((part) => part.trim() !== '');
  let perClause = parts.map((part) => unitsOf(part, false));
  // A query made only of function words ("what is it") still has to be matched by something.
  if (perClause.every((units) => units.length === 0)) perClause = parts.map((part) => unitsOf(part, true));

  const units: Unit[] = [];
  const clauses: Clause[] = [];
  const substantial = perClause.filter((clause) => clause.length > 0).length >= 2;
  for (const clause of perClause) {
    const from = units.length;
    units.push(...clause);
    const weight = weightOf(clause);
    if (substantial && weight >= MIN_CLAUSE_WEIGHT) {
      clauses.push({ from, to: units.length, required: Math.max(2, Math.floor(weight * MIN_MATCH_RATIO)) });
    }
  }

  const key = nameKey(normalizedQuery);
  const ranking = [...new Set(tokenize(normalizedQuery).ranking)];
  const specific = ranking.filter((token) => isCjkToken(token) || !FUNCTION_WORDS.has(token));
  return {
    tokens: specific.length > 0 ? specific : ranking,
    phrase: Array.from(key).length >= 2 ? key : '',
    units,
    required: Math.max(1, Math.floor(weightOf(units) * MIN_MATCH_RATIO)),
    partFloor: Math.ceil(weightOf(units) * PART_FLOOR_RATIO),
    clauses,
  };
}

/**
 * The terms of a query written as separate words rather than as one sentence: at least two,
 * divided by white space, with no clause boundary among them. Function words are not terms.
 * Empty for every other query.
 */
export function keywordTerms(normalizedQuery: string): string[] {
  const parts = normalizedQuery.split(CLAUSE_BREAK).filter((part) => part.trim() !== '');
  if (parts.length !== 1) return [];
  const terms = parts[0]!
    .trim()
    .split(/\s+/u)
    .filter((chunk) => unitsOf(chunk, false).length > 0);
  return terms.length >= 2 ? terms : [];
}

/** A text prepared for coverage checks. */
interface Scope {
  folded: string;
  /** Whole words and lone characters of the text, built only when a unit needs them. */
  words: Set<string> | undefined;
}

function scopeOf(text: string): Scope {
  return { folded: foldText(text), words: undefined };
}

function contains(scope: Scope, token: string): boolean {
  // CJK characters and pairs are found by substring: the tokenizer never joins them across
  // punctuation either. Words must match whole, so "api" is not found in "capital".
  if (isCjkToken(token)) return scope.folded.includes(token);
  scope.words ??= new Set(tokenize(scope.folded).unigrams);
  return scope.words.has(token);
}

function coverage(scope: Scope, terms: QueryTerms): boolean[] {
  return terms.units.map((unit) => contains(scope, unit.token));
}

/** Like `coverage`, but a CJK character inside a run only counts when one of its pairs is found. */
function wordCoverage(scope: Scope, terms: QueryTerms): boolean[] {
  return terms.units.map((unit) =>
    unit.pairs.length === 0 ? contains(scope, unit.token) : unit.pairs.some((pair) => scope.folded.includes(pair)),
  );
}

/** How many of the query's telling tokens a text contains. */
function countHits(scope: Scope, terms: QueryTerms): number {
  let hits = 0;
  for (const token of terms.tokens) if (contains(scope, token)) hits += 1;
  return hits;
}

const count = (flags: readonly boolean[]): number => flags.filter(Boolean).length;

function coveredWeight(terms: QueryTerms, flags: readonly boolean[], from = 0, to = terms.units.length): number {
  let weight = 0;
  for (let index = from; index < to; index += 1) if (flags[index]) weight += terms.units[index]!.weight;
  return weight;
}

/**
 * Whether the units flagged as present cover the query as a whole, or one of its parts.
 * Both arrays have one entry per unit of `terms.units`: `flags` says the unit occurs,
 * `wordFlags` that it occurs as part of a word. A caller that cannot tell the difference
 * passes `flags` twice, which makes the test more lenient, never stricter.
 */
export function isSufficient(terms: QueryTerms, flags: readonly boolean[], wordFlags: readonly boolean[] = flags): boolean {
  const whole = coveredWeight(terms, flags);
  if (whole >= terms.required) return true;
  if (whole < terms.partFloor) return false;
  return terms.clauses.some((clause) => coveredWeight(terms, wordFlags, clause.from, clause.to) >= clause.required);
}

export interface Excerpt {
  /** Headings enclosing the excerpt, outermost first, so a reader knows where it sits. */
  headingPath: string[];
  text: string;
}

export interface Passage {
  excerpt: Excerpt;
  /**
   * True when one passage of the document, together with its headings and the given context,
   * contains enough of the query (or of one of its parts) to be worth showing.
   */
  sufficient: boolean;
}

export const EXCERPT_MAX_CHARS = 480;
const MAX_TABLE_ROWS = 8;

function hasPhrase(folded: string, terms: QueryTerms): boolean {
  return terms.phrase !== '' && folded.replace(/\s+/gu, '').includes(terms.phrase);
}

/** Slices by UTF-16 offsets without splitting a surrogate pair. */
function safeSlice(text: string, start: number, end: number): string {
  let from = Math.max(0, start);
  let to = Math.min(text.length, end);
  const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
  const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
  if (from > 0 && isLow(text.charCodeAt(from))) from += 1;
  if (to < text.length && to > 0 && isHigh(text.charCodeAt(to - 1))) to -= 1;
  return text.slice(from, to);
}

function firstHitOffset(text: string, terms: QueryTerms): number {
  const lower = text.toLowerCase();
  let earliest = -1;
  for (const token of terms.tokens) {
    const at = lower.indexOf(token);
    if (at >= 0 && (earliest < 0 || at < earliest)) earliest = at;
  }
  return earliest;
}

const SENTENCE_END = /[。！？!?\n]|\.\s/gu;

/** A window of about `maxChars` around the first hit, widened to sentence boundaries where one is near. */
function windowAround(text: string, terms: QueryTerms, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const hit = Math.max(0, firstHitOffset(text, terms));
  let start = Math.max(0, hit - Math.floor(maxChars / 3));
  if (start > 0) {
    // Prefer to begin right after the closest sentence end before the hit.
    let boundary = -1;
    for (const match of text.slice(start, hit).matchAll(SENTENCE_END)) boundary = match.index + match[0].length;
    if (boundary >= 0) start += boundary;
  }
  let end = Math.min(text.length, start + maxChars);
  if (end < text.length) {
    let boundary = -1;
    const tail = text.slice(start + Math.floor(maxChars * 0.6), end);
    for (const match of tail.matchAll(SENTENCE_END)) boundary = match.index + match[0].length;
    if (boundary >= 0) end = start + Math.floor(maxChars * 0.6) + boundary;
  }
  const body = safeSlice(text, start, end).trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

/** Header, delimiter and the rows that match; a number without its column header means nothing. */
function renderTable(block: Block, terms: QueryTerms, maxChars: number): string {
  const [header, delimiter, ...rows] = block.lines;
  const scored = rows.map((row, index) => ({ row, index, hits: countHits(scopeOf(row), terms) }));
  const best = Math.max(0, ...scored.map((entry) => entry.hits));
  // Rows that share only a common word with the query (the column's subject, say) would
  // bury the row that was asked for, so keep the rows that match about as well as the best.
  const compareColumns = /分别|各自|对比|比较|区别|差异/u.test(terms.phrase) && countHits(scopeOf(header!), terms) > best;
  const candidates =
    compareColumns ? scored :
    best === 0
      ? scored.slice(0, 3)
      : scored.filter((entry) => entry.hits >= Math.ceil(best / 2)).sort((a, b) => b.hits - a.hits || a.index - b.index);

  const kept: typeof scored = [];
  let used = header!.length + delimiter!.length;
  for (const entry of candidates.slice(0, MAX_TABLE_ROWS)) {
    if (kept.length > 0 && used + entry.row.length > maxChars) break;
    kept.push(entry);
    used += entry.row.length;
  }
  kept.sort((a, b) => a.index - b.index);
  return [header, delimiter, ...kept.map((entry) => entry.row)].join('\n');
}

/** Whole lines only, with the fence closed again: half a line of code is worse than none. */
function renderCode(block: Block, terms: QueryTerms, maxChars: number): string {
  const whole = block.lines.join('\n');
  if (whole.length <= maxChars * 2) return whole;
  const opening = block.lines[0]!;
  const closing = opening.trim().replace(/^(`+|~+).*$/, '$1');
  const inner = block.lines.slice(1, -1);
  let first = inner.findIndex((line) => countHits(scopeOf(line), terms) > 0);
  if (first < 0) first = 0;
  first = Math.max(0, first - 2);
  const kept: string[] = [];
  let used = 0;
  for (const line of inner.slice(first)) {
    if (kept.length > 0 && used + line.length > maxChars) break;
    kept.push(line);
    used += line.length + 1;
  }
  return [opening, ...kept, closing].join('\n');
}

function renderBlock(block: Block, terms: QueryTerms, maxChars: number): string {
  if (block.kind === 'table') return renderTable(block, terms, maxChars);
  if (block.kind === 'code') return renderCode(block, terms, maxChars);
  return windowAround(block.lines.join('\n'), terms, maxChars);
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((title, index) => title === b[index]);
}

/**
 * The block of a document that covers most of the query, with as much of what follows it in
 * the same section as fits. Falls back to the opening of the document when nothing matches.
 *
 * `context` is text that belongs to the whole document and is visible next to any excerpt:
 * its title, and for wiki entries the aliases and summary. A question that names the
 * document in its title and asks about a detail in one section is covered by both together.
 */
export function selectPassage(
  markdown: string,
  terms: QueryTerms,
  context = '',
  maxChars: number = EXCERPT_MAX_CHARS,
): Passage {
  const fromContext = coverage(scopeOf(context), terms);
  const blocks = parseBlocks(markdown, /分别|各自|对比|比较|区别|差异/u.test(terms.phrase));
  const content = blocks.filter((block) => block.kind !== 'heading');
  if (content.length === 0) {
    const titles = blocks.map((block) => block.title ?? '').join('\n');
    const fromTitles = coverage(scopeOf(titles), terms);
    const titleScope = scopeOf(`${context}\n${titles}`);
    return {
      excerpt: { headingPath: [], text: blocks[0]?.title ?? '' },
      sufficient: isSufficient(
        terms,
        fromContext.map((covered, index) => covered || fromTitles[index]!),
        wordCoverage(titleScope, terms),
      ),
    };
  }

  const headingScopes = new Map<string, Scope>();
  const headingScope = (path: readonly string[]): Scope => {
    const key = path.join('\u0000');
    let scope = headingScopes.get(key);
    if (!scope) headingScopes.set(key, (scope = scopeOf(path.join('\n'))));
    return scope;
  };
  // Word-level evidence is only looked for when the query has parts that could use it.
  const needWords = terms.clauses.length > 0;
  const wordsInContext = needWords ? wordCoverage(scopeOf(context), terms) : [];

  // First pass: what each block contains on its own.
  const perBlock = content.map((block) => {
    const scope = scopeOf(block.lines.join('\n'));
    const headings = headingScope(block.headingPath);
    const own = coverage(scope, terms);
    // Which passage to show is decided mostly by the telling tokens it contains: character
    // pairs and content words. Counting single characters alone would favour whichever block
    // is longest. A block under a matching heading is relevant even if it never repeats the
    // heading's words, so the headings count too, at half weight.
    const ownHits = countHits(scope, terms);
    const headingHits = countHits(headings, terms);
    return {
      block,
      own,
      ownWords: needWords ? wordCoverage(scope, terms) : own,
      score: ownHits * 4 + Math.max(0, headingHits - ownHits) * 2 + count(own) + (hasPhrase(scope.folded, terms) ? 8 : 0),
    };
  });
  const headingFlags = new Map<string, { all: boolean[]; words: boolean[] }>();
  const flagsOfHeadings = (path: readonly string[]): { all: boolean[]; words: boolean[] } => {
    const key = path.join('\u0000');
    let flags = headingFlags.get(key);
    if (!flags) {
      const all = coverage(headingScope(path), terms);
      headingFlags.set(key, (flags = { all, words: needWords ? wordCoverage(headingScope(path), terms) : all }));
    }
    return flags;
  };

  // Second pass. For the part-by-part test, which asks for whole words, a block is judged
  // together with its neighbours in the same section: a table and the sentence that
  // introduces it, or a list and its lead-in, answer a question together. The
  // whole-question test counts single characters and stays within one block; widening it
  // would let unrelated passages add up to a match.
  let best = content[0]!;
  let bestScore = -1;
  let bestSufficient = false;
  perBlock.forEach((entry, position) => {
    const { block } = entry;
    const neighbours = [perBlock[position - 1], perBlock[position + 1]].filter(
      (other): other is (typeof perBlock)[number] => other !== undefined && samePath(other.block.headingPath, block.headingPath),
    );
    const headings = flagsOfHeadings(block.headingPath);
    const all = entry.own.map((flag, index) => flag || headings.all[index]! || fromContext[index]!);
    const words = needWords
      ? entry.ownWords.map(
          (flag, index) =>
            flag || headings.words[index]! || wordsInContext[index]! || neighbours.some((other) => other.ownWords[index]),
        )
      : all;
    const sufficient = isSufficient(terms, all, words);
    // Show a passage that qualifies in preference to one that merely scores well.
    if ((sufficient && !bestSufficient) || (sufficient === bestSufficient && entry.score > bestScore)) {
      best = block;
      bestScore = entry.score;
      bestSufficient = sufficient;
    }
  });

  let text = renderBlock(best, terms, maxChars);
  // A short hit (a one-line answer, a list lead-in) reads better with what follows it.
  for (let index = content.indexOf(best) + 1; index < content.length; index += 1) {
    const next = content[index]!;
    if (!samePath(next.headingPath, best.headingPath)) break;
    const addition = next.lines.join('\n');
    if (text.length + addition.length + 2 > maxChars) break;
    text = `${text}\n\n${addition}`;
  }
  return { excerpt: { headingPath: best.headingPath, text }, sufficient: bestSufficient };
}

/** The excerpt alone, for callers that do not need the coverage figure. */
export function selectExcerpt(markdown: string, terms: QueryTerms, maxChars: number = EXCERPT_MAX_CHARS): Excerpt {
  return selectPassage(markdown, terms, '', maxChars).excerpt;
}
