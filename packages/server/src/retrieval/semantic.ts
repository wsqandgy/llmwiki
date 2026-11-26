import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Excerpt } from '@llmwiki/contracts';
import type { Db } from '../db/driver.ts';
import { parseBlocks } from '../text/markdown.ts';

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const dimensions = 96;
const maxPassages = 384;
const cacheLimit = 8192; // passage vectors per open database
const functionWords = new Set('这个 那个 这些 那些 什么 怎么 怎样 为什么 到底 应该 如果 还是 可以 还有 自己 多少 时候 一下 能不能 现在'.split(' '));

function loadVocabulary() {
  const data = readFileSync(join(import.meta.dirname, '..', '..', 'models', 'zh-words.bin'));
  const count = data.readUInt32LE(4);
  const offset = 16 + data.readUInt32LE(12);
  const end = offset + count * dimensions;
  if (data.toString('ascii', 0, 4) !== 'LWV1' || data.readUInt32LE(8) !== dimensions || data.length !== end + count * 12) {
    throw Error('Invalid bundled Chinese retrieval vectors');
  }
  const words = data.toString('utf8', 16, offset).split('\n');
  return {
    words,
    ids: new Map(words.map((w, i) => [w, i])),
    vectors: new Int8Array(data.buffer, data.byteOffset + offset, end - offset),
    neighbors: data.subarray(end),
  };
}
let vocabulary: ReturnType<typeof loadVocabulary> | undefined;

function encode(text: string, expansion?: Set<string>): Float32Array {
  const model = vocabulary ??= loadVocabulary();
  const out = new Float32Array(dimensions);
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (!isWordLike || functionWords.has(segment) || !/\p{Script=Han}/u.test(segment)) continue;
    const units = model.ids.has(segment) ? [segment] : Array.from(segment);
    for (const word of units) {
      const id = model.ids.get(word);
      if (id === undefined || id < 35) continue;
      const weight = Math.min(1, Math.log1p(id / 35) / 5) * (word.length === 1 ? 0.35 : 1);
      for (let j = 0; j < dimensions; j++) out[j] = out[j]! + weight * model.vectors[id * dimensions + j]!;
      if (expansion && word.length > 1) {
        expansion.add(word);
        for (let j = 0; j < 6; j++) {
          const other = model.neighbors.readUInt16LE(id * 12 + j * 2);
          if (!other) break;
          expansion.add(model.words[other - 1]!);
        }
      }
    }
  }
  const norm = Math.hypot(...out) || 1;
  return out.map((n) => n / norm);
}

export function semanticQuery(text: string) {
  // Identifiers, English and short keyword lookups retain their literal interpretation.
  if (/[a-z]/i.test(text) || (text.match(/\p{Script=Han}/gu)?.length ?? 0) < 7) return;
  const words = new Set<string>();
  const vector = encode(text, words);
  if (words.size < 2) return;
  const clauses = text.split(/[，,；;。？！]/u).filter((part) => (part.match(/\p{Script=Han}/gu)?.length ?? 0) >= 4);
  const parts = clauses.length > 1 ? clauses.slice(0, 4).map((part) => encode(part)) : [];
  const phrases: string[] = [];
  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i = 0; i + 4 <= run.length; i++) phrases.push(run.slice(i, i + 4));
  }
  return { vector, words: [...words].slice(0, 60), parts, phrases };
}

interface Passage { excerpt: Excerpt; vector: Float32Array; heading?: Float32Array }
interface Document { title: string; body: string }
function passages(doc: Document): Passage[] {
  const pieces: Excerpt[] = [];
  for (const block of parseBlocks(doc.body)) {
    if (block.kind === 'code' || block.kind === 'heading') continue;
    for (const line of block.lines) {
      for (const part of line.split(/(?<=[。！？])/u)) {
        const text = part.trim().slice(0, 360);
        if (text.length >= 4 && /\p{Script=Han}/u.test(text)) pieces.push({ headingPath: block.headingPath, text });
      }
    }
  }
  // Sample evenly in large documents, including the last section.
  const size = Math.min(pieces.length, maxPassages);
  const headings = new Map<string, Float32Array>();
  return Array.from({ length: size }, (_, i) => {
    const excerpt = pieces[Math.round(i * (pieces.length - 1) / Math.max(1, size - 1))]!;
    const title = excerpt.headingPath.at(-1) ?? doc.title;
    const vector = encode(title + ' ' + excerpt.text);
    if (title.length < 5) return { excerpt, vector };
    let heading = headings.get(title);
    if (!heading) {
      heading = encode(title);
      headings.set(title, heading);
    }
    return { excerpt, vector, heading };
  });
}

interface Cache { documents: Map<string, Passage[]>; size: number }
const caches = new WeakMap<Db, Cache>();
function cosine(a: Float32Array, b: Float32Array): number {
  let score = 0;
  for (let j = 0; j < dimensions; j++) score += a[j]! * b[j]!;
  return score;
}

export function bestSemanticPassage(db: Db, key: string, load: () => Document | undefined, query: NonNullable<ReturnType<typeof semanticQuery>>) {
  const cache = caches.get(db) ?? { documents: new Map<string, Passage[]>(), size: 0 };
  if (!caches.has(db)) caches.set(db, cache);
  let items = cache.documents.get(key);
  if (items) cache.documents.delete(key);
  else {
    const doc = load();
    if (!doc) return;
    items = passages(doc);
    cache.size += Math.max(1, items.length);
  }
  cache.documents.set(key, items);
  while (cache.size > cacheLimit) {
    const first = cache.documents.keys().next().value!;
    cache.size -= Math.max(1, cache.documents.get(first)!.length);
    cache.documents.delete(first);
  }
  let best: { score: number; excerpt: Excerpt } | undefined;
  for (const item of items) {
    let score = cosine(query.vector, item.vector);
    if (item.heading) {
      const head = cosine(query.vector, item.heading);
      score = Math.max(score, 0.9 * head + 0.1 * score);
    }
    if (query.parts.some((part) => cosine(part, item.vector) < 0.28)) continue;
    const literal = item.excerpt.text;
    const exact = query.phrases.reduce((n, phrase) => n + Number(literal.includes(phrase)), 0);
    score += Math.min(3, exact) * 0.055;
    if (!best || score > best.score) best = { score, excerpt: item.excerpt };
  }
  return best;
}
