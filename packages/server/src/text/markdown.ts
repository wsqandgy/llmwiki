/**
 * A deliberately small reading of Markdown structure: enough to find headings, tell tables
 * and code apart from prose, and cut excerpts on block boundaries. It never renders anything.
 */
import { splitFrontMatter } from './normalize.ts';

export type BlockKind = 'heading' | 'paragraph' | 'code' | 'table' | 'list' | 'quote';

export interface Block {
  kind: BlockKind;
  /** The block's Markdown lines, unchanged. */
  lines: string[];
  /** Titles of the enclosing headings, outermost first. A heading's own title is not included. */
  headingPath: string[];
  /** Heading level 1–6; only for headings. */
  level?: number;
  /** Heading text without the `#` markers; only for headings. */
  title?: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
const QUOTE = /^ {0,3}>/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function classify(lines: readonly string[]): BlockKind {
  const first = lines[0]!;
  if (lines.length >= 2 && first.includes('|') && lines[1]!.includes('-') && TABLE_DELIMITER.test(lines[1]!)) {
    return 'table';
  }
  if (LIST_ITEM.test(first)) return 'list';
  if (QUOTE.test(first)) return 'quote';
  return 'paragraph';
}

/** Splits a document into blocks. Front matter is skipped. */
export function parseBlocks(markdown: string, splitTables = false): Block[] {
  const blocks: Block[] = [];
  const headings: Array<{ level: number; title: string }> = [];
  const currentPath = (): string[] => headings.map((heading) => heading.title);

  let pending: string[] = [];
  const flush = (): void => {
    if (pending.length === 0) return;
    blocks.push({ kind: classify(pending), lines: pending, headingPath: currentPath() });
    pending = [];
  };

  const lines = splitFrontMatter(markdown).content.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const marker = fence[1]!;
      const code = [line];
      index += 1;
      while (index < lines.length) {
        const inner = lines[index]!;
        code.push(inner);
        const closing = FENCE.exec(inner);
        if (closing && closing[1]![0] === marker[0] && closing[1]!.length >= marker.length && inner.trim() === closing[1]) {
          break;
        }
        index += 1;
      }
      blocks.push({ kind: 'code', lines: code, headingPath: currentPath() });
      continue;
    }

    if (line.trim() === '') {
      flush();
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      const title = plainText(heading[2]!);
      while (headings.length > 0 && headings[headings.length - 1]!.level >= level) headings.pop();
      blocks.push({ kind: 'heading', lines: [line], headingPath: currentPath(), level, title });
      headings.push({ level, title });
      continue;
    }

    // A GFM table may directly follow a paragraph. Keep the header, delimiter
    // and rows together even when the author omitted surrounding blank lines.
    const delimiter = lines[index + 1];
    if (splitTables && line.includes('|') && delimiter?.includes('|') && TABLE_DELIMITER.test(delimiter)) {
      flush();
      const table = [line, delimiter];
      index += 2;
      while (index < lines.length && lines[index]!.includes('|') && !FENCE.test(lines[index]!) && !HEADING.test(lines[index]!)) {
        table.push(lines[index++]!);
      }
      index -= 1;
      blocks.push({ kind: 'table', lines: table, headingPath: currentPath() });
      continue;
    }
    pending.push(line);
  }
  flush();
  return blocks;
}

/** Removes inline Markdown syntax, keeping the words a reader would see. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, target: string, label?: string) => label ?? target)
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Plain text of the first prose paragraph, at most `maxChars` characters. Empty if there is none. */
export function firstParagraph(markdown: string, maxChars = 240): string {
  const blocks = parseBlocks(markdown);
  const block = blocks.find((candidate) => candidate.kind === 'paragraph');
  if (!block) return '';
  const text = plainText(block.lines.join(' '));
  return Array.from(text).slice(0, maxChars).join('');
}

const WIKI_LINK = /\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/g;

/**
 * Targets of `[[slug]]` and `[[slug|label]]` links, as written, in order of first
 * appearance and without repeats. Links inside code blocks and inline code are examples,
 * not references, and are ignored.
 */
export function extractWikiLinks(markdown: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const block of parseBlocks(markdown)) {
    if (block.kind === 'code') continue;
    const text = block.lines.join('\n').replace(/`+[^`\n]*`+/g, '');
    for (const match of text.matchAll(WIKI_LINK)) {
      const target = match[1]!.trim();
      if (target === '' || seen.has(target)) continue;
      seen.add(target);
      targets.push(target);
    }
  }
  return targets;
}

/** Number of non-whitespace characters: the measure used for "how much does this body say". */
export function contentLength(markdown: string): number {
  return Array.from(markdown.replace(/\s+/gu, '')).length;
}

const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

/**
 * How long a line of text is to read, in the width of one Chinese character: a CJK character
 * or full-width mark counts one, anything else half. Limits on titles and summaries are
 * stated once and have to be fair to both: sixty characters are a long Chinese title and a
 * short English one.
 */
export function displayLength(text: string): number {
  let halves = 0;
  for (const character of text) halves += WIDE.test(character) ? 2 : 1;
  return Math.ceil(halves / 2);
}
