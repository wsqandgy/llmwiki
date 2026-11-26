import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { chunkSource, estimateTokens, splitIntoChunks } from '../src/compile/chunks.ts';

/** `tokens` estimated tokens of prose in one line, line break included. */
function line(tokens: number, fill = 'x'): string {
  return `${fill.repeat(tokens * 4 - 1)}\n`;
}

/** A paragraph of one line and the blank line after it. */
function paragraph(tokens: number, fill = 'x'): string {
  return `${fill.repeat(tokens * 4 - 2)}\n\n`;
}

describe('estimateTokens', () => {
  it('counts one token per CJK character and one per four other code points, rounded up', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('a'), 1);
    assert.equal(estimateTokens('abcd'), 1);
    assert.equal(estimateTokens('abcde'), 2);
    // White space and punctuation are code points like any other, the full-width kind included.
    assert.equal(estimateTokens('a b\n\n'), 2);
    assert.equal(estimateTokens('，。、！'), 1);
    assert.equal(estimateTokens('差旅报销'), 4);
    assert.equal(estimateTokens('ひらがな'), 4);
    assert.equal(estimateTokens('カタカナ'), 4);
    assert.equal(estimateTokens('한국어'), 3);
    assert.equal(estimateTokens('差旅报销 travel'), 4 + 2);
    assert.equal(estimateTokens(line(25)), 25);
    assert.equal(estimateTokens(paragraph(25)), 25);
  });

  it('counts characters, not UTF-16 code units', () => {
    // Han outside the basic plane is one character; so is an emoji, which is not CJK.
    assert.equal(estimateTokens('\u{20000}\u{2a6df}\u{30000}'), 3);
    assert.equal(estimateTokens('😀😀😀😀'), 1);
    assert.equal(estimateTokens('😀😀😀😀😀'), 2);
  });
});

describe('splitIntoChunks', () => {
  /** A fixed pseudo-random sequence: the same documents on every run. */
  function generated(seed: number, parts: number): string {
    const fragments = [
      '# Title\n',
      '## Section\n\n',
      '### Deeper ###\n',
      '\n',
      '\n\n\n',
      'A sentence of ordinary prose that goes on for a little while.\n',
      '出差返回后三十天内提交报销申请，逾期不予受理。\n',
      '| 城市级别 | 每晚上限 |\n| --- | --- |\n| 一线城市 | 600 元 |\n',
      '```sh\n# a comment, not a heading\n\nrm -rf build\n```\n',
      '~~~\n```\nstill code\n~~~\n',
      '- item one\n- item two\n',
      `${'long'.repeat(90)}\n`,
      '😀 emoji 😀 and \u{20000} beyond the basic plane\n',
      '    # indented code, not a heading\n',
      'no line break at the end',
    ];
    let state = seed;
    let text = '';
    for (let part = 0; part < parts; part += 1) {
      state = (state * 1103515245 + 12345) % 2147483648;
      text += fragments[state % fragments.length]!;
    }
    return text;
  }

  const BODIES: Array<[string, string]> = [
    ['nothing', ''],
    ['one word', 'word'],
    ['trailing blank lines', `# Title\n\n${paragraph(30)}${paragraph(30)}\n\n\n\n`],
    ['leading blank lines', `\n\n\n${paragraph(30)}# Title\n\ntext\n`],
    ['no headings', paragraph(20).repeat(12)],
    ['no blank lines', line(20).repeat(12)],
    ['one enormous line', 'x'.repeat(5000)],
    ['one enormous line among others', `# Title\n\nshort\n${'y'.repeat(3000)}\nshort again\n`],
    ['a huge fenced code block', `intro\n\n\`\`\`text\n${`# not a heading\n\n${line(12, 'c')}`.repeat(30)}\`\`\`\n\noutro\n`],
    ['a fence that never closes', `# Title\n\n\`\`\`\n${line(15).repeat(20)}`],
    ['CJK without spaces', '汉字'.repeat(700)],
    ['CJK paragraphs', '出差返回后三十天内提交报销申请，逾期不予受理。\n\n'.repeat(40)],
    ['characters outside the basic plane', `${'😀'.repeat(900)}\n${'\u{20000}'.repeat(300)}`],
    ['CRLF line endings', `# Title\r\n\r\n${'A line of prose.\r\n'.repeat(60)}\r\n## Next\r\n\r\ntext\r\n`],
    ['only line breaks', '\n'.repeat(500)],
    ['a lone surrogate', `before \ud83d after\n${line(40)}`],
    ['headings only', '# A\n\n## B\n\n### C\n\n## D\n'.repeat(30)],
    ['generated 1', generated(1, 60)],
    ['generated 2', generated(20260101, 200)],
    ['generated 3', generated(77, 400)],
  ];

  it('loses nothing and stays within bounds, whatever the body', () => {
    for (const [name, body] of BODIES) {
      for (const target of [1, 2, 7, 25, 100, 1000, 12000]) {
        const chunks = splitIntoChunks(body, target);
        const what = `${name}, target ${target}`;
        assert.equal(chunks.join(''), body, `${what}: the chunks joined are the body`);
        assert.ok(chunks.every((chunk) => chunk !== ''), `${what}: no chunk is empty`);
        chunks.forEach((chunk, position) => {
          const limit = position === chunks.length - 1 ? target * 1.25 : target;
          assert.ok(estimateTokens(chunk) <= limit, `${what}: chunk ${position + 1} has ${estimateTokens(chunk)} tokens`);
          // Packed as full as the units allow: no two neighbours would have fitted into one chunk.
          if (position > 0) assert.ok(estimateTokens(chunks[position - 1]! + chunk) > target, `${what}: chunks ${position} and ${position + 1} fit into one`);
        });
      }
    }
    assert.deepEqual(splitIntoChunks('', 100), []);
    assert.deepEqual(splitIntoChunks('short\n', 100), ['short\n']);
  });

  it('cuts before headings where sections fit', () => {
    const sections = ['One', 'Two', 'Three', 'Four', 'Five'].map((title) => `## ${title}\n\n${paragraph(18)}`);
    // 20 tokens each: two fit into 50, three do not.
    assert.deepEqual(splitIntoChunks(sections.join(''), 50), [sections[0]! + sections[1]!, sections[2]! + sections[3]!, sections[4]!]);
    // Text before the first heading is a section of its own.
    assert.deepEqual(splitIntoChunks(`${paragraph(40)}${sections[0]}${sections[1]}`, 50), [paragraph(40), sections[0]! + sections[1]!]);
    // A closing run of #s and up to three spaces of indent still make a heading; four make code.
    const variants = `${paragraph(40)}   ### Indented ###\n\n${paragraph(25)}    ## code\n\n${paragraph(10)}`;
    assert.deepEqual(splitIntoChunks(variants, 50), [paragraph(40), `   ### Indented ###\n\n${paragraph(25)}    ## code\n\n${paragraph(10)}`]);
  });

  it('cuts a section that is too long after its paragraphs, never inside one', () => {
    const paragraphs = Array.from({ length: 6 }, (_, at) => paragraph(20, String(at)));
    const body = `## Long\n\n${paragraphs.join('')}## After\n\n${paragraph(45)}`;
    const chunks = splitIntoChunks(body, 50);
    assert.deepEqual(chunks, [
      `## Long\n\n${paragraphs[0]}${paragraphs[1]}`,
      `${paragraphs[2]}${paragraphs[3]}`,
      `${paragraphs[4]}${paragraphs[5]}`,
      `## After\n\n${paragraph(45)}`,
    ]);
  });

  it('keeps a heading with what it introduces', () => {
    // After 46 tokens the next heading alone would still fit into 50; its first paragraph would not.
    const body = `## Short\n\n${paragraph(43)}## Long\n\n${paragraph(20, 'a')}${paragraph(20, 'b')}${paragraph(20, 'c')}`;
    assert.deepEqual(splitIntoChunks(body, 50), [
      `## Short\n\n${paragraph(43)}`,
      `## Long\n\n${paragraph(20, 'a')}${paragraph(20, 'b')}`,
      paragraph(20, 'c'),
    ]);
    // A title goes with the first section under it.
    const titled = `# Handbook\n\n## One\n\n${paragraph(30)}## Two\n\n${paragraph(30)}`;
    assert.deepEqual(splitIntoChunks(titled, 50), [`# Handbook\n\n## One\n\n${paragraph(30)}`, `## Two\n\n${paragraph(30)}`]);
  });

  it('cuts a paragraph that is too long after its lines', () => {
    const lines = Array.from({ length: 7 }, (_, at) => line(20, String(at)));
    assert.deepEqual(splitIntoChunks(`## Table\n\n${lines.join('')}`, 50), [
      `## Table\n\n${lines[0]}${lines[1]}`,
      `${lines[2]}${lines[3]}`,
      `${lines[4]}${lines[5]}`,
      lines[6],
    ]);
  });

  it('reads fenced code as code: no heading and no paragraph break inside it', () => {
    const code = `\`\`\`sh\n# not a heading\n\n${line(10, 'c')}\n## nor this\n${line(10, 'c')}\`\`\`\n\n`;
    assert.ok(estimateTokens(code) <= 40);
    const body = `${paragraph(15)}${code}## Real\n\n${paragraph(30)}`;
    // The block fits, so it is not cut, although its first lines alone would have filled the first chunk better.
    assert.deepEqual(splitIntoChunks(body, 40), [paragraph(15), code, `## Real\n\n${paragraph(30)}`]);

    // A block that does not fit is cut after lines, like a paragraph.
    const rows = Array.from({ length: 6 }, (_, at) => line(20, String(at)));
    const long = `~~~\n${rows[0]}\n${rows[1]}# x\n${rows[2]}${rows[3]}\n\n${rows[4]}${rows[5]}~~~\n`;
    const chunks = splitIntoChunks(long, 50);
    assert.equal(chunks.join(''), long);
    assert.ok(chunks.length >= 3);
    assert.ok(chunks.every((chunk) => chunk.endsWith('\n')));
    assert.deepEqual(chunkSource(long, 50).map((chunk) => chunk.headingPath), chunks.map(() => []));

    // A fence is closed by the same character, at least as many times, alone on its line.
    const nested = `# Doc\n\n\`\`\`\`md\n\`\`\`\n# inside\n~~~~\n\`\`\`\` not closing\n${line(30)}\`\`\`\`\`\n\n${paragraph(30)}# Outside\n\n${paragraph(30)}`;
    const paths = chunkSource(nested, 40).map((chunk) => [chunk.text.split('\n')[0], chunk.headingPath]);
    assert.deepEqual(paths.at(-1), ['# Outside', []]);
    assert.ok(paths.every(([, path]) => !(path as string[]).includes('inside')));
    // Backticks after a backtick "fence" make it inline code, and the heading after it a heading.
    assert.deepEqual(splitIntoChunks(`\`\`\`inline\`\`\` ${paragraph(30)}## Heading\n\n${paragraph(30)}`, 40), [
      `\`\`\`inline\`\`\` ${paragraph(30)}`,
      `## Heading\n\n${paragraph(30)}`,
    ]);
  });

  it('cuts a line that is too long between code points, never inside a character', () => {
    assert.deepEqual(splitIntoChunks('汉'.repeat(95), 10).map((chunk) => chunk.length), [10, 10, 10, 10, 10, 10, 10, 10, 10, 5]);
    assert.deepEqual(splitIntoChunks('x'.repeat(100), 10).map((chunk) => chunk.length), [40, 40, 20]);

    const emoji = splitIntoChunks('😀'.repeat(100), 10);
    assert.deepEqual(emoji.map((chunk) => Array.from(chunk).length), [40, 40, 20]);
    assert.ok(emoji.every((chunk) => chunk.isWellFormed()));
    // Whatever the offset of the first pair, no pair is ever split.
    for (const lead of ['', 'a', 'ab', 'abc']) {
      const mixed = `${lead}${'\u{20000}😀'.repeat(60)}`;
      for (const target of [1, 3, 10]) assert.ok(splitIntoChunks(mixed, target).every((chunk) => chunk.isWellFormed()), `${lead} ${target}`);
    }

    // What is left of the line goes on with the lines after it.
    assert.deepEqual(splitIntoChunks(`${'x'.repeat(100)}\nnext\n`, 10), ['x'.repeat(40), 'x'.repeat(40), `${'x'.repeat(20)}\nnext\n`]);
  });

  it('folds a remainder under a tenth of the target into the chunk before it', () => {
    const full = paragraph(100);
    // 9 tokens are under a tenth of 100: one chunk of 109, within 1.25 times the target.
    assert.deepEqual(splitIntoChunks(`${full}${line(9)}`, 100), [`${full}${line(9)}`]);
    assert.deepEqual(splitIntoChunks(`${full}${full}${line(9)}`, 100), [full, `${full}${line(9)}`]);
    // 10 tokens stand alone.
    assert.deepEqual(splitIntoChunks(`${full}${line(10)}`, 100), [full, line(10)]);
  });
});

describe('chunkSource', () => {
  it('places each chunk in the source: number, lines, checksum, size and the headings above it', () => {
    const body = [
      '# Handbook\n\n', // lines 1-2
      '## Opening\n\n', // 3-4
      paragraph(30, 'a'), // 5-6
      paragraph(30, 'b'), // 7-8
      '### Cash ###\n\n', // 9-10
      paragraph(30, 'c'), // 11-12
      '## Closing\n\n', // 13-14
      paragraph(30, 'd'), // 15-16
      '# Appendix\n\n', // 17-18
      line(30, 'e'), // 19
    ].join('');
    const chunks = chunkSource(body, 40);
    assert.deepEqual(
      chunks.map((chunk) => [chunk.index, chunk.lines, chunk.headingPath, chunk.text.split('\n')[0]]),
      [
        [1, [1, 6], [], '# Handbook'],
        // Starts in the middle of a section: under both headings.
        [2, [7, 8], ['Handbook', 'Opening'], 'b'.repeat(118)],
        // Starts with a heading: under its parents, not under itself.
        [3, [9, 12], ['Handbook', 'Opening'], '### Cash ###'],
        [4, [13, 16], ['Handbook'], '## Closing'],
        [5, [17, 19], [], '# Appendix'],
      ],
    );
    assert.equal(chunks.map((chunk) => chunk.text).join(''), body);
    assert.deepEqual(chunks.map((chunk) => chunk.text), splitIntoChunks(body, 40));
    for (const chunk of chunks) {
      assert.equal(chunk.sha256, createHash('sha256').update(chunk.text, 'utf8').digest('hex'));
      assert.equal(chunk.estimatedTokens, estimateTokens(chunk.text));
    }
  });

  it('gives the lines of chunks cut inside one line, and of a body without a final line break', () => {
    const chunks = chunkSource(`# Data\n\n${'x'.repeat(100)}\nlast`, 10);
    assert.deepEqual(chunks.map((chunk) => [chunk.lines, chunk.headingPath]), [
      [[1, 2], []],
      [[3, 3], ['Data']],
      [[3, 3], ['Data']],
      [[3, 4], ['Data']],
    ]);
    assert.deepEqual(chunkSource('', 10), []);
  });

  it('lists each real section at its source line and skips headings inside code fences', () => {
    const body = '# Returns\n\n~~~text\n## literal\n~~~\n## Exceptions\n\n' + 'Notes. '.repeat(80);
    assert.deepEqual(chunkSource(body, 15).flatMap((chunk) => chunk.sections), [
      { line: 1, title: 'Returns' }, { line: 6, title: 'Exceptions' },
    ]);
  });

  it('cuts the same source the same way every time', () => {
    const body = `# 门店手册\n\n${'## 收银规则\n\n单笔超过 2000 元需店长复核，日结差额超过 50 元要写说明。\n\n'.repeat(40)}`;
    const first = chunkSource(body, 120).map((chunk) => chunk.sha256);
    assert.deepEqual(chunkSource(body, 120).map((chunk) => chunk.sha256), first);
    // Fixed by value: a change here means notes written before it no longer find their chunks.
    // 30 tokens a section: the title and three of them, then four at a time.
    assert.equal(estimateTokens(body), 1195);
    assert.deepEqual(chunkSource(body, 120).map((chunk) => chunk.estimatedTokens), [95, 119, 119, 119, 119, 119, 119, 119, 119, 119, 30]);
  });
});
