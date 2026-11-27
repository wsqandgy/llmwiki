import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const words = new Intl.Segmenter('zh', { granularity: 'word' });
let nouns: Set<string> | undefined;

function firstNoun(text: string): string | undefined {
  nouns ??= new Set(gunzipSync(readFileSync(join(import.meta.dirname, '../../models/zh-nouns.gz'))).toString().split('\n'));
  for (let n = Math.min(8, text.length); n >= 2; n--) {
    const prefix = text.slice(0, n);
    if (nouns.has(prefix)) return prefix;
  }
  return undefined;
}

/** An explicit named subject of a lookup. Avoid inferring one from a long narrative. */
export function subjectNouns(query: string): string[] {
  const result = new Set<string>();
  for (const match of query.matchAll(/的(\p{Script=Han}{2,10}?)(?:(?:是|应当|应该)?多少|多久|怎么|如何|是否|$)/gu)) {
    let phrase = match[1]!;
    const first = firstNoun(phrase);
    // A name followed by a verb starts a clause, not a compound noun lookup.
    while (phrase.length) {
      const next = firstNoun(phrase);
      if (!next) break;
      phrase = phrase.slice(next.length);
    }
    if (first && !phrase.length) result.add(first);
  }
  for (const match of query.matchAll(/(?:兑换|换取|转为|转换成)\s*(\p{Script=Han}{2,8}?)(?:吗|呢|么|$)/gu)) {
    const noun = firstNoun(match[1]!);
    if (noun) result.add(noun);
  }
  const explicit = query.split(/\s+/u);
  if (explicit.length > 1 && explicit.every((word) => /^\p{Script=Han}+$/u.test(word))) {
    for (const word of explicit) {
      if (word.length >= 3 && firstNoun(word) === word) result.add(word);
    }
  }
  return [...result];
}

const filler = new Set('怎么 可以 多少 还有 已经 时候 一下 现在 一直 那个 如果 需要 应该 什么 哪个 这里 能不能 直接 自己 我们 他们 突然 明明 这些 那边 必须 不要 继续 我的 一定'.split(' '));
export function focusWords(text: string): string[] {
  const terms = new Set<string>();
  const segments = [...words.segment(text)];
  for (const { segment, isWordLike } of segments) {
    if (isWordLike && segment.length >= 2 && /^\p{Script=Han}+$/u.test(segment) && !filler.has(segment)) terms.add(segment);
  }
  // ICU sometimes splits a compound into single characters. Recover complete
  // dictionary words at the same boundaries (e.g. a verb used as a noun).
  const boundaries = new Set(segments.map((w) => w.index + w.segment.length));
  for (const { index, segment } of segments) {
    if (segment.length !== 1 || !/^\p{Script=Han}$/u.test(segment)) continue;
    const noun = firstNoun(text.slice(index));
    if (noun && boundaries.has(index + noun.length)) terms.add(noun);
  }
  // Negated availability is also expressed by compounds such as 缺席 or 断供.
  // Use the same noun head and let the scoped index discard unattested forms.
  for (const match of text.matchAll(/(?:没|没有)(\p{Script=Han})(?:了|时|可|，|。)/gu)) {
    for (const prefix of ['无', '缺', '断', '停']) terms.add(prefix + match[1]);
  }
  // Writers frequently express quantities with digits when readers spell them out.
  for (const match of text.matchAll(/[零一二两三四五六七八九十百千万\d]+(岁|元|折|天|册|件|月|年|点|小时)/gu)) terms.add(match[1]!);
  return [...terms].slice(0, 16);
}

const digits = '零一二三四五六七八九';
function smallNumber(text: string): number {
  if (/^\d+(?:\.\d+)?$/u.test(text)) return Number(text);
  const parts = text.replace('两', '二').split('十');
  if (parts.length === 2) return (parts[0] ? digits.indexOf(parts[0]) : 1) * 10 + (parts[1] ? digits.indexOf(parts[1]) : 0);
  return digits.indexOf(parts[0]!);
}

export interface Quantity { unit: string; low: number; high: number }
export function quantities(text: string): Quantity[] {
  const result: Quantity[] = [];
  for (const match of text.matchAll(/(?<![\d.负百千万-])(\d+(?:\.\d+)?|[一二两三四五六七八九十]+)\s*(岁|天|月|元|件|册|小时)/gu)) {
    const n = match[1]!;
    const approximate = /^[一二三四五六七八九]{2}$/.test(n);
    const low = smallNumber(approximate ? n[0]! : n);
    const high = approximate ? smallNumber(n[1]!) : low;
    if (low >= 0 && high >= low) result.push({ unit: match[2]!, low, high });
  }
  return result;
}

export function inStatedRange(text: string, values: Quantity[]): boolean {
  if (!values.length) return false;
  const ranges = /(\d+)\s*(岁|天|月|元|件|册|小时)?\s*(?:至|到|[-～~–—])\s*(\d+)\s*(岁|天|月|元|件|册|小时)/gu;
  for (const match of text.matchAll(ranges)) {
    const [, lower, firstUnit, upper, unit] = match;
    if (firstUnit && firstUnit !== unit) continue;
    if (values.some((value) => value.unit === unit && Number(lower) <= value.low && Number(upper) >= value.high)) return true;
  }
  return false;
}

export function nominalHead(text: string): string | undefined {
  // A stand-alone noun in a relative clause can be the head of a more formal
  // compound in a title, e.g. 买的票 and 车票.
  const segments = [...words.segment(text)];
  for (let i = 1; i + 1 < segments.length; i++) {
    const word = segments[i]!.segment;
    if (segments[i - 1]!.segment === '的' && /^\p{Script=Han}$/u.test(word) &&
        !'是也了在有就能要会把做'.includes(word) && segments[i + 1]!.isWordLike) return word;
  }
  return undefined;
}

export function titleCompounds(title: string, head?: string): string[] {
  if (!head) return [];
  return [...words.segment(title)].map((word) => word.segment).filter((w) => w.length >= 2 && w.endsWith(head));
}
