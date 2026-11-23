/**
 * Checks on what a submission says, as opposed to how it is shaped.
 *
 * They exist because the cheapest way to "finish" a source is to write very little: a stub,
 * a summary without the figures, an overview of the first third. Nothing here judges whether
 * an entry is good; each check only catches a draft that cannot be.
 *
 * Two kinds. Checks on a single body need nothing but the body. Coverage checks compare a
 * source marked `done` with everything the knowledge base will say about it once the
 * submission is in: the entries of this submission, and the entries already built from that
 * source in earlier rounds.
 */
import type { CompileWarning, ContentCheck, RulesConfig } from '@llmwiki/contracts';

import { ApiError } from '../errors.ts';
import { contentLength, parseBlocks } from '../text/markdown.ts';
import { splitFrontMatter } from '../text/normalize.ts';
import { tokenize } from '../text/tokenize.ts';

type Checks = RulesConfig['checks'];

const MAX_LISTED_SECTIONS = 20;

function rejected(check: ContentCheck, message: string, details: Record<string, unknown>): ApiError {
  return new ApiError('content_rejected', message, { ...details, check });
}

// ---------------------------------------------------------------------------
// One body
// ---------------------------------------------------------------------------

const LINE_PREFIX = /^\s*(?:>\s*)*(?:#{1,6}\s+)?(?:(?:[-*+]|\d{1,9}[.)])\s+)?(?:\[[ xX]\]\s+)?/u;
const WRAPPING = /^[\s*_~()（）[\]【】<>《》:：.。!！…—\-、,，;；]+|[\s*_~()（）[\]【】<>《》:：.。!！…—\-、,，;；]+$/gu;

/** The first line that holds nothing but a placeholder, with its 1-based number. */
function findPlaceholder(body: string, config: Checks['placeholders']): { term: string; line: number } | undefined {
  const terms = new Map(config.terms.map((term) => [term.normalize('NFKC').toLowerCase(), term]));
  if (terms.size === 0) return undefined;
  const lines = body.split('\n');
  // Line numbers of everything that is not prose: fenced code and tables. A table cell that
  // says "TBD" is usually a value copied from the source, not an unfinished draft.
  const skipped = new Set<number>();
  let cursor = 0;
  for (const block of parseBlocks(body)) {
    const at = lines.indexOf(block.lines[0]!, cursor);
    if (at === -1) continue;
    cursor = at + block.lines.length;
    if ((block.kind === 'code' && config.skipCode) || block.kind === 'table') {
      for (let line = at; line < cursor; line += 1) skipped.add(line);
    }
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (skipped.has(index)) continue;
    let text = lines[index]!.normalize('NFKC');
    if (config.skipCode) text = text.replace(/`+[^`\n]*`+/g, ' ');
    if (config.standaloneOnly) {
      const bare = text.replace(LINE_PREFIX, '').replace(WRAPPING, '').toLowerCase();
      const term = terms.get(bare);
      if (term !== undefined) return { term, line: index + 1 };
    } else {
      const lower = text.toLowerCase();
      for (const [key, term] of terms) if (lower.includes(key)) return { term, line: index + 1 };
    }
  }
  return undefined;
}

/** Checks that need only the body of one entry. `what` names the entry in messages. */
export function checkEntryBody(body: string, index: number, what: string, checks: Checks): void {
  const length = contentLength(body);
  const { hard, withTemplateOnly } = checks.operationBodyMinChars;
  if (length < hard) {
    throw rejected('body_too_short', `${what}: the body has ${length} characters; an entry needs at least ${hard}`, { operation: index });
  }
  if (length < withTemplateOnly) {
    const prose = parseBlocks(body)
      .filter((block) => block.kind !== 'heading')
      .reduce((sum, block) => sum + contentLength(block.lines.join('')), 0);
    // One real sentence under a heading is an entry, however short; "see the source" is not.
    if (prose < hard / 2) {
      throw rejected(
        'body_template_only',
        `${what}: the body is headings with almost nothing under them. Write what the source says, or leave the entry out.`,
        { operation: index },
      );
    }
  }
  for (const marker of checks.scaffoldMarkers) {
    if (marker !== '' && body.includes(marker)) {
      throw rejected(
        'scaffold_marker',
        `${what}: the body contains "${marker}", which belongs to the reading process and not to the knowledge. Remove it.`,
        { operation: index, marker },
      );
    }
  }
  const placeholder = findPlaceholder(body, checks.placeholders);
  if (placeholder) {
    throw rejected(
      'placeholder',
      `${what}: line ${placeholder.line} of the body is only a placeholder ("${placeholder.term}"). Write the content, or leave that part out when the source says nothing about it.`,
      { operation: index, term: placeholder.term, line: placeholder.line },
    );
  }
}

// ---------------------------------------------------------------------------
// Coverage of a source
// ---------------------------------------------------------------------------

const NUMBER = /\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|\d+(?:\.\d+)?%?/g;
// Numbering is not a figure: "12. Submit the form", "## 3.2 Limits", "3、报销".
const ENUMERATOR = /^(\s*(?:>\s*)*(?:#{1,6}\s+)?(?:[-*+]\s+)?)\d{1,3}(?:\.\d{1,3})*(?:[.)、](?!\d)\s*|\s+(?=\S))/u;
const HEADING_LINE = /^\s{0,3}#{1,6}\s/u;

function stripNumbering(line: string): string {
  // A bare leading number followed by a space is numbering only in a heading ("## 3.2 Limits");
  // in running text it is a figure ("30 days after the trip").
  const match = ENUMERATOR.exec(line);
  if (!match) return line;
  const delimited = /[.)、]\s*$/u.test(match[0]);
  return delimited || HEADING_LINE.test(line) ? match[1]! + line.slice(match[0].length) : line;
}

/**
 * The figures in a text, as comparable keys: anything with two or more digits or a decimal
 * part, and single digits only as percentages. "1,200" and "1200" are the same figure, as
 * are "3.50" and "3.5", "40%" and "40", "08" and "8". Single digits are left out because
 * they are in every text and prove nothing.
 */
export function numericFacts(text: string): Set<string> {
  const facts = new Set<string>();
  for (const line of text.normalize('NFKC').split('\n')) {
    for (const match of stripNumbering(line).matchAll(NUMBER)) {
      let figure = match[0].replaceAll(',', '');
      const percent = figure.endsWith('%');
      if (percent) figure = figure.slice(0, -1);
      if (figure.includes('.')) figure = figure.replace(/0+$/, '').replace(/\.$/, '');
      // "04" in a date or a time is the figure 4, however the source or the entry writes it.
      figure = figure.replace(/^0+(?=\d)/, '');
      if (figure.length < 2) {
        if (percent) facts.add(`${figure}%`);
        continue;
      }
      facts.add(figure);
    }
  }
  return facts;
}

/**
 * A word counts as a section's own when no more than this many sections of the source use
 * it. Two, not one: a term is often introduced in one section and applied in the next.
 */
const OWN_TERM_MAX_SECTIONS = 2;

const DIGITS_ONLY = /^\p{N}+$/u;
const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LETTER = /\p{L}/gu;
/** Entries in another script than their source share no words with it: nothing can be compared. */
const MAX_SCRIPT_GAP = 0.5;
/**
 * Writers differ in how much of a source's wording they keep. One stays close to it and its
 * entries use nearly every word that is a section's own; another compresses, says the same
 * in a third of the words, and reaches a third of them. Held to one fixed share, the terse
 * writer is told that sections it covered are missing: on a knowledge base compiled that
 * way, a quarter of the sections its entries demonstrably told were flagged.
 *
 * So a section is measured against what the same entries do for the sections of this source
 * they cover best: the share reached at this quantile of the sections. The floor keeps the
 * measure from collapsing when hardly anything was covered at all.
 */
const STYLE_QUANTILE = 0.9;
const MIN_STYLE = 0.4;

/**
 * The words of a text as the full-text index cuts them: whole words, and pairs of adjacent
 * characters in scripts written without spaces. Figures are left out, they are compared on
 * their own, and so are single characters, which are in every text.
 */
function termsOf(text: string): Set<string> {
  const terms = new Set<string>();
  for (const token of tokenize(text).ranking) {
    if (token.length >= 2 && !DIGITS_ONLY.test(token)) terms.add(token);
  }
  return terms;
}

/** How much of the writing is in a script without spaces between words, from 0 to 1. */
function cjkShare(text: string): number {
  const letters = text.match(LETTER)?.length ?? 0;
  return letters === 0 ? 0 : (text.match(CJK_LETTER)?.length ?? 0) / letters;
}

interface Section {
  title: string;
  chars: number;
  /** The words that set this section apart from the rest of the source. */
  own: string[];
}

/**
 * The source cut at its headings: each section is the text directly under one heading.
 * Front matter is left out, it describes the document and is not part of what it says.
 */
function sectionsOf(body: string): Section[] {
  const sections: Array<{ title: string; lines: string[] }> = [{ title: '', lines: [] }];
  for (const block of parseBlocks(splitFrontMatter(body).content)) {
    if (block.kind === 'heading') sections.push({ title: block.title ?? '', lines: [] });
    else sections[sections.length - 1]!.lines.push(...block.lines);
  }
  const read = sections.map((section) => {
    const text = section.lines.join('\n');
    return { title: section.title, chars: contentLength(text), terms: termsOf(text) };
  });
  const spread = new Map<string, number>();
  for (const section of read) for (const term of section.terms) spread.set(term, (spread.get(term) ?? 0) + 1);
  return read.map((section) => ({
    title: section.title,
    chars: section.chars,
    own: [...section.terms].filter((term) => spread.get(term)! <= OWN_TERM_MAX_SECTIONS),
  }));
}

export interface CoverageSource {
  rawId: string;
  /** The revision the agent read. */
  body: string;
  /** Index of the overview of this source in the submission, if it has one. */
  overviewOperation: number | undefined;
  /** True when an overview of this source exists already and is not rewritten here. */
  hasOverview: boolean;
  /** Text of the entries already built from this source that the submission leaves alone. */
  existingText: string[];
  /** True when the agent gave a reason with `done`: what it left out, it left out knowingly. */
  explained: boolean;
}

/**
 * Compares each source marked `done` with the entries. Throws `content_rejected` when a
 * source was plainly not compiled; returns warnings for what merely looks thin.
 *
 * `draftText` is everything the submission writes: bodies, titles, summaries.
 */
export function checkCoverage(sources: readonly CoverageSource[], draftText: readonly string[], checks: Checks): CompileWarning[] {
  const warnings: CompileWarning[] = [];
  const draftLength = draftText.reduce((sum, text) => sum + contentLength(text), 0);

  for (const source of sources) {
    const text = [...draftText, ...source.existingText];
    const written = draftLength + source.existingText.reduce((sum, existing) => sum + contentLength(existing), 0);
    const sourceChars = contentLength(source.body);

    const { sourceMinChars, draftBodyMinChars } = checks.placeholderBody;
    if (sourceChars >= sourceMinChars && written < draftBodyMinChars) {
      throw rejected(
        'draft_too_thin',
        `Source ${source.rawId} has ${sourceChars} characters and is marked done, but the entries built from it come to ${written}. ` +
          'Compile it properly, mark it "partial" if more rounds will follow, or "no_output" with a reason if nothing in it is worth keeping.',
        { rawId: source.rawId, sourceChars, draftChars: written },
      );
    }

    const entryFacts = numericFacts(text.join('\n'));
    const sourceFacts = numericFacts(source.body);
    const numeric = checks.numericFactCoverage;
    if (sourceFacts.size >= numeric.minSourceFacts) {
      let covered = 0;
      for (const fact of sourceFacts) if (entryFacts.has(fact)) covered += 1;
      const ratio = covered / sourceFacts.size;
      if (ratio < numeric.errorRatio && covered < numeric.errorMaxCovered) {
        throw rejected(
          'numeric_coverage',
          `Source ${source.rawId} contains ${sourceFacts.size} figures and the entries keep ${covered} of them. ` +
            'Figures, limits, dates and amounts are what people look up: write them into the entries, with their units.',
          { rawId: source.rawId, sourceFacts: sourceFacts.size, coveredFacts: covered },
        );
      }
      if (ratio < numeric.warningRatio) {
        warnings.push({
          code: 'figures_missing',
          message: `The entries keep ${covered} of the ${sourceFacts.size} figures in this source`,
          rawId: source.rawId,
        });
      }
    }

    // A section is taken as covered when the entries use a fair share of the words that are
    // its own, fair for this writer. Its heading and its figures prove little: an overview
    // that lists the heading has not covered the section, and "30" is in every chapter of a
    // handbook.
    const rule = checks.sectionCoverage;
    // A source of a few sentences is read in one go; nobody compiles the first third of it.
    if (sourceChars < sourceMinChars) continue;
    const entryText = text.join('\n');
    if (Math.abs(cjkShare(source.body) - cjkShare(entryText)) > MAX_SCRIPT_GAP) continue;
    const entryTerms = termsOf(entryText);
    const judged = sectionsOf(source.body)
      .filter((section) => section.own.length >= rule.minOwnTerms)
      .map((section) => {
        let found = 0;
        for (const term of section.own) if (entryTerms.has(term)) found += 1;
        return { ...section, share: found / section.own.length };
      });
    if (judged.length === 0) continue;
    const shares = judged.map((section) => section.share).sort((a, b) => a - b);
    const style = Math.max(MIN_STYLE, shares[Math.min(shares.length - 1, Math.floor(shares.length * STYLE_QUANTILE))]!);
    const missing = judged.filter((section) => section.share < rule.minCoveredShare * style);
    if (missing.length === 0) continue;

    const titles = missing.map((section) => section.title || '(text before the first heading)').slice(0, MAX_LISTED_SECTIONS);
    const share = sourceChars === 0 ? 0 : missing.reduce((sum, section) => sum + section.chars, 0) / sourceChars;
    const percent = Math.round(share * 100);
    const listed = missing.length > titles.length ? `; the first ${titles.length} are listed` : '';
    // Only an overview promises to cover the whole source; topic entries may rightly leave parts out.
    const overview = source.overviewOperation !== undefined || source.hasOverview;
    const large =
      overview &&
      judged.length >= rule.errorMinSections &&
      missing.length >= rule.errorMissingSections &&
      share >= rule.errorMissingShare;
    if (large && !source.explained) {
      throw rejected(
        'section_coverage',
        `Source ${source.rawId} is marked done and has an overview, but ${missing.length} of its ${judged.length} sections, ` +
          `${percent}% of the text, share few of their words with any entry${listed}: they look left out. Write them into entries, or mark the ` +
          'source "partial" and continue in another round. If you have read them and they hold nothing worth keeping, ' +
          'mark the source done with a "reason" that says what was left out and why.',
        {
          rawId: source.rawId,
          ...(source.overviewOperation === undefined ? {} : { operation: source.overviewOperation }),
          sections: titles,
          missingSections: missing.length,
          missingShare: Math.round(share * 100) / 100,
        },
      );
    }
    warnings.push({
      code: 'sections_missing',
      message:
        `${missing.length} of the ${judged.length} sections of this source share few of their words with any entry` +
        (large ? `: ${percent}% of the text, accepted because a reason was given` : '') +
        listed,
      rawId: source.rawId,
      sections: titles,
    });
  }
  return warnings;
}
