// Markdown to nodes.
//
// Entries are written by agents from documents of many hands, and sources are those
// documents. Nothing in either is trusted: this renderer never produces markup from a
// string. Every piece of text becomes a text node, HTML in the source is shown as the
// characters it is, a link leaves the page only for http, https or mailto, and no image is
// ever loaded (an image is a request to somebody else's server, with the reader's address).

import { h } from './dom.js';

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const CJK = /[⺀-鿿豈-﫿＀-￯　-〿]/;

function safeUrl(url) {
  const trimmed = url.trim();
  return /^(https?:\/\/|mailto:)/i.test(trimmed) ? trimmed : undefined;
}

function external(url, children) {
  return h('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow', class: 'external' }, children);
}

/** The index of the delimiter that closes the one at `from`, or -1. */
function closing(text, delimiter, from) {
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === '\\') {
      at += 1;
      continue;
    }
    if (text.startsWith(delimiter, at) && !/\s/.test(text[at - 1] ?? ' ')) return at;
  }
  return -1;
}

/** The index just past the bracket that matches the one opened before `from`. */
function matching(text, from, open, close) {
  let depth = 1;
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === '\\') at += 1;
    else if (text[at] === open) depth += 1;
    else if (text[at] === close && (depth -= 1) === 0) return at;
  }
  return -1;
}

function inline(text, context) {
  const nodes = [];
  let plain = '';
  const flush = () => {
    if (plain !== '') nodes.push(document.createTextNode(plain));
    plain = '';
  };
  const emit = (node) => {
    flush();
    nodes.push(node);
  };

  for (let at = 0; at < text.length; ) {
    const character = text[at];
    const rest = text.slice(at);

    if (character === '\\' && at + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[at + 1])) {
      plain += text[at + 1];
      at += 2;
      continue;
    }
    if (character === '`') {
      const ticks = /^`+/.exec(rest)[0];
      const end = text.indexOf(ticks, at + ticks.length);
      if (end !== -1) {
        emit(h('code', null, text.slice(at + ticks.length, end).replace(/^ (.*) $/s, '$1')));
        at = end + ticks.length;
        continue;
      }
    }
    if (rest.startsWith('[[')) {
      const end = text.indexOf(']]', at + 2);
      if (end !== -1 && !text.slice(at + 2, end).includes('\n')) {
        const [target, label] = text.slice(at + 2, end).split('|');
        if (target.trim() !== '') {
          emit(context.wikiLink(target.trim(), (label ?? target).trim()));
          at = end + 2;
          continue;
        }
      }
    }
    if (character === '[' || rest.startsWith('![')) {
      const image = character === '!';
      const open = at + (image ? 2 : 1);
      const close = matching(text, open, '[', ']');
      if (close !== -1 && text[close + 1] === '(') {
        const end = matching(text, close + 2, '(', ')');
        if (end !== -1) {
          const label = text.slice(open, close);
          const url = safeUrl(text.slice(close + 2, end).replace(/\s+["'(].*$/s, '').replace(/^<(.*)>$/, '$1'));
          if (image) {
            // Named, never fetched.
            const caption = `[${context.imageLabel}${label === '' ? '' : `: ${label}`}]`;
            emit(url ? external(url, caption) : h('span', { class: 'muted' }, caption));
          } else if (url) emit(external(url, inline(label, context)));
          else emit(h('span', { class: 'dead-link', title: text.slice(close + 2, end) }, inline(label, context)));
          at = end + 1;
          continue;
        }
      }
    }
    if (character === '<') {
      const autolink = /^<((?:https?:\/\/|mailto:)[^\s<>"'`]+)>/i.exec(rest);
      if (autolink) {
        emit(external(autolink[1], autolink[1].replace(/^mailto:/i, '')));
        at += autolink[0].length;
        continue;
      }
    }
    if ((character === 'h' || character === 'H') && /^https?:\/\//i.test(rest) && !/[\w/]/.test(text[at - 1] ?? ' ')) {
      // An address in running text ends where the characters of addresses end: in Chinese
      // text nothing but that separates it from the sentence it stands in.
      const url = /^https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i.exec(rest)[0].replace(/[.,;:!?)\]'*]+$/, '');
      emit(external(url, url));
      at += url.length;
      continue;
    }
    const strong = rest.startsWith('**') ? '**' : rest.startsWith('__') ? '__' : undefined;
    const emphasis = strong ?? (rest.startsWith('~~') ? '~~' : character === '*' || character === '_' ? character : undefined);
    if (emphasis !== undefined && !/\s/.test(text[at + emphasis.length] ?? ' ')) {
      // An underscore inside a word is part of the word: snake_case is not emphasis.
      const inWord = emphasis.startsWith('_') && /[\p{L}\p{N}]/u.test(text[at - 1] ?? '');
      const end = inWord ? -1 : closing(text, emphasis, at + emphasis.length + 1);
      if (end !== -1) {
        const tag = emphasis === '~~' ? 'del' : emphasis.length === 2 ? 'strong' : 'em';
        emit(h(tag, null, inline(text.slice(at + emphasis.length, end), context)));
        at = end + emphasis.length;
        continue;
      }
    }
    if (character === '\n') {
      if (/( {2,}|\\)$/.test(plain)) {
        plain = plain.replace(/( {2,}|\\)$/, '');
        emit(h('br'));
      } else if (!(CJK.test(plain.at(-1) ?? '') && CJK.test(text[at + 1] ?? ''))) {
        // Two lines of one paragraph are joined by a space, except where the script uses none.
        plain += ' ';
      }
      at += 1;
      continue;
    }
    plain += character;
    at += 1;
  }
  flush();
  return nodes;
}

function cells(row) {
  const parts = [];
  let current = '';
  for (let at = 0; at < row.length; at += 1) {
    if (row[at] === '\\' && row[at + 1] === '|') {
      current += '|';
      at += 1;
    } else if (row[at] === '|') {
      parts.push(current);
      current = '';
    } else current += row[at];
  }
  parts.push(current);
  if (parts[0].trim() === '') parts.shift();
  if (parts.length > 0 && parts.at(-1).trim() === '') parts.pop();
  return parts.map((cell) => cell.trim());
}

function startsBlock(line, next) {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || LIST_ITEM.test(line) || (line.includes('|') && next !== undefined && TABLE_DIVIDER.test(next));
}

function blocks(lines, context) {
  const out = [];
  for (let at = 0; at < lines.length; ) {
    const line = lines[at];
    if (line.trim() === '') {
      at += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      at += 1;
      while (at < lines.length && !new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`).test(lines[at])) body.push(lines[at++]);
      at += 1;
      const language = fence[2].trim().split(/\s+/)[0];
      out.push(h('pre', language ? { 'data-language': language } : null, h('code', null, body.join('\n'))));
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push(h(`h${heading[1].length}`, null, inline(heading[2], context)));
      at += 1;
      continue;
    }

    if (RULE.test(line)) {
      out.push(h('hr'));
      at += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted = [];
      while (at < lines.length && (QUOTE.test(lines[at]) || (lines[at].trim() !== '' && quoted.length > 0 && !startsBlock(lines[at], lines[at + 1])))) {
        quoted.push(lines[at++].replace(QUOTE, ''));
      }
      out.push(h('blockquote', null, blocks(quoted, context)));
      continue;
    }

    if (line.includes('|') && at + 1 < lines.length && TABLE_DIVIDER.test(lines[at + 1]) && cells(line).length > 0) {
      const header = cells(line);
      const alignment = cells(lines[at + 1]).map((cell) => (cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : undefined));
      const rows = [];
      at += 2;
      while (at < lines.length && lines[at].trim() !== '' && lines[at].includes('|')) rows.push(cells(lines[at++]));
      const cell = (tag, text, column) => h(tag, alignment[column] ? { class: `align-${alignment[column]}` } : null, inline(text ?? '', context));
      out.push(
        h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            null,
            h('thead', null, h('tr', null, header.map((text, column) => cell('th', text, column)))),
            h('tbody', null, rows.map((row) => h('tr', null, header.map((_, column) => cell('td', row[column], column))))),
          ),
        ),
      );
      continue;
    }

    const first = LIST_ITEM.exec(line);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const indent = first[1].length;
      const items = [];
      while (at < lines.length) {
        const item = LIST_ITEM.exec(lines[at]);
        if (!item || item[1].length !== indent || /\d/.test(item[2]) !== ordered) break;
        const content = [item[3]];
        at += 1;
        while (at < lines.length) {
          const following = lines[at];
          const blank = following.trim() === '';
          const deeper = /^\s*/.exec(following)[0].length > indent;
          // A blank line belongs to the item only when indented text follows it.
          if (blank) {
            const after = lines.slice(at + 1).find((candidate) => candidate.trim() !== '');
            if (after === undefined || /^\s*/.exec(after)[0].length <= indent) break;
          } else if (!deeper) break;
          content.push(blank ? '' : following.slice(Math.min(/^\s*/.exec(following)[0].length, indent + 2)));
          at += 1;
        }
        const inner = blocks(content, context);
        // An item written without blank lines is shown without a paragraph's spacing.
        const tight = !content.includes('');
        items.push(h('li', null, inner.flatMap((block) => (tight && block.tagName === 'P' ? [...block.childNodes] : [block]))));
      }
      out.push(h(ordered ? 'ol' : 'ul', ordered && Number(first[2].slice(0, -1)) !== 1 ? { start: Number(first[2].slice(0, -1)) } : null, items));
      continue;
    }

    const paragraph = [line];
    at += 1;
    while (at < lines.length && lines[at].trim() !== '' && !startsBlock(lines[at], lines[at + 1])) paragraph.push(lines[at++]);
    out.push(h('p', null, inline(paragraph.map((part) => part.replace(/^\s+/, '')).join('\n'), context)));
  }
  return out;
}

/**
 * Renders Markdown into a container element.
 * `context.wikiLink(target, label)` returns the node for a `[[target]]` link.
 */
export function renderMarkdown(text, context) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const nodes = [];
  // Front matter is data about the document, not part of its text.
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) {
      nodes.push(h('pre', { class: 'front-matter' }, lines.slice(1, end).join('\n')));
      lines.splice(0, end + 1);
    }
  }
  nodes.push(...blocks(lines, { imageLabel: 'image', ...context }));
  return h('div', { class: 'markdown' }, nodes);
}
