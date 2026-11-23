import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { toYaml, withFrontMatter, yamlString, type YamlMapping } from '../src/export/yaml.ts';
import { readFrontMatter, readYaml } from './front-matter.ts';

const char = (code: number): string => String.fromCharCode(code);
const NEL = char(0x85);
const LINE_SEPARATOR = char(0x2028);
const PARAGRAPH_SEPARATOR = char(0x2029);
const BOM = char(0xfeff);
const LONE_SURROGATE = char(0xdc00);
const MULTI_LINE = '第一行：\n  第二行缩进 # 不是注释\n- 第三行';

/** Text that a YAML reader takes for something other than a string unless it is quoted and escaped. */
const AWKWARD: readonly string[] = [
  '',
  ' ',
  '  spaces at both ends  ',
  'plain',
  'key: value',
  'ends with a colon:',
  'a # is not a comment',
  '# heading',
  '- leading dash',
  '-',
  '---',
  '...',
  '? question',
  ': colon first',
  '"double quoted"',
  "it's",
  'back\\slash and \\n that is not a line break',
  'C:\\Users\\reader',
  'tab\there',
  'two\nlines',
  '\nline breaks at both ends\n\n',
  'carriage\r\nreturn',
  'null',
  '~',
  'true',
  'no',
  'on',
  '123',
  '-7',
  '1.5',
  '0x1F',
  '1e3',
  '2026-11-22',
  '2026-11-22T10:00:00Z',
  '[a, b]',
  '{a: b}',
  '&anchor',
  '*alias',
  '!tag',
  '| literal',
  '> folded',
  '%directive',
  '@at',
  '`tick`',
  '差旅报销：时限与标准？',
  '「引号」《书名》，。；！、……——',
  MULTI_LINE,
  'emoji 😀 and 𠮷 outside the basic plane',
  `next line ${NEL} line separator ${LINE_SEPARATOR} paragraph separator ${PARAGRAPH_SEPARATOR} end`,
  `delete ${char(0x7f)} bell ${char(0x07)} nul ${char(0)} escape ${char(0x1b)} c1 ${char(0x9f)}`,
  `${BOM}byte-order mark first and ${BOM} inside`,
  `not characters ${char(0xfffe)}${char(0xffff)}`,
  `half a pair ${LONE_SURROGATE} only`,
  `no-break${char(0xa0)}space, zero-width${char(0x200d)}joiner, right-to-left${char(0x202e)}override`,
  'x'.repeat(5000),
];

describe('export YAML', () => {
  it('writes a string as one double-quoted line with the escapes YAML shares with JSON', () => {
    const cases: Array<[string, string]> = [
      ['plain', '"plain"'],
      ['a: b', '"a: b"'],
      ['say "hi"', '"say \\"hi\\""'],
      ['C:\\dir', '"C:\\\\dir"'],
      ['two\nlines', '"two\\nlines"'],
      ['tab\tcr\r', '"tab\\tcr\\r"'],
      ['- # 差旅：报销', '"- # 差旅：报销"'],
      ['😀', '"😀"'],
      [`${NEL}${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}`, '"\\u0085\\u2028\\u2029"'],
      [`${char(0)}${char(0x1f)}${char(0x7f)}${char(0x9f)}`, '"\\u0000\\u001F\\u007F\\u009F"'],
      [`${BOM}${char(0xfffe)}${char(0xffff)}`, '"\\uFEFF\\uFFFE\\uFFFF"'],
      [LONE_SURROGATE, '"\\uDC00"'],
    ];
    for (const [text, written] of cases) assert.equal(yamlString(text), written, JSON.stringify(text));
  });

  it('writes every character so that it reads back, as YAML and as JSON', () => {
    const samples = [...AWKWARD];
    // Every code unit of the basic plane next to ordinary text, in runs short enough to tell a failure apart.
    for (let start = 0; start < 0x10000; start += 64) {
      samples.push(`a${Array.from({ length: 64 }, (_, offset) => char(start + offset)).join('z')}b`);
    }
    for (const text of samples) {
      const written = yamlString(text);
      assert.doesNotMatch(written, /[\n\r]/, 'one line');
      assert.equal(readYaml(`value: ${written}\n`)['value'], text, JSON.stringify(text).slice(0, 80));
      assert.equal(JSON.parse(written), text, JSON.stringify(text).slice(0, 80));
    }
  });

  it('writes strings, whole numbers, and lists of strings or of flat mappings, in the order given', () => {
    const mapping: YamlMapping = {
      wikiId: 'w_0123456789abcdef',
      rev: 12,
      title: '差旅报销：时限与标准？',
      aliases: ['出差报销', '- 报销: "差旅"', '123'],
      summary: 'first line\nsecond line',
      related: [],
      sources: [
        { path: 'policy/travel: 2026.md', rawId: 'r_000000000000000a', rev: 3 },
        { path: '指南/新员工 入职.md', rawId: 'r_000000000000000b', rev: 1 },
      ],
      counts: [3, 0, -1],
    };
    const text = toYaml(mapping);
    assert.equal(
      text,
      [
        'wikiId: "w_0123456789abcdef"',
        'rev: 12',
        'title: "差旅报销：时限与标准？"',
        'aliases:',
        '  - "出差报销"',
        '  - "- 报销: \\"差旅\\""',
        '  - "123"',
        'summary: "first line\\nsecond line"',
        'related: []',
        'sources:',
        '  - path: "policy/travel: 2026.md"',
        '    rawId: "r_000000000000000a"',
        '    rev: 3',
        '  - path: "指南/新员工 入职.md"',
        '    rawId: "r_000000000000000b"',
        '    rev: 1',
        'counts:',
        '  - 3',
        '  - 0',
        '  - -1',
        '',
      ].join('\n'),
    );
    assert.deepEqual(readYaml(text), mapping);
    assert.deepEqual(Object.keys(readYaml(text)), Object.keys(mapping));
    assert.equal(toYaml({}), '');
  });

  it('reads back awkward text wherever it stands: as a value, in a list, in a mapping of a list', () => {
    const mapping: YamlMapping = {
      title: MULTI_LINE,
      aliases: AWKWARD,
      sources: AWKWARD.map((path, index) => ({ path, rawId: `r_${index}`, rev: index + 1 })),
    };
    const text = toYaml(mapping);
    assert.deepEqual(readYaml(text), mapping);
    // One line per value: nothing in a string can start a line of its own.
    assert.equal(text.split('\n').length - 1, 1 + (1 + AWKWARD.length) + (1 + 3 * AWKWARD.length));
    for (const line of text.split('\n').slice(0, -1)) assert.match(line, /^(?:[A-Za-z]+:| {2}- | {4}[A-Za-z]+: )/);
  });

  it('quotes a key that is not a plain word, or that YAML 1.1 reads as a boolean', () => {
    const mapping: YamlMapping = { no: 'a', Yes: 'b', null: 'c', 'two words': 'd', 'with: colon': ['e'], ok: 'f' };
    const text = toYaml(mapping);
    assert.equal(text, '"no": "a"\n"Yes": "b"\n"null": "c"\n"two words": "d"\n"with: colon":\n  - "e"\nok: "f"\n');
    assert.deepEqual(readYaml(text), mapping);
  });

  it('refuses a number that is not a whole number', () => {
    for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      assert.throws(() => toYaml({ rev: value }), TypeError);
    }
  });

  it('puts the body after the front matter unchanged, whatever the body or the values contain', () => {
    const bodies = [
      '# Title\n\nText.\n',
      'no line break at the end',
      '',
      '\n\nstarts with empty lines',
      '---\nlooks: like front matter\n---\n\nand goes on\n',
      'a rule follows\n\n---\n\nand text after it\n---\n',
      `windows\r\nline endings and ${LINE_SEPARATOR}`,
    ];
    for (const body of bodies) {
      for (const title of ['---', '\n---\n', 'plain', '...']) {
        const mapping: YamlMapping = { title, aliases: ['---', title] };
        const file = withFrontMatter(mapping, body);
        assert.ok(file.startsWith('---\ntitle: '));
        const read = readFrontMatter(file);
        assert.deepEqual(read.meta, mapping);
        assert.equal(read.body, body);
      }
    }
  });
});
