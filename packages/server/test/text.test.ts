import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isApiError } from '../src/errors.ts';
import { firstParagraph, parseBlocks, plainText } from '../src/text/markdown.ts';
import {
  contentHash,
  extractTitle,
  nameKey,
  normalizeBody,
  normalizeRawPath,
  splitFrontMatter,
} from '../src/text/normalize.ts';
import { countCovered, tokenize, unigramSignature } from '../src/text/tokenize.ts';

const invalid = (error: unknown): boolean => isApiError(error, 'invalid_request');

describe('body normalisation', () => {
  it('gives the same hash for the same text with a BOM or CRLF line endings', () => {
    const unix = normalizeBody('# Title\n\nline one\nline two\n');
    const windows = normalizeBody('\ufeff# Title\r\n\r\nline one\r\nline two\r\n');
    assert.equal(windows, unix);
    assert.equal(contentHash(windows), contentHash(unix));
  });

  it('gives a different hash when the text differs', () => {
    assert.notEqual(contentHash(normalizeBody('a\n')), contentHash(normalizeBody('b\n')));
  });
});

describe('source paths', () => {
  it('unifies separators and removes redundant segments', () => {
    assert.equal(normalizeRawPath('guide\\travel\\rules.md'), 'guide/travel/rules.md');
    assert.equal(normalizeRawPath('./guide//travel/./rules.md'), 'guide/travel/rules.md');
  });

  it('keeps case and composes Unicode to NFC', () => {
    assert.equal(normalizeRawPath('Guide/README.md'), 'Guide/README.md');
    const decomposed = 'cafe\u0301.md';
    assert.equal(normalizeRawPath(decomposed), 'caf\u00e9.md');
  });

  it('rejects absolute, empty and escaping paths', () => {
    for (const bad of ['/etc/passwd', 'C:\\notes\\a.md', '', '.', './', '../a.md', 'a/../../b.md', 'a\u0000b.md', 42]) {
      assert.throws(() => normalizeRawPath(bad), invalid, `expected ${JSON.stringify(bad)} to be rejected`);
    }
    assert.throws(() => normalizeRawPath(`${'a'.repeat(600)}.md`), invalid);
  });
});

describe('source titles', () => {
  it('prefers the front matter title', () => {
    const body = '---\ntitle: "Travel rules"\nowner: finance\n---\n# Heading\n\ntext\n';
    assert.equal(extractTitle(body, 'docs/file-name.md'), 'Travel rules');
  });

  it('falls back to the first level-one heading, ignoring code blocks and deeper headings', () => {
    const body = '## Not this\n\n```sh\n# a shell comment\n```\n\n# Real title ##\n\ntext\n';
    assert.equal(extractTitle(body, 'docs/file-name.md'), 'Real title');
  });

  it('falls back to the file name without its extension', () => {
    assert.equal(extractTitle('just text\n', 'docs/差旅报销.v2.md'), '差旅报销.v2');
    assert.equal(extractTitle('---\ntitle:\n---\ntext\n', 'notes/untitled.md'), 'untitled');
  });

  it('does not mistake an unterminated front matter fence for front matter', () => {
    const body = '---\ntitle: not front matter\n\n# Actual\n';
    assert.equal(splitFrontMatter(body).frontMatter, null);
    assert.equal(extractTitle(body, 'a.md'), 'Actual');
  });
});

describe('name keys', () => {
  it('ignores case, width and whitespace', () => {
    assert.equal(nameKey('ＡＰＩ  Key'), nameKey('api key'));
    assert.equal(nameKey('差旅 报销'), nameKey('差旅报销'));
    assert.notEqual(nameKey('差旅报销'), nameKey('差旅报账'));
  });
});

describe('tokenizer', () => {
  it('turns runs of Chinese into overlapping pairs and keeps a lone character', () => {
    assert.deepEqual(tokenize('差旅报销').ranking, ['差旅', '旅报', '报销']);
    assert.deepEqual(tokenize('税').ranking, ['税']);
    assert.deepEqual(tokenize('差旅报销').unigrams, ['差', '旅', '报', '销']);
  });

  it('keeps words and numbers whole and does not let them swallow adjacent Chinese', () => {
    assert.deepEqual(tokenize('API接口v2 支持OAuth2.0').ranking, ['api', '接口', 'v2', '支持', 'oauth2', '0']);
  });

  it('folds case and full-width forms, and does no stemming', () => {
    assert.deepEqual(tokenize('Ｒunning RUNNING runs').ranking, ['running', 'running', 'runs']);
  });

  it('treats punctuation and whitespace only as separators', () => {
    assert.deepEqual(tokenize('出差，票据。').ranking, ['出差', '票据']);
    assert.deepEqual(tokenize('  \n\t ').ranking, []);
  });

  it('is deterministic for the same input', () => {
    const text = '第3章 报销流程（2026年版）: submit within 30 days';
    assert.deepEqual(tokenize(text), tokenize(text));
  });
});

describe('unigram coverage', () => {
  const signature = unigramSignature(tokenize('出差报销需要提交发票 invoice template').unigrams);

  it('counts query characters and words that occur in the field, duplicates included', () => {
    assert.equal(countCovered(signature, tokenize('发票').unigrams), 2);
    assert.equal(countCovered(signature, tokenize('发票 invoice 合同').unigrams), 3);
    assert.equal(countCovered(signature, ['发', '发']), 2);
  });

  it('matches words whole, never as substrings', () => {
    assert.equal(countCovered(signature, ['voice']), 0);
    assert.equal(countCovered(signature, ['template']), 1);
  });

  it('covers nothing for an empty field', () => {
    assert.equal(unigramSignature([]), '');
    assert.equal(countCovered('', ['发']), 0);
  });
});

describe('markdown blocks', () => {
  const document = [
    '---',
    'title: ignored here',
    '---',
    '# Guide',
    '',
    'Intro with a [link](https://example.com) and `code`.',
    '',
    '## Limits',
    '',
    '| Item | Limit |',
    '| --- | --- |',
    '| Hotel | 500 |',
    '',
    '```sh',
    '# not a heading',
    '',
    'echo done',
    '```',
    '',
    '### Detail',
    '',
    '- first',
    '- second',
    '',
    '## Other',
    '',
    '> quoted',
  ].join('\n');

  it('classifies blocks and records the heading path', () => {
    const blocks = parseBlocks(document).map((block) => [block.kind, block.headingPath.join(' > ')]);
    assert.deepEqual(blocks, [
      ['heading', ''],
      ['paragraph', 'Guide'],
      ['heading', 'Guide'],
      ['table', 'Guide > Limits'],
      ['code', 'Guide > Limits'],
      ['heading', 'Guide > Limits'],
      ['list', 'Guide > Limits > Detail'],
      ['heading', 'Guide'],
      ['quote', 'Guide > Other'],
    ]);
  });

  it('keeps a fenced block whole, blank lines included', () => {
    const code = parseBlocks(document).find((block) => block.kind === 'code')!;
    assert.deepEqual(code.lines, ['```sh', '# not a heading', '', 'echo done', '```']);
  });

  it('returns the first prose paragraph as plain text', () => {
    assert.equal(firstParagraph(document), 'Intro with a link and code.');
    assert.equal(firstParagraph('# Only a heading\n\n- a list\n'), '');
    assert.equal(firstParagraph(`${'字'.repeat(300)}\n`, 240).length, 240);
  });

  it('strips inline syntax', () => {
    assert.equal(plainText('**bold** and _it_ and [[travel-rules|Travel]] and ![alt](x.png)'), 'bold and it and Travel and alt');
  });
});
