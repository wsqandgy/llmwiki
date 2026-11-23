/**
 * Does an entry tell what a passage of a source says?
 *
 * The first version of this asked for half of the passage's words in the entry. That holds
 * for a writer who keeps the source's phrasing and fails one who compresses: "冻结期间收银
 * 可以照常销售，但不能做入库、调拨和退货出库" told as "冻结后仍可收银，禁入库、调拨和退货
 * 出库" shares few word pairs with its source and says the same thing. Scored that way, a
 * knowledge base that a reading found complete got 55 of 100.
 *
 * So the comparison is made on smaller units, in one place of one entry, with the figures:
 *
 *   units    Each character of a script written without spaces, each word of the others,
 *            lightly stemmed. A unit weighs more the fewer lines of the corpus it is in.
 *   place    A stretch of an entry about twice as long as the passage. A fact is told in
 *            one place; across a whole entry, every character of anything can be found.
 *   figures  Every figure wanted has to be in that stretch, or in the title or summary of
 *            its entry (a minute titled "March 2026" does not repeat the year).
 *   share    The mean of two shares of the passage's weight found in the stretch: found at
 *            all, and found in the passage's order. The bar is lower the more the figures
 *            prove: two figures, or one of three digits, hardly meet by chance.
 *
 * Calibrated on three knowledge bases compiled from this corpus by three models, one of
 * them terse, each read against the standard answers: see README.md. Scored against the
 * entries of the wrong document, 1 to 3 questions in 124 pass, and most of those are facts
 * the two documents really share.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { numericFacts } from '../packages/server/src/compile/content-checks.ts';

const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
/** A letter of a script that puts spaces between its words. */
const LETTER = `[^\\P{L}${CJK}]`;
const UNIT = new RegExp(`[${CJK}]|${LETTER}(?:${LETTER}|\\p{N}|['’])*`, 'gu');
const WORD = new RegExp(`^${LETTER}`, 'u');
const MIN_WORD = 3;

/** The share of a passage that has to be found, by how much its figures prove. */
export const BARS = { none: 0.5, weak: 0.4, strong: 0.3 };
const MIN_STRETCH = 160;

/** The units of a text, in order. */
export function unitsOf(text) {
  const units = [];
  for (const match of text.toLowerCase().matchAll(UNIT)) {
    let unit = match[0];
    if (WORD.test(unit)) {
      unit = unit.replace(/['’]s?$/u, '');
      if (unit.length < MIN_WORD) continue;
      // "decide", "decided" and "deciding" are one unit; nothing finer is attempted.
      const stem = unit.replace(/(?:ing|ed|es|s)$/u, '').replace(/e$/u, '');
      if (stem.length >= MIN_WORD) unit = stem;
    }
    units.push(unit);
  }
  return units;
}

function markdownFiles(dir) {
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...markdownFiles(path));
    else if (name.endsWith('.md')) files.push(path);
  }
  return files;
}

/** How telling each unit is: the fewer lines of the corpus use it, the more. */
export function weightsOf(corpusDir) {
  const lines = new Map();
  let count = 0;
  for (const file of markdownFiles(corpusDir)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      count += 1;
      for (const unit of new Set(unitsOf(line))) lines.set(unit, (lines.get(unit) ?? 0) + 1);
    }
  }
  return (unit) => Math.log((count + 1) / ((lines.get(unit) ?? 0) + 1));
}

/** How much the figures wanted prove on their own. */
export function strengthOf(figures) {
  if (figures.length === 0) return 'none';
  return figures.length >= 2 || figures.some((figure) => figure.replace(/\D/g, '').length >= 3) ? 'strong' : 'weak';
}

function stretchesOf(text, size) {
  const chars = Array.from(text);
  const step = Math.max(1, Math.floor(size / 4));
  const stretches = [];
  for (let start = 0; start === 0 || start + size - step < chars.length; start += step) {
    const piece = chars.slice(start, start + size).join('');
    const units = unitsOf(piece);
    stretches.push({ text: piece, units, set: new Set(units), figures: numericFacts(piece) });
  }
  return stretches;
}

/** The weight of the passage's units that the stretch has in the same order. */
function inOrder(units, weights, stretch) {
  let previous = new Float64Array(stretch.length + 1);
  let current = new Float64Array(stretch.length + 1);
  for (let i = 0; i < units.length; i += 1) {
    current[0] = 0;
    for (let j = 0; j < stretch.length; j += 1) {
      current[j + 1] = units[i] === stretch[j] ? previous[j] + weights[i] : Math.max(previous[j + 1], current[j]);
    }
    [previous, current] = [current, previous];
  }
  return previous[stretch.length];
}

/**
 * Prepares entries for judging. Each entry is `{ title, summary, text }`, where `text` is
 * everything the entry says.
 */
export function reader(entries, weight) {
  const cache = new Map();
  const heads = entries.map((entry) => numericFacts(`${entry.title}\n${entry.summary}`));
  const stretches = (size) => {
    if (!cache.has(size)) cache.set(size, entries.map((entry) => stretchesOf(entry.text, size)));
    return cache.get(size);
  };

  /**
   * Looks for the place that tells `passage`. `figures` are the figures that place has to
   * hold. Returns whether one was found, and the closest place either way.
   */
  return function told(passage, figures) {
    const units = unitsOf(passage);
    const weights = units.map(weight);
    const total = weights.reduce((sum, value) => sum + value, 0);
    const distinct = [...new Set(units)];
    const distinctTotal = distinct.reduce((sum, unit) => sum + weight(unit), 0);
    const bar = BARS[strengthOf(figures)];
    const size = Math.round(Math.max(MIN_STRETCH, 2 * Array.from(passage).length) / 20) * 20;

    let best = { share: -1, missing: figures, text: '', entry: -1 };
    const better = (candidate) => {
      const ok = candidate.missing.length === 0;
      const bestOk = best.missing.length === 0;
      return ok !== bestOk ? ok : candidate.share > best.share;
    };
    stretches(size).forEach((ofEntry, entry) => {
      for (const stretch of ofEntry) {
        const missing = figures.filter((figure) => !stretch.figures.has(figure) && !heads[entry].has(figure));
        const anywhere = distinctTotal === 0 ? 1 : distinct.reduce((sum, unit) => sum + (stretch.set.has(unit) ? weight(unit) : 0), 0) / distinctTotal;
        const ordered = total === 0 ? 1 : inOrder(units, weights, stretch.units) / total;
        const candidate = { share: (anywhere + ordered) / 2, missing, text: stretch.text, entry };
        if (better(candidate)) best = candidate;
      }
    });
    return { told: best.missing.length === 0 && best.share >= bar, bar, ...best };
  };
}
